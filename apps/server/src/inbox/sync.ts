/**
 * What waits in the Approval Inbox (build prompt section 11; docs/PHASE-3-SPEC.md C.2).
 *
 * syncInbox() makes inbox_items match the client's assets: one row per asset that has finished
 * content. It is called when the inbox is opened and after each job ends, is safe to repeat, and
 * holds a per-client lock so two syncs (or a sync and an approval) can't interleave.
 *
 * inbox_items is a display list and nothing more. Whether something is approved is decided only by
 * verifyApproval() on the current content.
 */
import { createKernel, type Kernel } from "@seo/kernel";
import type pg from "pg";
import type { MasterKey } from "../crypto/envelope.js";
import { withTx } from "../db/client.js";
import { kernelPlaceholders } from "../profile-gaps.js";
import { assetContentSha, verifyApproval, type Queryable } from "./approvals.js";

let kernelCache: Kernel | null = null;
/** One kernel for the pure parts (word counts, Markdown, types). It has no store and no AI. */
export const pureKernel = (): Kernel => (kernelCache ??= createKernel());

/* ------------------------------------------------------------------ reading an asset, whatever shape it is in */

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const strs = (v: unknown): string[] => arr(v).filter((x) => typeof x === "string" && x.trim()).map(String);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const normKeyword = (k: unknown) => String(k ?? "").toLowerCase().replace(/\s+/g, " ").trim();

/** History entry kind for text the owner changed in the inbox. It has no scores: nobody reviewed that text. */
export const OWNER_EDIT = "owner edit";

/** The review that belongs to the kept version: history[bestRound], else the last reviewed round. */
export function keptReview(asset: any): any | null {
  const h = arr(asset?.history).filter((x) => x && typeof x === "object");
  const all = arr(asset?.history);
  const i = asset?.bestRound;
  if (Number.isInteger(i) && all[i] && typeof all[i] === "object") return all[i];
  return h.filter((x) => x.kind !== OWNER_EDIT).pop() ?? null;
}

/** Every string anywhere in the content. Unlike profile-gaps' textLeaves it has no size limit: a gate must not stop reading half-way. */
export function allStrings(v: unknown): string[] {
  const out: string[] = []; const stack: unknown[] = [v];
  while (stack.length) {
    const x = stack.pop();
    if (typeof x === "string") out.push(x);
    else if (Array.isArray(x)) for (let i = x.length - 1; i >= 0; i--) stack.push(x[i]);
    else if (x && typeof x === "object") { const vs = Object.values(x); for (let i = vs.length - 1; i >= 0; i--) stack.push(vs[i]); }
  }
  return out;
}

/**
 * Placeholders left anywhere in the kept content. The kernel's own detector finds the well-formed
 * [ADD: ...] ones (the same count the Library shows for the fields it reads); the second pattern
 * catches damaged ones it misses ("[ADD phone", one broken over two lines), because one of those
 * on a live page is just as bad. A Markdown link whose text starts with "ADD" is left alone.
 */
export function placeholdersIn(final: unknown): string[] {
  const text = allStrings(final).join("\n\n");
  const good = kernelPlaceholders(text);
  let rest = text;
  for (const g of good) rest = rest.split(g).join(" ");
  const loose = [...rest.matchAll(/\[\s*(?:ADD\b|[Aa]dd\s*:)[^\]]{0,120}(\]\()?/g)].filter((m) => !m[1]).map((m) => m[0].replace(/\s+/g, " ").trim());
  return Array.from(new Set([...good, ...loose]));
}

