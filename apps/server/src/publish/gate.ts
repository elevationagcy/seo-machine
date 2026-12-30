/**
 * The publish gate: the one place that decides whether an approved page may go live now
 * (docs/PHASE-4-SPEC.md, "The gate"). It decides and changes nothing, with one exception: it
 * evaluates the circuit breaker, which may trip.
 *
 * service.ts calls it inside the transaction that marks the authorization used, with the
 * settings, asset, publication and authorization rows locked. Everything is read again here;
 * nothing the owner was shown earlier is taken on trust.
 */
import { assetContentSha, verifyApproval } from "../inbox/approvals.js";
import { keptReview, normKeyword, placeholdersIn, ymylFindings } from "../inbox/sync.js";
import { clientStatus } from "../clients.js";
import { getDomain } from "../data/domains.js";
import { approvedList } from "../strategy/lists.js";
import { signatureOk, type Authorization } from "./authorize.js";
import { evaluateBreaker } from "./breaker.js";
import { waitingReasons } from "./limits.js";
import {
  adapterProblems, connectorState, contentHash, filesSha, getPublishSettings, isActiveOwner, machineOf, onClientDomain, PublishRefused, reach, rendererOf, type Machine, type PublishDeps, type Reach,
} from "./settings.js";
import type { GateRefusal, GateResult, LiveState, Publication, Q, RenderedPage, SiteAdapterConfig } from "./types.js";

/** Refusals that only mean "not yet": the publication stays authorized until the authorization runs out. */
export const WAITING_CODES: ReadonlySet<string> = new Set(["outside_window", "cap_day", "cap_week", "fleet_cap", "canary_pending", "baseline"]);
export const onlyWaiting = (r: GateRefusal[]) => r.length > 0 && r.every((x) => WAITING_CODES.has(x.code));

/* ------------------------------------------------------------------ the approved content */

const APPROVAL_TEXT: Record<string, string> = {
  none: "The text isn't approved in the Inbox.", hash_changed: "The text changed after it was approved.", expired: "The approval of the text ran out (72 hours). Approve it again.",
  revoked: "The approval of the text was withdrawn.", bad_signature: "The approval of the text can't be verified.",
};

/** Everything about the asset itself that stops it from being published. `sha` is the hash of its content now. */
export async function contentRefusals(q: Q, d: PublishDeps, a: { clientId: string; assetId: string; asset: any; sha: string }, now: Date): Promise<GateRefusal[]> {
  const out: GateRefusal[] = []; const no = (code: string, message: string) => out.push({ code, message });
  const v = await verifyApproval(q, d.mk, { clientId: a.clientId, itemType: "asset", itemId: a.assetId, contentSha256: a.sha });
  // verifyApproval uses the system clock; this service's clock has to agree
  const reason = !v.ok ? v.reason : Date.parse(v.approval.expiresAt) > now.getTime() ? null : "expired";
  if (reason) no("approval", APPROVAL_TEXT[reason]);
  if (!(await q.query("SELECT 1 FROM fact_checks WHERE client_id = $1 AND asset_id = $2 AND content_sha256 = $3", [a.clientId, a.assetId, a.sha])).rowCount) no("fact_check", "Nobody has checked the facts of this exact text yet.");
  const left = placeholdersIn(a.asset.final);
  if (left.length) no("placeholders", `Facts are still missing in the text: ${left.slice(0, 3).join(", ")}${left.length > 3 ? ` and ${left.length - 3} more` : ""}.`);
  const review = keptReview(a.asset);
  const ymylSite = (await q.query("SELECT ymyl FROM domains WHERE client_id = $1", [a.clientId])).rows[0]?.ymyl === true;
  if (ymylFindings(review).length) no("ymyl", "The reviewer's health, money or safety (YMYL) findings are still open.");
  else if (ymylSite && review?.ymyl !== true) no("ymyl", "This is a YMYL site and the page wasn't reviewed with the YMYL rules.");
  const kw = normKeyword(a.asset.keyword);
  const list = await approvedList(q, a.clientId);
  if (!kw || !list?.keywords.some((k) => normKeyword(k.keyword) === kw && k.action !== "skip")) no("not_on_list", `The keyword "${kw}" isn't on the approved keyword list.`);
  if (await fromMockJob(q, a.clientId, a.assetId)) no("mock_job", "This is test text from a mock job.");
  return out;
}

/** The same rule as the Inbox: the newest job that made the asset, or what the Inbox remembers once job rows are cleared. */
async function fromMockJob(q: Q, clientId: string, assetId: string): Promise<boolean> {
  const j = await q.query("SELECT mock FROM jobs WHERE client_id = $1 AND asset_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1", [clientId, assetId]);
  if (j.rowCount) return j.rows[0].mock === true;
  return (await q.query("SELECT data->'mock' = 'true'::jsonb AS mock FROM inbox_items WHERE client_id = $1 AND kind = 'asset' AND ref_id = $2", [clientId, assetId])).rows[0]?.mock === true;
}

