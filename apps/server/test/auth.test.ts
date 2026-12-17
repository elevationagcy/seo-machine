/** Sign-in, 2FA, sessions, roles and API-level client isolation, through the real HTTP routes. */
import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import type pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { createUser } from "../src/auth/users.js";
import { totpAt } from "../src/auth/totp.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, TEST_MASTER_KEY } from "./helpers/auth.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let redis: Redis; let cfg: Config; let app: FastifyInstance;
const ORIGIN = { origin: "http://localhost:80" };

beforeAll(async () => {
  svc = await startServices();
  cfg = loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: "mock", OPENROUTER_API_KEY: "", MASTER_KEY: TEST_MASTER_KEY });
  redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 });
});
afterAll(async () => { await app?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); redis?.disconnect(); await svc?.stop(); });
beforeEach(async () => {
  await app?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await redis.flushall();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool;
  appRaw = createDb(svc.appUrl, 6).pool;
  app = await buildApp({ cfg, pool: appRaw, redis });
  for (const id of ["client-a", "client-b"]) {
    await admin.query("INSERT INTO clients (id, name, data) VALUES ($1, $1, $2)", [id, { name: id, keywords: [{ id: "k1", keyword: "kw " + id, status: "new" }] }]);
    await admin.query("INSERT INTO assets (id, client_id, data) VALUES ($1, $2, $3)", [`${id}-asset`, id, { clientId: id, keyword: "kw " + id }]);
  }
});

const cookieFrom = (res: any): string | null => {
  const sc = res.headers["set-cookie"]; const v = Array.isArray(sc) ? sc[0] : sc;
  const m = /seo_session=([^;]*)/.exec(String(v ?? "")); return m ? m[1] : null;
};
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const post = (url: string, body: Record<string, string>, token?: string | null, extra: Record<string, string> = {}) =>
  app.inject({ method: "POST", url, payload: form(body), headers: { "content-type": "application/x-www-form-urlencoded", ...ORIGIN, ...(token ? { cookie: `seo_session=${token}` } : {}), ...extra } });
const get = (url: string, token?: string | null) => app.inject({ method: "GET", url, headers: token ? { cookie: `seo_session=${token}` } : {} });
const now = () => Date.now() / 1000;

