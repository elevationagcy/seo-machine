/**
 * The publish service (docs/PHASE-4-SPEC.md, Part S): takes an approved asset from preview to
 * live, checks that what is live is what was approved, and puts the old version back on request.
 * The same for every platform; the platform's part is behind Connector (types.ts).
 *
 * Status of a publication, and what moves it:
 *   preparing      preparePreview, requestRollback
 *   preview_ready  the connector reports a preview address (preparePreview, refreshPublication, runDuePublishes);
 *                  also after a publish that turned out not to have happened (runDuePublishes)
 *   authorized     authorizePublish (owner)
 *   publishing     runDuePublishes, in the transaction in which the gate passed and the authorization was used
 *   published      runDuePublishes, once the platform says it is live
 *   verified | mismatch   verifyDue
 *   rolled_back    verifyDue, when the rollback of this publication is live and verified
 *   failed         the gate refused, or the draft was changed or closed outside the machine
 *   cancelled      cancelPublication (owner), or preparePreview when the text changed since
 *
 * The owner's rule: "Don't push to main until I approve the preview link, because pushes to main
 * can go live automatically." The connector's publish() and applyLiveEdit() are called in one
 * place only, goLive(), which only publishOne() calls, right after its transaction committed
 * with a passed gate and a used authorization.
 */
import type pg from "pg";
import { withTx } from "../db/client.js";
import { clientStatus } from "../clients.js";
import { baselinePrerequisites, startBaseline } from "../data/baseline.js";
import { getDomain } from "../data/domains.js";
import { dataClients, dataDeps } from "../data/factory.js";
import { SafeFetcher } from "../data/fetcher.js";
import { trackPublishedUrl } from "../data/sync.js";
import { assetContentSha } from "../inbox/approvals.js";
import { audit, sha256 } from "../repo/audit.js";
import { latestAuthorization, recordAuthorization, revokeAuthorizations, useAuthorization } from "./authorize.js";
import { alertBreaker } from "./breaker.js";
import { checkPublishGate, contentRefusals, onlyWaiting, renderNow, sourcesOf } from "./gate.js";
import { canaryInFlight, needsCanary } from "./limits.js";
import {
  adapterProblems, auditRefusals, connectorState, contentHash, filesSha, getPublication, getPublishSettings, isActiveOwner, iso, logOf, machineOf, nowOf, onClientDomain, PUB_COLS, PublishRefused,
  reach, rendererOf, requireOwnerSession, toPublication, type FetchedPage, type FilePlan, type Machine, type OwnerSession, type PublishDeps, type Reach,
} from "./settings.js";
import type { DraftRef, GateRefusal, LiveMismatch, Publication, Q, SiteAdapterConfig } from "./types.js";

// What the pages import, all from this one file.
export { adapterProblems, getPublication, getPublishSettings, listPublications, PublishRefused } from "./settings.js";
export type { FetchedPage, OwnerSession, PublishDeps, PublishSettings, RenderFns } from "./settings.js";
export { capsStatus, fleetCap, setCaps, setFleetCap, setNetlifySiteName } from "./limits.js";
export type { CapsStatus } from "./limits.js";
export { evaluateBreaker, resumeBreaker } from "./breaker.js";
export { checkPublishGate, WAITING_CODES } from "./gate.js";

/** How long a new page may take to appear before it counts as a mismatch. */
export const VERIFY_WINDOW_MS = 15 * 60_000;
/** A preview that never got a draft (the server stopped half-way) is given up after this long. */
const STUCK_PREPARE_MS = 10 * 60_000;
const BASELINE_RETRY_MS = 6 * 3600_000;

const target = (id: number | string) => `publications/${id}`;
const errText = (e: unknown) => String((e as any)?.message ?? e).slice(0, 500);
const says = (r: GateRefusal[]) => r.map((x) => x.message).join(" ");
const lock = (c: Q, key: string) => c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);

/* ------------------------------------------------------------------ preview */

/** The publication that made this asset live, if it is (still) live. */
async function livePublication(q: Q, clientId: string, assetId: string, except = 0): Promise<Publication | null> {
  const r = await q.query(`SELECT ${PUB_COLS} FROM publications WHERE client_id = $1 AND asset_id = $2 AND id <> $3 AND kind <> 'rollback' AND status IN ('published', 'verified', 'mismatch')
      AND NOT EXISTS (SELECT 1 FROM publications r WHERE r.client_id = publications.client_id AND r.rollback_of = publications.id AND r.kind = 'rollback' AND r.status IN ('published', 'verified', 'mismatch')) /* its rollback has gone out, even if the check of the rollback found a difference: the page is no longer this version */
      ORDER BY published_at DESC, id DESC LIMIT 1`, [clientId, assetId, except]);
  return r.rowCount ? toPublication(r.rows[0]) : null;
}
/** Not finished yet, including one that is live but not checked. At most one per asset. */
async function openPublication(q: Q, clientId: string, assetId: string, except = 0): Promise<Publication | null> {
  const r = await q.query(`SELECT ${PUB_COLS} FROM publications WHERE client_id = $1 AND asset_id = $2 AND id <> $3 AND status IN ('preparing', 'preview_ready', 'authorized', 'publishing', 'published') ORDER BY id DESC LIMIT 1`, [clientId, assetId, except]);
  return r.rowCount ? toPublication(r.rows[0]) : null;
}