/* ------------------------------------------------------------------ rendering from the site as it is now */

export interface Rendered { page: RenderedPage; files: Array<{ path: string; content: string | null }>; site: Record<string, LiveState>; blockers: string[] }

/** Plan, read what the plan needs from the production branch, render. Used for the preview and again at the gate. */
export async function renderNow(d: PublishDeps, r: Reach, a: { assetId: string; asset: any; kind: "new" | "improve"; currentUrl?: string }): Promise<Rendered> {
  const R = await rendererOf(d); const adapter = r.ctx.adapter as SiteAdapterConfig;
  const plan = R.planRender(a.asset.final, adapter, { kind: a.kind, currentUrl: a.currentUrl });
  if (plan.blockers.length) throw new PublishRefused("blockers", plan.blockers.join(" "), plan.blockers);
  const site = await r.connector.readSite(r.ctx, plan.needs);
  const page = R.renderPage({ assetId: a.assetId, final: a.asset.final, adapter, kind: a.kind, currentUrl: a.currentUrl, files: site });
  return { page, files: [{ path: page.targetPath, content: page.html }, ...page.extraFiles], site, blockers: page.blockers };
}
export const sourcesOf = (site: Record<string, LiveState>): Record<string, string | null> => Object.fromEntries(Object.entries(site).map(([p, s]) => [p, contentHash(s)]));

/* ------------------------------------------------------------------ the gate */

/** `tx` must see every client (the fleet cap counts all of them) and hold the row locks. */
export async function checkPublishGate(tx: Q, d: PublishDeps, p: Publication, auth: Authorization | null, now: Date): Promise<GateResult> {
  const bad: GateRefusal[] = []; const no = (code: string, message: string) => { bad.push({ code, message }); };
  const rollback = p.kind === "rollback";
  const refused = (): GateResult => ({ ok: false, refusals: bad });

  // 1. the client, its site connection, and whose page this is
  if (clientStatus(d.cfg, p.clientId) !== "active") no("dormant", "This client is dormant. Nothing is published for it.");
  const settings = await getPublishSettings(tx, d.cfg, p.clientId);
  const domain = (await getDomain(tx as any, d.cfg, p.clientId))?.domain ?? null;
  const problems = adapterProblems(settings, domain);
  if (problems.length) no("adapter", problems.join(" "));
  if (!onClientDomain(p.targetUrl, domain)) no("adapter", `The address ${p.targetUrl} isn't on this client's own domain (${domain ?? "unknown"}).`);
  const row = (await tx.query("SELECT client_id, data FROM assets WHERE id = $1", [p.assetId])).rows[0];
  if (row && row.client_id !== p.clientId) no("wrong_client", "The page's text belongs to another client.");

  // 2. the owner's authorization, for exactly this
  if (!auth || p.status !== "authorized") no("no_authorization", "The owner hasn't pressed Publish for this.");
  if (auth) {
    if (auth.usedAt) no("authorization_used", "This authorization was already used.");
    else if (auth.revokedAt) no("authorization_revoked", `The authorization was withdrawn${auth.revokedReason ? `: ${auth.revokedReason}` : ""}.`);
    else {
      const same = auth.clientId === p.clientId && auth.publicationId === p.id && auth.assetId === p.assetId && auth.action === (rollback ? "rollback" : "publish")
        && auth.contentSha256 === p.contentSha256 && auth.renderedSha256 === p.renderedSha256 && auth.targetUrl === p.targetUrl;
      if (!signatureOk(d.mk, auth)) no("bad_signature", "The authorization can't be verified.");
      else if (!same) no("bad_signature", "The authorization is for something else than what would be published.");
      if (!(Date.parse(auth.expiresAt) > now.getTime())) no("authorization_expired", "The authorization ran out (72 hours). Look at the preview and press Publish again.");
      if (!(await isActiveOwner(tx, auth.ownerId))) no("not_owner", "The person who authorized this is no longer an active owner.");
    }
  }

  // 3. the content. A rollback puts an earlier version back, whatever has happened to the asset's text since.
  if (!rollback) {
    let sha: string | null = null; try { sha = assetContentSha(row?.data); } catch { /* deleted or unreadable */ }
    if (!sha) no("hash_changed", "The page's text no longer exists.");
    else {
      if (sha !== p.contentSha256) no("hash_changed", "The text was edited after the preview was made.");
      bad.push(...await contentRefusals(tx, d, { clientId: p.clientId, assetId: p.assetId, asset: row.data, sha }, now));
    }
    // 7. the circuit breaker
    if ((await evaluateBreaker(tx, p.clientId, now)).breaker !== "green") no("breaker", "Publishing is paused on this site: too many of its recent pages are not in Google's index. The owner can resume it on the Publishing page.");
  }
  if (bad.length) return refused();

  // 6 and 8. reasons to wait. They come before the questions to the platform, so a waiting publish costs no calls.
  if (!rollback && !settings.firstPublishAt && !(await tx.query("SELECT 1 FROM baselines WHERE client_id = $1 AND kind = 'final' AND status = 'complete' LIMIT 1", [p.clientId])).rowCount) {
    no("baseline", "Before this site's first publish, a final baseline is recorded (search results, rankings and speed as they are now). It goes out when that is complete.");
  }
  bad.push(...await waitingReasons(tx, d.cfg, settings, p, now));
  if (bad.length) return refused();

  // 4 and 5. the draft and the live site, asked now
  const r = await reach(d, tx, p.clientId, settings.adapter);
  const m = await machineOf(tx, p);
  const draft = await r.connector.getDraft(r.ctx, connectorState(p));
  if (!draft.open) no("draft_changed", "The preview was closed on the platform.");
  else if (draft.ref !== auth!.draftRef) no("draft_changed", "The preview was changed after the owner looked at it.");
  const planned = m.files.map((f) => f.path).sort(); const actual = [...new Set(draft.changedPaths)].sort();
  if (!planned.length || JSON.stringify(planned) !== JSON.stringify(actual)) {
    const extra = actual.filter((x) => !planned.includes(x)); const gone = planned.filter((x) => !actual.includes(x));
    no("unexpected_files", `The preview doesn't change exactly the files it should.${extra.length ? ` Not expected: ${extra.join(", ")}.` : ""}${gone.length ? ` Missing: ${gone.join(", ")}.` : ""}`);
  }
  const live = await r.connector.readSite(r.ctx, planned);
  for (const f of m.files) {
    if (contentHash(live[f.path]) === f.beforeSha256) continue;
    no("live_changed", f.beforeSha256 === null ? `There is now a file at ${f.path} on the site that wasn't there when the preview was made.` : `${f.path} changed on the site after the preview was made. Make a new preview.`);
  }
  if (p.kind === "improve" && !m.files.some((f) => f.beforeSha256 !== null && f.beforeSha256 === p.liveBeforeSha256)) no("live_changed", "The page that was live when the preview was made isn't known.");
  if (rollback) await checkRollbackBytes(tx, p, m, no);
  else await checkRenderedBytes(d, r, p, m, row.data, no);
  return bad.length ? refused() : { ok: true };
}