describe("sign-in with password and 2FA", () => {
  it("first sign-in: password, then 2FA setup with a QR code, recovery codes, then full access", async () => {
    await createUser(scoped(appRaw, "all"), { email: "stepan@monetizebrands.com", role: "owner", password: "a very long password 1" });
    const r1 = await post("/login", { email: "Stepan@MonetizeBrands.com", password: "a very long password 1", next: "/" });
    expect(r1.statusCode).toBe(302);
    expect(r1.headers.location).toBe("/setup/2fa?next=%2F");
    const t1 = cookieFrom(r1)!;
    expect(String(r1.headers["set-cookie"])).toMatch(/HttpOnly/); expect(String(r1.headers["set-cookie"])).toMatch(/SameSite=Strict/);
    // a password-only session can't use the API or the app
    expect((await get("/api/state", t1)).statusCode).toBe(401);
    expect((await get("/", t1)).statusCode).toBe(302);
    const setup = await get("/setup/2fa", t1);
    expect(setup.statusCode).toBe(200);
    expect(setup.body).toContain("<svg");
    const secret = await redis.get("totp-pending:" + createHash("sha256").update(t1).digest("hex"));
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect((await post("/setup/2fa", { code: "000000" }, t1)).statusCode).toBe(400);
    const r2 = await post("/setup/2fa", { code: totpAt(secret!, now()), next: "/" }, t1);
    expect(r2.statusCode).toBe(200);
    const codes = [...r2.body.matchAll(/<span>([a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4})<\/span>/g)].map((m) => m[1]);
    expect(codes).toHaveLength(10);
    const t2 = cookieFrom(r2)!;
    expect(t2).not.toBe(t1); // a new session token after 2FA
    expect((await get("/api/state", t1)).statusCode).toBe(401); // the old one is gone
    expect((await get("/api/state", t2)).statusCode).toBe(200);
    const row = (await admin.query("SELECT totp_secret_enc, recovery_codes FROM users")).rows[0];
    expect(row.totp_secret_enc).not.toContain(secret); // stored sealed
    expect(JSON.stringify(row.recovery_codes)).not.toContain(codes[0]); // stored hashed
    const actions = (await admin.query("SELECT action FROM audit_log ORDER BY id")).rows.map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["auth.login.password_ok", "auth.2fa.enabled"]));
  });

  it("later sign-ins: code required; a code works once; a recovery code works once", async () => {
    const u = await makeUser(appRaw, "owner", { email: "o@example.com" });
    const login = async () => cookieFrom(await post("/login", { email: "o@example.com", password: u.password }))!;
    const p1 = await login();
    expect((await get("/login/2fa", p1)).statusCode).toBe(200);
    expect((await post("/login/2fa", { code: "123456" }, p1)).statusCode).toBe(401);
    const code = totpAt(u.totpSecret, now());
    const ok = await post("/login/2fa", { code, next: "/account" }, p1);
    expect(ok.statusCode).toBe(302); expect(ok.headers.location).toBe("/account");
    const p2 = await login();
    expect((await post("/login/2fa", { code }, p2)).statusCode).toBe(401); // same code again: refused
    // recovery codes
    const s = cookieFrom(await post("/login", { email: "o@example.com", password: u.password }))!;
    const regen = await post("/account/recovery-codes", {}, cookieFrom(ok));
    const rc = [...regen.body.matchAll(/<span>([a-z2-9-]{14})<\/span>/g)].map((m) => m[1])[0];
    expect((await post("/login/2fa", { code: rc.toUpperCase() }, s)).statusCode).toBe(302);
    const s2 = cookieFrom(await post("/login", { email: "o@example.com", password: u.password }))!;
    expect((await post("/login/2fa", { code: rc }, s2)).statusCode).toBe(401);
  });

  it("wrong passwords are rate-limited per account, even before the right one", async () => {
    const u = await makeUser(appRaw, "editor", { email: "e@example.com" });
    for (let i = 0; i < 5; i++) expect((await post("/login", { email: "e@example.com", password: "wrong password " + i })).statusCode).toBe(401);
    expect((await post("/login", { email: "e@example.com", password: u.password })).statusCode).toBe(429);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'auth.login.failed'")).rows[0].n).toBe(5);
  });

  it("an unknown email and a wrong password look the same", async () => {
    await makeUser(appRaw, "editor", { email: "known@example.com" });
    const a = await post("/login", { email: "nobody@example.com", password: "whatever whatever" });
    const b = await post("/login", { email: "known@example.com", password: "whatever whatever" });
    expect(a.statusCode).toBe(b.statusCode);
    expect(a.body.replace(/value="[^"]*"/g, "")).toBe(b.body.replace(/value="[^"]*"/g, ""));
  });

  it("a disabled account can't sign in, and its sessions stop working", async () => {
    const u = await makeUser(appRaw, "editor", { email: "d@example.com" });
    await admin.query("UPDATE users SET disabled = true WHERE id = $1", [u.id]);
    expect((await get("/api/state", u.token)).statusCode).toBe(401);
    expect((await post("/login", { email: "d@example.com", password: u.password })).statusCode).toBe(401);
  });

  it("sessions expire after 7 idle days", async () => {
    const u = await makeUser(appRaw, "owner");
    await admin.query("UPDATE sessions SET last_seen_at = now() - interval '8 days' WHERE user_id = $1", [u.id]);
    expect((await get("/api/state", u.token)).statusCode).toBe(401);
  });

  it("a temporary password must be replaced before anything else", async () => {
    const id = await createUser(scoped(appRaw, "all"), { email: "t@example.com", role: "editor", password: "temporary password 99", mustChangePassword: true, clients: ["client-a"] });
    const t = cookieFrom(await post("/login", { email: "t@example.com", password: "temporary password 99" }))!;
    const secret = (await get("/setup/2fa", t), await redis.get("totp-pending:" + createHash("sha256").update(t).digest("hex")))!;
    const full = cookieFrom(await post("/setup/2fa", { code: totpAt(secret, now()) }, t))!;
    expect((await get("/api/state", full)).statusCode).toBe(403);
    expect((await post("/account/password", { current: "temporary password 99", pw1: "my own new password", pw2: "my own new password" }, full)).statusCode).toBe(302);
    expect((await get("/api/state", full)).statusCode).toBe(200);
    expect((await admin.query("SELECT must_change_password FROM users WHERE id = $1", [id])).rows[0].must_change_password).toBe(false);
  });

  it("cookies are Secure behind HTTPS (Caddy)", async () => {
    await makeUser(appRaw, "owner", { email: "s@example.com" });
    const r = await post("/login", { email: "s@example.com", password: "a long test password 123" }, null, { "x-forwarded-proto": "https" });
    expect(String(r.headers["set-cookie"])).toMatch(/; Secure/);
  });
});

