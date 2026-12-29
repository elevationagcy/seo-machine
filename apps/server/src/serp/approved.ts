/**
 * The client's current approved target list, read straight from the tables (the Strategy page in
 * src/strategy owns writing them).
 */
import type pg from "pg";
import { normKeyword } from "./text.js";

export interface ApprovedEntry { keyword: string; action: string; assetType: string | null; mappedUrl: string | null; money: boolean; reason: string | null }
export interface ApprovedKeywords { listId: number; version: number; byKeyword: Map<string, ApprovedEntry> }

export async function currentApprovedKeywords(q: pg.Pool, clientId: string): Promise<ApprovedKeywords | null> {
  const l = await q.query("SELECT id, version FROM target_lists WHERE client_id = $1 AND status = 'approved' ORDER BY version DESC LIMIT 1", [clientId]);
  if (!l.rowCount) return null;
  const k = await q.query("SELECT keyword, action, asset_type, mapped_url, money, reason FROM target_keywords WHERE list_id = $1 AND client_id = $2 AND keep ORDER BY id", [l.rows[0].id, clientId]);
  const byKeyword = new Map<string, ApprovedEntry>();
  for (const r of k.rows) {
    const key = normKeyword(r.keyword);
    if (key && !byKeyword.has(key)) byKeyword.set(key, { keyword: r.keyword, action: r.action, assetType: r.asset_type, mappedUrl: r.mapped_url || null, money: r.money, reason: r.reason });
  }
  return { listId: Number(l.rows[0].id), version: l.rows[0].version, byKeyword };
}
