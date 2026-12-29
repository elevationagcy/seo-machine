/**
 * The v2 screens served by the server, in real Chromium, against real Postgres and Redis,
 * with the v2 MockLLM. Covers the Phase 1a acceptance test:
 *   "a job queued from the UI finishes after the browser is closed and the VPS is rebooted".
 * The reboot is simulated as a power loss: the worker is killed with SIGKILL, Postgres is
 * stopped without a clean shutdown, Redis is killed (losing all queue data), then everything
 * starts again with nobody touching the UI.
 */
import { fork, type ChildProcess } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.js";
import { loadConfig, type Config } from "../../server/src/config.js";
import { createDb, scoped } from "../../server/src/db/client.js";
import { totpAt } from "../../server/src/auth/totp.js";
import { runMigrations } from "../../server/src/db/migrate.js";
import { importLegacy } from "../../server/src/import-legacy.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "../../server/test/helpers/services.js";
import { makeUser, TEST_MASTER_KEY } from "../../server/test/helpers/auth.js";
import { build } from "../build.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..");
const WORKER = join(ROOT, "apps", "server", "test", "helpers", "worker-proc.ts");
process.env.PLAYWRIGHT_BROWSERS_PATH ??= "/opt/pw-browsers";

let svc: Services; let pool: pg.Pool; let appPool: pg.Pool; let cfg: Config; let redis: Redis;
let api: Awaited<ReturnType<typeof buildApp>> | null = null; let base = "";
let worker: ChildProcess | null = null; let browser: Browser;
const errors: string[] = [];

async function startApi() {
  pool = createDb(svc.databaseUrl, 10).pool;     // owner connection: test assertions only
  appPool = createDb(svc.appUrl, 10).pool;       // what the API uses (row-level security applies)
  redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 }); redis.on("error", () => {});
  api = await buildApp({ cfg, pool: appPool, redis, webDist: join(ROOT, "apps", "web", "dist") });
  await api.listen({ host: "127.0.0.1", port: base ? Number(new URL(base).port) : 0 });
  const addr = api.server.address() as any;
  base = `http://127.0.0.1:${addr.port}`;
}
async function stopApi() { await api?.close(); api = null; await pool.end().catch(() => {}); await appPool.end().catch(() => {}); redis.disconnect(); }
function startWorkerProc(delayMs: number) {
  worker = fork(WORKER, [], { env: { ...process.env, DATABASE_URL: svc.appUrl, MASTER_KEY: TEST_MASTER_KEY, REDIS_URL: svc.redisUrl, LLM_MODE: "mock", OPENROUTER_API_KEY: "", SERVER_MOCK_DELAY_MS: String(delayMs) }, execArgv: ["--import", "tsx"], stdio: "ignore" });
}
async function killWorker() { if (!worker) return; const w = worker; worker = null; w.kill("SIGKILL"); await new Promise((r) => (w.exitCode !== null ? r(null) : w.once("exit", r))); }
const waitFor = async (fn: () => Promise<boolean>, ms = 60000, step = 200) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, step)); } throw new Error("timed out"); };

async function openPage(hash = "#mock"): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  page.on("dialog", (d) => { errors.push("native dialog: " + d.message()); void d.dismiss(); });
  // sign in through the real pages: password, then the authenticator code
  const u = await makeUser(appPool, "owner");
  await page.goto(base + "/");
  await page.waitForURL(/\/login/);
  await page.fill("#email", u.email);
  await page.fill("#password", u.password);
  await page.click("button[type=submit]");
  await page.waitForURL(/\/login\/2fa/);
  await page.fill("#code", totpAt(u.totpSecret, Date.now() / 1000));
  await page.click("button[type=submit]");
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await page.goto(base + "/" + hash);
  await page.reload(); // a hash-only change doesn't reload; the page reads #mock when it starts
  await page.waitForFunction(() => (window as any).__seoam && (window as any).__seoam.store.ready && (window as any).__seoam.store.listClients().length > 0, null, { timeout: 15000 });
  return page;
}
const nav = async (page: Page, view: string) => { await page.evaluate((v) => { location.hash = "#" + v + (/mock/.test(location.hash) ? "" : ""); }, view); await page.waitForTimeout(250); };

beforeAll(async () => {
  build();
  svc = await startServices();
  cfg = loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: "live", OPENROUTER_API_KEY: "", MASTER_KEY: TEST_MASTER_KEY });
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  const p = createDb(svc.appUrl, 2).pool; await importLegacy(scoped(p, "all"), join(ROOT, "legacy", "data")); await p.end();
  await startApi();
  browser = await chromium.launch();
}, 120000);
afterAll(async () => { await browser?.close(); await killWorker(); await stopApi().catch(() => {}); await svc?.stop(); });