const mainOf = (html: string) => (/<main\b[^>]*>([\s\S]*)<\/main\s*>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
/** Improve publishes count toward the caps when they change the body. If there is no <main> to compare, it counts. */
const bodyChanged = (before: string | null, after: string | null) => { const a = mainOf(before ?? ""), b = mainOf(after ?? ""); return !a || !b || a !== b; };

async function requireReady(d: PublishDeps, q: pg.Pool, clientId: string): Promise<{ domain: string; r: Reach }> {
  const settings = await getPublishSettings(q, d.cfg, clientId); // first: another client's id is refused here
  if (clientStatus(d.cfg, clientId) !== "active") throw new PublishRefused("dormant", "This client is dormant. Set it to active before publishing.");
  const domain = (await getDomain(q, d.cfg, clientId))?.domain ?? "";
  const problems = adapterProblems(settings, domain);
  if (problems.length) throw new PublishRefused("adapter", problems.join(" "), problems);
  return { domain, r: await reach(d, q, clientId, settings.adapter) };
}

export async function preparePreview(d: PublishDeps, q: pg.Pool, a: { clientId: string; assetId: string; userId: string }): Promise<Publication> {
  return auditRefusals(d, { what: "preview", clientId: a.clientId, target: `assets/${a.assetId}`, userId: a.userId }, async () => {
    if (!(await d.sys.query("SELECT 1 FROM users WHERE id = $1 AND role IN ('owner', 'editor') AND NOT disabled", [a.userId])).rowCount) throw new PublishRefused("not_allowed", "Only the owner or an editor can make a preview.");
    const { domain, r } = await requireReady(d, q, a.clientId);
    const now = nowOf(d);
    const asset = (await q.query("SELECT data FROM assets WHERE id = $1 AND client_id = $2", [a.assetId, a.clientId])).rows[0]?.data;
    let sha: string; try { sha = assetContentSha(asset); } catch { throw new PublishRefused("not_found", "There is no finished text for this page."); }

    const open = await openPublication(q, a.clientId, a.assetId);
    if (open && (open.kind === "rollback" || open.status === "publishing" || open.status === "published")) {
      if (open.kind !== "rollback" && open.contentSha256 === sha) return open;
      throw new PublishRefused("busy", open.kind === "rollback" ? "A rollback of this page is in progress. Finish or cancel it first." : "The earlier version of this page is going live right now. Try again once it is checked.");
    }
    if (open && open.contentSha256 === sha) return open;
    // Any edit ends the old preview and its authorization, whether or not the new text can go further.
    if (open) await endOpen(d, q, r, open, "cancelled", "The text changed after this preview was made.", { actorType: "user", actorId: a.userId });

    const no = await contentRefusals(q, d, { clientId: a.clientId, assetId: a.assetId, asset, sha }, now);
    if (no.length) throw new PublishRefused(no[0].code, says(no), no.map((x) => x.message));

    // A page this machine already put live is improved in place, not published a second time.
    const live = await livePublication(q, a.clientId, a.assetId);
    const kind = live || asset.kind === "improve" ? "improve" as const : "new" as const;
    const currentUrl = kind === "new" ? undefined : live?.targetUrl ?? String(asset.original?.url ?? "");
    if (kind === "improve" && !onClientDomain(currentUrl!.replace(/^http:/, "https:"), domain)) throw new PublishRefused("adapter", `The page to improve (${currentUrl || "no address stored"}) isn't on this client's own domain (${domain}).`);
    const x = await renderNow(d, r, { assetId: a.assetId, asset, kind, currentUrl });
    if (x.blockers.length) throw new PublishRefused("blockers", x.blockers.join(" "), x.blockers);
    if (!onClientDomain(x.page.targetUrl, domain)) throw new PublishRefused("adapter", `The address ${x.page.targetUrl} isn't on this client's own domain (${domain}).`);

    const files = await planFiles(r, x.files, x.site);
    if (files.every((f) => f.beforeSha256 === f.afterSha256)) throw new PublishRefused("already_live", "This exact page is already on the site.");
    const page = files.find((f) => f.path === x.page.targetPath)!;
    // the page being improved: at its own path, or (when it moves) the file that is removed
    const old = kind === "new" ? null : page.before != null ? page : files.find((f) => f.after === null && f.before !== null) ?? null;
    if (kind === "new" && page.beforeSha256 !== null) throw new PublishRefused("blockers", "This address is already used by a page on the site.");
    if (kind === "improve" && !old) throw new PublishRefused("no_live_page", `The page to improve (${currentUrl}) isn't in the site's files.`);

    const machine: Machine = { ref: null, files, sources: sourcesOf(x.site), expected: x.page.expected, currentUrl: currentUrl ?? null };
    const title = `${kind === "new" ? "Add" : "Update"} page: ${String(asset.final.h1 || asset.final.titleTag || asset.keyword || a.assetId).slice(0, 120)}`;
    return openDraft(d, q, r, {
      clientId: a.clientId, assetId: a.assetId, kind, counts: kind === "new" || bodyChanged(old!.before, page.after), targetUrl: x.page.targetUrl, targetPath: x.page.targetPath, contentSha256: sha, renderedSha256: x.page.renderedSha256,
      liveBefore: old?.beforeSha256 ?? null, rollbackOf: null, userId: a.userId, machine, notes: x.page.notes, title, hint: x.page.targetPath.replace(/\.html$/, ""),
    });
  });
}

/** Before and after of every file, reading any changed file the renderer wasn't given. */
async function planFiles(r: Reach, files: Array<{ path: string; content: string | null }>, site: Record<string, any>): Promise<FilePlan[]> {
  const more = files.map((f) => f.path).filter((p) => !(p in site));
  const all = more.length ? { ...site, ...await r.connector.readSite(r.ctx, more) } : site;
  return files.map((f) => ({ path: f.path, before: all[f.path]?.exists ? all[f.path].content : null, after: f.content, beforeSha256: contentHash(all[f.path]), afterSha256: f.content == null ? null : sha256(f.content) }));
}

interface NewDraft {
  clientId: string; assetId: string; kind: Publication["kind"]; counts: boolean; targetUrl: string; targetPath: string; contentSha256: string; renderedSha256: string;
  liveBefore: string | null; rollbackOf: number | null; userId: string; machine: Machine; notes: string[]; title: string; hint: string;
}
/** Stores the publication first, then makes the draft, so a crash in between leaves a row that says so. */
async function openDraft(d: PublishDeps, q: pg.Pool, r: Reach, a: NewDraft): Promise<Publication> {
  const renderer = { notes: a.notes, blockers: [], files: a.machine.files.map((f) => ({ path: f.path, change: f.before === null ? "added" : f.after === null ? "removed" : "changed" })) };
  const { id, existing } = await withTx(q, async (tx) => {
    await lock(tx, `publish:asset:${a.clientId}:${a.assetId}`); // two clicks at once make one publication
    const open = await openPublication(tx, a.clientId, a.assetId, a.rollbackOf ?? 0); // the one being rolled back may still be waiting for its live check
    if (open) return { id: open.id, existing: open };
    const ins = await tx.query(
      `INSERT INTO publications (client_id, asset_id, kind, counts_toward_caps, status, target_url, target_path, content_sha256, rendered_sha256, live_before_sha256, rollback_of, created_by, created_at, draft)
       VALUES ($1,$2,$3,$4,'preparing',$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [a.clientId, a.assetId, a.kind, a.counts, a.targetUrl, a.targetPath, a.contentSha256, a.renderedSha256, a.liveBefore, a.rollbackOf, a.userId, nowOf(d).toISOString(), { renderer, machine: a.machine }]);
    return { id: Number(ins.rows[0].id), existing: null };
  });
  if (existing) return existing;
  const files = a.machine.files.map((f) => ({ path: f.path, content: f.after }));
  const body = `Made by the SEO Asset Machine (publication ${id}, asset ${a.assetId}).\n\nAddress: ${a.targetUrl}\nContent SHA-256: ${a.contentSha256}\n\nThe machine merges this itself after the owner approves the preview. Changing it by hand stops the publish.`;
  let draft: DraftRef;
  try {
    const args = { title: a.title, body, branchHint: a.hint, files, previewCheck: { path: a.targetPath, marker: a.assetId } };
    draft = a.kind === "rollback" ? await r.connector.rollback(r.ctx, args) : await r.connector.createDraft(r.ctx, args);
  } catch (e) {
    await q.query("UPDATE publications SET status = 'failed', error = $3 WHERE id = $1 AND client_id = $2", [id, a.clientId, errText(e)]);
    await audit(d.sys, { actorType: "system", action: "publish.preview_failed", clientId: a.clientId, target: target(id), reason: errText(e), contentSha256: a.contentSha256 });
    throw new PublishRefused("connector", `The preview couldn't be made: ${errText(e)}`);
  }
  return withTx(q, async (tx) => {
    // machine.ref is set here and nowhere else: a later change of the draft is never taken over.
    await tx.query(`UPDATE publications SET draft = $3::jsonb || jsonb_build_object('renderer', draft->'renderer', 'machine', (draft->'machine') || jsonb_build_object('ref', $4::text)),
                      preview_url = $5, status = CASE WHEN $5::text IS NULL THEN 'preparing' ELSE 'preview_ready' END WHERE id = $1 AND client_id = $2`, [id, a.clientId, draft.state, draft.ref, draft.previewUrl]);
    await audit(tx, { actorType: "user", actorId: a.userId, action: a.kind === "rollback" ? "publish.rollback_requested" : "publish.preview", clientId: a.clientId, target: target(id), contentSha256: a.contentSha256,
      inputs: { kind: a.kind, targetUrl: a.targetUrl, rollbackOf: a.rollbackOf }, outputs: { draftRef: draft.ref, renderedSha256: a.renderedSha256, files: files.map((f) => f.path) } });
    return (await getPublication(tx, a.clientId, id))!;
  });
}

/** Ends an unfinished publication: authorization withdrawn, status set, then the draft removed from the platform. */
async function endOpen(d: PublishDeps, q: pg.Pool, r: Reach | null, p: Publication, status: "cancelled" | "failed", why: string, who: { actorType: "user" | "system"; actorId?: string }, discard = true): Promise<Publication> {
  const done = await withTx(q, async (tx) => {
    const cur = await getPublication(tx, p.clientId, p.id, true);
    if (!cur || !["preparing", "preview_ready", "authorized"].includes(cur.status)) throw new PublishRefused("busy", cur?.status === "publishing" ? "It is being published right now, so it can't be stopped any more. You can roll it back once it is live." : "This publish is already finished.");
    const withdrawn = await revokeAuthorizations(tx, { clientId: p.clientId, publicationId: p.id, reason: why }, nowOf(d));
    await tx.query("UPDATE publications SET status = $3, error = $4 WHERE id = $1 AND client_id = $2", [p.id, p.clientId, status, why]);
    await audit(tx, { ...who, action: `publish.${status}`, clientId: p.clientId, target: target(p.id), reason: why, contentSha256: p.contentSha256, outputs: { withdrawn } });
    return (await getPublication(tx, p.clientId, p.id))!;
  });
  if (discard) await discardQuietly(d, r, done);
  return done;
}
async function discardQuietly(d: PublishDeps, r: Reach | null, p: Publication): Promise<void> {
  const state = connectorState(p);
  if (!r || !Object.keys(state).length) return;
  try { await r.connector.discardDraft(r.ctx, state); }
  catch (e) { // nothing depends on it: a draft that is left behind can't be published by the machine any more
    logOf(d)(`[publish] ${p.clientId} publication ${p.id}: the draft couldn't be removed: ${errText(e)}`);
    await audit(d.sys, { actorType: "system", action: "publish.discard_failed", clientId: p.clientId, target: target(p.id), reason: errText(e) });
  }
}

/** Asks the platform how the preview is doing. Only a preview that hasn't been authorized changes here; everything later is the gate's business. */
export async function refreshPublication(d: PublishDeps, q: pg.Pool, a: { clientId: string; publicationId: number }): Promise<Publication> {
  const p = await getPublication(q, a.clientId, a.publicationId);
  if (!p) throw new PublishRefused("not_found", "No such publish.");
  if (p.status !== "preparing" && p.status !== "preview_ready") return p;
  const m = await machineOf(q, p);
  if (!m.ref) {
    if (nowOf(d).getTime() - Date.parse(p.createdAt) < STUCK_PREPARE_MS) return p;
    return endOpen(d, q, null, p, "failed", "Making the preview was interrupted. Make a new one. A leftover draft may still be on the platform; it is never published.", { actorType: "system" });
  }
  const settings = await getPublishSettings(q, d.cfg, a.clientId);
  const r = await reach(d, q, a.clientId, settings.adapter);
  const now = await r.connector.getDraft(r.ctx, connectorState(p));
  if (!now.open) return endOpen(d, q, null, p, "failed", "The preview was closed on the platform. Make a new one.", { actorType: "system" }, false);
  if (now.ref !== m.ref) return endOpen(d, q, null, p, "failed", "The preview was changed on the platform after it was made. Make a new one.", { actorType: "system" }, false);
  const url = now.previewUrl ?? p.previewUrl;
  await q.query(`UPDATE publications SET draft = $3::jsonb || jsonb_build_object('renderer', draft->'renderer', 'machine', draft->'machine'), preview_url = $4,
                   status = CASE WHEN status = 'preparing' AND $4::text IS NOT NULL THEN 'preview_ready' ELSE status END WHERE id = $1 AND client_id = $2 AND status IN ('preparing', 'preview_ready')`, [p.id, a.clientId, now.state, url]);
  return (await getPublication(q, a.clientId, p.id))!;
}

/* ------------------------------------------------------------------ the owner's decision */

export async function authorizePublish(d: PublishDeps, q: pg.Pool, a: { clientId: string; publicationId: number; session: OwnerSession }): Promise<{ authorizationId: number; expiresAt: string }> {
  return auditRefusals(d, { what: "authorize", clientId: a.clientId, target: target(a.publicationId), session: a.session }, async () => {
    const twofaAt = await requireOwnerSession(d, a.session);
    const seen = await getPublication(q, a.clientId, a.publicationId);
    if (!seen) throw new PublishRefused("not_found", "No such publish.");
    if (seen.status !== "preview_ready") throw new PublishRefused("not_ready", seen.status === "preparing" ? "The preview isn't ready to look at yet." : "This isn't waiting for your decision.");
    const p = await refreshPublication(d, q, a); // the platform's word on the draft, now
    if (p.status !== "preview_ready") throw new PublishRefused("draft_changed", p.error ?? "The preview changed. Make a new one.");

    return withTx(q, async (tx) => {
      const now = nowOf(d);
      const settings = await getPublishSettings(tx, d.cfg, a.clientId);
      await tx.query("SELECT 1 FROM publish_settings WHERE client_id = $1 FOR UPDATE", [a.clientId]); // one authorization at a time per site (canary)
      const asset = (await tx.query("SELECT data FROM assets WHERE id = $1 AND client_id = $2 FOR UPDATE", [p.assetId, a.clientId])).rows[0]?.data;
      const cur = await getPublication(tx, a.clientId, p.id, true);
      const m = await machineOf(tx, p);
      if (!cur || cur.status !== "preview_ready" || !m.ref) throw new PublishRefused("not_ready", "This isn't waiting for your decision any more.");
      if (cur.kind !== "rollback") {
        // Not asked of authorizePublish by the gate's rules, but pressing Publish on something that is sure to be refused helps nobody.
        let sha: string | null = null; try { sha = assetContentSha(asset); } catch { /* deleted */ }
        if (sha !== cur.contentSha256) throw new PublishRefused("hash_changed", "The text was edited after this preview was made. Make a new preview.");
        const no = await contentRefusals(tx, d, { clientId: a.clientId, assetId: p.assetId, asset, sha: sha! }, now);
        if (no.length) throw new PublishRefused(no[0].code, says(no), no.map((x) => x.message));
        if (settings.breaker !== "green") throw new PublishRefused("breaker", "Publishing is paused on this site. Resume it on the Publishing page first.");
        const first = await canaryInFlight(tx, a.clientId);
        if (first) throw new PublishRefused("canary_pending", `This site's first publish (number ${first}) has to be live and checked before you publish another page.`);
      }
      await revokeAuthorizations(tx, { clientId: a.clientId, publicationId: p.id, reason: "replaced by a newer one" }, now);
      const auth = await recordAuthorization(tx, d.mk, {
        clientId: a.clientId, publicationId: p.id, assetId: p.assetId, action: cur.kind === "rollback" ? "rollback" : "publish", contentSha256: cur.contentSha256, renderedSha256: cur.renderedSha256!,
        targetUrl: cur.targetUrl, draftRef: m.ref, ownerId: a.session.userId, twofaAt: twofaAt.toISOString(),
      }, now);
      const canary = cur.kind !== "rollback" && await needsCanary(tx, a.clientId);
      await tx.query("UPDATE publications SET status = 'authorized', authorized_at = $3, canary = $4, error = NULL, result = NULL WHERE id = $1 AND client_id = $2", [p.id, a.clientId, now.toISOString(), canary]);
      await audit(tx, { actorType: "user", actorId: a.session.userId, action: "publish.authorized", clientId: a.clientId, target: target(p.id), approvedBy: a.session.userId, contentSha256: cur.contentSha256,
        inputs: { targetUrl: cur.targetUrl, draftRef: m.ref, renderedSha256: cur.renderedSha256, twofaAt: twofaAt.toISOString() }, outputs: { authId: auth.id, expiresAt: auth.expiresAt, canary } });
      return { authorizationId: auth.id, expiresAt: auth.expiresAt };
    });
  });
}

export async function cancelPublication(d: PublishDeps, q: pg.Pool, a: { clientId: string; publicationId: number; userId: string }): Promise<Publication> {
  return auditRefusals(d, { what: "cancel", clientId: a.clientId, target: target(a.publicationId), userId: a.userId }, async () => {
    if (!(await isActiveOwner(d.sys, a.userId))) throw new PublishRefused("not_owner", "Only the owner can cancel a publish.");
    const p = await getPublication(q, a.clientId, a.publicationId);
    if (!p) throw new PublishRefused("not_found", "No such publish.");
    // Cancelling must work even when the site connection doesn't.
    const r = await reach(d, q, a.clientId, (await getPublishSettings(q, d.cfg, a.clientId)).adapter).catch(() => null);
    return endOpen(d, q, r, p, "cancelled", "Cancelled by the owner.", { actorType: "user", actorId: a.userId });
  });
}

/* ------------------------------------------------------------------ rollback */

/** The public address of a site file: /a/b for a/b.html, / for index.html. */
const urlOf = (origin: string, path: string) => `${origin}/${path.replace(/(^|\/)index\.html$/, "$1").replace(/\.html$/, "").replace(/\/$/, "")}`;

/** Makes a draft that puts back every file as it was before that publication. The owner then authorizes it like any other. */
export async function requestRollback(d: PublishDeps, q: pg.Pool, a: { clientId: string; publicationId: number; userId: string }): Promise<Publication> {
  return auditRefusals(d, { what: "rollback", clientId: a.clientId, target: target(a.publicationId), userId: a.userId }, async () => {
    if (!(await isActiveOwner(d.sys, a.userId))) throw new PublishRefused("not_owner", "Only the owner can roll a page back.");
    const p = await getPublication(q, a.clientId, a.publicationId);
    if (!p) throw new PublishRefused("not_found", "No such publish.");
    if (p.kind === "rollback" || !["published", "verified", "mismatch"].includes(p.status)) throw new PublishRefused("not_live", "Only a page that is live can be rolled back.");
    const mine = (await q.query(`SELECT ${PUB_COLS} FROM publications WHERE client_id = $1 AND rollback_of = $2 AND status IN ('preparing', 'preview_ready', 'authorized', 'publishing', 'published') ORDER BY id DESC LIMIT 1`, [a.clientId, p.id])).rows[0];
    if (mine) return toPublication(mine);
    const { r } = await requireReady(d, q, a.clientId);
    // An unfinished preview of a newer text would be based on the version that is about to go.
    const other = await openPublication(q, a.clientId, p.assetId, p.id);
    if (other) {
      if (["publishing", "published"].includes(other.status)) throw new PublishRefused("busy", "A newer version of this page is going live right now. Try again once it is checked.");
      await endOpen(d, q, r, other, "cancelled", "The page is being rolled back.", { actorType: "user", actorId: a.userId });
    }

    const kept = (await q.query("SELECT path, before, after, before_sha256, after_sha256 FROM revisions WHERE client_id = $1 AND publication_id = $2 ORDER BY id", [a.clientId, p.id])).rows;
    if (!kept.length) throw new PublishRefused("no_revision", "There is no stored earlier version of this page.");
    const live = await r.connector.readSite(r.ctx, kept.map((x) => x.path));
    const changed = kept.filter((x) => contentHash(live[x.path]) !== x.after_sha256).map((x) => x.path);
    if (changed.length) throw new PublishRefused("live_changed", `${changed.join(", ")} changed on the site after this publish, so putting the old version back would undo that change too. If a later publish did it, roll that one back first.`);

    const files: FilePlan[] = kept.map((x) => ({ path: x.path, before: x.after, after: x.before, beforeSha256: x.after_sha256, afterSha256: x.before_sha256 }));
    // Where the old version will be: the same address, or the one an improve moved it away from. For a new page: nowhere.
    const page = files.find((f) => f.path === p.targetPath)!;
    const back = page.after !== null ? page : p.kind === "improve" ? files.find((f) => f.before === null && f.after !== null) ?? page : page;
    const targetUrl = back === page ? p.targetUrl : urlOf((await getPublishSettings(q, d.cfg, a.clientId)).adapter.siteOrigin!, back.path);
    const machine: Machine = { ref: null, files, sources: {}, expected: back.after === null ? null : (await rendererOf(d)).expectedFrom(back.after, targetUrl), currentUrl: p.targetUrl };
    return openDraft(d, q, r, {
      clientId: a.clientId, assetId: p.assetId, kind: "rollback", counts: false, targetUrl, targetPath: back.path, contentSha256: p.contentSha256, renderedSha256: filesSha(files.map((f) => ({ path: f.path, content: f.after }))),
      liveBefore: back.beforeSha256, rollbackOf: p.id, userId: a.userId, machine, title: `Roll back publication ${p.id}: ${p.targetUrl}`, hint: `rollback-${p.id}`,
      notes: [machine.expected ? `Puts back the version of ${targetUrl} that was live before.` : `Removes ${targetUrl}. The page did not exist before.`],
    });
  });
}

/* ------------------------------------------------------------------ the publish task */

export interface RunSummary {
  /** false: another run was still busy, nothing was done. */
  ran: boolean;
  published: number[]; waiting: Array<{ id: number; codes: string[] }>; failed: Array<{ id: number; codes: string[] }>;
  /** Left in "publishing" by an earlier run and settled now. */
  reconciled: number[]; errors: Array<{ id: number; error: string }>;
}

/** Never two at once, in any process: a session lock that Postgres drops by itself if this process dies. */
async function exclusively<T>(d: PublishDeps, name: string, fn: () => Promise<T>): Promise<T | null> {
  const c = await d.sys.connect();
  let broken = false;
  try {
    if (!(await c.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [name])).rows[0].ok) return null;
    try { return await fn(); }
    finally { await c.query("SELECT pg_advisory_unlock(hashtext($1))", [name]).catch(() => { broken = true; }); }
  } finally { c.release(broken); }
}

export async function runDuePublishes(d: PublishDeps): Promise<RunSummary> {
  const out: RunSummary = { ran: true, published: [], waiting: [], failed: [], reconciled: [], errors: [] };
  const list = async (status: string) => (await d.sys.query(`SELECT ${PUB_COLS} FROM publications WHERE status = $1 ORDER BY authorized_at NULLS LAST, id`, [status])).rows.map(toPublication);
  const each = async (rows: Publication[], fn: (p: Publication) => Promise<void>) => {
    for (const p of rows) {
      try { await fn(p); }
      catch (e) { // nothing was decided (the platform or the database couldn't be reached): the next run tries again
        const error = errText(e); out.errors.push({ id: p.id, error });
        logOf(d)(`[publish] ${p.clientId} publication ${p.id}: ${error}`);
        await d.sys.query("UPDATE publications SET error = $2 WHERE id = $1", [p.id, error]).catch(() => {});
        if (p.status !== "preparing") await d.alerter?.send("connector", `Publishing can't reach the site of ${p.clientId}`, `Publication ${p.id} (${p.targetUrl}): ${error}\n\nIt is tried again every 5 minutes.`, { dedupeKey: `publish-error:${p.clientId}`, quietHours: 24 });
      }
    }
  };
  const ran = await exclusively(d, "seo:publish-due", async () => {
    // Holding the lock, so nobody else is publishing: a row in "publishing" was left behind.
    await each(await list("publishing"), async (p) => { if (await reconcile(d, p)) out.reconciled.push(p.id); });
    await each(await list("preparing"), async (p) => { await refreshPublication(d, d.sys, { clientId: p.clientId, publicationId: p.id }); });
    await each(await list("authorized"), async (p) => {
      const r = await publishOne(d, p);
      if (r.done === "published") out.published.push(p.id);
      else if (r.done !== "skipped") out[r.done].push({ id: p.id, codes: r.codes });
    });
    return true;
  });
  return ran ? out : { ...out, ran: false };
}

type One = { done: "published" | "skipped"; codes: string[] } | { done: "waiting" | "failed"; codes: string[] };

/** One authorized publication: the gate and the use of the authorization in one transaction, then the platform. */
async function publishOne(d: PublishDeps, seen: Publication): Promise<One> {
  const now = nowOf(d); const { clientId, id } = seen;
  const got = await withTx(d.sys, async (tx) => {
    const settings = await getPublishSettings(tx, d.cfg, clientId);
    await tx.query("SELECT 1 FROM publish_settings WHERE client_id = $1 FOR UPDATE", [clientId]);
    await tx.query("SELECT 1 FROM assets WHERE id = $1 FOR UPDATE", [seen.assetId]);
    const p = await getPublication(tx, clientId, id, true);
    if (!p || p.status !== "authorized") return { step: "skipped" as const }; // cancelled meanwhile
    // One at a time per site: an earlier one whose outcome isn't known yet has to be settled first.
    if ((await tx.query("SELECT 1 FROM publications WHERE client_id = $1 AND status = 'publishing'", [clientId])).rowCount) return { step: "waiting" as const, p, refusals: [{ code: "busy", message: "Another publish on this site is still being finished." }] };
    const auth = await latestAuthorization(tx, clientId, id, true);
    const gate = await checkPublishGate(tx, d, p, auth, now);
    if (gate.ok) {
      const canary = p.kind !== "rollback" && await needsCanary(tx, clientId);
      await useAuthorization(tx, auth!, now);
      await tx.query("UPDATE publications SET status = 'publishing', canary = $2, error = NULL, result = NULL WHERE id = $1", [id, canary]);
      await audit(tx, { actorType: "system", action: "publish.started", clientId, target: target(id), approvedBy: auth!.ownerId, contentSha256: p.contentSha256, inputs: { targetUrl: p.targetUrl, draftRef: auth!.draftRef, authId: auth!.id }, outputs: { canary } });
      return { step: "go" as const, p, draftRef: auth!.draftRef, r: await reach(d, tx, clientId, settings.adapter) };
    }
    if (onlyWaiting(gate.refusals)) {
      await tx.query("UPDATE publications SET result = $2, error = NULL WHERE id = $1", [id, { waiting: gate.refusals }]);
      return { step: "waiting" as const, p, refusals: gate.refusals };
    }
    const why = says(gate.refusals);
    await tx.query("UPDATE publications SET status = 'failed', error = $2, result = $3 WHERE id = $1", [id, why, { refusals: gate.refusals }]);
    const withdrawn = await revokeAuthorizations(tx, { clientId, publicationId: id, reason: "the publish gate refused: " + gate.refusals.map((x) => x.code).join(", ") }, now);
    await audit(tx, { actorType: "system", action: "publish.failed", clientId, target: target(id), reason: gate.refusals.map((x) => x.code).join(", "), contentSha256: p.contentSha256, outputs: { refusals: gate.refusals, withdrawn } });
    return { step: "failed" as const, p, refusals: gate.refusals };
  });

  if (got.step === "skipped") return { done: "skipped", codes: [] };
  if (got.step === "go") {
    const result = await goLive(got.r, got.p, got.draftRef);
    await finish(d, got.p, result);
    return { done: "published", codes: [] };
  }
  const codes = got.refusals.map((x) => x.code);
  if (got.step === "waiting") {
    if (codes.includes("baseline")) await ensureFinalBaseline(d, clientId);
    return { done: "waiting", codes };
  }
  if (codes.includes("breaker")) await alertBreaker(d.sys, clientId, d.alerter);
  await d.alerter?.send("publish_mismatch", `Not published: ${got.p.targetUrl}`, `The publish gate refused it, and nothing on the site changed.\n\n${got.refusals.map((x) => "- " + x.message).join("\n")}\n\nThe authorization was withdrawn. Open the page in the Inbox to make a new preview.`, { dedupeKey: `publish-failed:${id}` });
  // A draft somebody else changed is theirs to look at; any other refused draft would only be an open merge button.
  if (!codes.some((c) => c === "draft_changed" || c === "unexpected_files")) await discardQuietly(d, await reach(d, d.sys, clientId, (await getPublishSettings(d.sys, d.cfg, clientId)).adapter).catch(() => null), got.p);
  return { done: "failed", codes };
}

/**
 * THE ONLY PLACE THAT MAKES ANYTHING LIVE. If the connector fails or this process dies here, the
 * row stays "publishing" and the next run finds out what happened (reconcile). It is never
 * called a second time for one authorization.
 */
function goLive(r: Reach, p: Publication, expectRef: string): Promise<{ result: Record<string, unknown> }> {
  const a = { expectRef, message: `Publish ${p.targetUrl} (SEO Asset Machine, publication ${p.id})` };
  return p.kind === "improve" ? r.connector.applyLiveEdit(r.ctx, connectorState(p), a) : r.connector.publish(r.ctx, connectorState(p), a);
}

/** Records that it is live. Safe to repeat: only a row that is still "publishing" changes. */
async function finish(d: PublishDeps, p: Publication, x: { result: Record<string, unknown> }): Promise<void> {
  const at = nowOf(d).toISOString(); const { clientId, id } = p;
  await withTx(d.sys, async (tx) => {
    const u = await tx.query("UPDATE publications SET status = 'published', published_at = $2, result = $3, error = NULL WHERE id = $1 AND status = 'publishing'", [id, at, x.result]);
    if (!u.rowCount) return;
    const m = await machineOf(tx, p); const origin = new URL(p.targetUrl).origin;
    for (const f of m.files) {
      await tx.query("INSERT INTO revisions (client_id, publication_id, url, path, before, after, before_sha256, after_sha256, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [clientId, id, f.path.endsWith(".html") && f.path !== p.targetPath ? urlOf(origin, f.path) : p.targetUrl, f.path, f.before, f.after, f.beforeSha256, f.afterSha256, at]);
    }
    if (p.kind !== "rollback") {
      await tx.query("UPDATE publish_settings SET first_publish_at = coalesce(first_publish_at, $2) WHERE client_id = $1", [clientId, at]);
      await trackPublishedUrl(tx, clientId, p.targetUrl, new Date(at));
      await setAssetDisplay(tx, clientId, p.assetId, p.targetUrl, at);
    } else {
      const left = await livePublication(tx, clientId, p.assetId, p.rollbackOf ?? 0);
      await setAssetDisplay(tx, clientId, p.assetId, left?.targetUrl ?? null, left?.publishedAt ?? null);
    }
    await audit(tx, { actorType: "system", action: "publish.live", clientId, target: target(id), contentSha256: p.contentSha256, inputs: { targetUrl: p.targetUrl, kind: p.kind }, outputs: { result: x.result, renderedSha256: p.renderedSha256, files: m.files.map((f) => ({ path: f.path, before: f.beforeSha256, after: f.afterSha256 })) } });
  });
  logOf(d)(`[publish] ${clientId} publication ${id} is live: ${p.targetUrl}`);
}
/** Display fields only: they are not part of `final`, so the content hash stays the same. */
async function setAssetDisplay(tx: Q, clientId: string, assetId: string, url: string | null, at: string | null): Promise<void> {
  await tx.query("UPDATE assets SET data = (data - 'publishedUrl' - 'publishedAt') || $3::jsonb, version = version + 1, updated_at = now() WHERE id = $1 AND client_id = $2",
    [assetId, clientId, url ? { published: true, publishedUrl: url, publishedAt: at } : { published: false }]);
}

/**
 * A publication left in "publishing": the authorization is used, and nobody recorded what the
 * platform did. The site's own files are the evidence. Never publishes; returns whether it was settled.
 */
async function reconcile(d: PublishDeps, p: Publication): Promise<boolean> {
  const { clientId, id } = p;
  const r = await reach(d, d.sys, clientId, (await getPublishSettings(d.sys, d.cfg, clientId)).adapter);
  const m = await machineOf(d.sys, p);
  const live = await r.connector.readSite(r.ctx, m.files.map((f) => f.path));
  const isLive = m.files.length > 0 && m.files.every((f) => contentHash(live[f.path]) === f.afterSha256);
  const draft = isLive ? null : await r.connector.getDraft(r.ctx, connectorState(p));
  const settle = (outcome: string) => audit(d.sys, { actorType: "system", action: "publish.reconciled", clientId, target: target(id), reason: outcome, contentSha256: p.contentSha256 });
  if (isLive || (!draft!.open && draft!.state.merged === true)) {
    await settle("it was published"); await finish(d, p, { result: { ...(draft?.state ?? {}), reconciled: true } });
    return true;
  }
  const intact = draft!.open && draft!.ref === m.ref;
  const why = intact ? "The site didn't accept the publish, and nothing on it changed. Look at the preview and press Publish again." : "The publish was interrupted, and the preview has been changed or closed since. Nothing was published. Make a new preview.";
  // The authorization is used up either way: going on takes the owner and the gate again.
  await d.sys.query("UPDATE publications SET status = $2, error = $3, authorized_at = NULL WHERE id = $1 AND status = 'publishing'", [id, intact ? "preview_ready" : "failed", why]);
  await settle(intact ? "it was not published; back to the preview" : "it was not published; the draft is gone or changed");
  await d.alerter?.send("connector", `Not published: ${p.targetUrl}`, why, { dedupeKey: `publish-interrupted:${id}:${nowOf(d).toISOString().slice(0, 13)}` });
  return true;
}

/** The final baseline (data/baseline.ts). Started here, filled in by the scheduler's "ranks" task. */
async function ensureFinalBaseline(d: PublishDeps, clientId: string): Promise<void> {
  try {
    const last = (await d.sys.query("SELECT status, completed_at, missing FROM baselines WHERE client_id = $1 AND kind = 'final' ORDER BY started_at DESC, id DESC LIMIT 1", [clientId])).rows[0];
    if (last && last.status !== "failed") return;
    const dd = dataDeps(d.cfg, d.sys, d.sys, d.data ?? dataClients(d.cfg), d.alerter ?? null, { now: d.now, log: logOf(d) });
    const missing = await baselinePrerequisites(dd, clientId, "final");
    // Something to set up first: say so once a day, and don't record a failed baseline every five minutes.
    let tell: string[] = missing;
    if (!missing.length) {
      const wait = last && nowOf(d).getTime() - Date.parse(iso(last.completed_at) ?? "") < BASELINE_RETRY_MS;
      if (!wait) await startBaseline(dd, clientId, {}, { kind: "final", defer: true });
      if (!last) return;
      tell = Array.isArray(last.missing) ? last.missing : [];
    }
    await d.alerter?.send("connector", `Publishing waits for the baseline of ${clientId}`, `Before the first publish on a site, the machine records where it stands. That isn't complete:\n\n${tell.map((x) => "- " + x).join("\n")}\n\nThe approved page goes out as soon as it is, while your authorization is valid.`, { dedupeKey: `publish-baseline:${clientId}`, quietHours: 24 });
  } catch (e) { logOf(d)(`[publish] ${clientId}: the final baseline couldn't be started: ${errText(e)}`); }
}

/* ------------------------------------------------------------------ the live check (build prompt 9.5) */

let fetcher: SafeFetcher | null = null;
/** SafeFetcher follows redirects within its address checks. This is the client's own page, so robots.txt isn't asked. */
async function fetchLive(url: string): Promise<FetchedPage> {
  const r = await (fetcher ??= new SafeFetcher()).get(url, { skipRobots: true, accept: "text/html", maxBytes: 5 * 1024 * 1024 });
  const h = (r as any).headers; // FetchResult doesn't carry headers yet; read them once it does
  return { status: r.status, html: r.text(), url: r.url, xRobotsTag: typeof h?.get === "function" ? h.get("x-robots-tag") : h?.["x-robots-tag"] ?? null };
}

/** Every rendered page carries <meta name="seo-machine-asset" content="(asset id)">. Read loosely: a host may rewrite the markup. */
const marked = (html: string | null | undefined, assetId: string) => !!html && html.includes("seo-machine-asset") && html.includes(assetId);
const textOf = (html: string) => html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const pathOf = (u: string) => { try { const x = new URL(u); return x.host + x.pathname.replace(/\/+$/, ""); } catch { return u; } };

/** Is the site still showing what was there before? Needed because a body edit alone doesn't show in compareLive. */
function stillOld(p: Publication, page: FilePlan | undefined, live: FetchedPage): boolean {
  if (live.status !== 200) return true;
  if (p.kind !== "rollback" && marked(page?.after, p.assetId) && !marked(live.html, p.assetId)) return true;
  if (page?.before == null || page.after == null) return false;
  const [was, will, is] = [textOf(page.before), textOf(page.after), textOf(live.html)];
  return was !== will && is === was;
}

export interface VerifySummary { ran: boolean; verified: number[]; mismatch: Array<{ id: number; fields: string[] }>; waiting: number[]; errors: Array<{ id: number; error: string }> }

export async function verifyDue(d: PublishDeps): Promise<VerifySummary> {
  const out: VerifySummary = { ran: true, verified: [], mismatch: [], waiting: [], errors: [] };
  const ran = await exclusively(d, "seo:publish-verify", async () => {
    // A page whose rollback is already live isn't there to be checked any more.
    for (const row of (await d.sys.query(`SELECT ${PUB_COLS} FROM publications p WHERE status = 'published'
        AND NOT EXISTS (SELECT 1 FROM publications r WHERE r.client_id = p.client_id AND r.rollback_of = p.id AND r.status IN ('publishing', 'published', 'verified', 'mismatch')) ORDER BY published_at, id`)).rows) {
      const p = toPublication(row);
      try {
        const bad = await checkLive(d, p);
        if (bad === null) { out.waiting.push(p.id); continue; }
        await recordCheck(d, p, bad);
        if (bad.length) out.mismatch.push({ id: p.id, fields: bad.map((x) => x.field) }); else out.verified.push(p.id);
      } catch (e) { out.errors.push({ id: p.id, error: errText(e) }); logOf(d)(`[publish] ${p.clientId} publication ${p.id}: the live check failed: ${errText(e)}`); }
    }
    return true;
  });
  return ran ? out : { ...out, ran: false };
}

/** null: not there yet, look again later. Otherwise what differs (empty when it is right). */
async function checkLive(d: PublishDeps, p: Publication): Promise<LiveMismatch[] | null> {
  const m = await machineOf(d.sys, p); const R = await rendererOf(d);
  const late = nowOf(d).getTime() - Date.parse(p.publishedAt!) >= VERIFY_WINDOW_MS;
  let live: FetchedPage;
  try { live = await (d.fetchPage ?? fetchLive)(p.targetUrl); }
  catch (e) { return late ? [{ field: "page", expected: "the page opens", found: errText(e) }] : null; }
  if (!m.expected) { // the address has to be gone
    if (live.status === 404 || live.status === 410) return [];
    return late ? [{ field: "page", expected: "the page is gone (404)", found: `HTTP ${live.status}` }] : null;
  }
  if (stillOld(p, m.files.find((f) => f.path === p.targetPath), live)) return late ? [{ field: "page", expected: "the approved version", found: live.status === 200 ? "the version from before the publish" : `HTTP ${live.status}` }] : null;
  const bad = R.compareLive(m.expected, live.html, { xRobotsTag: live.xRobotsTag });
  if (live.url && pathOf(live.url) !== pathOf(p.targetUrl)) bad.push({ field: "url", expected: p.targetUrl, found: live.url });
  return bad;
}

async function recordCheck(d: PublishDeps, p: Publication, bad: LiveMismatch[]): Promise<void> {
  const at = nowOf(d).toISOString(); const { clientId, id } = p; const ok = !bad.length;
  const fields = bad.map((x) => x.field).join(", ");
  const changed = await withTx(d.sys, async (tx) => {
    const u = await tx.query("UPDATE publications SET status = $2, verified_at = $3, error = $4, result = coalesce(result, '{}'::jsonb) || $5::jsonb WHERE id = $1 AND status = 'published'",
      [id, ok ? "verified" : "mismatch", ok ? at : null, ok ? null : `The live page differs from the approved one: ${fields}.`, { mismatches: bad }]);
    if (!u.rowCount) return false; // rolled back meanwhile
    await tx.query("INSERT INTO live_checks (client_id, publication_id, url, checked_at, ok, mismatches) VALUES ($1,$2,$3,$4,$5,$6)", [clientId, id, p.targetUrl, at, ok, JSON.stringify(bad)]);
    await audit(tx, { actorType: "system", action: ok ? "publish.verified" : "publish.mismatch", clientId, target: target(id), contentSha256: p.contentSha256, outputs: { url: p.targetUrl, mismatches: bad } });
    if (ok && p.kind === "rollback" && p.rollbackOf) await rolledBack(tx, p, at);
    return true;
  });
  if (changed && !ok) {
    await d.alerter?.send("publish_mismatch", `The live page differs from what you approved: ${p.targetUrl}`, `${bad.map((x) => `- ${x.field}: expected "${x.expected.slice(0, 200)}", found "${x.found.slice(0, 200)}"`).join("\n")}\n\nOpen the page in the Inbox to look at it or to roll it back.`, { dedupeKey: `publish-mismatch:${id}` });
  }
}
async function rolledBack(tx: Q, p: Publication, at: string): Promise<void> {
  const orig = await getPublication(tx, p.clientId, p.rollbackOf!, true);
  if (!orig) return;
  await tx.query("UPDATE publications SET status = 'rolled_back' WHERE id = $1", [orig.id]);
  // An address that no longer exists must not count against the site in the circuit breaker, nor use up inspections.
  const m = await machineOf(tx, p);
  if (m.files.find((f) => f.path === orig.targetPath)?.after === null) {
    await tx.query("DELETE FROM tracked_urls WHERE client_id = $1 AND url = $2 AND source = 'published'", [p.clientId, orig.targetUrl]);
  }
  await audit(tx, { actorType: "system", action: "publish.rolled_back", clientId: p.clientId, target: target(orig.id), contentSha256: orig.contentSha256, outputs: { by: p.id, at } });
}

/* ------------------------------------------------------------------ the real thing */

/**
 * PublishDeps for the running server. The connector is Part G's; it is found by its `platform`, so
 * this file doesn't depend on how that module names its export.
 */
export async function defaultPublishDeps(b: Pick<PublishDeps, "cfg" | "sys" | "mk" | "alerter" | "log" | "data">): Promise<PublishDeps> {
  const file = "./netlify-git.js"; // not a literal, so the compiler doesn't need the file
  const mod: Record<string, any> = await import(file);
  const found = Object.values(mod).find((x) => x && typeof x === "object" && x.platform === "netlify_git" && typeof x.publish === "function");
  if (!found) throw new Error("netlify-git.ts exports no connector object for netlify_git");
  return { ...b, connectorFor: (platform: SiteAdapterConfig["platform"]) => { if (platform !== "netlify_git") throw new PublishRefused("adapter", `Publishing to "${platform}" isn't built.`); return found; } };
}
