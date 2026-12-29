/**
 * Approval records (build prompt guardrail 3; docs/PHASE-3-SPEC.md C.1).
 *
 * An approval says "this owner, who passed 2FA at this time, approved exactly this content, and
 * the approval is good until this time". The row is signed with a key derived from MASTER_KEY, so
 * someone who can write to the database but doesn't have the key can't create an approval, move
 * one to another item or client, change its hash or extend it. Phase 4's publish gate calls
 * verifyApproval() with the hash of the content it is about to publish.
 *
 * This module decides nothing about roles on a request or about placeholders and fact checks:
 * the routes do that before they call recordApproval(). It does refuse a stale 2FA time and an
 * approver who isn't an active owner, so no caller can get those two wrong. Callers write the
 * audit entry.
 */
import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { TWOFA_FRESH_MS } from "../auth/users.js";
import type { MasterKey } from "../crypto/envelope.js";

/** How long an approval is valid (guardrail 3d). */
export const APPROVAL_VALID_MS = 72 * 3600 * 1000;
/** HKDF info string, and the first field of the signed string. Change it only with a new format. */
const VERSION = "seo-approval-v1";
/** Allowance for a clock that is slightly ahead (the 2FA time comes from Postgres, now from Node). */
const CLOCK_SKEW_MS = 60_000;
const SHA_RE = /^[0-9a-f]{64}$/;

/** A pool (all clients or scoped to some) or a connection inside a transaction. Row-level security applies either way. */
export type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

export interface Approval {
  id: number; clientId: string; itemType: string; itemId: string; contentSha256: string;
  /** Times are ISO 8601 strings, exactly as signed. */
  approvedBy: string; approvedAt: string; twofaAt: string; expiresAt: string;
  withEdits: boolean; revokedAt: string | null; revokedReason: string | null; signature: string;
}
export interface ItemRef { clientId: string; itemType: string; itemId: string }
export type ApprovalReason = "none" | "expired" | "revoked" | "hash_changed" | "bad_signature";
export type Verification = { ok: true; approval: Approval } | { ok: false; reason: ApprovalReason };

export class ApprovalError extends Error {
  constructor(public code: "stale_2fa" | "not_owner" | "bad_input" | "storage", message: string) { super(message); }
}

/* ------------------------------------------------------------------ content hash */

/** JSON with sorted keys and NFC-normalised string values. Array order counts; undefined values are left out, as in JSON. */
export function canonicalJson(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v.normalize("NFC"));
  if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x === undefined ? null : x)).join(",") + "]";
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k])).join(",") + "}";
  }
  return JSON.stringify(v ?? null);
}

/**
 * SHA-256 (hex) of an asset's kept content: canonicalJson(asset.final) and nothing else. Scores,
 * history, status and notes are not part of it, so only a change to what would be published
 * changes the hash. Throws when the asset has no kept content.
 */
export function assetContentSha(asset: any): string {
  const final = asset?.final;
  if (!final || typeof final !== "object" || Array.isArray(final)) throw new ApprovalError("bad_input", "This asset has no kept content to hash");
  return createHash("sha256").update(canonicalJson(final), "utf8").digest("hex");
}

/* ------------------------------------------------------------------ signature */

/** The only place that touches the master key's bytes here (envelope.ts exposes them only as _raw()). */
function deriveApprovalKey(mk: MasterKey): Buffer {
  return Buffer.from(hkdfSync("sha256", mk._raw(), Buffer.alloc(0), VERSION, 32));
}

type Signed = Pick<Approval, "clientId" | "itemType" | "itemId" | "contentSha256" | "approvedBy" | "approvedAt" | "twofaAt" | "expiresAt" | "withEdits">;

/** A JSON array: every field is quoted and escaped, so no id can be crafted to run into the next field. */
export function approvalCanonicalString(a: Signed): string {
  return JSON.stringify([VERSION, a.clientId, a.itemType, a.itemId, a.contentSha256, a.approvedBy, a.approvedAt, a.twofaAt, a.expiresAt, a.withEdits]);
}

const sign = (mk: MasterKey, a: Signed): string => createHmac("sha256", deriveApprovalKey(mk)).update(approvalCanonicalString(a), "utf8").digest("hex");

function signatureOk(mk: MasterKey, a: Approval): boolean {
  if (!SHA_RE.test(a.signature)) return false;
  return timingSafeEqual(Buffer.from(a.signature, "hex"), Buffer.from(sign(mk, a), "hex"));
}

/* ------------------------------------------------------------------ rows */

/** Times come back as text with microseconds, so they don't depend on a driver's date parsing and no sub-millisecond change goes unseen. */
const isoCol = (c: string) => `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`;
const COLS = `id, client_id, item_type, item_id, content_sha256, approved_by, ${isoCol("approved_at")}, ${isoCol("twofa_at")}, ${isoCol("expires_at")}, with_edits, ${isoCol("revoked_at")}, (approvals.revoked_at IS NOT NULL) AS revoked, revoked_reason, signature`;
/** ".123000Z" -> ".123Z" (what was signed); anything finer than a millisecond is left as it is and fails the signature. */
const ms = (t: string | null) => (t ?? "not a date").replace(/(\.\d{3})000Z$/, "$1Z"); // to_char gives NULL for 'infinity'