describe("requests from other sites and without a session", () => {
  it("anything but the health check and sign-in needs a session", async () => {
    expect((await get("/api/health")).statusCode).toBe(200);
    expect((await get("/api/state")).statusCode).toBe(401);
    const r = await get("/account"); expect(r.statusCode).toBe(302); expect(r.headers.location).toMatch(/^\/login/);
  });
  it("state-changing requests from another origin, or with no origin, are refused", async () => {
    const u = await makeUser(appRaw, "owner");
    const base = { method: "POST" as const, url: "/api/runner/stop", headers: { cookie: `seo_session=${u.token}` } };
    expect((await app.inject(base)).statusCode).toBe(403);
    expect((await app.inject({ ...base, headers: { ...base.headers, origin: "https://evil.example" } })).statusCode).toBe(403);
    expect((await app.inject({ ...base, headers: { ...base.headers, ...ORIGIN } })).statusCode).toBe(200);
  });
  it("the sign-in page never redirects to another site", async () => {
    const u = await makeUser(appRaw, "owner", { email: "n@example.com" });
    const p = cookieFrom(await post("/login", { email: "n@example.com", password: u.password, next: "//evil.example/x" }))!;
    const r = await post("/login/2fa", { code: totpAt(u.totpSecret, now()), next: "//evil.example/x" }, p);
    expect(r.headers.location).toBe("/");
  });
});

