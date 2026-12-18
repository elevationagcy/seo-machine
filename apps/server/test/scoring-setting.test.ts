/**
 * The scoring method setting (docs/SCORING-V3.md section 8): its default, the Run screen leaving
 * it alone, the owner's switch on the Account page, and how each job picks its method and keeps
 * it for life (live, mock, and resumed after a restart). Real Postgres and Redis.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import type pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKernel } from "@seo/kernel";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { importLegacy } from "../src/import-legacy.js";
import { startWorker, type WorkerHandle } from "../src/jobs/queue.js";
import { resolveJobScoring } from "../src/jobs/run-job.js";
import { getRunnerSettings, setRunnerScoring } from "../src/repo/docs.js";
import { totpAt } from "../src/auth/totp.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, TEST_MASTER_KEY } from "./helpers/auth.js";

/** Every kernel the code under test creates, with the scoring it was asked for. */
const made = vi.hoisted(() => [] as Array<{ scoring: unknown; mock: boolean }>);
vi.mock("@seo/kernel", async (importOriginal) => {
  const m: any = await importOriginal();
  return { ...m, createKernel: (deps: any = {}) => { made.push({ scoring: deps.scoring, mock: !deps.sample }); return m.createKernel(deps); } };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const LEGACY = join(resolve(HERE, "..", "..", ".."), "legacy", "data");
const ORIGIN = { origin: "http://localhost:80" };
let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let redis: Redis; let cfg: Config; let liveCfg: Config; let app: FastifyInstance;
let fake: Server; let w: WorkerHandle | null = null;

/**
 * A stand-in for OpenRouter that answers like the v2 MockLLM (so a live job can run end to end
 * with no real AI). Reviews also carry a v3 checklist (every check passed) and an empty claims
 * ledger, so the same answers are valid whichever scoring the job's kernel uses.
 */
function startFakeOpenRouter(): Promise<string> {
  const mock: any = createKernel({}).makeMockSample();
  let v3Ids: string[] = [];
  try { v3Ids = ((createKernel({ scoring: "v3" } as any) as any).ScoringV3?.CHECKS ?? []).map((c: any) => c.id); } catch { v3Ids = []; }
  fake = createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", async () => {
      const messages = JSON.parse(b).messages;
      const content = String(messages[0]?.content ?? "");
      let text: string;
      if (content.includes("<rubric>")) {
        const v = await mock.json(messages);
        text = JSON.stringify({ ...v, checks: v3Ids.map((id) => ({ id, grade: "pass", quote: "", fix: "" })), claims: [], otherIssues: [] });
      } else text = (await mock(messages)).text;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 100, cost: 0 } })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
  return new Promise((r) => fake.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(fake.address() as AddressInfo).port}`)));
}

beforeAll(async () => {
  svc = await startServices();
  const base = await startFakeOpenRouter();
  const env = { ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, MASTER_KEY: TEST_MASTER_KEY };
  cfg = loadConfig({ ...env, LLM_MODE: "mock", OPENROUTER_API_KEY: "" });
  liveCfg = loadConfig({ ...env, LLM_MODE: "live", OPENROUTER_API_KEY: "test-key", OPENROUTER_BASE_URL: base });
  redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 });
});
afterAll(async () => { if (w) await w.close(); await app?.close(); fake?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); redis?.disconnect(); await svc?.stop(); });
beforeEach(async () => {
  if (w) { await w.close(); w = null; }
  await app?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await redis.flushall();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool;
  appRaw = createDb(svc.appUrl, 8).pool;
  app = await buildApp({ cfg, pool: appRaw, redis });
  made.length = 0;
});

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const post = (url: string, body: Record<string, string>, token: string) =>
  app.inject({ method: "POST", url, payload: form(body), headers: { "content-type": "application/x-www-form-urlencoded", ...ORIGIN, cookie: `seo_session=${token}` } });
const runnerDoc = async () => (await admin.query("SELECT data FROM settings WHERE id = 'runner'")).rows[0].data;
const waitFor = async (fn: () => Promise<boolean>, ms = 60000, step = 150) => {
  const t = Date.now();
  while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, step)); }
  throw new Error("timed out");
};

describe("the setting", () => {
  it("defaults to v2, and /api/state shows it read-only next to target and rounds", async () => {
    expect(await runnerDoc()).toEqual({ target: 8, maxRounds: 3 }); // seed has no scoring field
    expect(await getRunnerSettings(scoped(appRaw, "all"))).toEqual({ target: 8, maxRounds: 3, scoring: "v2" });
    await admin.query("UPDATE settings SET data = data || '{\"scoring\": \"v9\"}' WHERE id = 'runner'");
    expect((await getRunnerSettings(scoped(appRaw, "all"))).scoring).toBe("v2"); // unknown value = v2
    const o = await makeUser(appRaw, "owner");
    const st = (await as(app, o.token).inject({ method: "GET", url: "/api/state" })).json();
    expect(st.runner.settings).toEqual({ target: 8, maxRounds: 3, scoring: "v2" });
  });

  it("the Run screen's PUT changes target and rounds only, never the scoring method, even if a browser sends one", async () => {
    await setRunnerScoring(scoped(appRaw, "all"), "v3");
    const o = await makeUser(appRaw, "owner");
    const r = await as(app, o.token).inject({ method: "PUT", url: "/api/runner/settings", payload: { target: 8.5, maxRounds: 4, scoring: "v2" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ target: 8.5, maxRounds: 4 }); // the browser's contract is unchanged
    expect(await runnerDoc()).toEqual({ target: 8.5, maxRounds: 4, scoring: "v3" });
    // an invalid value from the browser keeps the current one, and still leaves scoring alone
    await as(app, o.token).inject({ method: "PUT", url: "/api/runner/settings", payload: { target: 3 } });
    expect(await runnerDoc()).toEqual({ target: 8.5, maxRounds: 4, scoring: "v3" });
    const a = (await admin.query("SELECT inputs FROM audit_log WHERE action = 'queue.settings' ORDER BY id LIMIT 1")).rows[0].inputs;
    expect(a).toEqual({ from: { target: 8, maxRounds: 3 }, to: { target: 8.5, maxRounds: 4 } });
  });

  it("setRunnerScoring merges into the document and reports the previous value", async () => {
    const sys = scoped(appRaw, "all");
    await admin.query("UPDATE settings SET data = '{\"target\": 9, \"maxRounds\": 2, \"other\": 1}' WHERE id = 'runner'");
    expect(await setRunnerScoring(sys, "v3")).toEqual({ from: "v2", to: "v3", changed: true });
    expect(await setRunnerScoring(sys, "v3")).toEqual({ from: "v3", to: "v3", changed: false });
    expect(await runnerDoc()).toEqual({ target: 9, maxRounds: 2, other: 1, scoring: "v3" });
    await expect(setRunnerScoring(sys, "v4" as any)).rejects.toThrow(/unknown scoring/);
  });
});

describe("the Account page switch", () => {
  it("shows the panel to the owner only, with the current method and one sentence each", async () => {
    const o = await makeUser(appRaw, "owner");
    const html = (await app.inject({ method: "GET", url: "/account", headers: { cookie: `seo_session=${o.token}` } })).body;
    expect(html).toContain("<h2>Scoring method</h2>");
    expect(html).toContain("Now: <strong>v2</strong>");
    expect(html).toContain("v2: the original scoring.");
    expect(html).toContain("v3: checklist scoring with a claims ledger (docs/SCORING-V3.md).");
    expect(html).toMatch(/<option value="v2" selected>v2<\/option>/);
    expect(html).toContain('action="/account/scoring"');
    const e = await makeUser(appRaw, "editor");
    expect((await app.inject({ method: "GET", url: "/account", headers: { cookie: `seo_session=${e.token}` } })).body).not.toContain("Scoring method");
  });

  it("needs the owner with a fresh 2FA code, merges the setting, and audits before/after", async () => {
    const o = await makeUser(appRaw, "owner");
    await admin.query("UPDATE settings SET data = '{\"target\": 8.5, \"maxRounds\": 4}' WHERE id = 'runner'");
    await admin.query("UPDATE sessions SET twofa_at = now() - interval '13 hours' WHERE user_id = $1", [o.id]);
    const stale = await post("/account/scoring", { scoring: "v3" }, o.token);
    expect(stale.statusCode).toBe(302); expect(stale.headers.location).toMatch(/^\/account\/verify/);
    expect((await runnerDoc()).scoring).toBeUndefined();
    expect((await post("/account/verify", { code: totpAt(o.totpSecret, Date.now() / 1000), next: "/account" }, o.token)).statusCode).toBe(302);
    const ok = await post("/account/scoring", { scoring: "v3" }, o.token);
    expect(ok.headers.location).toBe("/account?done=scoring");
    expect(await runnerDoc()).toEqual({ target: 8.5, maxRounds: 4, scoring: "v3" });
    const a = (await admin.query("SELECT actor_type, actor_id, inputs FROM audit_log WHERE action = 'runner.scoring.changed'")).rows;
    expect(a).toEqual([{ actor_type: "user", actor_id: o.id, inputs: { from: { scoring: "v2" }, to: { scoring: "v3" } } }]);
    const page = (await app.inject({ method: "GET", url: "/account?done=scoring", headers: { cookie: `seo_session=${o.token}` } })).body;
    expect(page).toContain("Scoring method saved.");
    expect(page).toContain("Now: <strong>v3</strong>");
    // saving the same value again changes nothing and writes no audit entry
    expect((await post("/account/scoring", { scoring: "v3" }, o.token)).headers.location).toBe("/account?done=scoring-same");
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'runner.scoring.changed'")).rows[0].n).toBe(1);
    // and back
    expect((await post("/account/scoring", { scoring: "v2" }, o.token)).headers.location).toBe("/account?done=scoring");
    expect((await runnerDoc()).scoring).toBe("v2");
    // an unknown value is refused
    expect((await post("/account/scoring", { scoring: "v9" }, o.token)).statusCode).toBe(400);
    expect((await runnerDoc()).scoring).toBe("v2");
  });

  it("editors and viewers get 403 and change nothing", async () => {
    const e = await makeUser(appRaw, "editor");
    const v = await makeUser(appRaw, "viewer");
    expect((await post("/account/scoring", { scoring: "v3" }, e.token)).statusCode).toBe(403);
    expect((await post("/account/scoring", { scoring: "v3" }, v.token)).statusCode).toBe(403);
    expect((await runnerDoc()).scoring).toBeUndefined();
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'runner.scoring.changed'")).rows[0].n).toBe(0);
  });
});

describe("which scoring a job uses", () => {
  it("resolveJobScoring: mock is always v2; a recorded method is kept; a job with progress but none recorded started under v2", () => {
    expect(resolveJobScoring({}, { mock: true, setting: "v3" })).toBe("v2");
    expect(resolveJobScoring({ scoring: "v3" }, { mock: true, setting: "v3" })).toBe("v2");
    expect(resolveJobScoring({}, { mock: false, setting: "v3" })).toBe("v3");
    expect(resolveJobScoring({ ctx: null }, { mock: false, setting: "v3" })).toBe("v3");
    expect(resolveJobScoring({ scoring: "v3" }, { mock: false, setting: "v2" })).toBe("v3");
    expect(resolveJobScoring({ scoring: "v2" }, { mock: false, setting: "v3" })).toBe("v2");
    expect(resolveJobScoring({ ctx: { steps: [] } }, { mock: false, setting: "v3" })).toBe("v2");
    expect(resolveJobScoring({ scoring: "bogus" }, { mock: false, setting: "v3" })).toBe("v3");
  });

  async function firstNewKeyword(): Promise<any> {
    const c = (await admin.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data;
    return c.keywords.find((k: any) => k.status === "new" && !k.assetId);
  }
  const jobRow = async (id: string) => (await admin.query("SELECT status, job FROM jobs WHERE id = $1", [id])).rows[0];
  const jobAudit = async (id: string) => (await admin.query("SELECT action, outputs FROM audit_log WHERE actor_type = 'job' AND actor_id = $1 ORDER BY id DESC LIMIT 1", [id])).rows[0];

  it("a live job (scripted model, no real AI) creates its kernel with the setting, stores it on the job and in its audit entry", async () => {
    await importLegacy(scoped(appRaw, "all"), LEGACY);
    await setRunnerScoring(scoped(appRaw, "all"), "v3");
    const liveApp = await buildApp({ cfg: liveCfg, pool: appRaw, redis });
    const o = await makeUser(appRaw, "owner");
    const a = as(liveApp, o.token);
    const k = await firstNewKeyword();
    const r = await a.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_live_v3", clientId: "monetize-brands", clientName: "Monetize Brands", keywordId: k.id, keyword: k.keyword, assetType: k.assetType || "landing", mock: false } });
    expect(r.statusCode).toBe(200);
    w = await startWorker(liveCfg, appRaw, { dispatchMs: 150, log: () => {} });
    await a.inject({ method: "POST", url: "/api/runner/start" });
    await waitFor(async () => ["done", "paused"].includes((await jobRow("job_live_v3")).status), 90000);
    const row = await jobRow("job_live_v3");
    expect(row.status, JSON.stringify(row.job.error)).toBe("done");
    expect(row.job.scoring).toBe("v3");
    expect(made.filter((m) => !m.mock).map((m) => m.scoring)).toEqual(["v3"]);
    expect(await jobAudit("job_live_v3")).toEqual({ action: "job.done", outputs: { mock: false, scoring: "v3" } });
    expect((await admin.query("SELECT count(*)::int AS n FROM llm_calls WHERE job_id = 'job_live_v3'")).rows[0].n).toBeGreaterThan(1);
    await liveApp.close();
  }, 120000);

  it("a mock job uses v2 even when the setting is v3", async () => {
    await importLegacy(scoped(appRaw, "all"), LEGACY);
    await setRunnerScoring(scoped(appRaw, "all"), "v3");
    const o = await makeUser(appRaw, "owner");
    const a = as(app, o.token);
    const k = await firstNewKeyword();
    await a.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_mock_v2", clientId: "monetize-brands", clientName: "Monetize Brands", keywordId: k.id, keyword: k.keyword, assetType: k.assetType || "landing", mock: true } });
    w = await startWorker(cfg, appRaw, { dispatchMs: 150, log: () => {} });
    await a.inject({ method: "POST", url: "/api/runner/start" });
    await waitFor(async () => (await jobRow("job_mock_v2")).status === "done", 90000);
    expect((await jobRow("job_mock_v2")).job.scoring).toBe("v2");
    expect(made.map((m) => m.scoring)).toEqual(["v2"]);
    expect(await jobAudit("job_mock_v2")).toEqual({ action: "job.done", outputs: { mock: true, scoring: "v2" } });
  }, 120000);

  it("a job resumed after a restart keeps the scoring it started with, though the setting changed meanwhile", async () => {
    await importLegacy(scoped(appRaw, "all"), LEGACY);
    const k = await firstNewKeyword();
    // A live job that started under v3 and was left "running" by a worker that died before
    // its first checkpoint; the owner has since switched the machine back to v2.
    const job = { id: "job_resumed", clientId: "monetize-brands", clientName: "Monetize Brands", keywordId: k.id, keyword: k.keyword, assetType: k.assetType || "landing", mode: "new", status: "running", createdAt: new Date().toISOString(), ctx: null, error: "", scoring: "v3" };
    await admin.query("INSERT INTO jobs (id, client_id, status, mode, mock, job, started_at, attempts) VALUES ($1, 'monetize-brands', 'running', 'new', false, $2, now(), 1)", [job.id, job]);
    await admin.query("UPDATE runner_state SET state = 'running' WHERE id = 'main'");
    expect((await getRunnerSettings(scoped(appRaw, "all"))).scoring).toBe("v2");
    w = await startWorker(liveCfg, appRaw, { dispatchMs: 150, log: () => {} }); // recoverOrphans puts it back in the queue
    await waitFor(async () => ["done", "paused"].includes((await jobRow("job_resumed")).status), 90000);
    const row = await jobRow("job_resumed");
    expect(row.status, JSON.stringify(row.job.error)).toBe("done");
    expect(row.job.scoring).toBe("v3");
    expect(made.map((m) => m.scoring)).toEqual(["v3"]);
    expect(await jobAudit("job_resumed")).toEqual({ action: "job.done", outputs: { mock: false, scoring: "v3" } });
  }, 120000);

  it("a job's method is written to its row as soon as it starts (so a crash before the first checkpoint can't change it)", async () => {
    await importLegacy(scoped(appRaw, "all"), LEGACY);
    await setRunnerScoring(scoped(appRaw, "all"), "v3");
    const liveApp = await buildApp({ cfg: liveCfg, pool: appRaw, redis });
    const o = await makeUser(appRaw, "owner");
    const a = as(liveApp, o.token);
    const k = await firstNewKeyword();
    await a.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_pinned", clientId: "monetize-brands", clientName: "Monetize Brands", keywordId: k.id, keyword: k.keyword, assetType: k.assetType || "landing", mock: false } });
    expect((await jobRow("job_pinned")).job.scoring).toBeUndefined(); // not chosen at creation: at start
    w = await startWorker(liveCfg, appRaw, { dispatchMs: 150, log: () => {} });
    await a.inject({ method: "POST", url: "/api/runner/start" });
    await waitFor(async () => (await jobRow("job_pinned")).job.scoring === "v3", 30000, 20);
    // switching now doesn't affect the running job
    await setRunnerScoring(scoped(appRaw, "all"), "v2");
    await waitFor(async () => ["done", "paused"].includes((await jobRow("job_pinned")).status), 90000);
    expect((await jobRow("job_pinned")).job.scoring).toBe("v3");
    expect(made.filter((m) => !m.mock).map((m) => m.scoring)).toEqual(["v3"]);
    await liveApp.close();
  }, 120000);
});