/** Reviewer findings that block a YMYL asset (Part K writes them with these prefixes in the fix text). */
export const ymylFindings = (review: any): any[] => arr(review?.issues).filter((i) => i && /^\s*\[YMYL\b/i.test(String(i.fix ?? "")));

export interface AssetFacts {
  title: string; keyword: string; assetType: string; typeName: string; status: string; edited: boolean; improve: boolean; published: boolean;
  overall: number | null; scores: Record<string, number>;
  placeholders: number; claims: number; checks: number; checksHigh: number; ymyl: number; words: number; reviewMinutes: number;
  similarity: { score: number; keyword: string } | null; competitorSimilarity: Array<{ url: string; score: number }>;
}

/** The parts of the display summary that come from the asset itself. Never throws on odd data. */
export function assetFacts(asset: any): AssetFacts {
  const K = pureKernel();
  const f = asset?.final ?? {}; const r = keptReview(asset) ?? {};
  const placeholders = placeholdersIn(f).length;
  const claims = strs(r.inventedClaims).length;
  const lint = arr(asset?.lint).filter((i) => i && typeof i === "object" && i.severity !== "info");
  const words = K.util.wordCount(K.MD.plain(typeof f.markdown === "string" ? f.markdown : ""));
  const sim = asset?.similarity;
  const scores: Record<string, number> = {};
  for (const [k, v] of Object.entries(r.scores && typeof r.scores === "object" ? r.scores : {})) if (num(v) !== null) scores[k.slice(0, 30)] = v as number;
  const type = String(asset?.assetType ?? "");
  return {
    title: String(f.h1 || f.titleTag || asset?.keyword || "Untitled").slice(0, 200), keyword: String(asset?.keyword ?? "").slice(0, 200),
    assetType: type, typeName: K.Types.isBuiltin(type) ? String(K.Types.get(type, {}).name) : type, status: String(asset?.status ?? "").slice(0, 60),
    edited: asset?.edited === true, improve: asset?.kind === "improve", published: asset?.published === true,
    overall: num(asset?.after) ?? num(r.overall), scores,
    placeholders, claims, checks: lint.length, checksHigh: lint.filter((i) => i.severity === "high").length, ymyl: ymylFindings(r).length, words,
    reviewMinutes: Math.max(2, Math.ceil(words / 200 + placeholders + claims)),
    similarity: sim && num(sim.score) !== null && sim.id ? { score: sim.score, keyword: String(sim.keyword ?? "").slice(0, 200) } : null,
    competitorSimilarity: arr(r.competitorSimilarity).filter((c) => c && num(c.score) !== null).slice(0, 5).map((c) => ({ url: String(c.url ?? "").slice(0, 300), score: c.score })),
  };
}

/* ------------------------------------------------------------------ the approved list, SERP summary and cost of a client's keywords */

const KW_SQL = (c: string) => `lower(btrim(regexp_replace(${c}, '\\s+', ' ', 'g')))`;

/** Keywords on the client's approved target list, or null when no list is approved yet. */
export async function approvedKeywords(q: Queryable, clientId: string): Promise<Set<string> | null> {
  const l = await q.query("SELECT id FROM target_lists WHERE client_id = $1 AND status = 'approved' ORDER BY version DESC LIMIT 1", [clientId]);
  if (!l.rowCount) return null;
  const k = await q.query("SELECT keyword FROM target_keywords WHERE client_id = $1 AND list_id = $2 AND keep", [clientId, l.rows[0].id]);
  return new Set(k.rows.map((x) => normKeyword(x.keyword)));
}

/** The newest live-SERP snapshot for each keyword (or for one). */
export async function serpSummaries(q: Queryable, clientId: string, keyword?: string): Promise<Map<string, { summary: string; fetchedAt: Date }>> {
  const r = await q.query(
    `SELECT DISTINCT ON (${KW_SQL("keyword")}) ${KW_SQL("keyword")} AS kw, summary, fetched_at FROM serp_snapshots
      WHERE client_id = $1 AND summary IS NOT NULL ${keyword === undefined ? "" : `AND ${KW_SQL("keyword")} = $2`} ORDER BY ${KW_SQL("keyword")}, fetched_at DESC, id DESC`,
    keyword === undefined ? [clientId] : [clientId, normKeyword(keyword)]);
  return new Map(r.rows.map((x) => [x.kw, { summary: String(x.summary), fetchedAt: x.fetched_at }]));
}

const firstLines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 3).join("\n").slice(0, 400);

/* ------------------------------------------------------------------ sync */

/** Raise when assetFacts() changes, so stored summaries are rebuilt. */
const SUMMARY_VERSION = 1;
const LIST_REVIEW_MINUTES = 5;

export const lockInbox = (c: Queryable, clientId: string) => c.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["inbox:" + clientId]);

/**
 * q: a pool that can see the client (the request's or the job's own scope); everything runs through
 * it on one connection. sys is accepted for callers that have both and isn't needed.
 * opts.mk: with the key, an item marked approved goes back to open unless its approval verifies,
 * signature included. Without it (the worker) the same check runs except for the signature; the
 * next time the page is opened it is checked in full.
 */
export async function syncInbox(q: pg.Pool, _sys: pg.Pool, clientId: string, opts: { mk?: MasterKey } = {}): Promise<{ added: number; reopened: number; updated: number; removed: number }> {
  return withTx(q, async (c) => {
    await lockInbox(c, clientId);
    return syncLocked(c, clientId, opts);
  });
}

