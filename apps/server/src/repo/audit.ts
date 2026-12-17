/**
 * Audit log writer (guardrail 6). Insert-only: the database refuses UPDATE, DELETE and
 * TRUNCATE on this table for every role (migration 0003), and the app role holds only INSERT
 * and SELECT. Never put secrets or full content here: content is recorded as its SHA-256.
 */
import { createHash } from "node:crypto";
import type pg from "pg";

export interface AuditEntry {
  actorType: "user" | "job" | "agent" | "system";
  actorId?: string | null;
  action: string;
  clientId?: string | null;
  target?: string | null;
  reason?: string | null;
  inputs?: unknown;
  outputs?: unknown;
  costUsd?: number | null;
  approvedBy?: string | null;
  contentSha256?: string | null;
  ip?: string | null;
}

export const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
/** Stable hash of a JSON document (key order doesn't matter). */
export function docSha256(doc: unknown): string {
  const stable = (v: any): any => (Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
  return sha256(JSON.stringify(stable(doc)));
}

const SECRETISH = /pass(word)?|secret|token|api[_-]?key|authorization|cookie|totp|recovery/i;
/** Drops anything that looks like a secret from what gets logged. */
export function redact(v: unknown, depth = 0): unknown {
  if (depth > 6) return "[…]";
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redact(x, depth + 1));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRETISH.test(k) ? "[redacted]" : redact(x, depth + 1)]));
  }
  if (typeof v === "string" && v.length > 500) return v.slice(0, 500) + "…";
  return v;
}

export async function audit(q: pg.Pool | pg.PoolClient, e: AuditEntry): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (actor_type, actor_id, action, client_id, target, reason, inputs, outputs, cost_usd, approved_by, content_sha256, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [e.actorType, e.actorId ?? null, e.action, e.clientId ?? null, e.target ?? null, e.reason ?? null,
      e.inputs === undefined ? null : JSON.stringify(redact(e.inputs)), e.outputs === undefined ? null : JSON.stringify(redact(e.outputs)),
      e.costUsd ?? null, e.approvedBy ?? null, e.contentSha256 ?? null, e.ip ?? null],
  );
}

export async function recentAudit(q: pg.Pool, opts: { limit?: number; clientId?: string; action?: string } = {}): Promise<any[]> {
  const where: string[] = []; const params: any[] = [];
  if (opts.clientId) { params.push(opts.clientId); where.push(`client_id = $${params.length}`); }
  if (opts.action) { params.push(opts.action + "%"); where.push(`action LIKE $${params.length}`); }
  params.push(Math.min(1000, Math.max(1, opts.limit ?? 200)));
  const r = await q.query(`SELECT id, at, actor_type, actor_id, action, client_id, target, reason, inputs, outputs, cost_usd, approved_by, content_sha256, ip
                           FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT $${params.length}`, params);
  return r.rows;
}
