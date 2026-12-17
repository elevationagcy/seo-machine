/** Test helpers: users and signed-in sessions without going through the sign-in pages. */
import type { FastifyInstance, InjectOptions } from "fastify";
import type pg from "pg";
import { MasterKey } from "../../src/crypto/envelope.js";
import { createSession, createUser, sealTotp, type Role } from "../../src/auth/users.js";
import { newTotpSecret } from "../../src/auth/totp.js";
import { scoped } from "../../src/db/client.js";

export const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
export const testMk = () => MasterKey.fromBase64(TEST_MASTER_KEY);

export interface TestUser { id: string; email: string; token: string; totpSecret: string; password: string }

/** A user with 2FA set up and a full session (2FA verified now). */
export async function makeUser(appRaw: pg.Pool, role: Role, opts: { email?: string; clients?: string[]; password?: string } = {}): Promise<TestUser> {
  const sys = scoped(appRaw, "all");
  const email = opts.email ?? `${role}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const password = opts.password ?? "a long test password 123";
  const id = await createUser(sys, { email, role, password, clients: opts.clients });
  const totpSecret = newTotpSecret();
  await sys.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [id, sealTotp(testMk(), id, totpSecret)]);
  const token = await createSession(sys, id, "full", {});
  await sys.query("UPDATE sessions SET twofa_at = now() WHERE user_id = $1", [id]);
  return { id, email, token, totpSecret, password };
}

/** Inject requests as a signed-in user, from this site's own origin. */
export function as(app: FastifyInstance, token: string | null) {
  return {
    inject: (o: InjectOptions | any) => app.inject({ ...o, headers: { origin: "http://localhost:80", ...(token ? { cookie: `seo_session=${token}` } : {}), ...(o.headers ?? {}) } }),
    close: () => app.close(),
  };
}