/** syncInbox inside a transaction that already holds lockInbox (used after an edit). */
export async function syncLocked(c: pg.PoolClient, clientId: string, opts: { mk?: MasterKey } = {}): Promise<{ added: number; reopened: number; updated: number; removed: number }> {
  const out = { added: 0, reopened: 0, updated: 0, removed: 0 };
  // deleted assets and target lists (and replaced lists still waiting) leave the inbox; a list decided on the Strategy page is no longer open here
  out.removed += (await c.query("DELETE FROM inbox_items i WHERE client_id = $1 AND kind = 'asset' AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.id = i.ref_id AND a.client_id = i.client_id)", [clientId])).rowCount ?? 0;
  out.removed += (await c.query("DELETE FROM inbox_items i WHERE client_id = $1 AND kind = 'target_list' AND NOT EXISTS (SELECT 1 FROM target_lists t WHERE t.id::text = i.ref_id AND t.client_id = i.client_id AND (t.status <> 'superseded' OR i.status IN ('approved', 'rejected')))", [clientId])).rowCount ?? 0;
  await c.query(`UPDATE inbox_items i SET status = 'approved', snooze_until = NULL, decided_by = t.approved_by, decided_at = t.approved_at, updated_at = now()
                   FROM target_lists t WHERE i.client_id = $1 AND i.kind = 'target_list' AND t.id::text = i.ref_id AND t.client_id = i.client_id AND t.status = 'approved' AND i.status IN ('open', 'snoozed')`, [clientId]);
  // snoozed until now or earlier: back in the open list
  await c.query("UPDATE inbox_items SET status = 'open', snooze_until = NULL, updated_at = now() WHERE client_id = $1 AND status = 'snoozed' AND (snooze_until IS NULL OR snooze_until <= now())", [clientId]);

  // The stamp says which stored asset the summary was made from, so unchanged assets aren't read again.
  const assets = (await c.query(
    `SELECT a.id, a.keyword, a.version || '/' || extract(epoch FROM a.updated_at)::text AS stamp FROM assets a
      WHERE a.client_id = $1 AND jsonb_typeof(a.data->'final') = 'object' ORDER BY a.created_at, a.id`, [clientId])).rows as Array<{ id: string; keyword: string; stamp: string }>;
  if (!assets.length) return out;
  const items = new Map((await c.query("SELECT id, ref_id, status, content_sha256, data FROM inbox_items WHERE client_id = $1 AND kind = 'asset'", [clientId])).rows.map((r) => [r.ref_id as string, r]));
  const listed = await approvedKeywords(c, clientId);
  const serp = await serpSummaries(c, clientId);
  const jobs = new Map<string, Array<{ id: string; mock: boolean }>>();
  for (const j of (await c.query("SELECT id, asset_id, mock FROM jobs WHERE client_id = $1 AND asset_id IS NOT NULL ORDER BY created_at, id", [clientId])).rows) jobs.set(j.asset_id, [...(jobs.get(j.asset_id) ?? []), { id: j.id, mock: j.mock }]);
  const costs = new Map((await c.query("SELECT job_id, sum(cost_usd)::float AS s FROM llm_calls WHERE client_id = $1 AND job_id IS NOT NULL GROUP BY job_id", [clientId])).rows.map((r) => [r.job_id as string, Number(r.s)]));

  for (const a of assets) {
    const item: any = items.get(a.id) ?? null; const prev = item?.data && typeof item.data === "object" ? item.data : {};
    let sha: string = item?.content_sha256; let facts: any;
    const stamp = `${SUMMARY_VERSION}:${a.stamp}`;
    if (item && prev.stamp === stamp && sha) facts = prev;
    else {
      const data = (await c.query("SELECT data FROM assets WHERE id = $1 AND client_id = $2", [a.id, clientId])).rows[0]?.data;
      try { sha = assetContentSha(data); facts = assetFacts(data); } catch { continue; } // unreadable content: nothing to approve
    }
    // Job ids are remembered on the item, because "Clear finished" deletes the job rows but not their recorded costs.
    const own = jobs.get(a.id) ?? [];
    const jobIds = Array.from(new Set([...arr(prev.jobIds).map(String), ...own.map((j) => j.id)]));
    const s = serp.get(normKeyword(a.keyword));
    const known = jobIds.filter((id) => costs.has(id));
    const data: any = {
      ...facts, stamp, jobIds, mock: own.length ? own[own.length - 1].mock : prev.mock === true,
      costUsd: known.length ? Math.round(known.reduce((t, id) => t + costs.get(id)!, 0) * 1e6) / 1e6 : null,
      serp: s ? firstLines(s.summary) : null, onApprovedList: listed ? listed.has(normKeyword(a.keyword)) : null, stale: prev.stale ?? null,
    };

    const v = await approvalState(c, clientId, a.id, sha, opts.mk);
    if (!item) {
      if (v.ok) continue; // already approved for this content: nothing waits
      if (v.reason === "hash_changed") data.stale = "hash_changed";
      await c.query(`INSERT INTO inbox_items (client_id, kind, ref_id, status, content_sha256, data) VALUES ($1, 'asset', $2, 'open', $3, $4)
                       ON CONFLICT (client_id, kind, ref_id) DO NOTHING`, [clientId, a.id, sha, data]);
      out.added++; continue;
    }
    const changed = item.content_sha256 !== sha;
    let status: string = item.status;
    if (changed) { status = "open"; data.stale = v.ok || v.reason === "none" ? null : v.reason; }
    if (v.ok && opts.mk) { status = "approved"; data.stale = null; }
    else if (!v.ok && status === "approved" && !(v.reason === "expired" && facts.published)) { status = "open"; data.stale = v.reason; }
    if (status === item.status && !changed && same(data, prev)) continue;
    // the last reject reason stays on a reopened item, so the next reader can check it was dealt with
    const reopen = status === "open" && item.status !== "open";
    await c.query(
      `UPDATE inbox_items SET status = $2, content_sha256 = $3, data = $4, updated_at = now(),
              snooze_until = CASE WHEN $2 = 'snoozed' THEN snooze_until END,
              decided_by = CASE WHEN $5 THEN NULL ELSE decided_by END, decided_at = CASE WHEN $5 THEN NULL ELSE decided_at END WHERE id = $1`,
      [item.id, status, sha, data, reopen]);
    if (reopen) out.reopened++; else out.updated++;
  }
  return out;
}

