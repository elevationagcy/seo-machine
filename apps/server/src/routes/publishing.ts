/**
 * Publishing pages (docs/PHASE-4-SPEC.md, Part U). They show where each page stands and pass a
 * person's decision to the publish service (publish/service.ts), which checks everything again.
 *
 *   GET  /publishing?client=                     status, limits, the safety stop, all publishes (everyone, their own clients)
 *   GET  /publishing/:client/p/:id               one publish (everyone, their own clients)
 *   POST /publishing/:client/preview             make a preview (owner or editor)
 *   POST /publishing/:client/p/:id/refresh       ask the platform how the preview is doing (owner or editor)
 *   POST /publishing/:client/p/:id/authorize     Publish (owner, 2FA within 12 hours, "I looked at the preview")
 *   POST /publishing/:client/p/:id/cancel        owner
 *   POST /publishing/:client/p/:id/rollback      owner; makes a preview of the rollback, which then needs Publish
 *   POST /publishing/:client/caps                owner, 2FA
 *   POST /publishing/:client/resume              owner, 2FA
 *   POST /publishing/fleet-cap                   owner, 2FA
 *   GET  /account/publishing                     only sends the browser back here after the 2FA step
 *
 * publishPanel() is the "Publish" panel on the Inbox item page. This file is the only place that
 * says `via: "web"` to the service, and it takes the 2FA time from the signed-in session only.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { twofaFresh } from "../auth/users.js";
import { clientStatus } from "../clients.js";
import { getDomain } from "../data/domains.js";
import { assetContentSha } from "../inbox/approvals.js";
import { AUTH_VALID_MS } from "../publish/authorize.js";
import { contentRefusals } from "../publish/gate.js";
import {
  adapterProblems, authorizePublish, cancelPublication, capsStatus, getPublication, getPublishSettings, listPublications, preparePreview, PublishRefused, refreshPublication, requestRollback, resumeBreaker,
  setCaps, setFleetCap, setNetlifySiteName, type CapsStatus, type OwnerSession, type PublishDeps, type PublishSettings,
} from "../publish/service.js";
import type { GateRefusal, Publication } from "../publish/types.js";
import { audit } from "../repo/audit.js";
import { esc, hidden, msg, page } from "../web/pages.js";
import type { PageRouteDeps } from "./shared.js";

export interface PublishingRouteDeps extends PageRouteDeps {
  publish: PublishDeps;
  /** Set when the part that talks to the site couldn't be loaded: the pages still work, publishing doesn't. */
  publishOff?: string | null;
}

/* ------------------------------------------------------------------ words */

const STATUS: Record<Publication["status"], [text: string, chip: string]> = {
  preparing: ["Preview is being built", ""], preview_ready: ["Preview ready, waiting for the owner", "add"], authorized: ["Approved to publish, waiting its turn", "add"],
  publishing: ["Going live now", "add"], published: ["Live, being checked", "add"], verified: ["Live and checked", "good"], mismatch: ["Live, but not as approved", "bad"],
  failed: ["Not published", "bad"], cancelled: ["Cancelled", ""], rolled_back: ["Rolled back", ""],
};
const ROLLBACK_STATUS: Partial<typeof STATUS> = {
  published: ["Earlier version put back, being checked", "add"], verified: ["Rolled back and checked", "good"], mismatch: ["Rolled back, but the site doesn't look right", "bad"], failed: ["Not rolled back", "bad"],
};
const KIND: Record<Publication["kind"], string> = { new: "New page", improve: "Update of an existing page", rollback: "Rollback" };
const CHANGE: Record<string, string> = { added: "New file", changed: "Changed", removed: "Removed" };
const FIELD: Record<string, string> = {
  title: "Page title", metaDescription: "Description for Google", h1: "Main heading", canonical: "Official address (canonical)", robots: "Whether Google may list it", jsonLd: "Structured data for Google",
  links: "Links in the text", imageAlts: "Image descriptions", page: "The page itself", url: "Where the address leads",
};
const fieldName = (f: string) => FIELD[f] ?? (f.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase() || "Something else").replace(/^./, (c) => c.toUpperCase());

/** What to do next, by refusal code. The service's own message says what happened; together they are what a person reads. */
const NEXT: Record<string, string> = {
  not_found: "Reload the page to see what is there now.",
  not_allowed: "Ask the owner to do it.", not_owner: "Ask the owner to do it.", not_web: "Sign in here and try again.", stale_2fa: "",
  not_ready: "Reload the page to see where it stands.", busy: "Wait a few minutes, then reload the page.",
  blockers: "Fix this in the text, check and approve it again, then make a preview.",
  already_live: "There is nothing to publish. Edit and approve the text first if you want to change the page.",
  no_live_page: "Check the address of the page to improve, or start it as a new page.",
  credential: "Store the token on the server, then try again. Nothing on the site changed.",
  connector: "Nothing on the live site changed. Try again in a few minutes. If it keeps failing, run the publish-check command on the server.",
  connector_missing: "It has to be installed on the server first. Nothing on the site changed.",
  not_live: "Reload the page to see where it stands.", no_revision: "The old version has to be put back by hand.",
  bad_input: "Nothing was changed. Correct it and save again.", cap_too_high: "Nothing was changed. Choose a lower number, or tick the box to go above the normal limits where there is one.",
  not_tripped: "There is nothing to resume.",
  hash_changed: "Approve the current text, then make a new preview.", approval: "Approve the text in the Inbox, then come back to this step.",
  fact_check: "Read the text in the Inbox, press Facts checked, then approve it.", placeholders: "Fill them in with Edit the text, then check and approve it again.",
  ymyl: "Fix the text and run another review round in the machine.", not_on_list: "Add it on the Strategy page (\"Change the approved list\").", mock_job: "Test text is never published. Run a real job for this keyword.",
  dormant: "It is switched to active in the server's settings file (config/owner.yaml).", adapter: "See \"Connection to the site\" on the Publishing page.",
  breaker: "Look at the listed pages on the Publishing page, then press Resume there.", canary_pending: "Wait until it is live and checked, then publish this one.",
  draft_changed: "Make a new preview and look at it again.", unexpected_files: "Make a new preview and look at it again.", rendered_changed: "Make a new preview and look at it again.", live_changed: "Make sure that change was intended before going on.",
  no_authorization: "Make a new preview and press Publish.", bad_signature: "Make a new preview and press Publish. If it happens again, check the audit log: someone may have changed the database.",
  authorization_expired: "Make a new preview and press Publish.", authorization_used: "Make a new preview and press Publish.", authorization_revoked: "Make a new preview and press Publish.",
  wrong_client: "Nothing was published. Tell whoever looks after the machine.",
};
const NEXT_DEFAULT = "Nothing was changed. Reload the page and try again.";

