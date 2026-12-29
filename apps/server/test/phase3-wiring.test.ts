/**
 * Phase 3 wiring between the parts (docs/PHASE-3-SPEC.md): what the job route keeps from the gate,
 * where the 2FA step returns to, and who may change an asset's review record. Real Postgres and Redis.
 */
import { Redis } from "ioredis";
import type pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { totpAt } from "../src/auth/totp.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, TEST_MASTER_KEY, type TestUser } from "./helpers/auth.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let redis: Redis; let app: FastifyInstance; let live: FastifyInstance;
let owner: TestUser; let editor: TestUser;
const cfgOf = (mode: string): Config => loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: mode, OPENROUTER_API_KEY: mode === "live" ? "k" : "", MASTER_KEY: TEST_MASTER_KEY });

beforeAll(async () => { svc = await startServices(); redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 }); });
afterAll(async () => { await app?.close(); await live?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); redis?.disconnect(); await svc?.stop(); });
beforeEach(async () => {
  await app?.close(); await live?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await redis.flushall();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool; appRaw = createDb(svc.appUrl, 6).pool;
  app = await buildApp({ cfg: cfgOf("mock"), pool: appRaw, redis });
  live = await buildApp({ cfg: cfgOf("live"), pool: appRaw, redis });
  await admin.query("INSERT INTO clients (id, name, data) VALUES ('alpha', 'Alpha', $1)", [{ name: "Alpha" }]);
  owner = await makeUser(appRaw, "owner"); editor = await makeUser(appRaw, "editor", { clients: ["alpha"] });
});

const jobBody = (o: any = {}) => ({ id: "job_w1", clientId: "alpha", clientName: "Alpha", keyword: "kitchen remodel glendale", assetType: "landing", ...o });
const approveList = async (kw: string) => {
  const id = (await admin.query("INSERT INTO target_lists (client_id, version, status) VALUES ('alpha', 1, 'approved') RETURNING id")).rows[0].id;
  await admin.query("INSERT INTO target_keywords (list_id, client_id, keyword, source, action, keep) VALUES ($1, 'alpha', $2, 'manual', 'new', true)", [id, kw]);
};

describe("job route and the gate", () => {
  it("marks a live job whose keyword is not on the approved list, and ignores the mark when a request sends it", async () => {
    const r = await as(live, owner.token).inject({ method: "POST", url: "/api/jobs", payload: jobBody() });
    expect(r.statusCode).toBe(200);
    expect((await admin.query("SELECT job FROM jobs WHERE id = 'job_w1'")).rows[0].job.notOnApprovedList).toBe(true);
    const a = (await admin.query("SELECT inputs FROM audit_log WHERE action = 'job.create' AND target = 'job_w1'")).rows[0];
    expect(a.inputs.notOnApprovedList).toBe(true);

    await approveList("kitchen remodel glendale");
    const r2 = await as(live, owner.token).inject({ method: "POST", url: "/api/jobs", payload: jobBody({ id: "job_w2", notOnApprovedList: true }) });
    expect(r2.statusCode).toBe(200);
    expect((await admin.query("SELECT job FROM jobs WHERE id = 'job_w2'")).rows[0].job.notOnApprovedList).toBeUndefined();
  });

  it("records who overrode an overlap and why", async () => {
    await admin.query("INSERT INTO domains (client_id, domain) VALUES ('alpha', 'alpha.example') ON CONFLICT DO NOTHING");
    await admin.query(`INSERT INTO gsc_daily (client_id, date, page, query, device, clicks, impressions, ctr, position)
                       VALUES ('alpha', to_char(now() - interval '3 days', 'YYYY-MM-DD'), 'https://alpha.example/kitchens', 'kitchen remodel glendale', 'MOBILE', 1, 9, 0.1, 6)`);
    const send = (extra: any) => as(live, owner.token).inject({ method: "POST", url: "/api/jobs", payload: jobBody({ id: "job_w3", ...extra }) });
    const refused = await send({}); expect(refused.statusCode).toBe(409); expect(refused.json().error).toMatchObject({ code: "overlap", overridable: true });
    expect((await send({ overlapDecision: "new", overlapReason: "Different buyers" })).statusCode).toBe(200);
    const a = (await admin.query("SELECT inputs, actor_id FROM audit_log WHERE action = 'job.create' AND target = 'job_w3'")).rows[0];
    expect(a.inputs.overlapOverride).toEqual({ reason: "Different buyers" }); expect(a.actor_id).toBe(owner.id);
  });

  it("does not mark a test (mock) job", async () => {
    expect((await as(app, owner.token).inject({ method: "POST", url: "/api/jobs", payload: jobBody() })).statusCode).toBe(200);
    expect((await admin.query("SELECT job FROM jobs WHERE id = 'job_w1'")).rows[0].job.notOnApprovedList).toBeUndefined();
  });
});