/** jsonb doesn't keep key order, so compare with sorted keys. */
const sortKeys = (v: any): any => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const same = (a: any, b: any) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

async function approvalState(c: Queryable, clientId: string, assetId: string, sha: string, mk?: MasterKey): Promise<{ ok: boolean; reason?: string }> {
  if (mk) { const v = await verifyApproval(c, mk, { clientId, itemType: "asset", itemId: assetId, contentSha256: sha }); return v.ok ? { ok: true } : v; }
  const r = await c.query(
    `SELECT content_sha256 = $3 AS same, revoked_at IS NOT NULL AS revoked, expires_at <= now() AS expired FROM approvals
      WHERE client_id = $1 AND item_type = 'asset' AND item_id = $2 ORDER BY approved_at DESC, id DESC`, [clientId, assetId, sha]);
  if (!r.rowCount) return { ok: false, reason: "none" };
  const m = r.rows.filter((x) => x.same);
  if (!m.length) return { ok: false, reason: "hash_changed" };
  if (m.some((x) => !x.revoked && !x.expired)) return { ok: true };
  return { ok: false, reason: m[0].revoked ? "revoked" : "expired" };
}

/* ------------------------------------------------------------------ the list */

export interface InboxItem { id: number; clientId: string; clientName: string; kind: string; refId: string; status: string; createdAt: Date; updatedAt: Date; snoozeUntil: Date | null; rejectReason: string | null; decidedBy: string | null; decidedAt: Date | null; contentSha256: string | null; data: any }

const ITEM_SQL = `SELECT i.*, c.name AS client_name FROM inbox_items i JOIN clients c ON c.id = i.client_id`;
const toItem = (r: any): InboxItem => ({
  id: Number(r.id), clientId: r.client_id, clientName: r.client_name, kind: r.kind, refId: r.ref_id, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
  snoozeUntil: r.snooze_until, rejectReason: r.reject_reason, decidedBy: r.decided_by, decidedAt: r.decided_at, contentSha256: r.content_sha256, data: r.data && typeof r.data === "object" ? r.data : {},
});

export async function getItem(q: Queryable, id: number): Promise<InboxItem | null> {
  const r = await q.query(`${ITEM_SQL} WHERE i.id = $1`, [id]);
  return r.rowCount ? toItem(r.rows[0]) : null;
}
export async function listItems(q: Queryable, f: { status: string; clientId?: string; kind?: string }): Promise<InboxItem[]> {
  const w = ["i.status = $1"]; const p: any[] = [f.status];
  if (f.clientId) { p.push(f.clientId); w.push(`i.client_id = $${p.length}`); }
  if (f.kind) { p.push(f.kind); w.push(`i.kind = $${p.length}`); }
  return (await q.query(`${ITEM_SQL} WHERE ${w.join(" AND ")} ORDER BY i.id`, p)).rows.map(toItem).sort(byFindings);
}

const n = (v: unknown) => num(v) ?? 0;
export const reviewMinutes = (i: InboxItem) => num(i.data.reviewMinutes) ?? (i.kind === "target_list" ? LIST_REVIEW_MINUTES : 2);
/** Concrete findings first: listed claims, then placeholders, then automatic checks, then the lowest score (a rough guide only, D-051). */
export function byFindings(a: InboxItem, b: InboxItem): number {
  return n(b.data.claims) - n(a.data.claims) || n(b.data.placeholders) - n(a.data.placeholders) || n(b.data.checks) - n(a.data.checks)
    || (num(a.data.overall) ?? Infinity) - (num(b.data.overall) ?? Infinity) || a.id - b.id || 0;
}
