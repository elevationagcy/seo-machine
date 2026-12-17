/** Accounts and sessions. The users and sessions tables hold no client data, so they sit outside row-level security. */
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { MasterKey, open, seal, type Sealed } from "../crypto/envelope.js";
import { hashPassword } from "./password.js";

export type Role = "owner" | "editor" | "viewer";
export const ROLES: Role[] = ["owner", "editor", "viewer"];

export interface User {
  id: string; email: string; role: Role; mustChangePassword: boolean; has2fa: boolean; disabled: boolean;
  clients: "all" | string[];
}

export const SESSION_COOKIE = "seo_session";
export const PASSWORD_STAGE_MS = 10 * 60 * 1000;     // finish 2FA within 10 minutes of the password
export const IDLE_MS = 7 * 24 * 3600 * 1000;           // signed out after 7 days unused
export const ABSOLUTE_MS = 30 * 24 * 3600 * 1000;      // and after 30 days regardless
export const TWOFA_FRESH_MS = 12 * 3600 * 1000;        // approvals need 2FA within 12 hours (guardrail 3d)

const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex");
export const normEmail = (e: string) => String(e ?? "").trim().toLowerCase();
export const totpContext = (userId: string) => `user:${userId}:totp`;

function rowToUser(r: any, clients: string[]): User {
  return { id: r.id, email: r.email, role: r.role, mustChangePassword: r.must_change_password, has2fa: !!r.totp_secret_enc, disabled: r.disabled, clients: r.role === "owner" ? "all" : clients };
}

export async function getUserById(q: pg.Pool, id: string): Promise<User | null> {
  const r = await q.query("SELECT * FROM users WHERE id = $1", [id]);
  if (!r.rowCount) return null;
  const c = await q.query("SELECT client_id FROM user_client_access WHERE user_id = $1 ORDER BY client_id", [id]);
  return rowToUser(r.rows[0], c.rows.map((x) => x.client_id));
}

export async function getUserRowByEmail(q: pg.Pool, email: string): Promise<any | null> {
  const r = await q.query("SELECT * FROM users WHERE email = $1", [normEmail(email)]);
  return r.rows[0] ?? null;
}

export async function listUsers(q: pg.Pool): Promise<User[]> {
  const r = await q.query("SELECT * FROM users ORDER BY role, email");
  const acc = await q.query("SELECT user_id, client_id FROM user_client_access ORDER BY client_id");
  return r.rows.map((u) => rowToUser(u, acc.rows.filter((a) => a.user_id === u.id).map((a) => a.client_id)));
}

export async function countOwners(q: pg.Pool | pg.PoolClient, excludeId?: string): Promise<number> {
  const r = await q.query("SELECT count(*)::int AS n FROM users WHERE role = 'owner' AND NOT disabled AND id <> coalesce($1, '')", [excludeId ?? null]);
  return r.rows[0].n;
}

export async function createUser(q: pg.Pool, u: { email: string; role: Role; password: string; mustChangePassword?: boolean; clients?: string[] }): Promise<string> {
  if (!ROLES.includes(u.role)) throw new Error("unknown role");
  const email = normEmail(u.email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("that isn't an email address");
  const id = "usr_" + randomBytes(9).toString("base64url");
  await q.query("INSERT INTO users (id, email, role, password_hash, must_change_password) VALUES ($1, $2, $3, $4, $5)",
    [id, email, u.role, await hashPassword(u.password), !!u.mustChangePassword]);
  if (u.role !== "owner") for (const c of u.clients ?? []) await q.query("INSERT INTO user_client_access (user_id, client_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [id, c]);
  return id;
}

export async function setClientAccess(q: pg.Pool, userId: string, clients: string[]): Promise<void> {
  await q.query("DELETE FROM user_client_access WHERE user_id = $1", [userId]);
  for (const c of clients) await q.query("INSERT INTO user_client_access (user_id, client_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [userId, c]);
}

/* ---- 2FA secret, sealed with the master key ---- */
export function sealTotp(mk: MasterKey, userId: string, secretB32: string): string { return JSON.stringify(seal(mk, totpContext(userId), secretB32)); }
export function openTotp(mk: MasterKey, userId: string, enc: string): string { return open(mk, totpContext(userId), JSON.parse(enc) as Sealed); }

/* ---- sessions ---- */
export interface Session { id: string; userId: string; stage: "password" | "full"; twofaAt: string | null; createdAt: string; lastSeenAt: string }

export async function createSession(q: pg.Pool, userId: string, stage: "password" | "full", meta: { ip?: string; ua?: string }): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const ttl = stage === "password" ? PASSWORD_STAGE_MS : ABSOLUTE_MS;
  await q.query("INSERT INTO sessions (id, user_id, stage, expires_at, ip, user_agent) VALUES ($1, $2, $3, now() + ($4 || ' milliseconds')::interval, $5, $6)",
    [tokenHash(token), userId, stage, String(ttl), meta.ip ?? null, (meta.ua ?? "").slice(0, 200)]);
  return token;
}

export async function getSession(q: pg.Pool, token: string | undefined): Promise<Session | null> {
  if (!token || token.length > 100) return null;
  const r = await q.query(
    `UPDATE sessions SET last_seen_at = now()
      WHERE id = $1 AND expires_at > now() AND (stage = 'password' OR last_seen_at > now() - ($2 || ' milliseconds')::interval)
      RETURNING id, user_id, stage, twofa_at, created_at, last_seen_at`, [tokenHash(token), String(IDLE_MS)]);
  if (!r.rowCount) return null;
  const x = r.rows[0];
  return { id: x.id, userId: x.user_id, stage: x.stage, twofaAt: x.twofa_at ? x.twofa_at.toISOString() : null, createdAt: x.created_at.toISOString(), lastSeenAt: x.last_seen_at.toISOString() };
}

/** After 2FA: the password-stage session is replaced by a new full session (new token, so a stolen pre-2FA cookie is useless). */
export async function upgradeSession(q: pg.Pool, oldToken: string, userId: string, meta: { ip?: string; ua?: string }): Promise<string> {
  await q.query("DELETE FROM sessions WHERE id = $1", [tokenHash(oldToken)]);
  const token = await createSession(q, userId, "full", meta);
  await q.query("UPDATE sessions SET twofa_at = now() WHERE id = $1", [tokenHash(token)]);
  return token;
}

export async function deleteSession(q: pg.Pool, token: string): Promise<void> { await q.query("DELETE FROM sessions WHERE id = $1", [tokenHash(token)]); }
export async function deleteUserSessions(q: pg.Pool | pg.PoolClient, userId: string, exceptToken?: string): Promise<void> {
  await q.query("DELETE FROM sessions WHERE user_id = $1 AND id <> coalesce($2, '')", [userId, exceptToken ? tokenHash(exceptToken) : null]);
}
export async function purgeExpiredSessions(q: pg.Pool): Promise<number> {
  const r = await q.query("DELETE FROM sessions WHERE expires_at < now() OR (stage = 'full' AND last_seen_at < now() - ($1 || ' milliseconds')::interval)", [String(IDLE_MS)]);
  return r.rowCount ?? 0;
}
export const twofaFresh = (s: Session | null) => !!s && s.stage === "full" && !!s.twofaAt && Date.now() - Date.parse(s.twofaAt) < TWOFA_FRESH_MS;
