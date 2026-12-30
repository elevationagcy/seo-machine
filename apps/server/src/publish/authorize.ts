/**
 * The signed publish authorization of guardrail 3(d): this owner, who passed 2FA at this time,
 * looked at this draft and wants exactly this at exactly this address, within 72 hours, once.
 *
 * Signed with a key derived from MASTER_KEY (the same style as inbox/approvals.ts), so a row
 * written or changed by anything that only has the database never verifies. This file only
 * records, checks and withdraws rows; who may ask for one is decided in service.ts
 * (authorizePublish), and whether it is enough to publish in gate.ts.
 */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { MasterKey } from "../crypto/envelope.js";
import { PublishRefused } from "./settings.js";
import type { Q } from "./types.js";

export const AUTH_VALID_MS = 72 * 3600 * 1000;
/** HKDF info string and first signed field. Change it only with a new format. */
const VERSION = "seo-publish-auth-v1";
const SHA_RE = /^[0-9a-f]{64}$/;

export interface Authorization {
  id: number; clientId: string; publicationId: number; assetId: string; action: "publish" | "rollback";
  contentSha256: string; renderedSha256: string; targetUrl: string; draftRef: string; ownerId: string;
  /** ISO 8601, exactly as signed. */
  twofaAt: string; createdAt: string; expiresAt: string;
  usedAt: string | null; revokedAt: string | null; revokedReason: string | null; signature: string;
}
export type SignedFields = Omit<Authorization, "id" | "usedAt" | "revokedAt" | "revokedReason" | "signature">;

/** A JSON array: every field is quoted and escaped, so no value can run into the next one. */
export function authorizationString(a: SignedFields): string {
  return JSON.stringify([VERSION, a.clientId, a.publicationId, a.assetId, a.action, a.contentSha256, a.renderedSha256, a.targetUrl, a.draftRef, a.ownerId, a.twofaAt, a.createdAt, a.expiresAt]);
}
const sign = (mk: MasterKey, a: SignedFields): string =>
  createHmac("sha256", Buffer.from(hkdfSync("sha256", mk._raw(), Buffer.alloc(0), VERSION, 32))).update(authorizationString(a), "utf8").digest("hex");
export function signatureOk(mk: MasterKey, a: Authorization): boolean {
  return SHA_RE.test(a.signature) && timingSafeEqual(Buffer.from(a.signature, "hex"), Buffer.from(sign(mk, a), "hex"));
}

/** Times as text with microseconds, so a change of less than a millisecond doesn't go unseen (as in inbox/approvals.ts). */
const t = (c: string) => `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${c}`;
const COLS = `id, client_id, publication_id, asset_id, action, content_sha256, rendered_sha256, target_url, draft_ref, owner_id, ${["twofa_at", "created_at", "expires_at", "used_at", "revoked_at"].map(t).join(", ")},
  (publish_authorizations.used_at IS NOT NULL) AS used, (publish_authorizations.revoked_at IS NOT NULL) AS revoked, revoked_reason, signature`;
const ms = (v: string | null) => (v ?? "not a date").replace(/(\.\d{3})000Z$/, "$1Z"); // to_char gives NULL for 'infinity'
const toAuth = (r: any): Authorization => ({
  id: Number(r.id), clientId: r.client_id, publicationId: Number(r.publication_id), assetId: r.asset_id, action: r.action, contentSha256: r.content_sha256, renderedSha256: r.rendered_sha256,
  targetUrl: r.target_url, draftRef: r.draft_ref, ownerId: r.owner_id, twofaAt: ms(r.twofa_at), createdAt: ms(r.created_at), expiresAt: ms(r.expires_at),
  usedAt: r.used ? ms(r.used_at) : null, revokedAt: r.revoked ? ms(r.revoked_at) : null, revokedReason: r.revoked_reason, signature: r.signature,
});

export async function recordAuthorization(tx: Q, mk: MasterKey, a: Omit<SignedFields, "createdAt" | "expiresAt">, now: Date): Promise<Authorization> {
  if (!SHA_RE.test(a.contentSha256) || !SHA_RE.test(a.renderedSha256) || !a.draftRef || !a.targetUrl) throw new PublishRefused("bad_input", "There is nothing complete to authorize yet.");
  const f: SignedFields = { ...a, createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + AUTH_VALID_MS).toISOString() };
  const r = await tx.query(
    `INSERT INTO publish_authorizations (client_id, publication_id, asset_id, action, content_sha256, rendered_sha256, target_url, draft_ref, owner_id, twofa_at, created_at, expires_at, signature)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${COLS}`,
    [f.clientId, f.publicationId, f.assetId, f.action, f.contentSha256, f.renderedSha256, f.targetUrl, f.draftRef, f.ownerId, f.twofaAt, f.createdAt, f.expiresAt, sign(mk, f)]);
  const row = toAuth(r.rows[0]);
  if (!signatureOk(mk, row)) throw new Error("the publish authorization did not read back as signed"); // the caller's transaction is undone
  return row;
}

/** The newest authorization of a publication, whatever state it is in. */
export async function latestAuthorization(q: Q, clientId: string, publicationId: number, lock = false): Promise<Authorization | null> {
  const r = await q.query(`SELECT ${COLS} FROM publish_authorizations WHERE client_id = $1 AND publication_id = $2 ORDER BY id DESC LIMIT 1${lock ? " FOR UPDATE" : ""}`, [clientId, publicationId]);
  return r.rowCount ? toAuth(r.rows[0]) : null;
}

/** Single use. The signature is kept as evidence but no longer verifies, so clearing used_at in the database doesn't bring it back. */
export async function useAuthorization(tx: Q, a: Authorization, now: Date): Promise<void> {
  const r = await tx.query("UPDATE publish_authorizations SET used_at = $2, signature = 'used:' || signature WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL", [a.id, now.toISOString()]);
  if (r.rowCount !== 1) throw new Error("the publish authorization was already used or withdrawn");
}

/** Withdraw what hasn't been used. Erases the signature, for the reason given in revokeApprovals(). */
export async function revokeAuthorizations(tx: Q, a: { clientId: string; publicationId: number; reason: string }, now: Date): Promise<number> {
  const r = await tx.query("UPDATE publish_authorizations SET revoked_at = $3, revoked_reason = $4, signature = 'revoked' WHERE client_id = $1 AND publication_id = $2 AND revoked_at IS NULL AND used_at IS NULL",
    [a.clientId, a.publicationId, now.toISOString(), a.reason.slice(0, 500)]);
  return r.rowCount ?? 0;
}
