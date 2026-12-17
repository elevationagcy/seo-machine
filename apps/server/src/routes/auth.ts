/**
 * Sign-in with email + password + TOTP 2FA (build prompt section 4, "Auth").
 *
 *   /login       email and password  -> a short "password stage" session (10 minutes)
 *   /login/2fa   authenticator code or a recovery code -> a new, full session
 *   /setup/2fa   first sign-in: scan the QR code, confirm a code, save 10 recovery codes
 *
 * Cookies: HttpOnly, SameSite=Strict, Secure behind Caddy (HTTPS). Only the SHA-256 of a
 * session token is stored. Every state-changing request must come from this site's own
 * pages (Origin check), on top of SameSite. Failed attempts are rate-limited per IP and per
 * account. Every sign-in, failure and 2FA change is written to the audit log.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import QRCode from "qrcode";
import type { MasterKey } from "../crypto/envelope.js";
import { dummyVerify, hashPassword, passwordProblem, verifyPassword } from "../auth/password.js";
import { hashRecoveryCode, newRecoveryCodes, newTotpSecret, otpauthUri, verifyTotp } from "../auth/totp.js";
import {
  createSession, deleteSession, deleteUserSessions, getSession, getUserById, getUserRowByEmail, openTotp, sealTotp,
  SESSION_COOKIE, upgradeSession, PASSWORD_STAGE_MS, ABSOLUTE_MS, type Session, type User,
} from "../auth/users.js";
import { audit } from "../repo/audit.js";
import { esc, hidden, msg, page } from "../web/pages.js";

export interface AuthState { token: string | null; session: Session | null; user: User | null }
declare module "fastify" { interface FastifyRequest { auth: AuthState } }

/* ---------------------------------------------------------------- helpers */
export function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(h ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) { const k = part.slice(0, i).trim(); if (!(k in out)) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip */ } } }
  }
  return out;
}

export function isSecureRequest(req: FastifyRequest): boolean {
  // Caddy always sets X-Forwarded-Proto: https. Only a direct local request (tests, health) is plain http.
  return String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https";
}

export function setSessionCookie(req: FastifyRequest, reply: FastifyReply, token: string, maxAgeMs: number) {
  const parts = [`${SESSION_COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (isSecureRequest(req)) parts.push("Secure");
  reply.header("Set-Cookie", parts.join("; "));
}
export function clearSessionCookie(req: FastifyRequest, reply: FastifyReply) {
  reply.header("Set-Cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isSecureRequest(req) ? "; Secure" : ""}`);
}

/** Only relative paths on this site may be used as "next". */
export function safeNext(n: unknown): string {
  const s = typeof n === "string" ? n : "/";
  return /^\/(?![/\\])[^\s]*$/.test(s) && !s.startsWith("/login") && !s.startsWith("/setup") ? s : "/";
}

export const clientIp = (req: FastifyRequest) => String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || req.ip;

export class Limiter {
  private mem = new Map<string, { n: number; until: number }>();
  constructor(private redis: Redis | null) {}
  /** Count one attempt; returns true if over the limit. */
  async hit(key: string, max: number, windowSec: number): Promise<boolean> {
    if (this.redis) {
      try {
        const k = "rl:" + key;
        const n = await this.redis.incr(k);
        if (n === 1) await this.redis.expire(k, windowSec);
        return n > max;
      } catch { /* fall back to memory */ }
    }
    const now = Date.now(); const e = this.mem.get(key);
    if (!e || e.until < now) { this.mem.set(key, { n: 1, until: now + windowSec * 1000 }); return 1 > max; }
    e.n++; return e.n > max;
  }
  async peek(key: string, max: number): Promise<boolean> {
    if (this.redis) { try { return Number(await this.redis.get("rl:" + key) ?? 0) >= max; } catch { /* memory */ } }
    const e = this.mem.get(key); return !!e && e.until > Date.now() && e.n >= max;
  }
  async clear(key: string) { if (this.redis) await this.redis.del("rl:" + key).catch(() => {}); this.mem.delete(key); }
}