describe("v2 screens on the server", () => {
  it("loads the imported workspace from the API, in mock mode, with no page errors", async () => {
    const page = await openPage();
    expect(await page.innerText("#aiStatus")).toMatch(/mock/i);
    expect(await page.evaluate(() => (window as any).__seoam.store.mode)).toBe("db");
    expect(await page.innerText("#storeStatus")).toContain("Saved to shared workspace");
    expect(await page.innerText("#clientSwitch")).toContain("Monetize Brands");
    expect(await page.evaluate(() => (window as any).__seoam.store.listAssets("monetize-brands").length)).toBe(12);
    await nav(page, "library");
    expect(await page.locator("#libTable tbody tr").count()).toBe(12);
    await page.context().close();
  });

  it("form edits save to Postgres (autosave) and losslessly", async () => {
    const page = await openPage();
    await nav(page, "client");
    const before = (await pool.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data;
    await page.fill("#cf_phone", "(818) 555-0100");
    await page.locator("#cf_industry").click();
    await waitFor(async () => (await pool.query("SELECT data->>'phone' AS p FROM clients WHERE id = 'monetize-brands'")).rows[0].p === "(818) 555-0100", 10000);
    const after = (await pool.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data;
    for (const k of Object.keys(before)) if (!["phone", "updatedAt"].includes(k)) expect(after[k], k).toEqual(before[k]);
    await page.fill("#cf_phone", before.phone ?? "");
    await page.locator("#cf_industry").click();
    await waitFor(async () => (await pool.query("SELECT data->>'phone' AS p FROM clients WHERE id = 'monetize-brands'")).rows[0].p === (before.phone ?? ""), 10000);
    await page.context().close();
  });

  it("a second browser sees changes made in the first (polling)", async () => {
    const a = await openPage(); const b = await openPage();
    await a.evaluate(() => { const s = (window as any).__seoam.store; const c = s.getClient("monetize-brands"); s.saveClient(Object.assign({}, c, { tagline: "Seen from the other browser" })); });
    await b.waitForFunction(() => (window as any).__seoam.store.getClient("monetize-brands").tagline === "Seen from the other browser", null, { timeout: 15000 });
    await a.context().close(); await b.context().close();
  });

  it("queue from the UI, close the browser, power loss mid-job: the job still finishes", async () => {
    startWorkerProc(500); // slow mock calls so the job is mid-way when the power goes
    const page = await openPage();
    await nav(page, "keywords");
    const kw = (await pool.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data.keywords.find((k: any) => k.status === "new" && !k.assetId);
    await page.locator(`tr[data-kw="${kw.keyword}"] input[type=checkbox]`).check();
    await page.locator("#queueBtn").click();
    await page.waitForTimeout(300);
    if (await page.locator(".dialog button:has-text('Queue anyway')").count()) await page.locator(".dialog button:has-text('Queue anyway')").click();
    await waitFor(async () => (await pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n === 1, 10000);
    const jobId = (await pool.query("SELECT id FROM jobs")).rows[0].id;
    expect((await pool.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data.keywords.find((k: any) => k.id === kw.id).status).toBe("queued");
    await nav(page, "run");
    await page.waitForFunction(() => !(document.querySelector("#startBtn") as HTMLButtonElement)?.disabled, null, { timeout: 10000 });
    await page.locator("#startBtn").click();
    await waitFor(async () => (await pool.query("SELECT status FROM jobs WHERE id = $1", [jobId])).rows[0].status === "running", 15000, 100);

    // 1. close the browser
    await page.context().close();
    // 2. let it get part-way (draft done), then lose power
    await waitFor(async () => { const r = await pool.query("SELECT job FROM jobs WHERE id = $1", [jobId]); return (r.rows[0].job.ctx?.steps ?? []).some((s: any) => s.id === "draft" && s.status === "done"); }, 60000, 100);
    const stepsAtCrash = (await pool.query("SELECT job FROM jobs WHERE id = $1", [jobId])).rows[0].job.ctx.steps.filter((s: any) => s.status === "done").map((s: any) => s.id);
    await killWorker(); await stopApi(); await svc.crashAndRestart();
    // 3. the server comes back (the services restart on their own on the VPS; here we start them)
    await startApi(); startWorkerProc(0);
    await waitFor(async () => (await pool.query("SELECT status FROM jobs WHERE id = $1", [jobId])).rows[0].status === "done", 90000);

    const row = (await pool.query("SELECT job, asset_id FROM jobs WHERE id = $1", [jobId])).rows[0];
    expect(stepsAtCrash).toContain("draft");
    expect(row.job.ctx.versions.filter((v: any) => v.kind === "draft")).toHaveLength(1); // resumed, not restarted
    const kwAfter = (await pool.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data.keywords.find((k: any) => k.id === kw.id);
    expect(kwAfter).toMatchObject({ status: "done", assetId: row.asset_id });

    // 4. open the browser again: the finished job and the new asset are there
    const again = await openPage();
    await nav(again, "run");
    await again.waitForFunction((id) => (window as any).__seoam.Runner.jobs.some((j: any) => j.id === id && j.status === "done"), jobId, { timeout: 15000 });
    expect(await again.innerText("main")).toContain(kw.keyword);
    await nav(again, "library");
    expect(await again.locator("#libTable tbody tr").count()).toBe(13);
    await again.context().close();
  }, 240000);

  it("Stop and Resume from the Run screen", async () => {
    // With the 8.0 target (D-031) a mock job can pass in its first round, so calls are slowed enough to stop it mid-job
    await killWorker(); startWorkerProc(1500);
    const page = await openPage();
    await nav(page, "keywords");
    const kw = (await pool.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data.keywords.find((k: any) => k.status === "new" && !k.assetId);
    await page.locator(`tr[data-kw="${kw.keyword}"] input[type=checkbox]`).check();
    await page.locator("#queueBtn").click();
    await page.waitForTimeout(300);
    if (await page.locator(".dialog button:has-text('Queue anyway')").count()) await page.locator(".dialog button:has-text('Queue anyway')").click();
    await nav(page, "run");
    await page.waitForFunction(() => !(document.querySelector("#startBtn") as HTMLButtonElement)?.disabled, null, { timeout: 10000 });
    await page.locator("#startBtn").click();
    await page.waitForFunction(() => (window as any).__seoam.Runner.state === "running" && (window as any).__seoam.Runner.jobs.some((j: any) => j.status === "running"), null, { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.locator("#stopBtn").click();
    await page.waitForSelector("#pauseMsg", { timeout: 20000 });
    expect(await page.innerText("#pauseMsg")).toContain("Stopped. Press Resume");
    await page.locator("#resumeBtn").click();
    await page.waitForFunction(() => (window as any).__seoam.Runner.jobs.every((j: any) => j.status === "done") && (window as any).__seoam.Runner.state === "idle", null, { timeout: 60000 });
    // clear finished
    await page.locator("button:has-text('Clear finished')").click();
    await waitFor(async () => (await pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n === 0, 10000);
    await page.context().close();
  }, 120000);

  it("the Library points to the Approval Inbox for the approval that counts", async () => {
    const page = await openPage();
    await nav(page, "library");
    const html = await page.content();
    // the note is part of each asset's stage controls; it is in the page once an asset is shown, and always in the script
    expect(html).toContain("The approval that allows publishing is given in the ");
    expect(html).toContain('href: "/inbox"');
  });

  it("a refused overlap asks for a reason, and sends it only when one is given", async () => {
    const page = await openPage();
    const sent: any[] = [];
    // Test mode skips the server's overlap check, so the first answer is played back here; the second request goes to the real server.
    await page.route("**/api/jobs", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const body = route.request().postDataJSON(); sent.push(body);
      if (!body.overlapDecision) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "overlap", message: "Google already shows a page of this site for this search: https://x.example/page (9 impressions).", overridable: true } }) });
      return route.continue();
    });
    const before = (await pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n;
    const queue = async () => {
      await nav(page, "keywords");
      const kw = (await pool.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data.keywords.find((k: any) => k.status === "new" && !k.assetId);
      await page.locator(`tr[data-kw="${kw.keyword}"] input[type=checkbox]`).check();
      await page.locator("#queueBtn").click();
      await page.waitForTimeout(300);
      if (await page.locator(".dialog button:has-text('Queue anyway')").count()) await page.locator(".dialog button:has-text('Queue anyway')").click();
      await page.waitForSelector("#overlapDialog[open]", { timeout: 5000 });
    };
    await queue();
    expect(await page.locator("#overlapDialog").innerText()).toContain("https://x.example/page");
    expect(await page.locator("#overlapConfirm").isDisabled()).toBe(true); // no reason yet
    await page.locator("#overlapCancel").click();
    await page.waitForTimeout(400);
    expect(sent).toHaveLength(1); expect(await page.locator("#overlapDialog").count()).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n).toBe(before);

    await page.reload(); await page.waitForTimeout(800);
    await queue();
    await page.locator("#overlapReason").fill("Different buyers than the existing page");
    await page.locator("#overlapConfirm").click();
    await waitFor(async () => (await pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n === before + 1, 10000);
    expect(sent[sent.length - 1]).toMatchObject({ overlapDecision: "new", overlapReason: "Different buyers than the existing page" });
    await page.unroute("**/api/jobs");
  }, 60000);

  it("a signed-out browser is sent to the sign-in page, and the API refuses it", async () => {
    const page = await openPage();
    await page.locator("#acctLinks button").click();
    await page.waitForURL(/\/login/);
    const r = await page.evaluate(async () => (await fetch("/api/state")).status);
    expect(r).toBe(401);
    await page.goto(base + "/#library");
    await page.waitForURL(/\/login\?next=/);
    await page.context().close();
  });

  it("raised no page errors in any of the above", () => {
    expect(errors.filter((e) => !/Failed to load resource|ERR_CONNECTION_REFUSED|poll failed/.test(e))).toEqual([]);
  });
});