type No = (code: string, message: string) => void;

/** The files to restore must still be the ones stored when the original was published, and the ones the owner signed for. */
async function checkRollbackBytes(tx: Q, p: Publication, m: Machine, no: No): Promise<void> {
  const kept = (await tx.query("SELECT path, before FROM revisions WHERE client_id = $1 AND publication_id = $2 ORDER BY id", [p.clientId, p.rollbackOf])).rows.map((x) => ({ path: x.path as string, content: x.before as string | null }));
  if (!kept.length || filesSha(kept) !== p.renderedSha256 || filesSha(m.files.map((f) => ({ path: f.path, content: f.after }))) !== p.renderedSha256) no("rendered_changed", "What would be put back isn't what was authorized.");
}

/**
 * Rendering again must give the authorized bytes. If it doesn't, that is fine in one case: a site
 * file the renderer copies from was edited since, and the draft is still the one the owner looked
 * at. The draft's ref was compared above, and a ref names exact content (for git, a commit hash),
 * so an unchanged ref is proof of unchanged bytes. If a page appeared or disappeared since, the
 * approved page may now hold a dead link, and that is not fine.
 */
async function checkRenderedBytes(d: PublishDeps, r: Reach, p: Publication, m: Machine, asset: any, no: No): Promise<void> {
  let now: Rendered;
  try { now = await renderNow(d, r, { assetId: p.assetId, asset, kind: p.kind as "new" | "improve", currentUrl: m.currentUrl ?? undefined }); }
  catch (e) { if (e instanceof PublishRefused) { no("rendered_changed", `The page can't be made from its text any more: ${e.message}`); return; } throw e; }
  const stored = filesSha(m.files.map((f) => ({ path: f.path, content: f.after })));
  if (!now.blockers.length && now.page.renderedSha256 === p.renderedSha256 && now.page.targetUrl === p.targetUrl && filesSha(now.files) === stored) return;
  const src = sourcesOf(now.site); const paths = Array.from(new Set([...Object.keys(src), ...Object.keys(m.sources)]));
  const flipped = paths.filter((x) => (src[x] ?? null) === null !== ((m.sources[x] ?? null) === null));
  const edited = paths.some((x) => (src[x] ?? null) !== (m.sources[x] ?? null));
  if (now.page.targetUrl !== p.targetUrl || flipped.length || !edited) {
    no("rendered_changed", flipped.length ? `Pages this one depends on were added to or removed from the site since the preview (${flipped.slice(0, 5).join(", ")}). Make a new preview.` : "Making the page again doesn't give what the owner looked at. Make a new preview.");
  }
}