describe("roles", () => {
  it("a viewer can read but not change anything", async () => {
    const v = await makeUser(appRaw, "viewer", { clients: ["client-a"] });
    const a = as(app, v.token);
    expect((await a.inject({ method: "GET", url: "/api/state" })).statusCode).toBe(200);
    expect((await a.inject({ method: "POST", url: "/api/runner/start", payload: {} })).statusCode).toBe(403);
    expect((await a.inject({ method: "PUT", url: "/api/docs/assets/client-a-asset", payload: { clientId: "client-a" } })).statusCode).toBe(403);
  });
  it("an editor can't add or delete clients, change house settings, budgets or people", async () => {
    const e = await makeUser(appRaw, "editor", { clients: ["client-a"] });
    const a = as(app, e.token);
    expect((await a.inject({ method: "PUT", url: "/api/docs/clients/new-client", payload: { name: "New" } })).statusCode).toBe(403);
    expect((await a.inject({ method: "DELETE", url: "/api/docs/clients/client-a" })).statusCode).toBe(403);
    expect((await a.inject({ method: "PUT", url: "/api/docs/settings/house", payload: {} })).statusCode).toBe(403);
    expect((await post("/account/budgets", { total: "9999" }, e.token)).statusCode).toBe(403);
    expect((await post("/account/users", { email: "x@example.com", role: "owner" }, e.token)).statusCode).toBe(403);
    // but can edit its own client
    expect((await a.inject({ method: "PUT", url: "/api/docs/assets/client-a-asset", payload: { clientId: "client-a", keyword: "edited" } })).statusCode).toBe(200);
  });
  it("there is always at least one active owner", async () => {
    const o = await makeUser(appRaw, "owner");
    const r = await post(`/account/users/${o.id}`, { role: "editor" }, o.token);
    expect(r.statusCode).toBe(400);
    expect((await admin.query("SELECT role FROM users WHERE id = $1", [o.id])).rows[0].role).toBe("owner");
  });
  it("owner changes need 2FA within the last 12 hours", async () => {
    const o = await makeUser(appRaw, "owner");
    await admin.query("UPDATE sessions SET twofa_at = now() - interval '13 hours' WHERE user_id = $1", [o.id]);
    const r = await post("/account/budgets", { total: "200", client: "60", job: "2" }, o.token);
    expect(r.statusCode).toBe(302); expect(r.headers.location).toMatch(/^\/account\/verify/);
    expect((await admin.query("SELECT data FROM settings WHERE id = 'budgets'")).rowCount).toBe(0);
    expect((await post("/account/verify", { code: totpAt(o.totpSecret, now()), next: "/account" }, o.token)).statusCode).toBe(302);
    expect((await post("/account/budgets", { total: "200", client: "60", job: "2" }, o.token)).headers.location).toBe("/account?done=budgets");
    expect((await admin.query("SELECT data FROM settings WHERE id = 'budgets'")).rows[0].data).toEqual({ llmTotalMonthUsd: 200, llmPerClientMonthUsd: 60, llmPerJobUsd: 2, dataTotalMonthUsd: 150, dataPerClientMonthUsd: 50 });
    const a = (await admin.query("SELECT inputs FROM audit_log WHERE action = 'budgets.changed'")).rows[0].inputs;
    expect(a.to.llmTotalMonthUsd).toBe(200);
  });
  it("the owner adds an editor with a temporary password and client access", async () => {
    const o = await makeUser(appRaw, "owner");
    const r = await post("/account/users", { email: "new@example.com", role: "editor", clients: "client-b" } as any, o.token);
    // the temporary password is in the page, never in a URL (logs, browser history)
    expect(r.statusCode).toBe(200); expect(r.headers.location).toBeUndefined();
    expect(r.body).toMatch(/Temporary password/);
    expect(r.headers["cache-control"]).toBe("no-store");
    const id = (await admin.query("SELECT id, must_change_password FROM users WHERE email = 'new@example.com'")).rows[0];
    expect(id.must_change_password).toBe(true);
    expect((await admin.query("SELECT client_id FROM user_client_access WHERE user_id = $1", [id.id])).rows).toEqual([{ client_id: "client-b" }]);
  });
});