/** Each reason once, then each "what to do" once. */
function inWords(refusals: GateRefusal[]): string[] {
  const next = refusals.map((r) => NEXT[r.code] ?? NEXT_DEFAULT).filter(Boolean);
  return Array.from(new Set([...refusals.map((r) => r.message), ...next]));
}
const refusedInWords = (e: PublishRefused) => inWords((e.details.length ? e.details : [e.message]).map((message) => ({ code: e.code, message })));

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const hour = (h: number) => (h === 0 || h === 24 ? "midnight" : h === 12 ? "noon" : `${h % 12} ${h < 12 ? "AM" : "PM"}`);
const chip = (t: string, cls = "") => `<span class="pchip ${cls}">${esc(t)}</span>`;
const items = (l: string[]) => `<ul class="plist">${l.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>`;
const box = (lines: string[], kind: "err" | "ok" = "err") => (lines.length < 2 ? msg(lines[0], kind) : `<div class="msg ${kind}" role="${kind === "err" ? "alert" : "status"}">${items(lines)}</div>`);
const cut = (s: unknown, n = 200) => { const t = String(s ?? ""); return t.length > n ? t.slice(0, n) + "..." : t; };
/** Opens in a new tab. Anything that isn't a https address (the platform reports some of these) is shown as text. */
const out = (url: unknown, text?: string, cls = "") => (typeof url === "string" && /^https:\/\/[^\s]+$/i.test(url) ? `<a ${cls ? `class="${cls}" ` : ""}href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text ?? url)}</a>` : esc(url));

const DONE: Record<string, string> = {
  preview: "The preview is being made. The live website doesn't change.", refreshed: "Checked just now.",
  authorized: "You approved this publish. It goes live inside the publish window, when the limits allow. The machine looks every 5 minutes.",
  cancelled: "Cancelled. Nothing more is published from it.", rollback: "A preview of the rollback was made. Look at it, then publish it. Until then the live page stays as it is.",
  caps: "Limits saved.", netlifyname: "The Netlify project name is saved.", fleet: "The limit across all sites is saved.", resumed: "Publishing is on again for this site.", verified: "Confirmed that it's you. Now press the button again.",
};
const TICK = "I looked at the preview";
const STYLE = `<style>
.pub .pchip{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--panel-2);font-size:.82rem} .pub .pchip.bad{background:var(--bad-bg)} .pub .pchip.good{background:var(--good-bg)} .pub .pchip.add{background:var(--accent-soft)}
.pub,.pub p,.pub li,.pub td{overflow-wrap:anywhere} .pub h3{font-size:1rem;margin:18px 0 6px} .pub ul.plist{margin:0;padding-left:20px} .pub ul.plist li{padding:2px 0} .pub .step{border-top:1px solid var(--border);margin-top:16px;padding-top:16px} .pub h2+.step{border-top:0;margin-top:0;padding-top:0}
.pub button,.pub .btn{min-height:44px} .pub button[disabled]{opacity:.5;cursor:not-allowed} .pub .btns{display:flex;flex-wrap:wrap;gap:0 10px;align-items:center} .pub form{margin:0}
.pub label.tick{display:flex;align-items:center;gap:10px;min-height:44px;margin:6px 0 0} .pub label.tick input{width:22px;height:22px;flex:0 0 auto} .pub select,.pub input[type=number]{min-height:44px}
.pub summary{cursor:pointer;min-height:44px;display:flex;align-items:center;font-weight:600} .pub summary::before{content:"\\25B8";margin-right:8px} .pub details[open]>summary::before{content:"\\25BE"} .pub .go{display:inline-block;vertical-align:top;padding:10px 0} .pub .scroll{overflow-x:auto} .pub .mis{border-bottom:1px solid var(--border);padding:8px 0}
.ptabs a,.ptabs strong{display:inline-block;padding:10px 0}
@media(max-width:700px){.wrap{padding:16px 12px 48px} .panel.pub{padding:14px} .pub .row>*{flex:1 1 100%} .pub .btns>*{flex:1 1 100%} .pub button,.pub .btn{width:100%;text-align:center} .pub select,.pub input[type=number]{font-size:16px}}
</style>`;

/* ------------------------------------------------------------------ what one page's publishes add up to */

interface AssetView {
  clientId: string; assetId: string; title: string; exists: boolean; sha: string | null;
  /** What stands between the current text and a publish. */
  refusals: GateRefusal[]; approved: boolean;
  /** Newest first. */
  pubs: Publication[]; live: Publication | null; settings: PublishSettings; caps: CapsStatus;
}
const OPEN = new Set<Publication["status"]>(["preparing", "preview_ready", "authorized", "publishing"]);
const LIVE = new Set<Publication["status"]>(["published", "verified", "mismatch"]);
const clockOf = (d: PublishDeps) => d.now?.() ?? new Date();

async function assetView(req: FastifyRequest, d: PublishingRouteDeps, clientId: string, assetId: string): Promise<AssetView> {
  const now = clockOf(d.publish);
  const asset = (await req.db.query("SELECT data FROM assets WHERE id = $1 AND client_id = $2", [assetId, clientId])).rows[0]?.data ?? null;
  let sha: string | null = null; try { sha = assetContentSha(asset); } catch { /* deleted, or no text yet */ }
  const refusals = sha ? await contentRefusals(req.db, d.publish, { clientId, assetId, asset, sha }, now) : [{ code: "not_found", message: "The page's text is no longer in the machine." }];
  const pubs = await listPublications(req.db, clientId, { assetId });
  // The same choice as the service: the latest one that is live, unless its rollback is already on the site.
  const live = pubs.filter((p) => p.kind !== "rollback" && LIVE.has(p.status)).sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)) || b.id - a.id)[0] ?? null;
  return {
    clientId, assetId, title: String(asset?.final?.h1 || asset?.keyword || "Untitled page"), exists: !!sha, sha, refusals, approved: !!sha && !refusals.some((r) => r.code === "approval"),
    pubs, live, settings: await getPublishSettings(req.db, d.cfg, clientId), caps: await capsStatus(req.db, d.sys, d.cfg, clientId, now),
  };
}

