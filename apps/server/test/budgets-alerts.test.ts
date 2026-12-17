/** Budgets (pause, never fail), alerts (Telegram + email, deduplicated), dormant clients, stored credentials. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createKernel } from "@seo/kernel";
import { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Alerter } from "../src/alerts.js";
import { buildApp } from "../src/app.js";
import { budgetAlerts, budgetSummary, checkBudget, setBudgets, withBudget } from "../src/budgets.js";
import { loadConfig, type Config } from "../src/config.js";
import { open, seal } from "../src/crypto/envelope.js";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { importLegacy } from "../src/import-legacy.js";
import { runJob } from "../src/jobs/run-job.js";
import { createJob, startRunner } from "../src/repo/jobs.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, TEST_MASTER_KEY, testMk } from "./helpers/auth.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LEGACY = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), "legacy", "data");
let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let sys: pg.Pool; let redis: Redis;
let fake: Server; let fakeBase = ""; let received: Array<{ path: string; body: any; auth?: string }> = []; let failTelegram = false;

beforeAll(async () => {
  svc = await startServices();
  redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 });
  fake = createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      received.push({ path: String(req.url), body: b ? JSON.parse(b) : null, auth: req.headers.authorization });
      if (String(req.url).includes("/sendMessage")) {
        if (failTelegram) { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, description: "Unauthorized" })); return; }
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result: {} })); return;
      }
      if (req.url === "/emails") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ id: "em_1" })); return; }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
afterAll(async () => { await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); redis?.disconnect(); fake?.close(); await svc?.stop(); });
beforeEach(async () => {
  await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await redis.flushall(); received = []; failTelegram = false;
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool;
  appRaw = createDb(svc.appUrl, 8).pool;
  sys = scoped(appRaw, "all");
});

function cfgWith(env: Record<string, string> = {}): Config {
  return loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: "live", OPENROUTER_API_KEY: "test", MASTER_KEY: TEST_MASTER_KEY,
    TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: fakeBase, RESEND_API_KEY: "re_test", RESEND_API_BASE: fakeBase,
    ALERT_EMAIL_FROM: "alerts@monetizebrands.com", ALERT_EMAIL_TO: "stepan@monetizebrands.com", ...env });
}
const addCost = (clientId: string | null, usd: number, jobId: string | null = null) =>
  admin.query("INSERT INTO llm_calls (client_id, job_id, role, model, status, cost_usd, prompt_sha256) VALUES ($1, $2, 'writer', 'm', 'ok', $3, 'x')", [clientId, jobId, usd]);

describe("alerts", () => {
  it("a test alert reaches Telegram and email (Resend), with the right fields", async () => {
    const r = await new Alerter(cfgWith(), sys).send("test", "Test alert", "hello", { dedupeKey: "t1" });
    expect(r).toEqual({ sent: true, channels: { telegram: "ok", email: "ok" } });
    const tg = received.find((x) => x.path === "/bot123:abc/sendMessage")!;
    expect(tg.body).toMatchObject({ chat_id: "42" });
    expect(tg.body.text).toContain("Test alert");
    const em = received.find((x) => x.path === "/emails")!;
    expect(em.auth).toBe("Bearer re_test");
    expect(em.body).toMatchObject({ from: "alerts@monetizebrands.com", to: ["stepan@monetizebrands.com"], subject: "[SEO Machine] Test alert" });
    expect((await admin.query("SELECT action FROM audit_log WHERE action = 'alert.test'")).rowCount).toBe(1);
  });
  it("the same alert isn't sent twice within its quiet period", async () => {
    const a = new Alerter(cfgWith(), sys);
    await a.send("job_failed", "Job x failed", "1", { dedupeKey: "job:x" });
    const second = await a.send("job_failed", "Job x failed", "2", { dedupeKey: "job:x" });
    expect(second.skipped).toBe("duplicate");
    expect(received.filter((x) => x.path.includes("sendMessage"))).toHaveLength(1);
  });
  it("a broken channel doesn't stop the other one, and never throws", async () => {
    failTelegram = true;
    const r = await new Alerter(cfgWith(), sys).send("test", "t", "b", { dedupeKey: "t2" });
    expect(r.channels.telegram).toMatch(/failed: Telegram HTTP 401/);
    expect(r.channels.email).toBe("ok");
    expect(r.sent).toBe(true);
  });
  it("reports which channels aren't set up", async () => {
    const a = new Alerter(cfgWith({ TELEGRAM_BOT_TOKEN: "", RESEND_API_KEY: "" }), sys);
    expect(a.configured()).toEqual({ telegram: false, email: false });
    expect((await a.send("test", "t", "b", { dedupeKey: "t3" })).sent).toBe(false);
  });
});

describe("budgets", () => {
  beforeEach(async () => { await importLegacy(sys, LEGACY); });

  it("monthly total, per client and per job limits are each enforced", async () => {
    await setBudgets(sys, { llmTotalMonthUsd: 10, llmPerClientMonthUsd: 4, llmPerJobUsd: 1 });
    expect((await checkBudget(sys, "monetize-brands")).ok).toBe(true);
    await addCost("monetize-brands", 4.5);
    const c = await checkBudget(sys, "monetize-brands");
    expect(c).toMatchObject({ ok: false, which: "client" });
    expect(c.message).toContain("$4.00");
    expect((await checkBudget(sys, null)).ok).toBe(true);
    await addCost(null, 6);
    expect(await checkBudget(sys, null)).toMatchObject({ ok: false, which: "total" });
  });

  it("last month's spend doesn't count", async () => {
    await setBudgets(sys, { llmTotalMonthUsd: 1, llmPerClientMonthUsd: 1, llmPerJobUsd: 1 });
    await admin.query("INSERT INTO llm_calls (client_id, role, model, status, cost_usd, prompt_sha256, created_at) VALUES ('monetize-brands', 'writer', 'm', 'ok', 50, 'x', now() - interval '45 days')");
    expect((await checkBudget(sys, "monetize-brands")).ok).toBe(true);
  });

  it("a job that reaches its budget is paused (reason budget), not failed, and keeps its progress", async () => {
    await setBudgets(sys, { llmTotalMonthUsd: 150, llmPerClientMonthUsd: 50, llmPerJobUsd: 1 });
    const k = (await admin.query("SELECT data FROM clients")).rows[0].data.keywords.find((x: any) => x.status === "new" && !x.assetId);
    const job = await createJob(sys, { id: "job_budget1", clientId: "monetize-brands", keywordId: k.id, keyword: k.keyword, assetType: k.assetType || "landing" }, { mock: false });
    await startRunner(sys);
    await admin.query("UPDATE jobs SET status = 'running' WHERE id = 'job_budget1'");
    // a "live" sample: the v2 mock's text, but every call costs $0.40 (recorded like a real call)
    const K = createKernel({ store: {} as any, sample: null, runSettings: { target: 9, maxRounds: 3 } });
    const mock: any = K.makeMockSample();
    let calls = 0;
    const costly: any = async (i: any, o: any) => { calls++; const r = await mock(i, o); await addCost("monetize-brands", 0.4, "job_budget1"); await admin.query("UPDATE jobs SET cost_usd = cost_usd + 0.4 WHERE id = 'job_budget1'"); return r; };
    costly.json = async (i: any, o: any) => { calls++; const r = await mock.json(i, o); await addCost("monetize-brands", 0.4, "job_budget1"); await admin.query("UPDATE jobs SET cost_usd = cost_usd + 0.4 WHERE id = 'job_budget1'"); return r; };
    const state = { hit: null as string | null };
    const out = await runJob({ pool: scoped(appRaw, ["monetize-brands"]), sysPool: sys, job, sample: withBudget(costly, sys, "monetize-brands", "job_budget1", state), budgetState: state });
    expect(calls).toBe(3); // $1.20 after three calls; the fourth was refused
    expect(out).toMatchObject({ status: "paused", pauseReason: "budget" });
    expect(out.pauseMessage).toContain("per-job budget of $1.00");
    const row = (await admin.query("SELECT status, job FROM jobs WHERE id = 'job_budget1'")).rows[0];
    expect(row.status).toBe("paused");
    expect(row.job.ctx.steps.some((s: any) => s.status === "done")).toBe(true); // progress kept for Resume
    expect((await admin.query("SELECT state, pause_reason FROM runner_state")).rows[0]).toEqual({ state: "paused", pause_reason: "budget" });
  });

  it("alerts at 80% and at 100%, once each per month", async () => {
    const cfg = cfgWith();
    const al = new Alerter(cfg, sys);
    await setBudgets(sys, { llmTotalMonthUsd: 10, llmPerClientMonthUsd: 100, llmPerJobUsd: 5 });
    await addCost(null, 8.5);
    await budgetAlerts(sys, al, null); await budgetAlerts(sys, al, null);
    let tg = received.filter((x) => x.path.includes("sendMessage"));
    expect(tg).toHaveLength(1); expect(tg[0].body.text).toContain("80% of budget used");
    await addCost(null, 2);
    await budgetAlerts(sys, al, null); await budgetAlerts(sys, al, null);
    tg = received.filter((x) => x.path.includes("sendMessage"));
    expect(tg).toHaveLength(2); expect(tg[1].body.text).toContain("budget reached, jobs paused");
  });

  it("the API refuses new live jobs over budget but allows mock jobs; shows spend and projection", async () => {
    const cfg = cfgWith();
    await setBudgets(sys, { llmTotalMonthUsd: 1, llmPerClientMonthUsd: 50, llmPerJobUsd: 1 });
    await addCost("monetize-brands", 1.2);
    const o = await makeUser(appRaw, "owner");
    const app = as(await buildApp({ cfg, pool: appRaw, redis }), o.token);
    const k = (await admin.query("SELECT data FROM clients")).rows[0].data.keywords.find((x: any) => x.status === "new");
    const live = await app.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_live1", clientId: "monetize-brands", keywordId: k.id, keyword: k.keyword } });
    expect(live.statusCode).toBe(409); expect(live.json().error.code).toBe("budget_reached");
    const mock = await app.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_mock1", clientId: "monetize-brands", keywordId: k.id, keyword: k.keyword, mock: true } });
    expect(mock.statusCode).toBe(200);
    const acct = await app.inject({ method: "GET", url: "/account" });
    expect(acct.body).toContain("$1.20</strong> of $1.00");
    expect(acct.body).toContain("Projected month end");
    const s = await budgetSummary(sys);
    expect(s.projected).toBeGreaterThanOrEqual(1.2);
    await app.close();
  });
});

describe("dormant clients (D-018)", () => {
  it("refuses jobs for a dormant client in the API", async () => {
    const cfg = cfgWith({ LLM_MODE: "mock" });
    cfg.owner = { ...cfg.owner, clients: [{ id: "porssa-usa", status: "dormant" }] };
    await admin.query("INSERT INTO clients (id, name, data) VALUES ('porssa-usa', 'Porssa USA', $1)", [{ name: "Porssa USA", keywords: [{ id: "k1", keyword: "quartzite slabs", status: "new" }] }]);
    const o = await makeUser(appRaw, "owner");
    const app = as(await buildApp({ cfg, pool: appRaw, redis }), o.token);
    const r = await app.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_d1", clientId: "porssa-usa", keywordId: "k1", keyword: "quartzite slabs", mock: true } });
    expect(r.statusCode).toBe(409); expect(r.json().error.code).toBe("client_dormant");
    await app.close();
  });
});

describe("stored client credentials (envelope encryption, guardrail 7)", () => {
  it("are stored sealed, readable only with the master key and in the client's own scope", async () => {
    await admin.query("INSERT INTO clients (id, name, data) VALUES ('client-a', 'A', '{}'), ('client-b', 'B', '{}')");
    const sealed = seal(testMk(), "credential:cred1", "wp-app-password abcd efgh");
    await scoped(appRaw, ["client-a"]).query("INSERT INTO client_credentials (id, client_id, kind, sealed) VALUES ('cred1', 'client-a', 'wordpress', $1)", [sealed]);
    const raw = (await admin.query("SELECT sealed::text AS s FROM client_credentials")).rows[0].s;
    expect(raw).not.toContain("wp-app-password");
    expect((await scoped(appRaw, ["client-b"]).query("SELECT * FROM client_credentials")).rowCount).toBe(0);
    const row = (await scoped(appRaw, ["client-a"]).query("SELECT sealed FROM client_credentials WHERE id = 'cred1'")).rows[0];
    expect(open(testMk(), "credential:cred1", row.sealed)).toBe("wp-app-password abcd efgh");
  });
});