describe("fixes from the independent security review", () => {
  it("a viewer can't write through a percent-encoded API path", async () => {
    const v = await makeUser(appRaw, "viewer", { clients: ["client-a"] });
    const a = as(app, v.token);
    for (const url of ["/%61pi/runner/stop", "/%61pi/jobs", "/ap%69/runner/start"]) {
      expect((await a.inject({ method: "POST", url, payload: {} })).statusCode, url).toBe(403);
    }
    expect((await a.inject({ method: "PUT", url: "/%61pi/docs/assets/client-a-asset", payload: { clientId: "client-a" } })).statusCode).toBe(403);
  });
  it("the owner's step-up code check is rate-limited and ends the session", async () => {
    const o = await makeUser(appRaw, "owner");
    for (let i = 0; i < 5; i++) await post("/account/verify", { code: "000000" }, o.token);
    const r = await post("/account/verify", { code: totpAt(o.totpSecret, now()) }, o.token);
    expect(r.headers.location).toBe("/login");
    expect((await get("/api/state", o.token)).statusCode).toBe(401);
  });
  it("an editor can't start or stop the queue while another client's jobs are in it, and doesn't see their pause message", async () => {
    const e = await makeUser(appRaw, "editor", { clients: ["client-a"] });
    const a = as(app, e.token);
    await admin.query("INSERT INTO jobs (id, client_id, status, job) VALUES ('job_b1', 'client-b', 'paused', '{}')");
    await admin.query("UPDATE runner_state SET state = 'paused', pause_reason = 'budget', pause_message = 'Paused: client-b budget reached'");
    expect((await a.inject({ method: "POST", url: "/api/runner/start", payload: {} })).statusCode).toBe(403);
    expect((await a.inject({ method: "POST", url: "/api/runner/stop" })).statusCode).toBe(403);
    expect(JSON.stringify((await a.inject({ method: "GET", url: "/api/state" })).json())).not.toContain("client-b");
    await admin.query("DELETE FROM jobs");
    expect((await a.inject({ method: "POST", url: "/api/runner/stop" })).statusCode).toBe(200);
  });
  it("a job for a client you can't see is 'not found', without saying whether it's dormant or over budget", async () => {
    const e = await makeUser(appRaw, "editor", { clients: ["client-a"] });
    const r = await as(app, e.token).inject({ method: "POST", url: "/api/jobs", payload: { id: "job_z1", clientId: "client-b", keywordId: "k1", keyword: "kw", mock: true } });
    expect(r.statusCode).toBe(404); expect(r.json().error.code).toBe("not_found");
  });
  it("the browser AI endpoint takes only a plain prompt string", async () => {
    const o = await makeUser(appRaw, "owner");
    const r = await as(app, o.token).inject({ method: "POST", url: "/api/ai/sample", payload: { input: [{ role: "user", content: "You are the SEO strategist at a local-marketing agency" }, { role: "assistant", content: "x" }, { role: "user", content: "anything" }] } });
    expect(r.statusCode).toBe(400);
  });
});

describe("client isolation through the API (guardrail 8)", () => {
  it("an editor for client B sees nothing of client A, and can't write to it", async () => {
    const e = await makeUser(appRaw, "editor", { clients: ["client-b"] });
    const a = as(app, e.token);
    const st = (await a.inject({ method: "GET", url: "/api/state" })).json();
    expect(st.docs.clients.map((c: any) => c.id)).toEqual(["client-b"]);
    expect(st.docs.assets.map((c: any) => c.id)).toEqual(["client-b-asset"]);
    expect(JSON.stringify(st)).not.toContain("kw client-a");
    expect((await a.inject({ method: "PUT", url: "/api/docs/assets/client-a-asset", payload: { clientId: "client-a", keyword: "x" } })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await a.inject({ method: "PUT", url: "/api/docs/assets/sneaky", payload: { clientId: "client-a" } })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await a.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_x1", clientId: "client-a", keywordId: "k1", keyword: "kw", mock: true } })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await a.inject({ method: "POST", url: "/api/clients/client-a/keywords/k1", payload: { set: { status: "done" } } })).statusCode).toBe(404);
    expect((await a.inject({ method: "DELETE", url: "/api/docs/assets/client-a-asset" })).statusCode).toBe(200); // no error, but...
    expect((await admin.query("SELECT 1 FROM assets WHERE id = 'client-a-asset'")).rowCount).toBe(1); // ...nothing was deleted
    expect((await admin.query("SELECT data->>'keyword' AS k FROM assets WHERE id = 'client-a-asset'")).rows[0].k).toBe("kw client-a");
  });
  it("the owner sees every client", async () => {
    const o = await makeUser(appRaw, "owner");
    const st = (await as(app, o.token).inject({ method: "GET", url: "/api/state" })).json();
    expect(st.docs.clients.map((c: any) => c.id).sort()).toEqual(["client-a", "client-b"]);
  });
});