const REFRESH_MS = 6000;
/** Asks the platform about previews on opening a page. A slow or broken platform must not take the page with it. */
async function refreshQuietly(req: FastifyRequest, d: PublishingRouteDeps, pubs: Publication[]): Promise<string | null> {
  if (req.auth.user!.role === "viewer" || !pubs.length) return null;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((res) => { timer = setTimeout(() => res("The site's platform is slow to answer, so what you see may be a few minutes old. Reload the page in a moment."), REFRESH_MS); });
  const all = Promise.all(pubs.map((p) => refreshPublication(d.publish, req.db, { clientId: p.clientId, publicationId: p.id }))).then(() => null, (e: any) => {
    req.log.warn({ msg: "publication refresh failed", error: String(e?.message ?? e).slice(0, 300) });
    return "The site's platform couldn't be asked just now, so what you see may be a few minutes old. " + (e instanceof PublishRefused ? refusedInWords(e).join(" ") : "Reload the page in a moment.");
  });
  try { return await Promise.race([all, late]); } finally { clearTimeout(timer); }
}

/* ------------------------------------------------------------------ one publish, with what can be done about it */

const statusOf = (p: Publication) => (p.kind === "rollback" ? ROLLBACK_STATUS[p.status] : undefined) ?? STATUS[p.status] ?? ["Unknown", "bad"];