export interface AuthDeps { sys: pg.Pool; redis: Redis | null; mk: MasterKey; limiter: Limiter }

const LOGIN_IP_MAX = 20, LOGIN_ACCOUNT_MAX = 5, WINDOW = 15 * 60;
const TOO_MANY = "Too many attempts. Wait 15 minutes, then try again.";

/* ---------------------------------------------------------------- pages */
function loginPage(error?: string | null, next = "/", email = "") {
  return page("Sign in", `<div class="panel"><h1>Sign in</h1>${msg(error)}
    <form method="post" action="/login">${hidden("next", next)}
      <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required value="${esc(email)}" autofocus>
      <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
      <button type="submit">Continue</button>
    </form></div><p class="small muted">SEO Asset Machine · Monetize Brands. Lost your phone? Sign in with one of your recovery codes on the next screen.</p>`, { narrow: true });
}
function twofaPage(error?: string | null, next = "/") {
  return page("Two-step check", `<div class="panel"><h1>Two-step check</h1>${msg(error)}
    <p class="muted">Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>
    <form method="post" action="/login/2fa">${hidden("next", next)}
      <label for="code">Code</label><input id="code" name="code" class="code" type="text" inputmode="numeric" autocomplete="one-time-code" required autofocus maxlength="16">
      <button type="submit">Sign in</button>
    </form></div><form method="post" action="/logout"><button class="secondary">Cancel</button></form>`, { narrow: true });
}
async function setupPage(secret: string, email: string, error?: string | null, next = "/") {
  const svg = await QRCode.toString(otpauthUri(secret, email), { type: "svg", margin: 0, errorCorrectionLevel: "M" });
  const grouped = secret.match(/.{1,4}/g)!.join(" ");
  return page("Set up two-step sign-in", `<div class="panel"><h1>Set up two-step sign-in</h1>${msg(error)}
    <p>Every sign-in needs a code from an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, 1Password or Authy).</p>
    <ol><li>In the app, add an account and scan this code:</li></ol>
    <div class="qr">${svg}</div>
    <p class="small muted">Can't scan? Enter this key instead: <span class="mono">${esc(grouped)}</span></p>
    <ol start="2"><li>Type the 6-digit code the app shows:</li></ol>
    <form method="post" action="/setup/2fa">${hidden("next", next)}
      <input name="code" class="code" type="text" inputmode="numeric" autocomplete="one-time-code" required maxlength="6" aria-label="6-digit code" autofocus>
      <button type="submit">Turn on two-step sign-in</button>
    </form></div>`, { narrow: true });
}
export function recoveryCodesPage(codes: string[], next: string, user: { email: string; role: string } | null) {
  return page("Your recovery codes", `<div class="panel"><h1>Save your recovery codes</h1>
    <p>If you lose your phone, each of these codes lets you sign in <strong>once</strong>. Print them or keep them in a password manager. They won't be shown again.</p>
    <div class="codes">${codes.map((c) => `<span>${esc(c)}</span>`).join("")}</div>
    <a class="btn" href="${esc(next)}">I've saved them, continue</a></div>`, { narrow: true, user });
}

