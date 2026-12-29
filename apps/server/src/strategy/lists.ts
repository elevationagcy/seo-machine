/**
 * Target keyword lists (build prompt 8.2): reading them, their content hash, the inbox entry of a draft,
 * rank tracking after approval, and the keyword runway. No imports from data/sync.ts, which imports this file.
 */
import type pg from "pg";
import { sha256 } from "../repo/audit.js";
import { normKeyword } from "./keywords.js";

type Q = pg.Pool | pg.PoolClient;

export const ACTIONS = ["new", "improve", "skip"] as const;
export type Action = (typeof ACTIONS)[number];
export const INTENTS = ["informational", "commercial", "transactional", "navigational", "local"] as const;
export type Intent = (typeof INTENTS)[number];
export type KeywordSource = "profile" | "gsc" | "ai" | "manual";
export const MONEY_MIN = 6;
export const MONEY_MAX = 12;
export const RUNWAY_WARN = 10;

export interface TargetList {
  id: number; clientId: string; version: number; status: "draft" | "approved" | "superseded";
  createdAt: string; createdBy: string | null; approvedAt: string | null; approvedBy: string | null; summary: any;
}
export interface TargetKeyword {
  id: number; keyword: string; source: KeywordSource; intent: Intent | null; volume: number | null; difficulty: number | null;
  position: number | null; mappedUrl: string | null; action: Action; assetType: string | null; money: boolean; keep: boolean;
  reason: string | null; data: any;
}

const toList = (r: any): TargetList => ({
  id: Number(r.id), clientId: r.client_id, version: r.version, status: r.status, createdAt: r.created_at, createdBy: r.created_by,
  approvedAt: r.approved_at, approvedBy: r.approved_by, summary: r.summary ?? {},
});
const toKeyword = (r: any): TargetKeyword => ({
  id: Number(r.id), keyword: r.keyword, source: r.source, intent: r.intent, volume: r.volume, difficulty: r.difficulty,
  position: r.position == null ? null : Number(r.position), mappedUrl: r.mapped_url, action: r.action, assetType: r.asset_type,
  money: r.money, keep: r.keep, reason: r.reason, data: r.data ?? {},
});

export async function currentApproved(q: Q, clientId: string): Promise<TargetList | null> {
  const r = await q.query("SELECT * FROM target_lists WHERE client_id = $1 AND status = 'approved' ORDER BY version DESC LIMIT 1", [clientId]);
  return r.rowCount ? toList(r.rows[0]) : null;
}
/** The draft that is open for a decision: the newest one, and only if it is newer than the approved version. */
export async function newestDraft(q: Q, clientId: string): Promise<TargetList | null> {
  const r = await q.query(
    `SELECT * FROM target_lists WHERE client_id = $1 AND status = 'draft'
        AND version > coalesce((SELECT max(version) FROM target_lists WHERE client_id = $1 AND status = 'approved'), 0)
      ORDER BY version DESC LIMIT 1`, [clientId]);
  return r.rowCount ? toList(r.rows[0]) : null;
}
/** One list, locked for a change when run inside a transaction. */
export async function lockList(c: pg.PoolClient, clientId: string, listId: number): Promise<TargetList | null> {
  const r = await c.query("SELECT * FROM target_lists WHERE id = $1 AND client_id = $2 FOR UPDATE", [listId, clientId]);
  return r.rowCount ? toList(r.rows[0]) : null;
}
export async function listKeywords(q: Q, clientId: string, listId: number): Promise<TargetKeyword[]> {
  return (await q.query("SELECT * FROM target_keywords WHERE list_id = $1 AND client_id = $2 ORDER BY id", [listId, clientId])).rows.map(toKeyword);
}

/* ------------------------------------------------------------------ content hash */
/**
 * What an approval signs: SHA-256 (hex) of the UTF-8 JSON array of the KEPT keywords, each as
 * [keyword, action, assetType or "", money], strings in NFC, sorted by keyword in code-unit order.
 * Volumes, positions, reasons and removed keywords are not part of it.
 */
export function listContentSha(rows: Array<Pick<TargetKeyword, "keyword" | "action" | "assetType" | "money" | "keep">>): string {
  const n = (s: string) => s.normalize("NFC");
  const kept = rows.filter((r) => r.keep).map((r) => [n(r.keyword), n(r.action), n(r.assetType ?? ""), !!r.money] as const);
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(JSON.stringify(kept));
}