export function publishWords(d: Pick<PublishingRouteDeps, "cfg">) {
  const tz = d.cfg.timezone;
  const when = (t: string | Date | null | undefined) => (t ? new Date(t).toLocaleString("en-US", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }) : "");
  const windowText = (s: PublishSettings) => (s.windowStartHour === 0 && s.windowEndHour === 24 ? "any time of day" : `${hour(s.windowStartHour)} to ${hour(s.windowEndHour)}`);

  /** Why an approved publish hasn't gone out: what the last run of the publish task wrote down, or what is certain already. */
  function waitingFor(p: Publication, s: PublishSettings, caps: CapsStatus): string[] {
    if (p.status !== "authorized") return [];
    const noted: GateRefusal[] = Array.isArray(p.result?.waiting) ? p.result!.waiting as GateRefusal[] : [];
    const opens = `Pages are published between ${hour(s.windowStartHour)} and ${hour(s.windowEndHour)}.${caps.nextOpenAt ? ` The window opens ${when(caps.nextOpenAt)}, and this goes out then.` : ""}`;
    const said: Record<string, string> = {
      outside_window: opens,
      baseline: "Before this site's first publish, the machine records where the site stands now (search results, rankings and speed). This goes out when that is complete. If it takes more than a day, look at the Data page.",
    };
    const lines = noted.filter((r) => r.code !== "outside_window" || !caps.windowOpen).map((r) => said[r.code] ?? r.message);
    if (!noted.length && p.kind !== "rollback" && !caps.windowOpen) lines.push(opens);
    if (p.error) lines.push(`The last try didn't work: ${cut(p.error, 300)} It is tried again every 5 minutes.`);
    return lines.length ? lines : ["It is next in line. The machine looks every 5 minutes."];
  }

  const failedWhy = (p: Publication): string[] => {
    const r: GateRefusal[] = Array.isArray(p.result?.refusals) ? p.result!.refusals as GateRefusal[] : [];
    return r.length ? inWords(r) : [p.error ? cut(p.error, 500) : "It was stopped before anything went live.", "Nothing on the live site changed."];
  };

  function mismatches(p: Publication): string {
    const l: any[] = Array.isArray(p.result?.mismatches) ? p.result!.mismatches as any[] : [];
    return l.map((m) => `<div class="mis"><strong>${esc(fieldName(String(m?.field ?? "")))}</strong><div class="small">Approved: ${esc(cut(m?.expected) || "(empty)")}</div><div class="small">On the site: ${esc(cut(m?.found) || "(empty)")}</div></div>`).join("");
  }

  /** Reasons Publish would be refused for this one. The service checks again; this saves a pointless press. */
  function notYet(p: Publication, v: AssetView): string[] {
    if (p.kind === "rollback") return [];
    if (v.sha !== p.contentSha256) return ["The text changed after this preview was made, so this preview can't be published. Approve the current text, then make a new preview."];
    const l = inWords(v.refusals);
    if (v.caps.breaker !== "green") l.push("Publishing is paused on this site by the safety stop. The owner can resume it on the Publishing page.");
    if (v.caps.canaryPending) l.push("This site's first publish has to be live and checked before the next one can be approved.");
    return l;
  }

  /** `back`: where the forms return to, an Inbox item or this publish's own page. */
  function publication(req: FastifyRequest, p: Publication, v: AssetView, back: string): string {
    const role = req.auth.user!.role; const isOwner = role === "owner"; const [label, cls] = statusOf(p); const h: string[] = [];
    const undo = p.kind === "rollback"; const base = `/publishing/${encodeURIComponent(p.clientId)}/p/${p.id}`;
    const form = (action: string, inner: string) => `<form method="post" action="${esc(`${base}/${action}`)}">${hidden("back", back)}${hidden("sha", p.contentSha256)}${inner}</form>`;
    const draft = (p.draft ?? {}) as any; const r = draft.renderer ?? {}; const files: any[] = Array.isArray(r.files) ? r.files : [];
    const notes: string[] = (Array.isArray(r.notes) ? r.notes : []).map(String); const blockers: string[] = (Array.isArray(r.blockers) ? r.blockers : []).map(String);

    h.push(`<p>${chip(label, cls)} <span class="small muted">${esc(KIND[p.kind])}, started ${esc(when(p.createdAt))}</span></p>`);
    h.push(`<p class="small">Address: ${LIVE.has(p.status) && !undo ? out(p.targetUrl, undefined, "go") : esc(p.targetUrl)}</p>`);

    if (p.status === "preparing") h.push(`<p>The site's platform is building the preview. This usually takes a few minutes. The live website doesn't change.</p>${role === "viewer" ? "" : form("refresh", `<button class="secondary">Check again</button>`)}`);
    if (p.status === "publishing") h.push(`<p>It is being put on the live site right now. Reload the page in a few minutes. It can't be stopped any more, but you can roll it back once it is live.</p>`);
    if (p.status === "authorized") {
      h.push(`<p><strong>${undo ? "The rollback" : "This"} is approved and waiting:</strong></p>${items(waitingFor(p, v.settings, v.caps))}`);
      if (p.authorizedAt) h.push(`<p class="small muted">Approved ${esc(when(p.authorizedAt))}. If it hasn't gone out by ${esc(when(new Date(Date.parse(p.authorizedAt) + AUTH_VALID_MS)))}, it has to be approved again. ${undo ? "The live page stays as it is until then." : "Nothing is public until it goes out."}</p>`);
    }
    if (p.status === "published") h.push(`<p>${undo ? "The earlier version was put back" : "The page went live"} ${esc(when(p.publishedAt))}. The machine is now comparing the live site with what was approved. This can take 15 minutes.</p>`);
    if (p.status === "verified") h.push(`<p>${undo ? "The site is back to how it was before, and that was checked" : "The live page is exactly what was approved, checked"} ${esc(when(p.verifiedAt))}.</p>`);
    if (p.status === "mismatch") h.push(`${msg(undo ? "The rollback went out, but the live site doesn't show the earlier version as expected." : "The page is live, but it differs from what you approved. Look at the live page. If it is wrong, roll it back.")}${mismatches(p)}`);
    if (p.status === "failed") h.push(box(failedWhy(p)));
    if (p.status === "cancelled") h.push(`<p>${esc(p.error ?? "Cancelled.")} Nothing was published from it.</p>`);
    if (p.status === "rolled_back") h.push(`<p>This version was taken off the site again.</p>`);
    if (p.status === "preview_ready" && p.error) h.push(msg(p.error));

    const open = OPEN.has(p.status);
    if (p.previewUrl && open) h.push(`<div class="btns">${out(p.previewUrl, "Open the preview (new tab)", "btn")}</div><p class="small muted">The preview is a separate copy to look at, not the live website. Anyone who has its link can open it, so don't pass it around.</p>`);
    if (typeof draft.prUrl === "string") h.push(`<p class="small">${out(draft.prUrl, `Pull request${Number.isInteger(draft.prNumber) ? ` ${draft.prNumber}` : ""}`, "go")}: the proposed change on GitHub.${open ? " Don't merge it there; the machine does that after you press Publish." : ""}</p>`);
    if (blockers.length) h.push(`<h3>Has to be fixed first</h3>${items(blockers)}`);
    if (notes.length) h.push(`<h3>Good to know about this version</h3>${items(notes)}`);
    if (files.length) h.push(`<details${open ? " open" : ""}><summary>Files that change on the site (${files.length})</summary><ul class="plist">${files.map((f) => `<li>${esc(CHANGE[f?.change] ?? "Changed")}: <span class="mono small">${esc(f?.path)}</span></li>`).join("")}</ul></details>`);

    if (p.status === "preview_ready") {
      const no = [...blockers.length ? ["Something in this version has to be fixed first (see above)."] : [], ...notYet(p, v)];
      h.push(`<h3>${undo ? "Publish the rollback" : "Publish"}</h3>`);
      h.push(undo ? `<p>Pressing Publish puts the earlier version back on the live website, usually within 5 to 10 minutes. Limits and the publish window don't apply to a rollback. Until then the live page stays as it is.</p>`
        : `<p><strong>Pressing Publish makes this page public</strong> on the live website at ${esc(p.targetUrl)}, once it is inside the publish window (${esc(windowText(v.settings))}). Nothing is public before that.</p>`);
      if (no.length) h.push(`<p>Not possible yet:</p>${items(no)}`);
      if (isOwner) h.push(no.length ? `<button disabled>Publish</button>` : form("authorize", `<label class="tick"><input type="checkbox" name="looked" value="yes" required> ${TICK}</label>${twofaFresh(req.auth.session) ? "" : `<p class="small muted">You'll be asked for a code from your authenticator app first. After that, press Publish once more.</p>`}<button>Publish</button>`));
      else h.push(`<p class="small muted">Only the owner can publish.</p>`);
    }
    if (isOwner && ["preparing", "preview_ready", "authorized"].includes(p.status)) h.push(form("cancel", `<button class="secondary">${p.status === "authorized" ? "Cancel, don't publish" : "Cancel this preview"}</button>`));

    if (v.live?.id === p.id) {
      const undoing = v.pubs.find((x) => x.rollbackOf === p.id && (OPEN.has(x.status) || LIVE.has(x.status)));
      if (undoing) h.push(`<p class="small">A rollback of this page was started: <a class="go" href="/publishing/${encodeURIComponent(p.clientId)}/p/${undoing.id}">${esc(statusOf(undoing)[0])}</a></p>`);
      else if (isOwner) h.push(`<h3>Roll back</h3><p>${p.kind === "new" ? "Takes this page off the live website again." : "Puts the version from before this publish back on the live website."} First you get a preview; nothing changes until you publish it.</p>${form("rollback", `<button class="danger">Roll back</button>`)}`);
    }
    return h.join("");
  }
  return { when, windowText, waitingFor, publication };
}

/** The "Publish" panel of an asset's Inbox page. Empty until the text is approved for the first time. */
export async function publishPanel(req: FastifyRequest<any>, d: PublishingRouteDeps, a: { clientId: string; assetId: string; back: string }): Promise<string> {
  let v = await assetView(req, d, a.clientId, a.assetId);
  if (!v.approved && !v.pubs.length) return "";
  const waiting = v.pubs.filter((p) => p.status === "preparing" || p.status === "preview_ready").slice(0, 1);
  const stale = await refreshQuietly(req, d, waiting);
  if (waiting.length) v = await assetView(req, d, a.clientId, a.assetId);
  const w = publishWords(d); const q = (req.query ?? {}) as Record<string, unknown>; const role = req.auth.user!.role;
  const [latest] = v.pubs; const h: string[] = [];
  if (stale) h.push(msg(stale));
  // The latest one, and beside it the version that is live now if that is another one.
  if (latest) h.push(`<div class="step">${w.publication(req, latest, v, a.back)}</div>`);
  if (v.live && latest && v.live.id !== latest.id) h.push(`<div class="step"><h3 style="margin-top:0">On the site now</h3>${w.publication(req, v.live, v, a.back)}</div>`);

  const busy = !!latest && (latest.status === "publishing" || latest.status === "published" || (latest.kind === "rollback" && OPEN.has(latest.status)));
  const current = !!latest && OPEN.has(latest.status) && latest.contentSha256 === v.sha;
  const same = v.live?.contentSha256 === v.sha && !v.pubs.some((x) => x.rollbackOf === v.live!.id && x.status === "mismatch");
  if (v.exists && !busy && !current && !same) {
    const no = [...d.publishOff ? [d.publishOff] : [], ...inWords(v.refusals)];
    h.push(`<div class="step"><h3 style="margin-top:0">${latest ? "Make a new preview" : "Step 1: make a preview"}</h3><p>${v.live ? "The live page would be updated to the text above." : "The machine builds the page the way it will look on the site."} You get a link to a separate copy to look at. The live website doesn't change.</p>
      ${no.length ? `<p>Not possible yet:</p>${items(no)}` : ""}${role === "viewer" ? `<p class="small muted">The owner or an editor can make one.</p>` : no.length ? `<button disabled>Make a preview</button>`
        : `<form method="post" action="/publishing/${encodeURIComponent(a.clientId)}/preview">${hidden("assetId", a.assetId)}${hidden("sha", v.sha!)}${hidden("back", a.back)}<button>${latest ? "Make a new preview" : "Make a preview"}</button></form>`}</div>`);
  }
  return `${STYLE}<div class="panel pub" id="publish"><h2>Publish</h2>${notices(q)}${h.join("")}<p class="small"><a class="go" href="/publishing?client=${encodeURIComponent(a.clientId)}">All publishes, limits and the publish window</a></p></div>`;
}

const notices = (q: Record<string, unknown>) => (typeof q.pdone === "string" && Object.hasOwn(DONE, q.pdone) ? msg(DONE[q.pdone], "ok") : "") + (typeof q.perr === "string" && q.perr ? box(q.perr.split("\n").filter(Boolean)) : "");

/* ------------------------------------------------------------------ routes */

const CLIENT_RE = /^[A-Za-z0-9_.:@+~-]{1,100}$/;
/** Things only the session may say. A form that carries them was not made by these pages. */
const FORBIDDEN = ["via", "twofaAt", "twofa_at", "session", "userId", "user_id"];
type Form = Record<string, string | string[] | undefined>;
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const whole = (v: unknown) => (/^\d{1,4}$/.test(text(v)) ? Number(text(v)) : NaN); // NaN: the service says what is wrong

export function registerPublishingRoutes(app: FastifyInstance, d: PublishingRouteDeps) {
  const words = publishWords(d); const { when } = words;
  const role = (req: FastifyRequest) => req.auth.user!.role;
  const session = (req: FastifyRequest): OwnerSession => ({ userId: req.auth.user!.id, twofaAt: req.auth.session!.twofaAt, via: "web" });
  const html = (reply: FastifyReply, req: FastifyRequest, title: string, body: string) => reply.type("text/html").header("cache-control", "no-store").send(page(title, STYLE + body, { user: req.auth.user }));
  /** Through the request's own scope: a client you can't see doesn't exist. */
  const visible = async (req: FastifyRequest, id: unknown) => {
    if (typeof id !== "string" || !CLIENT_RE.test(id)) return null;
    return ((await req.db.query("SELECT id, name FROM clients WHERE id = $1", [id])).rows[0] ?? null) as { id: string; name: string } | null;
  };
  const publicationOf = async (req: FastifyRequest, clientId: string, id: string) => (/^\d{1,15}$/.test(id) ? getPublication(req.db, clientId, Number(id)) : null);
  const home = (clientId: string) => `/publishing?client=${encodeURIComponent(clientId)}`;
  const own = (p: Pick<Publication, "clientId" | "id">) => `/publishing/${encodeURIComponent(p.clientId)}/p/${p.id}`;
  /** Titles, and the Inbox item to open, for a list of publishes. */
  async function named(req: FastifyRequest, clientId: string, ids: string[]) {
    const t = await req.db.query("SELECT id, coalesce(nullif(data->'final'->>'h1', ''), keyword) AS title FROM assets WHERE client_id = $1 AND id = ANY($2)", [clientId, ids]);
    const i = await req.db.query("SELECT id, ref_id FROM inbox_items WHERE client_id = $1 AND kind = 'asset' AND ref_id = ANY($2)", [clientId, ids]);
    return { title: new Map(t.rows.map((r) => [r.id as string, r.title as string])), item: new Map(i.rows.map((r) => [r.ref_id as string, `/inbox/${r.id}`])) };
  }

  /* -------------------------------------------------------------- the client's page */

  app.get<{ Querystring: Record<string, string | undefined> }>("/publishing", async (req, reply) => {
    const clients = (await req.db.query("SELECT id, name FROM clients ORDER BY name, id")).rows as Array<{ id: string; name: string }>;
    if (!clients.length) return html(reply, req, "Publishing", `<div class="panel pub"><h1>Publishing</h1><p>No clients.</p></div>`);
    const asked = req.query.client;
    const sel = asked ? clients.find((c) => c.id === asked) : clients.find((c) => clientStatus(d.cfg, c.id) === "active") ?? clients[0];
    if (!sel) return reply.code(404).send("Not found");
    const isOwner = role(req) === "owner"; const q = req.db;
    const stale = await refreshQuietly(req, d, (await listPublications(q, sel.id)).filter((p) => p.status === "preparing").slice(0, 5));
    const s = await getPublishSettings(q, d.cfg, sel.id); const caps = await capsStatus(q, d.sys, d.cfg, sel.id, clockOf(d.publish));
    const domain = (await getDomain(q, d.cfg, sel.id))?.domain ?? null; const pubs = await listPublications(q, sel.id);
    const h: string[] = [];
    h.push(`<nav class="ptabs small" style="margin-bottom:12px">${clients.map((c) => (c.id === sel.id ? `<strong>${esc(c.name)}</strong>` : `<a href="${esc(home(c.id))}">${esc(c.name)}</a>`)).join(" · ")}</nav>`);
    h.push(notices(req.query) + (req.query.done === "verified" ? msg(DONE.verified, "ok") : "") + msg(stale));

    // the connection
    const problems = adapterProblems(s, domain);
    if (d.publishOff) problems.unshift(d.publishOff);
    if (clientStatus(d.cfg, sel.id) !== "active") problems.unshift("This client is dormant, so nothing is published for it. It is switched to active in the server's settings file (config/owner.yaml).");
    if (s.adapter.platform === "netlify_git" && !(await q.query("SELECT 1 FROM client_credentials WHERE client_id = $1 AND kind = 'github' LIMIT 1", [sel.id])).rowCount) problems.push("The GitHub access token for this site isn't stored on the server yet.");
    const a = s.adapter; const row = (k: string, v: unknown) => (v ? `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>` : "");
    h.push(`<div class="panel pub"><h1>Publishing: ${esc(sel.name)}</h1>
      <p>A page goes from preview to live only after the owner has looked at the preview and pressed Publish. It then goes out inside the publish window. Nothing is public before that.</p>
      <h2>Connection to the site</h2>${problems.length ? `${msg("The site can't be published to yet. This has to be sorted out first:")}${items(problems)}` : `<p>${chip("Set up", "good")} Everything needed is filled in. To test it for real, run <span class="mono small">publish-check ${esc(sel.id)}</span> on the server.</p>`}
      <details><summary>Settings of the connection</summary><table>${row("Website", a.siteOrigin)}${row("Published through", a.platform === "netlify_git" ? "GitHub and Netlify" : "")}${row("Site files (GitHub)", a.repo)}${row("Live branch", a.productionBranch)}${row("Netlify project", a.netlifySiteName)}${row("Page new pages take their look from", a.templatePage)}${row("Redirects file", a.redirectsFile)}</table><p class="small muted">These are set on the server, not on this page, except the Netlify project name.</p></details>
      ${isOwner && a.platform === "netlify_git" ? `<details${a.netlifySiteName ? "" : " open"}><summary>${a.netlifySiteName ? "Change the Netlify project name" : "Enter the Netlify project name"}</summary>
        <form method="post" action="/publishing/${encodeURIComponent(sel.id)}/netlify-name"><p class="small muted">In Netlify, open the project and look at its address ending in .netlify.app. The name is the part before .netlify.app. The machine uses it only to find the preview of a proposed page.</p>
        <label for="nfname">Netlify project name</label><input type="text" id="nfname" name="name" maxlength="63" value="${esc(a.netlifySiteName ?? "")}" required><button class="secondary">Save the name</button></form></details>` : ""}</div>`);

    // the safety stop comes before the list only when it needs attention
    if (s.breaker !== "green") h.push(breakerPanel(sel.id, s, isOwner));

    const n = await named(req, sel.id, Array.from(new Set(pubs.map((p) => p.assetId))));
    h.push(`<div class="panel pub"><h2>Publishes (${pubs.length})</h2>${pubs.length ? pubs.map((p) => {
      const [label, cls] = statusOf(p); const pr = (p.draft as any)?.prUrl; const item = n.item.get(p.assetId);
      const waits = p.status === "authorized" ? words.waitingFor(p, s, caps) : p.status === "preparing" ? ["Waiting for the site's platform to finish the preview."] : p.status === "preview_ready" ? ["Waiting for the owner to look at the preview and press Publish."]
        : p.status === "published" ? ["Waiting for the check of the live page."] : p.status === "mismatch" ? ["Needs the owner: the live page differs from what was approved."] : p.status === "failed" && p.error ? [cut(p.error, 300)] : [];
      return `<div class="step"><strong>${esc(n.title.get(p.assetId) ?? p.targetUrl)}</strong> ${chip(label, cls)}
        <div class="small muted">${esc(KIND[p.kind])} · ${esc(when(p.publishedAt ?? p.authorizedAt ?? p.createdAt))}</div><div class="small">${LIVE.has(p.status) && p.kind !== "rollback" ? out(p.targetUrl, undefined, "go") : esc(p.targetUrl)}</div>
        ${waits.length ? items(waits) : ""}<div class="small"><a class="go" href="${esc(own(p))}">Open this publish</a>${item ? ` · <a class="go" href="${esc(item)}#publish">Open in the Inbox</a>` : ""}${p.previewUrl && OPEN.has(p.status) ? ` · ${out(p.previewUrl, "Preview", "go")}` : ""}${typeof pr === "string" ? ` · ${out(pr, "Pull request (the proposed change on GitHub)", "go")}` : ""}</div></div>`;
    }).join("") : `<p>Nothing yet. Approve a page in the <a href="/inbox">Inbox</a>, then press Make a preview there.</p>`}${pubs.length >= 200 ? `<p class="small muted">The latest 200 are shown.</p>` : ""}</div>`);

    // how fast
    const num = (name: string, label: string, v: number, max: number) => `<div><label for="${name}">${esc(label)}</label><input type="number" inputmode="numeric" id="${name}" name="${name}" min="0" max="${max}" value="${v}" required></div>`;
    const hours = (name: string, label: string, from: number, v: number) => `<div><label for="${name}">${esc(label)}</label><select id="${name}" name="${name}">${Array.from({ length: 24 }, (_, i) => i + from).map((x) => `<option value="${x}"${x === v ? " selected" : ""}>${hour(x)}</option>`).join("")}</select></div>`;
    h.push(`<div class="panel pub"><h2>Limits and publish window</h2>
      <ul class="plist"><li>Today: ${caps.day.used} of ${caps.day.max} published</li><li>This week: ${caps.week.used} of ${caps.week.max} published</li><li>All sites together today: ${isOwner ? `${caps.fleet.used} of ${caps.fleet.max}` : `at most ${caps.fleet.max}`}</li>
      <li>Publish window: ${esc(words.windowText(s))}. ${caps.windowOpen ? "It is open now." : `It is closed now${caps.nextOpenAt ? ` and opens ${esc(when(caps.nextOpenAt))}` : ""}.`}</li>${caps.canaryPending ? "<li>This site's first publish has to be live and checked before the next one.</li>" : ""}</ul>
      <p class="small muted">Slow, steady publishing is safer for the site in Google. Rollbacks don't count and can go out at any time.</p>
      ${isOwner ? `<h3>Change them</h3><form method="post" action="/publishing/${encodeURIComponent(sel.id)}/caps"><div class="row">${num("maxPerDay", "Pages a day", s.maxPerDay, 50)}${num("maxPerWeek", "Pages a week", s.maxPerWeek, 350)}${hours("windowStartHour", "Publish from", 0, s.windowStartHour)}${hours("windowEndHour", "Until", 1, s.windowEndHour)}</div>
        <p class="small muted">The normal limits are 2 a day and 8 a week. From 14 days after the first publish you can go to 4 a day.</p>
        <label class="tick"><input type="checkbox" name="override" value="yes"> Go above the normal limits. I know this is riskier.</label><button>Save the limits</button></form>
        <div class="step"><h3 style="margin-top:0">All sites together</h3><form method="post" action="/publishing/fleet-cap">${hidden("client", sel.id)}<div class="row">${num("max", "Pages a day across all sites", caps.fleet.max, 20)}</div><p class="small muted">This can be raised, up to 20, once 6 sites have a page that is live and checked.</p><button class="secondary">Save this limit</button></form></div>` : `<p class="small muted">Only the owner can change these.</p>`}</div>`);
    if (s.breaker === "green") h.push(breakerPanel(sel.id, s, isOwner));
    return html(reply, req, "Publishing", h.join(""));
  });

  function breakerPanel(clientId: string, s: PublishSettings, isOwner: boolean): string {
    const x = s.breakerDetail ?? {}; const urls: string[] = Array.isArray(x.urls) ? x.urls.map(String) : [];
    const rule = `<p class="small muted">The safety stop (circuit breaker) looks at the site's last 20 published pages that are at least 21 days old. If a third or more of them aren't in Google, publishing stops by itself until the owner has looked.</p>`;
    if (s.breaker === "green") return `<div class="panel pub"><h2>Safety stop</h2><p>${chip("Not triggered", "good")} Publishing is not paused.${x.resumedAt ? ` It was resumed ${esc(when(x.resumedAt))}.` : ""}</p>${rule}</div>`;
    return `<div class="panel pub" id="stop"><h2>Safety stop</h2>${msg(`Publishing is paused on this site${s.breakerAt ? ` since ${when(s.breakerAt)}` : ""}. ${Number.isInteger(x.notIndexed) && Number.isInteger(x.checked) ? `${x.notIndexed} of the last ${plural(x.checked, "page")} checked aren't in Google.` : "Too many recent pages aren't in Google."}`)}
      ${urls.length ? `<h3>Pages that aren't in Google</h3><ul class="plist">${urls.map((u) => `<li>${out(u, undefined, "go")}</li>`).join("")}</ul>` : ""}${rule}
      ${isOwner ? `<p>Look at these pages first: are they useful, and different enough from each other? Improve or remove weak ones. Resume publishing when you are satisfied.</p><form method="post" action="/publishing/${encodeURIComponent(clientId)}/resume"><button>Resume publishing</button></form>` : `<p class="small muted">Only the owner can resume publishing.</p>`}</div>`;
  }

  /* -------------------------------------------------------------- one publish */

  app.get<{ Params: { client: string; id: string }; Querystring: Record<string, string | undefined> }>("/publishing/:client/p/:id", async (req, reply) => {
    const c = await visible(req, req.params.client); const seen = c && await publicationOf(req, c.id, req.params.id);
    if (!c || !seen) return reply.code(404).send("Not found");
    const stale = await refreshQuietly(req, d, seen.status === "preparing" || seen.status === "preview_ready" ? [seen] : []);
    const p = (await getPublication(req.db, c.id, seen.id)) ?? seen;
    const v = await assetView(req, d, c.id, p.assetId); const item = (await named(req, c.id, [p.assetId])).item.get(p.assetId);
    return html(reply, req, "Publishing", `<p class="small"><a class="go" href="${esc(home(c.id))}">Back to publishing for ${esc(c.name)}</a></p>
      <div class="panel pub" id="publish"><h1>${esc(v.exists ? v.title : p.targetUrl)}</h1>${notices(req.query)}${req.query.done === "verified" ? msg(DONE.verified, "ok") : ""}${msg(stale)}${words.publication(req, p, v, "own")}
      ${item ? `<p class="small"><a class="go" href="${esc(item)}#publish">Open the page's text in the Inbox</a></p>` : ""}</div>`);
  });

  /** The 2FA page only returns to a few places, /account/... among them. */
  app.get<{ Querystring: Record<string, string | undefined> }>("/account/publishing", async (req, reply) => {
    const { client = "", p = "", done } = req.query; const tail = done === "verified" ? "done=verified" : "";
    if (!CLIENT_RE.test(client)) return reply.redirect("/publishing");
    return reply.redirect(/^\d{1,15}$/.test(p) ? `${own({ clientId: client, id: Number(p) })}${tail && "?" + tail}` : `${home(client)}${tail && "&" + tail}`);
  });

  /* -------------------------------------------------------------- actions */

  interface Act { c: { id: string; name: string } | null; p: Publication | null; body: Form }
  /** Where an action ends: the page and one of DONE. */
  type Ended = { done: string; to?: string };

  /**
   * Every action: visibility (404), role (403), nothing in the form that only a session may say
   * (400), 2FA (to the code page and back), then the service. The service writes the audit entry
   * for what it does and refuses; what is refused before it is asked is written here.
   */
  async function act(req: FastifyRequest<any>, reply: FastifyReply, o: { what: string; need: "owner" | "editor"; fresh?: boolean }, fn: (x: Act) => Promise<Ended>): Promise<unknown> {
    const params = (req.params ?? {}) as { client?: string; id?: string }; const body = (req.body && typeof req.body === "object" ? req.body : {}) as Form;
    const c = await visible(req, params.client ?? body.client);
    if (!c && params.client !== undefined) return reply.code(404).send("Not found");
    const p = params.id === undefined ? null : await publicationOf(req, c!.id, params.id);
    if (params.id !== undefined && !p) return reply.code(404).send("Not found");
    const refuse = (code: string, why: string) => audit(d.sys, { ...d.who(req), action: "publish.refused", clientId: c?.id ?? null, target: p ? `publications/${p.id}` : null, reason: `${code}: ${why}`, inputs: { what: o.what, role: role(req) } });

    if (role(req) !== "owner" && (o.need === "owner" || role(req) !== "editor")) {
      const why = role(req) === "viewer" ? "Your account can only view" : "Only the owner can do this";
      await refuse(o.need === "owner" ? "not_owner" : "not_allowed", why); return reply.code(403).send(why);
    }
    const extra = FORBIDDEN.filter((k) => Object.hasOwn(body, k));
    if (extra.length) { const why = "This form wasn't made by this site, so nothing was done. Reload the page and use its own buttons."; await refuse("bad_input", `unexpected fields: ${extra.join(", ")}`); return reply.code(400).send(why); }

    const inbox = /^\/inbox\/\d{1,15}$/.test(text(body.back)) ? text(body.back) : null;
    const base = inbox ?? (p ? own(p) : c ? home(c.id) : "/publishing");
    const go = (to: string, k: string, v: string) => reply.redirect(`${to}${to.includes("?") ? "&" : "?"}${k}=${encodeURIComponent(v)}${/^\/(inbox|publishing\/)/.test(to) ? "#publish" : ""}`);
    const verify = () => reply.redirect("/account/verify?next=" + encodeURIComponent(inbox ?? (c ? `/account/publishing?client=${encodeURIComponent(c.id)}${p ? `&p=${p.id}` : ""}` : "/account/publishing")));
    if (o.fresh && !twofaFresh(req.auth.session)) { await refuse("stale_2fa", "no two-step code in the last 12 hours"); return verify(); }
    try {
      const r = await fn({ c, p, body });
      return go(inbox ?? r.to ?? base, "pdone", r.done);
    } catch (e: any) {
      let lines: string[];
      if (e instanceof Unseen) { await refuse(e.code, e.message); lines = [e.message]; }
      else if (e instanceof PublishRefused) {
        if (e.code === "stale_2fa") return verify();
        if (e.code === "not_found" && p) return reply.code(404).send("Not found");
        lines = refusedInWords(e);
      } else if (e instanceof Error && Object.hasOwn(e, "status")) { // from the connector (settings.ts reach() marks these and takes the token out)
        req.log.warn({ msg: "publishing: the platform failed", what: o.what, error: e.message });
        lines = [`The site's platform didn't answer as expected: ${cut(e.message, 300)}`, NEXT.connector];
      } else throw e;
      return go(base, "perr", cut(lines.join("\n"), 1800));
    }
  }
  /** The form shows one version of the text; if it isn't that one any more, nothing happens. */
  const sameText = (body: Form, sha: string | null) => { if (!sha || text(body.sha) !== sha) throw new Unseen("hash_changed", "The text changed since you opened this page, so nothing was done. Read the current version, then decide again."); };

  app.post<{ Params: { client: string } }>("/publishing/:client/preview", (req, reply) => act(req, reply, { what: "preview", need: "editor" }, async ({ c, body }) => {
    const assetId = text(body.assetId);
    const asset = (await req.db.query("SELECT data FROM assets WHERE id = $1 AND client_id = $2", [assetId, c!.id])).rows[0]?.data;
    if (!asset) throw new PublishRefused("not_found", "That page isn't in the machine any more.");
    let sha: string | null = null; try { sha = assetContentSha(asset); } catch { /* no text */ }
    sameText(body, sha);
    const p = await preparePreview(d.publish, req.db, { clientId: c!.id, assetId, userId: req.auth.user!.id });
    return { done: "preview", to: own(p) };
  }));

  app.post<{ Params: { client: string; id: string } }>("/publishing/:client/p/:id/refresh", (req, reply) => act(req, reply, { what: "refresh", need: "editor" }, async ({ p }) => {
    await refreshPublication(d.publish, req.db, { clientId: p!.clientId, publicationId: p!.id });
    return { done: "refreshed" };
  }));

  app.post<{ Params: { client: string; id: string } }>("/publishing/:client/p/:id/authorize", (req, reply) => act(req, reply, { what: "authorize", need: "owner", fresh: true }, async ({ p, body }) => {
    sameText(body, p!.contentSha256);
    if (body.looked !== "yes") throw new Unseen("not_looked", `Not published. Open the preview, then tick "${TICK}" and press Publish.`);
    await authorizePublish(d.publish, req.db, { clientId: p!.clientId, publicationId: p!.id, session: session(req) });
    return { done: "authorized" };
  }));

  // No fresh code needed: stopping something must be quick, and it only ever prevents a publish.
  app.post<{ Params: { client: string; id: string } }>("/publishing/:client/p/:id/cancel", (req, reply) => act(req, reply, { what: "cancel", need: "owner" }, async ({ p }) => {
    await cancelPublication(d.publish, req.db, { clientId: p!.clientId, publicationId: p!.id, userId: req.auth.user!.id });
    return { done: "cancelled" };
  }));

  // This only makes the preview of the rollback; putting it on the site is another Publish, with the code.
  app.post<{ Params: { client: string; id: string } }>("/publishing/:client/p/:id/rollback", (req, reply) => act(req, reply, { what: "rollback", need: "owner" }, async ({ p }) => {
    const r = await requestRollback(d.publish, req.db, { clientId: p!.clientId, publicationId: p!.id, userId: req.auth.user!.id });
    return { done: "rollback", to: own(r) };
  }));

  app.post<{ Params: { client: string } }>("/publishing/:client/caps", (req, reply) => act(req, reply, { what: "caps", need: "owner", fresh: true }, async ({ c, body }) => {
    await setCaps(d.publish, req.db, {
      clientId: c!.id, session: session(req), maxPerDay: whole(body.maxPerDay), maxPerWeek: whole(body.maxPerWeek), windowStartHour: whole(body.windowStartHour), windowEndHour: whole(body.windowEndHour), override: body.override === "yes",
    });
    return { done: "caps" };
  }));

  app.post<{ Params: { client: string } }>("/publishing/:client/netlify-name", (req, reply) => act(req, reply, { what: "netlify project name", need: "owner", fresh: true }, async ({ c, body }) => {
    await setNetlifySiteName(d.publish, req.db, { clientId: c!.id, session: session(req), name: String(body.name ?? "") });
    return { done: "netlifyname" };
  }));

  app.post<{ Params: { client: string } }>("/publishing/:client/resume", (req, reply) => act(req, reply, { what: "resume breaker", need: "owner", fresh: true }, async ({ c }) => {
    await resumeBreaker(d.publish, req.db, { clientId: c!.id, session: session(req) });
    return { done: "resumed" };
  }));

  app.post("/publishing/fleet-cap", (req, reply) => act(req, reply, { what: "fleet cap", need: "owner", fresh: true }, async ({ body }) => {
    await setFleetCap(d.publish, { session: session(req), max: whole(body.max) });
    return { done: "fleet" };
  }));
}

/** Refused here, before the service was asked. */
class Unseen extends Error { constructor(public code: string, message: string) { super(message); } }