describe("the 2FA step returns to the page that asked", () => {
  // each code works once, so the replay counter is reset between tries
  const verify = async (next: string) => { await admin.query("UPDATE users SET totp_last_counter = 0 WHERE id = $1", [owner.id]);
    return as(app, owner.token).inject({ method: "POST", url: "/account/verify", payload: { code: totpAt(owner.totpSecret, Date.now() / 1000), next } }); };
  it("goes back to Strategy, Inbox, Data and Account pages", async () => {
    for (const next of ["/strategy?client=alpha", "/inbox/123", "/data?client=alpha", "/account"]) {
      await redis.flushall();
      const r = await verify(next); expect(r.statusCode).toBe(302); expect(String(r.headers.location).split(/[?&]done=/)[0]).toBe(next);
    }
  });
  it("never leaves the site or goes to another kind of page", async () => {
    for (const next of ["//evil.example/x", "https://evil.example", "/\\evil.example", "/strategyx", "/api/docs/assets/a", "/login"]) {
      await redis.flushall();
      const r = await verify(next); expect(r.statusCode).toBe(302); expect(String(r.headers.location)).toBe("/account?done=verified");
    }
  });
});

describe("an asset's review record", () => {
  const stored = { clientId: "alpha", keyword: "k", assetType: "landing", status: "needs facts", bestRound: 1, after: 6.5, ymyl: true,
    history: [{ round: 1, overall: 6.5, issues: [{ fix: "[YMYL uncited] cite the source" }], claims: [{ text: "40% more leads", verdict: "unsupported" }] }],
    final: { markdown: "Old text", h1: "Old" } };
  const put = (u: TestUser, body: any) => as(app, u.token).inject({ method: "PUT", url: "/api/docs/assets/as1", payload: body });
  beforeEach(async () => { await admin.query("INSERT INTO assets (id, client_id, keyword, asset_type, status, data) VALUES ('as1', 'alpha', 'k', 'landing', 'needs facts', $1)", [stored]); });

  it("an editor can change the text but not the review findings", async () => {
    const r = await put(editor, { ...stored, final: { markdown: "New text", h1: "New" }, history: [], bestRound: 0, after: 9.9, ymyl: false });
    expect(r.statusCode).toBe(200);
    const d = (await admin.query("SELECT data FROM assets WHERE id = 'as1'")).rows[0].data;
    expect(d.final.markdown).toBe("New text");
    expect(d.history).toEqual(stored.history); expect(d.bestRound).toBe(1); expect(d.after).toBe(6.5); expect(d.ymyl).toBe(true);
  });
  it("an editor cannot add a review record to an asset that has none", async () => {
    await admin.query("UPDATE assets SET data = data - 'history' - 'after' WHERE id = 'as1'");
    await put(editor, { ...stored, after: 9.9 });
    const d = (await admin.query("SELECT data FROM assets WHERE id = 'as1'")).rows[0].data;
    expect(d.history).toBeUndefined(); expect(d.after).toBeUndefined();
  });
  it("the owner's save is stored as sent", async () => {
    expect((await put(owner, { ...stored, after: 7 })).statusCode).toBe(200);
    expect((await admin.query("SELECT data FROM assets WHERE id = 'as1'")).rows[0].data.after).toBe(7);
  });
});