/* ------------------------------------------------------------------ what other parts use */
export interface ApprovedList { id: number; version: number; keywords: Array<{ keyword: string; action: Action; assetType: string | null; mappedUrl: string | null; money: boolean }> }
/** The current approved list (kept keywords only), or null. */
export async function approvedList(q: Q, clientId: string): Promise<ApprovedList | null> {
  const l = await currentApproved(q, clientId);
  if (!l) return null;
  const kws = (await listKeywords(q, clientId, l.id)).filter((k) => k.keep);
  return { id: l.id, version: l.version, keywords: kws.map(({ keyword, action, assetType, mappedUrl, money }) => ({ keyword, action, assetType, mappedUrl, money })) };
}
/** Is a page for this keyword covered by the owner's approval? A kept keyword marked "skip" (no page wanted) is not. */
export async function isApprovedKeyword(q: Q, clientId: string, keyword: string): Promise<boolean> {
  const k = normKeyword(keyword);
  return !!k && !!(await approvedList(q, clientId))?.keywords.some((x) => x.keyword === k && x.action !== "skip");
}

export interface Runway { approvedVersion: number | null; count: number; total: number; low: boolean; keywords: string[] }
/** Approved keywords (new or improve) that have no asset yet. `low` is under 10; with no approved list it is false. */
export async function keywordRunway(q: Q, clientId: string): Promise<Runway> {
  const l = await approvedList(q, clientId);
  if (!l) return { approvedVersion: null, count: 0, total: 0, low: false, keywords: [] };
  const have = new Set((await q.query("SELECT keyword FROM assets WHERE client_id = $1", [clientId])).rows.map((r) => normKeyword(r.keyword)));
  const pages = l.keywords.filter((k) => k.action !== "skip");
  const open = pages.filter((k) => !have.has(k.keyword)).map((k) => k.keyword);
  return { approvedVersion: l.version, count: open.length, total: pages.length, low: open.length < RUNWAY_WARN, keywords: open };
}

/* ------------------------------------------------------------------ inbox entry of a draft */
export const counts = (rows: TargetKeyword[]) => {
  const kept = rows.filter((r) => r.keep);
  return { total: rows.length, kept: kept.length, new: kept.filter((r) => r.action === "new").length, improve: kept.filter((r) => r.action === "improve").length, money: kept.filter((r) => r.money).length };
};
/** Writes the draft's inbox item. `reopen` also puts it back to open (a new draft, or one that is the newest again). */
export async function putInboxItem(q: Q, list: TargetList, rows: TargetKeyword[], reopen = false): Promise<void> {
  const c = counts(rows);
  const data = {
    title: `Target keyword list, version ${list.version}`, counts: c, moneyKeywords: rows.filter((r) => r.keep && r.money).map((r) => r.keyword),
    reviewMinutes: Math.max(2, Math.ceil(c.kept / 10)), // about 6 seconds a keyword
  };
  await q.query(
    `INSERT INTO inbox_items (client_id, kind, ref_id, content_sha256, data) VALUES ($1, 'target_list', $2, $3, $4)
     ON CONFLICT (client_id, kind, ref_id) DO UPDATE SET content_sha256 = EXCLUDED.content_sha256, data = EXCLUDED.data, updated_at = now()
       ${reopen ? ", status = 'open', snooze_until = NULL, reject_reason = NULL, decided_by = NULL, decided_at = NULL" : ""}`,
    [list.clientId, String(list.id), listContentSha(rows), data]);
}
export async function decideInboxItem(q: Q, clientId: string, listId: number, status: "approved" | "rejected", by: string | null, reason: string | null = null): Promise<void> {
  await q.query(
    `UPDATE inbox_items SET status = $3, decided_by = $4, decided_at = now(), reject_reason = $5, snooze_until = NULL, updated_at = now()
      WHERE client_id = $1 AND kind = 'target_list' AND ref_id = $2`, [clientId, String(listId), status, by, reason]);
}

/* ------------------------------------------------------------------ rank tracking after approval */
/**
 * Kept on the approved list's summary, because rank_keywords.source is "target" both for approved
 * keywords and for ones added by hand on the Data page:
 *   introduced  tracked only because this list has them (a later list without them stops them)
 *   hand        added by hand on the Data page (never stopped by an approval)
 *   stopped     stopped by an approval, not by the owner (so a later draft may propose them again)
 */