function toApproval(r: any): Approval {
  return {
    id: Number(r.id), clientId: r.client_id, itemType: r.item_type, itemId: r.item_id, contentSha256: r.content_sha256,
    approvedBy: r.approved_by, approvedAt: ms(r.approved_at), twofaAt: ms(r.twofa_at), expiresAt: ms(r.expires_at),
    withEdits: r.with_edits, revokedAt: r.revoked ? ms(r.revoked_at) : null, revokedReason: r.revoked_reason, signature: r.signature,
  };
}

/* ------------------------------------------------------------------ record, verify, revoke */

/**
 * Store a signed approval, valid for 72 hours, and return the inserted row.
 * Throws ApprovalError when the 2FA time is missing, in the future or more than 12 hours old, or
 * when userId isn't an active owner. Accepts a pool, or a connection inside the caller's transaction.
 */
export async function recordApproval(sys: Queryable, mk: MasterKey, a: ItemRef & {
  contentSha256: string; userId: string; twofaAt: string | Date | null | undefined; withEdits?: boolean;
}): Promise<Approval> {
  const now = Date.now();
  for (const f of ["clientId", "itemType", "itemId", "userId"] as const) if (typeof a[f] !== "string" || !a[f]) throw new ApprovalError("bad_input", `recordApproval: ${f} is required`);
  if (!SHA_RE.test(String(a.contentSha256))) throw new ApprovalError("bad_input", "recordApproval: contentSha256 must be a lower-case SHA-256 in hex");
  const twofa = a.twofaAt ? new Date(a.twofaAt).getTime() : NaN;
  if (!Number.isFinite(twofa) || twofa > now + CLOCK_SKEW_MS || now - twofa > TWOFA_FRESH_MS) {
    throw new ApprovalError("stale_2fa", "Approving needs a two-step code entered within the last 12 hours. Confirm it's you, then approve again.");
  }
  const u = await sys.query("SELECT 1 FROM users WHERE id = $1 AND role = 'owner' AND NOT disabled", [a.userId]);
  if (!u.rowCount) throw new ApprovalError("not_owner", "Only an active owner can approve.");

  const f: Signed = {
    clientId: a.clientId, itemType: a.itemType, itemId: a.itemId, contentSha256: a.contentSha256, approvedBy: a.userId,
    approvedAt: new Date(now).toISOString(), twofaAt: new Date(twofa).toISOString(), expiresAt: new Date(now + APPROVAL_VALID_MS).toISOString(), withEdits: !!a.withEdits,
  };
  const r = await sys.query(
    `INSERT INTO approvals (client_id, item_type, item_id, content_sha256, approved_by, approved_at, twofa_at, expires_at, with_edits, signature)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${COLS}`,
    [f.clientId, f.itemType, f.itemId, f.contentSha256, f.approvedBy, f.approvedAt, f.twofaAt, f.expiresAt, f.withEdits, sign(mk, f)]);
  const row = toApproval(r.rows[0]);
  // What the database gives back must be what was signed; otherwise the approval would never verify.
  if (!signatureOk(mk, row)) {
    await sys.query("UPDATE approvals SET revoked_at = now(), revoked_reason = 'did not read back as signed' WHERE id = $1", [row.id]);
    throw new ApprovalError("storage", "The approval could not be stored exactly as signed. Nothing was approved.");
  }
  return row;
}

/**
 * Is there a valid approval of exactly this content? The newest one whose hash matches, that is
 * not revoked, not expired, and whose signature verifies. Otherwise the reason:
 *   none           nothing was ever approved for this item
 *   hash_changed   it was approved, but for different content
 *   revoked | bad_signature | expired   the state of the newest approval of this content
 */
export async function verifyApproval(sys: Queryable, mk: MasterKey, a: ItemRef & { contentSha256: string }): Promise<Verification> {
  const r = await sys.query(
    `SELECT ${COLS} FROM approvals WHERE client_id = $1 AND item_type = $2 AND item_id = $3 ORDER BY approvals.approved_at DESC, id DESC`,
    [a.clientId, a.itemType, a.itemId]);
  if (!r.rowCount) return { ok: false, reason: "none" };
  const same = r.rows.map(toApproval).filter((x) => x.contentSha256 === a.contentSha256);
  if (!same.length) return { ok: false, reason: "hash_changed" };
  const now = Date.now();
  const problem = (x: Approval): ApprovalReason | null =>
    x.revokedAt ? "revoked" : !signatureOk(mk, x) ? "bad_signature" : !(Date.parse(x.expiresAt) > now) ? "expired" : null;
  const good = same.find((x) => problem(x) === null);
  return good ? { ok: true, approval: good } : { ok: false, reason: problem(same[0])! };
}

/**
 * Withdraw every approval of an item. Returns how many were withdrawn. The signature is erased as
 * well: revoked_at isn't part of the signed string, and without this, clearing that one column in
 * the database would bring a withdrawn approval back to life.
 */
export async function revokeApprovals(sys: Queryable, a: ItemRef & { reason: string }): Promise<number> {
  const r = await sys.query(
    "UPDATE approvals SET revoked_at = now(), revoked_reason = $4, signature = 'revoked' WHERE client_id = $1 AND item_type = $2 AND item_id = $3 AND revoked_at IS NULL",
    [a.clientId, a.itemType, a.itemId, String(a.reason).slice(0, 500)]);
  return r.rowCount ?? 0;
}