/* ---------------------------------------------------------------- routes */
export function registerAuthRoutes(app: FastifyInstance, d: AuthDeps) {
  const { sys, limiter, mk } = d;
  const meta = (req: FastifyRequest) => ({ ip: clientIp(req), ua: String(req.headers["user-agent"] ?? "") });
  const pendingKey = (sessionId: string) => `totp-pending:${sessionId}`;
  const pendingMem = new Map<string, { secret: string; until: number }>();
  async function getPending(sessionId: string): Promise<string | null> {
    if (d.redis) { try { return await d.redis.get(pendingKey(sessionId)); } catch { /* memory */ } }
    const e = pendingMem.get(sessionId); return e && e.until > Date.now() ? e.secret : null;
  }
  async function setPending(sessionId: string, secret: string) {
    // the secret only lives here (10 minutes) until it's confirmed; then it's stored sealed
    if (d.redis) { try { await d.redis.set(pendingKey(sessionId), secret, "EX", 600); return; } catch { /* memory */ } }
    pendingMem.set(sessionId, { secret, until: Date.now() + 600_000 });
  }
  async function clearPending(sessionId: string) { if (d.redis) await d.redis.del(pendingKey(sessionId)).catch(() => {}); pendingMem.delete(sessionId); }

  app.get<{ Querystring: { next?: string } }>("/login", async (req, reply) => {
    if (req.auth.session?.stage === "full") return reply.redirect(safeNext(req.query.next));
    reply.type("text/html").send(loginPage(null, safeNext(req.query.next)));
  });

  app.post<{ Body: { email?: string; password?: string; next?: string } }>("/login", async (req, reply) => {
    const email = String(req.body?.email ?? "").trim().toLowerCase().slice(0, 200);
    const pw = String(req.body?.password ?? "");
    const next = safeNext(req.body?.next);
    const ip = clientIp(req);
    reply.type("text/html");
    if (await limiter.hit(`login-ip:${ip}`, LOGIN_IP_MAX, WINDOW) || await limiter.peek(`login-acct:${email}`, LOGIN_ACCOUNT_MAX)) {
      await audit(sys, { actorType: "user", action: "auth.login.rate_limited", target: email, ip });
      return reply.code(429).send(loginPage(TOO_MANY, next, email));
    }
    const row = email ? await getUserRowByEmail(sys, email) : null;
    const ok = row ? await verifyPassword(pw, row.password_hash) : (await dummyVerify(pw), false);
    if (!row || !ok || row.disabled) {
      await limiter.hit(`login-acct:${email}`, LOGIN_ACCOUNT_MAX, WINDOW);
      await audit(sys, { actorType: "user", actorId: row?.id ?? null, action: "auth.login.failed", target: email, reason: row?.disabled ? "account disabled" : "wrong email or password", ip });
      return reply.code(401).send(loginPage("That email and password don't match an active account.", next, email));
    }
    await limiter.clear(`login-acct:${email}`);
    const token = await createSession(sys, row.id, "password", meta(req));
    setSessionCookie(req, reply, token, PASSWORD_STAGE_MS);
    await audit(sys, { actorType: "user", actorId: row.id, action: "auth.login.password_ok", ip });
    return reply.redirect((row.totp_secret_enc ? "/login/2fa" : "/setup/2fa") + "?next=" + encodeURIComponent(next));
  });

  app.get<{ Querystring: { next?: string } }>("/login/2fa", async (req, reply) => {
    const s = req.auth.session;
    if (!s) return reply.redirect("/login");
    if (s.stage === "full") return reply.redirect(safeNext(req.query.next));
    if (!req.auth.user?.has2fa) return reply.redirect("/setup/2fa");
    reply.type("text/html").send(twofaPage(null, safeNext(req.query.next)));
  });

  app.post<{ Body: { code?: string; next?: string } }>("/login/2fa", async (req, reply) => {
    const s = req.auth.session; const u = req.auth.user; const token = req.auth.token;
    const next = safeNext(req.body?.next);
    reply.type("text/html");
    if (!s || !u || !token || s.stage !== "password" || !u.has2fa) return reply.redirect("/login");
    if (await limiter.hit(`2fa:${u.id}`, LOGIN_ACCOUNT_MAX, WINDOW)) {
      await deleteSession(sys, token); clearSessionCookie(req, reply);
      await audit(sys, { actorType: "user", actorId: u.id, action: "auth.2fa.rate_limited", ip: clientIp(req) });
      return reply.code(429).send(loginPage(TOO_MANY, next));
    }
    const code = String(req.body?.code ?? "").trim();
    const row = (await sys.query("SELECT totp_secret_enc, totp_last_counter, recovery_codes FROM users WHERE id = $1", [u.id])).rows[0];
    let how: "totp" | "recovery" | null = null;
    if (/^\d{6}$/.test(code.replace(/\s/g, ""))) {
      const step = verifyTotp(openTotp(mk, u.id, row.totp_secret_enc), code, Number(row.totp_last_counter));
      if (step !== null) {
        // the step check is repeated in SQL so two parallel requests can't both use one code
        const r = await sys.query("UPDATE users SET totp_last_counter = $2 WHERE id = $1 AND totp_last_counter < $2", [u.id, step]);
        if (r.rowCount) how = "totp";
      }
    } else if (code) {
      const h = hashRecoveryCode(code);
      const r = await sys.query("UPDATE users SET recovery_codes = recovery_codes - $2 WHERE id = $1 AND recovery_codes ? $2 RETURNING jsonb_array_length(recovery_codes) AS left", [u.id, h]);
      if (r.rowCount) how = "recovery";
    }
    if (!how) {
      await audit(sys, { actorType: "user", actorId: u.id, action: "auth.2fa.failed", ip: clientIp(req) });
      return reply.code(401).send(twofaPage("That code isn't right, or it was already used. Codes change every 30 seconds.", next));
    }
    await limiter.clear(`2fa:${u.id}`);
    const full = await upgradeSession(sys, token, u.id, meta(req));
    setSessionCookie(req, reply, full, ABSOLUTE_MS);
    await audit(sys, { actorType: "user", actorId: u.id, action: how === "recovery" ? "auth.login.recovery_code" : "auth.login.ok", ip: clientIp(req) });
    return reply.redirect(u.mustChangePassword ? "/account/password" : next);
  });

  app.get<{ Querystring: { next?: string } }>("/setup/2fa", async (req, reply) => {
    const s = req.auth.session; const u = req.auth.user;
    if (!s || !u) return reply.redirect("/login");
    if (u.has2fa) return reply.redirect(s.stage === "full" ? "/account" : "/login/2fa");
    let secret = await getPending(s.id);
    if (!secret) { secret = newTotpSecret(); await setPending(s.id, secret); }
    reply.type("text/html").send(await setupPage(secret, u.email, null, safeNext(req.query.next)));
  });

  app.post<{ Body: { code?: string; next?: string } }>("/setup/2fa", async (req, reply) => {
    const s = req.auth.session; const u = req.auth.user; const token = req.auth.token;
    const next = safeNext(req.body?.next);
    reply.type("text/html");
    if (!s || !u || !token) return reply.redirect("/login");
    if (u.has2fa) return reply.redirect("/account");
    const secret = await getPending(s.id);
    if (!secret) return reply.redirect("/setup/2fa");
    if (await limiter.hit(`2fa:${u.id}`, 10, WINDOW)) return reply.code(429).send(loginPage(TOO_MANY, next));
    const step = verifyTotp(secret, String(req.body?.code ?? ""), 0);
    if (step === null) return reply.code(400).send(await setupPage(secret, u.email, "That code isn't right. Check the phone's clock is set automatically, and type the newest code.", next));
    const codes = newRecoveryCodes();
    await sys.query("UPDATE users SET totp_secret_enc = $2, totp_last_counter = $3, recovery_codes = $4, updated_at = now() WHERE id = $1 AND totp_secret_enc IS NULL",
      [u.id, sealTotp(mk, u.id, secret), step, JSON.stringify(codes.map(hashRecoveryCode))]);
    await clearPending(s.id);
    await limiter.clear(`2fa:${u.id}`);
    const full = await upgradeSession(sys, token, u.id, meta(req));
    setSessionCookie(req, reply, full, ABSOLUTE_MS);
    await audit(sys, { actorType: "user", actorId: u.id, action: "auth.2fa.enabled", ip: clientIp(req) });
    const after = u.mustChangePassword ? "/account/password" : next;
    return reply.send(recoveryCodesPage(codes, after, { email: u.email, role: u.role }));
  });

  app.post("/logout", async (req, reply) => {
    if (req.auth.token) await deleteSession(sys, req.auth.token);
    if (req.auth.user) await audit(sys, { actorType: "user", actorId: req.auth.user.id, action: "auth.logout", ip: clientIp(req) });
    clearSessionCookie(req, reply);
    return reply.redirect("/login");
  });

  /* ---- own account: password, recovery codes, sign out everywhere ---- */
  app.get<{ Querystring: { done?: string } }>("/account/password", async (req, reply) => {
    const u = req.auth.user!;
    reply.type("text/html").send(page("Change password", `<div class="panel"><h1>${u.mustChangePassword ? "Choose your own password" : "Change password"}</h1>
      ${u.mustChangePassword ? msg("You signed in with a temporary password. Choose your own before continuing.", "ok") : ""}
      <form method="post" action="/account/password">
        <label for="current">Current password</label><input id="current" name="current" type="password" autocomplete="current-password" required>
        <label for="pw1">New password (12 characters or more)</label><input id="pw1" name="pw1" type="password" autocomplete="new-password" required minlength="12">
        <label for="pw2">New password again</label><input id="pw2" name="pw2" type="password" autocomplete="new-password" required minlength="12">
        <button type="submit">Save password</button></form></div>`, { user: u }));
  });
  app.post<{ Body: { current?: string; pw1?: string; pw2?: string } }>("/account/password", async (req, reply) => {
    const u = req.auth.user!; reply.type("text/html");
    const row = (await sys.query("SELECT password_hash FROM users WHERE id = $1", [u.id])).rows[0];
    const back = (e: string) => reply.code(400).send(page("Change password", `<div class="panel"><h1>Change password</h1>${msg(e)}<a href="/account/password">Try again</a></div>`, { user: u }));
    if (await limiter.hit(`pwchange:${u.id}`, 10, WINDOW)) return back(TOO_MANY);
    if (!(await verifyPassword(String(req.body?.current ?? ""), row.password_hash))) return back("The current password isn't right.");
    if (req.body?.pw1 !== req.body?.pw2) return back("The two new passwords don't match.");
    const p = passwordProblem(String(req.body?.pw1 ?? ""), u.email); if (p) return back(p);
    await sys.query("UPDATE users SET password_hash = $2, must_change_password = false, updated_at = now() WHERE id = $1", [u.id, await hashPassword(String(req.body!.pw1))]);
    await deleteUserSessions(sys, u.id, req.auth.token ?? undefined); // other devices signed out
    await audit(sys, { actorType: "user", actorId: u.id, action: "auth.password.changed", ip: clientIp(req) });
    return reply.redirect("/account?done=password");
  });
  app.post("/account/recovery-codes", async (req, reply) => {
    const u = req.auth.user!;
    const codes = newRecoveryCodes();
    await sys.query("UPDATE users SET recovery_codes = $2 WHERE id = $1", [u.id, JSON.stringify(codes.map(hashRecoveryCode))]);
    await audit(sys, { actorType: "user", actorId: u.id, action: "auth.recovery_codes.regenerated", ip: clientIp(req) });
    reply.type("text/html").send(recoveryCodesPage(codes, "/account", { email: u.email, role: u.role }));
  });
  app.post("/account/sign-out-everywhere", async (req, reply) => {
    const u = req.auth.user!;
    await deleteUserSessions(sys, u.id, req.auth.token ?? undefined);
    await audit(sys, { actorType: "user", actorId: u.id, action: "auth.sessions.revoked", ip: clientIp(req) });
    return reply.redirect("/account?done=sessions");
  });
}

/** Loads the session and user for every request. */
export async function loadAuth(sys: pg.Pool, req: FastifyRequest): Promise<AuthState> {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? null;
  const session = token ? await getSession(sys, token) : null;
  let user = session ? await getUserById(sys, session.userId) : null;
  if (user?.disabled) user = null;
  return { token, session: user ? session : null, user };
}