export interface Tracking { introduced: string[]; hand: string[]; stopped: string[] }
const trackingOf = (l: TargetList | null): Tracking => ({ introduced: l?.summary?.tracking?.introduced ?? [], hand: l?.summary?.tracking?.hand ?? [], stopped: l?.summary?.tracking?.stopped ?? [] });

/** Keywords the owner added or stopped on the Data page since a time, from the audit log. */
async function ownerKeywordActions(sys: Q, clientId: string, action: "add" | "stop", since: string | null): Promise<Set<string>> {
  const r = await sys.query("SELECT inputs FROM audit_log WHERE client_id = $1 AND action = $2 AND ($3::timestamptz IS NULL OR at > $3)", [clientId, `data.keywords.${action}`, since]);
  return new Set(r.rows.flatMap((x) => (Array.isArray(x.inputs?.keywords) ? x.inputs.keywords : []).map(normKeyword)));
}

/** Keywords whose tracking the OWNER stopped (an approval also sets rank_keywords.active = false; those don't count). */
export async function ownerStopped(q: Q, sys: Q, clientId: string): Promise<Set<string>> {
  const cur = await currentApproved(q, clientId);
  const byApproval = new Set(trackingOf(cur).stopped);
  const since = byApproval.size ? await ownerKeywordActions(sys, clientId, "stop", cur!.approvedAt) : new Set<string>();
  const off = (await q.query("SELECT keyword FROM rank_keywords WHERE client_id = $1 AND NOT active", [clientId])).rows.map((r) => r.keyword as string);
  return new Set(off.filter((k) => !byApproval.has(k) || since.has(k)));
}

/** Makes rank tracking cover the approved set. Runs inside the approval's transaction; `prev` is the version being replaced. */
export async function applyTracking(c: pg.PoolClient, clientId: string, kept: string[], prev: TargetList | null): Promise<Tracking & { stoppedNow: number }> {
  const before = trackingOf(prev);
  const introduced = new Set(before.introduced), hand = new Set(before.hand), want = new Set(kept);
  const added = await ownerKeywordActions(c, clientId, "add", prev?.approvedAt ?? null);
  const rows = (await c.query("SELECT keyword, source, active FROM rank_keywords WHERE client_id = $1", [clientId])).rows as Array<{ keyword: string; source: string; active: boolean }>;
  const byHand = rows.filter((r) => r.active && (hand.has(r.keyword) || added.has(r.keyword) || (r.source === "target" && !introduced.has(r.keyword)))).map((r) => r.keyword);
  const handNow = new Set(byHand);
  const stop = rows.filter((r) => r.active && !want.has(r.keyword) && !handNow.has(r.keyword)).map((r) => r.keyword);
  await c.query(
    `INSERT INTO rank_keywords (client_id, keyword, source) SELECT $1, k, 'target' FROM unnest($2::text[]) AS k
     ON CONFLICT (client_id, keyword) DO UPDATE SET active = true, source = 'target'`, [clientId, kept]);
  if (stop.length) await c.query("UPDATE rank_keywords SET active = false WHERE client_id = $1 AND keyword = ANY($2::text[])", [clientId, stop]);
  const active = new Set(rows.filter((r) => r.active).map((r) => r.keyword));
  const stopped = [...new Set([...before.stopped.filter((k) => !active.has(k) && !want.has(k)), ...stop])];
  return { introduced: kept.filter((k) => !handNow.has(k)), hand: byHand, stopped, stoppedNow: stop.length };
}

/**
 * The daily refresh (data/sync.ts) once a list is approved: tracking is the approved set plus what the owner
 * added by hand, so nothing is added from Search Console or the profile. A missing approved keyword is put
 * back; one the owner stopped on the Data page stays stopped. Null when no list is approved yet.
 */
export async function refreshApprovedTracking(q: Q, clientId: string): Promise<{ added: number; total: number } | null> {
  const l = await approvedList(q, clientId);
  if (!l) return null;
  const r = await q.query("INSERT INTO rank_keywords (client_id, keyword, source) SELECT $1, k, 'target' FROM unnest($2::text[]) AS k ON CONFLICT DO NOTHING", [clientId, l.keywords.map((k) => k.keyword)]);
  const total = Number((await q.query("SELECT count(*)::int AS n FROM rank_keywords WHERE client_id = $1 AND active", [clientId])).rows[0].n);
  return { added: r.rowCount ?? 0, total };
}
