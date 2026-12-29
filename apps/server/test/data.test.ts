/**
 * Phase 2 measurement, against local stand-ins for Google (token, Search Console, URL Inspection,
 * GA4, PageSpeed), DataForSEO and a client website (robots.txt + sitemap):
 * client isolation on the new tables, the URL Inspection quota budgeter (a simulated 2,000-call
 * cap), syncs, rank checks with the data budget, the baseline (fails listing what is missing;
 * completes when everything is set up), the Data page permissions, and the scheduler.
 */
import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { setBudgets, getBudgets } from "../src/budgets.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { dataClients, dataDeps } from "../src/data/factory.js";
import { updateDomain, getDomain } from "../src/data/domains.js";
import {
  collectRankChecks, postRankChecks, runConnector, syncGa4, syncGsc, syncInspection, syncPagespeed, syncSitemap, testConnector, trackPublishedUrl, INSPECTION_DAILY_LIMIT,
} from "../src/data/sync.js";
import { advanceBaseline, latestBaseline, startBaseline } from "../src/data/baseline.js";
import { runDataTask } from "../src/jobs/schedule.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, TEST_MASTER_KEY, testMk } from "./helpers/auth.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let sys: pg.Pool; let redis: Redis;
let fake: Server; let base = ""; let keyFile = ""; let pubKey = "";
const calls: Array<{ method: string; path: string; body: any; auth?: string }> = [];
let inspectOrder: string[] = [];
let sitemapUrls: string[] = [];
let dfsSeq = 0; const dfsPosted = new Map<string, any>();

function json(res: any, code: number, body: unknown) { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }
function datesBetween(a: string, b: string): string[] { const out: string[] = []; for (let d = new Date(a + "T12:00:00Z"); d <= new Date(b + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10)); return out; }

beforeAll(async () => {
  svc = await startServices();
  redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 });
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  pubKey = publicKey.export({ type: "spki", format: "pem" }).toString();
  const dir = mkdtempSync(join(tmpdir(), "sa-"));
  keyFile = join(dir, "sa.json");
  writeFileSync(keyFile, JSON.stringify({ type: "service_account", client_email: "seo-machine@test-project.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), project_id: "test-project" }));

  fake = createServer((req, res) => {
    let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => {
      const url = new URL(String(req.url), "http://x"); const p = url.pathname;
      let body: any = null; try { body = raw ? (raw.startsWith("{") || raw.startsWith("[") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : null; } catch { body = raw; }
      calls.push({ method: String(req.method), path: p + url.search, body, auth: req.headers.authorization });
      // ---- website
      if (p === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); res.end(`User-agent: *\nDisallow: /private/\nSitemap: ${base}/sitemap.xml\n`); return; }
      if (p === "/sitemap.xml") { res.writeHead(200, { "content-type": "application/xml" }); res.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${sitemapUrls.map((u, i) => `<url><loc>${u}</loc>${i % 2 ? "" : "<lastmod>2026-11-01</lastmod>"}</url>`).join("")}</urlset>`); return; }
      // ---- Google
      if (p === "/token") return json(res, 200, { access_token: "tok-1", token_type: "Bearer", expires_in: 3600 });
      if (p.startsWith("/webmasters/v3/sites/")) {
        const site = decodeURIComponent(p.split("/")[4]);
        if (site === "sc-domain:forbidden.example") return json(res, 403, { error: { code: 403, message: "User does not have sufficient permission", status: "PERMISSION_DENIED" } });
        const dates = datesBetween(body.startDate, body.endDate);
        let rows: any[];
        if (body.dimensions.length === 1) rows = dates.map((d) => ({ keys: [d], clicks: 5, impressions: 100, ctr: 0.05, position: 12.5 }));
        else rows = dates.flatMap((d) => [{ keys: [d, `${base}/`, "seo agency los angeles", "MOBILE"], clicks: 3, impressions: 60, ctr: 0.05, position: 8 }, { keys: [d, `${base}/services`, "instagram ads agency", "DESKTOP"], clicks: 2, impressions: 40, ctr: 0.05, position: 15 }]);
        return json(res, 200, { rows: rows.slice(body.startRow, body.startRow + body.rowLimit), responseAggregationType: "byPage" });
      }
      if (p === "/v1/urlInspection/index:inspect") {
        inspectOrder.push(body.inspectionUrl);
        const pass = !/\/new-|\/pub-/.test(body.inspectionUrl);
        return json(res, 200, { inspectionResult: { inspectionResultLink: "https://search.google.com/x", indexStatusResult: { verdict: pass ? "PASS" : "NEUTRAL", coverageState: pass ? "Submitted and indexed" : "Discovered - currently not indexed", robotsTxtState: "ALLOWED", indexingState: "INDEXING_ALLOWED", pageFetchState: pass ? "SUCCESSFUL" : "PAGE_FETCH_STATE_UNSPECIFIED", lastCrawlTime: pass ? "2026-12-01T10:00:00Z" : undefined, googleCanonical: pass ? body.inspectionUrl : undefined } } });
      }
      if (/^\/v1beta\/properties\/\d+:runReport$/.test(p)) {
        const dims = body.dimensions.map((x: any) => x.name);
        const dates = datesBetween(body.dateRanges[0].startDate, body.dateRanges[0].endDate).slice(-5).map((d) => d.replace(/-/g, ""));
        const rows = dims.includes("eventName")
          ? dims.length === 1 ? [{ dimensionValues: [{ value: "generate_lead" }], metricValues: [{ value: "7" }] }] : dates.map((d) => ({ dimensionValues: [{ value: d }, { value: "/" }, { value: "Organic Search" }, { value: "generate_lead" }], metricValues: [{ value: "2" }] }))
          : dates.map((d) => ({ dimensionValues: [{ value: d }, { value: "/" }, { value: "Organic Search" }], metricValues: [{ value: "10" }, { value: "2" }] }));
        return json(res, 200, { rows, rowCount: rows.length });
      }
      if (p === "/pagespeedonline/v5/runPagespeed") {
        return json(res, 200, { loadingExperience: { overall_category: "AVERAGE", metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2900, category: "AVERAGE" }, INTERACTION_TO_NEXT_PAINT: { percentile: 180, category: "FAST" }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 7, category: "FAST" } } }, lighthouseResult: { categories: { performance: { score: 0.81 } }, audits: {} } });
      }
      // ---- DataForSEO (HTTP 200 even on errors; status_code decides)
      if (p.startsWith("/v3/")) {
        if (req.headers.authorization !== "Basic " + Buffer.from("dfs@example.com:dfs-pass").toString("base64")) return json(res, 200, { status_code: 40100, status_message: "You are not authorized" });
        if (p === "/v3/appendix/user_data") return json(res, 200, { status_code: 20000, cost: 0, tasks: [{ status_code: 20000, result: [{ login: "dfs@example.com", money: { balance: 42.5, total: 50 } }] }] });
        if (p === "/v3/serp/google/locations/us") return json(res, 200, { status_code: 20000, tasks: [{ status_code: 20000, result: [{ location_code: 1013962, location_name: "Los Angeles,California,United States", location_type: "City" }, { location_code: 21137, location_name: "California,United States", location_type: "State" }] }] });
        if (p === "/v3/serp/google/organic/task_post") {
          const tasks = (body as any[]).map((t) => { const id = `t_${++dfsSeq}`; dfsPosted.set(id, t); return { id, status_code: 20100, status_message: "Task Created.", cost: 0.006, data: { keyword: t.keyword, tag: t.tag } }; });
          return json(res, 200, { status_code: 20000, cost: tasks.length * 0.006, tasks });
        }
        if (p === "/v3/serp/google/organic/tasks_ready") return json(res, 200, { status_code: 20000, tasks: [{ status_code: 20000, result: [...dfsPosted.keys()].map((id) => ({ id })) }] });
        const m = /^\/v3\/serp\/google\/organic\/task_get\/advanced\/(.+)$/.exec(p);
        if (m) {
          const t = dfsPosted.get(decodeURIComponent(m[1]));
          if (!t) return json(res, 200, { status_code: 20000, tasks: [{ status_code: 40401, status_message: "Task Not Found." }] });
          const host = new URL(base).hostname;
          const items = [
            { type: "local_pack", title: "Someone", domain: "other.com", rank_group: 1 },
            { type: "organic", rank_group: 1, rank_absolute: 2, domain: "competitor.com", url: "https://competitor.com/" },
            ...(t.keyword.includes("seo") ? [{ type: "organic", rank_group: 3, rank_absolute: 5, domain: host, url: `${base}/` }] : []),
          ];
          return json(res, 200, { status_code: 20000, tasks: [{ status_code: 20000, result: [{ keyword: t.keyword, check_url: "https://google.com/search?q=x", item_types: ["local_pack", "organic", ...(t.load_async_ai_overview ? ["ai_overview"] : [])], items }] }] });
        }
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
afterAll(async () => { await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); redis?.disconnect(); fake?.close(); await svc?.stop(); });
beforeEach(async () => {
  await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await redis.flushall();
  calls.length = 0; inspectOrder = []; dfsPosted.clear(); sitemapUrls = [`${base}/`, `${base}/services`, `${base}/about`];
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool;
  appRaw = createDb(svc.appUrl, 8).pool;
  sys = scoped(appRaw, "all");
  for (const id of ["alpha", "beta"]) await admin.query("INSERT INTO clients (id, name, data) VALUES ($1, $2, $3)", [id, id.toUpperCase(), { id, name: id, website: base, keywords: [{ id: "kw1", keyword: "SEO agency Glendale" }] }]);
});

function cfgWith(env: Record<string, string> = {}): Config {
  return loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: "mock", MASTER_KEY: TEST_MASTER_KEY,
    GOOGLE_SA_KEY_FILE: keyFile, GOOGLE_TOKEN_URI: base + "/token", GOOGLE_API_BASE: base, PAGESPEED_API_KEY: "psi-key",
    DATAFORSEO_LOGIN: "dfs@example.com", DATAFORSEO_PASSWORD: "dfs-pass", DATAFORSEO_BASE: base, ...env });
}
function depsFor(clientId: string, cfg = cfgWith(), extra: any = {}) {
  const c = dataClients(cfg, { allowPrivateForTests: true });
  (c.fetcher as any).opts.minIntervalMs = 0;
  return dataDeps(cfg, scoped(appRaw, [clientId]), sys, c, null, { limits: { inspectionSpacingMs: 0 }, ...extra });
}
async function setUp(clientId: string, extra: Record<string, any> = {}) {
  const d = depsFor(clientId);
  await getDomain(d.q, d.cfg, clientId);
  await updateDomain(d.q, clientId, { gscProperty: "sc-domain:127.0.0.1", ga4PropertyId: "123456789", sitemapUrl: `${base}/sitemap.xml`, locationCode: 1013962, ...extra });
  return d;
}

describe("client isolation on the measurement tables", () => {
  it("a client-scoped connection sees and writes only its own rows (database-enforced)", async () => {
    const a = await setUp("alpha"); await setUp("beta");
    await syncGsc(a, "alpha", { days: 3 });
    const b = depsFor("beta");
    expect((await b.q.query("SELECT count(*)::int AS n FROM gsc_daily")).rows[0].n).toBe(0);
    expect((await a.q.query("SELECT count(*)::int AS n FROM gsc_daily")).rows[0].n).toBeGreaterThan(0);
    await expect(b.q.query("INSERT INTO gsc_totals (client_id, date, clicks, impressions, ctr, position) VALUES ('alpha','2026-01-01',1,1,1,1)")).rejects.toThrow(/row-level security/);
    for (const t of ["domains", "gsc_daily", "gsc_totals", "tracked_urls", "url_inspections", "ga4_daily", "pagespeed", "rank_keywords", "rank_checks", "dfs_tasks", "connectors", "baselines", "data_costs"]) {
      const r = await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1 AND relnamespace = 'public'::regnamespace", [t]);
      expect({ t, ...r.rows[0] }).toEqual({ t, relrowsecurity: true, relforcerowsecurity: true });
    }
  });
});

describe("Search Console", () => {
  it("signs in with a service-account JWT, backfills 16 months once, then refetches only recent days", async () => {
    const d = await setUp("alpha");
    const r1 = await runConnector(d, "alpha", "gsc", () => syncGsc(d, "alpha"));
    expect(r1.ok).toBe(true);
    const tok = calls.find((c) => c.path === "/token")!;
    expect(tok.body.grant_type).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, p, sig] = String(tok.body.assertion).split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(claims).toMatchObject({ iss: "seo-machine@test-project.iam.gserviceaccount.com", aud: base + "/token", scope: "https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly" });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(3600);
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(pubKey, Buffer.from(sig, "base64url"))).toBe(true);
    const q1 = calls.find((c) => c.path.includes("searchAnalytics"))!;
    expect(q1.path).toContain("sc-domain%3A127.0.0.1");
    expect(q1.auth).toBe("Bearer tok-1");
    expect(q1.body).toMatchObject({ type: "web", dataState: "final", rowLimit: 25000 });
    expect(r1.detail.backfilled).toBe(true);
    const days1 = (await d.q.query("SELECT count(*)::int AS n FROM gsc_totals")).rows[0].n;
    expect(days1).toBeGreaterThan(480);
    calls.length = 0;
    const r2 = await runConnector(d, "alpha", "gsc", () => syncGsc(d, "alpha"));
    expect(r2.ok).toBe(true);
    const q2 = calls.find((c) => c.path.includes("searchAnalytics"))!;
    expect(datesBetween(q2.body.startDate, q2.body.endDate).length).toBeLessThanOrEqual(6);
    expect((await d.q.query("SELECT count(*)::int AS n FROM gsc_totals")).rows[0].n).toBe(days1); // idempotent
  });

  it("a 403 is recorded on the connector with a clear fix, and alerts", async () => {
    const d = await setUp("alpha", { gscProperty: "sc-domain:forbidden.example" });
    const sent: any[] = []; d.alerter = { send: async (...a: any[]) => { sent.push(a); return true; } } as any;
    const r = await runConnector(d, "alpha", "gsc", () => syncGsc(d, "alpha"));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("seo-machine@test-project.iam.gserviceaccount.com");
    const c = (await d.q.query("SELECT status, last_error FROM connectors WHERE client_id = 'alpha' AND kind = 'gsc'")).rows[0];
    expect(c.status).toBe("error");
    expect(sent[0][0]).toBe("connector");
  });

  it("missing setup is 'not set up', quietly", async () => {
    const d = depsFor("alpha", cfgWith({ GOOGLE_SA_KEY_FILE: "" }));
    const r = await runConnector(d, "alpha", "gsc", () => syncGsc(d, "alpha"));
    expect(r.notSetUp).toBe(true);
    expect((await d.q.query("SELECT status FROM connectors WHERE kind = 'gsc'")).rows[0].status).toBe("not_set_up");
  });
});

describe("URL Inspection quota budgeter", () => {
  it("never passes the simulated 2,000-call daily cap, inspects new pages first, and shares the count per property", async () => {
    const d = await setUp("alpha");
    // 2,400 older sitemap URLs + 12 pages the machine just published
    sitemapUrls = Array.from({ length: 2400 }, (_, i) => `${base}/old-${i}`);
    const sm = await syncSitemap(d, "alpha");
    expect(sm.urls).toBe(2400);
    await admin.query("UPDATE tracked_urls SET first_seen_at = now() - interval '90 days' WHERE client_id = 'alpha'");
    for (let i = 0; i < 12; i++) await trackPublishedUrl(d.q, "alpha", `${base}/pub-${i}`);
    const r = await syncInspection(d, "alpha");
    expect(inspectOrder.length).toBe(INSPECTION_DAILY_LIMIT);
    expect(inspectOrder.slice(0, 12).every((u) => u.includes("/pub-"))).toBe(true);
    expect(r).toMatchObject({ inspected: 2000, quotaUsed: 2000, quotaLimit: 2000, newFirst: 12, skippedForQuota: 0 });
    // same day: nothing left
    inspectOrder = [];
    const again = await syncInspection(d, "alpha");
    expect(inspectOrder.length).toBe(0);
    expect(again.inspected).toBe(0);
    // another client on the same property shares the same count
    const b = await setUp("beta");
    sitemapUrls = [`${base}/x`]; await syncSitemap(b, "beta");
    await syncInspection(b, "beta");
    expect(inspectOrder.length).toBe(0);
    const q = (await admin.query("SELECT used, used_new FROM inspection_quota")).rows[0];
    expect(q).toEqual({ used: 2000, used_new: 12 });
    // the remaining 412 URLs wait for tomorrow
    expect((await d.q.query("SELECT count(*)::int AS n FROM tracked_urls WHERE last_inspected_at IS NULL")).rows[0].n).toBe(412);
  }, 120_000);

  it("parallel runs cannot overspend the cap", async () => {
    const d = await setUp("alpha", {});
    const lim = { inspectionPerDay: 30, inspectionSpacingMs: 0 };
    sitemapUrls = Array.from({ length: 50 }, (_, i) => `${base}/old-${i}`);
    await syncSitemap(d, "alpha");
    const d1 = { ...d, limits: lim }; const d2 = { ...depsFor("alpha"), limits: lim };
    await Promise.all([syncInspection(d1, "alpha"), syncInspection(d2, "alpha")]);
    expect(inspectOrder.length).toBeLessThanOrEqual(30);
    expect((await admin.query("SELECT used FROM inspection_quota")).rows[0].used).toBeLessThanOrEqual(30);
  });

  it("stores Google's index status per URL", async () => {
    const d = await setUp("alpha");
    sitemapUrls = [`${base}/`, `${base}/new-page`];
    await syncSitemap(d, "alpha");
    await syncInspection(d, "alpha");
    const rows = (await d.q.query("SELECT url, verdict, coverage_state FROM tracked_urls ORDER BY url")).rows;
    expect(rows.find((r) => r.url.endsWith("/new-page")).verdict).toBe("NEUTRAL");
    expect(rows.find((r) => r.url === `${base}/`).coverage_state).toBe("Submitted and indexed");
  });
});

describe("GA4, PageSpeed, sitemap", () => {
  it("records key events per landing page and channel, with event names", async () => {
    const d = await setUp("alpha");
    const r = await syncGa4(d, "alpha", { days: 10 });
    expect(r.keyEventNames).toEqual(["generate_lead"]);
    const req = calls.find((c) => c.path.includes(":runReport") && c.body.dimensions.length === 4)!;
    expect(req.body.metrics).toEqual([{ name: "keyEvents" }]);
    expect(req.body.metricFilter.filter.fieldName).toBe("keyEvents");
    const tot = (await d.q.query("SELECT sum(key_events)::float AS k FROM ga4_daily WHERE event_name = 'generate_lead'")).rows[0].k;
    expect(tot).toBe(10);
  });

  it("measures Core Web Vitals (CLS percentile / 100) with the API key", async () => {
    const d = await setUp("alpha");
    await syncGsc(d, "alpha", { days: 5 });
    const r = await syncPagespeed(d, "alpha");
    expect(r.measured).toBeGreaterThan(0);
    const row = (await d.q.query("SELECT lcp_ms, inp_ms, cls::float AS cls, field_category, perf_score FROM pagespeed LIMIT 1")).rows[0];
    expect(row).toEqual({ lcp_ms: 2900, inp_ms: 180, cls: 0.07, field_category: "AVERAGE", perf_score: 81 });
    expect(calls.find((c) => c.path.startsWith("/pagespeedonline"))!.path).toContain("key=psi-key");
  });

  it("reads the sitemap and notes URLs without lastmod", async () => {
    const d = await setUp("alpha");
    const r = await syncSitemap(d, "alpha");
    expect(r.urls).toBe(3);
    expect(r.problems.join(" ")).toMatch(/no lastmod/);
  });
});

describe("rank tracking and the data budget", () => {
  it("posts Standard-queue tasks once a day, collects them, records cost", async () => {
    const d = await setUp("alpha");
    await syncGsc(d, "alpha", { days: 30 });
    const p = await postRankChecks(d, "alpha");
    expect(p.posted).toBe(3); // 2 GSC queries + 1 own keyword
    const body = calls.find((c) => c.path === "/v3/serp/google/organic/task_post")!.body;
    expect(body[0]).toMatchObject({ location_code: 1013962, language_code: "en", device: "mobile", depth: 100 });
    expect((await postRankChecks(d, "alpha")).posted).toBe(0); // not twice a day
    const c = await collectRankChecks(d, "alpha");
    expect(c.collected).toBe(3);
    const rows = (await d.q.query("SELECT keyword, rank_group, local_pack, in_local_pack FROM rank_checks ORDER BY keyword")).rows;
    expect(rows.find((r) => r.keyword === "seo agency los angeles")).toMatchObject({ rank_group: 3, local_pack: true, in_local_pack: false });
    expect(rows.find((r) => r.keyword === "instagram ads agency").rank_group).toBeNull();
    const spent = (await admin.query("SELECT sum(cost_usd)::float AS s FROM data_costs WHERE client_id = 'alpha'")).rows[0].s;
    expect(spent).toBeCloseTo(0.018, 6);
  });

  it("pauses (does not fail, no alert) when the per-domain data budget would be passed", async () => {
    const d = await setUp("alpha");
    const sent: any[] = []; d.alerter = { send: async (...a: any[]) => { sent.push(a); return true; } } as any;
    await syncGsc(d, "alpha", { days: 30 });
    await setBudgets(sys, { ...(await getBudgets(sys)), dataPerClientMonthUsd: 0.007 });
    const r = await runConnector(d, "alpha", "ranks", () => postRankChecks(d, "alpha"));
    // one task ($0.006) fits under $0.007, the rest are left for the budget
    expect(r.ok).toBe(true);
    expect(r.detail.posted).toBe(1);
    expect(r.detail.pausedForBudget).toBeGreaterThan(0);
    await setBudgets(sys, { ...(await getBudgets(sys)), dataPerClientMonthUsd: 0.001 });
    await admin.query("DELETE FROM dfs_tasks"); await admin.query("DELETE FROM rank_checks");
    const r2 = await runConnector(d, "alpha", "ranks", () => postRankChecks(d, "alpha"));
    expect(r2.ok).toBe(false);
    expect((await d.q.query("SELECT status FROM connectors WHERE kind = 'ranks'")).rows[0].status).toBe("paused");
    expect(sent.length).toBe(0);
  });

  it("a wrong DataForSEO login gives a clear error (HTTP 200 + status_code 40100)", async () => {
    const d = depsFor("alpha", cfgWith({ DATAFORSEO_PASSWORD: "wrong" }));
    const r = await testConnector(d, "alpha", "ranks");
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/refused the login/);
    const ok = await testConnector(await setUp("alpha"), "alpha", "ranks");
    expect(ok).toEqual({ ok: true, message: "Connected as dfs@example.com. Balance $42.50." });
  });
});

describe("baseline", () => {
  it("fails at once and lists what is missing when GSC or GA4 is not set up", async () => {
    const d = depsFor("alpha");
    const b = await startBaseline(d, "alpha");
    expect(b.status).toBe("failed");
    expect(b.missing).toEqual(expect.arrayContaining(["the Search Console property (Data page)", "the GA4 property ID (Data page)", "the rank location (Data page)"]));
    expect((await admin.query("SELECT action FROM audit_log WHERE action = 'baseline.failed'")).rowCount).toBe(1);
  });

  it("completes when everything is set up, after rank results arrive", async () => {
    const d = await setUp("alpha");
    let b = await startBaseline(d, "alpha");
    if (b.status === "collecting") b = await advanceBaseline(d, b);
    expect(b.status).toBe("complete");
    const s = b.summary.snapshot;
    expect(s.gsc.clicks).toBe(450); // 90 days x 5
    expect(s.index).toMatchObject({ urls: 3, indexed: 3, not_inspected: 0 });
    expect(s.ranks.keywords).toBe(3);
    expect(s.ga4.keyEvents[0]).toEqual({ event_name: "generate_lead", key_events: 10 });
    expect(s.cwv.length).toBeGreaterThan(0);
    expect((await latestBaseline(d.q, "alpha"))!.status).toBe("complete");
  }, 60_000);
});

describe("Data page", () => {
  it("owner sets up a domain; editor can test only their client; viewer can't test; invisible client is 404", async () => {
    const cfg = cfgWith();
    const c = dataClients(cfg, { allowPrivateForTests: true }); (c.fetcher as any).opts.minIntervalMs = 0;
    const app = await buildApp({ cfg, pool: appRaw, redis, webDist: null, mk: testMk(), data: c });
    const owner = await makeUser(appRaw, "owner");
    const editor = await makeUser(appRaw, "editor", { clients: ["alpha"] });
    const viewer = await makeUser(appRaw, "viewer", { clients: ["alpha"] });
    const http = (token: string) => { const a = as(app, token); return { get: (url: string) => a.inject({ method: "GET", url }), post: (url: string, payload: any) => a.inject({ method: "POST", url, payload }) }; };
    const o = http(owner.token), e = http(editor.token), v = http(viewer.token);
    let r = await o.get("/data?client=alpha");
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain("Search Console property");
    r = await o.post("/data/alpha/domain", { gscProperty: "nonsense", ga4PropertyId: "", device: "mobile" });
    expect(r.headers.location).toContain("err=");
    r = await o.post("/data/alpha/domain", { gscProperty: "sc-domain:127.0.0.1", ga4PropertyId: "123456789", sitemapUrl: "", device: "desktop" });
    expect(r.headers.location).toContain("ok=");
    expect((await admin.query("SELECT gsc_property, device FROM domains WHERE client_id = 'alpha'")).rows[0]).toEqual({ gsc_property: "sc-domain:127.0.0.1", device: "desktop" });
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'data.domain.update'")).rows[0].n).toBe(1);
    r = await e.post("/data/alpha/test/gsc", {});
    expect(r.statusCode).toBe(302);
    expect(decodeURIComponent(String(r.headers.location))).toContain("Connected.");
    expect((await e.post("/data/beta/test/gsc", {})).statusCode).toBe(404);
    expect((await e.post("/data/alpha/domain", { gscProperty: "" })).statusCode).toBe(403);
    expect((await e.post("/data/alpha/baseline", {})).statusCode).toBe(403);
    expect((await v.post("/data/alpha/test/gsc", {})).statusCode).toBe(403);
    expect((await e.get("/api/data/beta/summary")).statusCode).toBe(404);
    r = await o.post("/data/alpha/location", { query: "Los Angeles" });
    r = await o.get(String(r.headers.location));
    expect(r.body).toContain("Los Angeles,California,United States");
    r = await o.post("/data/alpha/domain", { only: "location", locationCode: "1013962" });
    expect((await admin.query("SELECT location_code FROM domains WHERE client_id = 'alpha'")).rows[0].location_code).toBe(1013962);
    await app.close();
  });
});

describe("tracked keywords", () => {
  it("owner stops irrelevant keywords; they stay stopped through the daily refresh; editors can't change them", async () => {
    const cfg = cfgWith();
    const c = dataClients(cfg, { allowPrivateForTests: true }); (c.fetcher as any).opts.minIntervalMs = 0;
    const app = await buildApp({ cfg, pool: appRaw, redis, webDist: null, mk: testMk(), data: c });
    const owner = await makeUser(appRaw, "owner"); const editor = await makeUser(appRaw, "editor", { clients: ["alpha"] });
    const http = (token: string) => { const a = as(app, token); return { get: (url: string) => a.inject({ method: "GET", url }), post: (url: string, payload: any) => a.inject({ method: "POST", url, payload }) }; };
    const o = http(owner.token), e = http(editor.token);
    const d = await setUp("alpha");
    await syncGsc(d, "alpha", { days: 30 });
    expect((await postRankChecks(d, "alpha")).posted).toBe(3);
    let page = (await o.get("/data?client=alpha")).body;
    expect(page).toContain("Tracked keywords");
    expect(page).toContain('value="instagram ads agency"');
    expect((await e.post("/data/alpha/keywords", { action: "stop", kw: "instagram ads agency" })).statusCode).toBe(403);
    expect((await e.post("/data/beta/keywords", { action: "stop", kw: "x" })).statusCode).toBe(404);
    const r = await o.post("/data/alpha/keywords", { action: "stop", kw: ["instagram ads agency", "Not In The List"] });
    expect(decodeURIComponent(String(r.headers.location))).toContain("Stopped tracking 1 keyword.");
    expect((await admin.query("SELECT active FROM rank_keywords WHERE client_id = 'alpha' AND keyword = 'instagram ads agency'")).rows[0].active).toBe(false);
    // the next day's refresh (same Search Console queries) does not bring it back, and it isn't checked
    const tomorrow = { ...d, now: () => new Date(Date.now() + 86400_000) };
    const p2 = await postRankChecks(tomorrow, "alpha");
    expect(p2.posted).toBe(2);
    expect((await admin.query("SELECT active FROM rank_keywords WHERE client_id = 'alpha' AND keyword = 'instagram ads agency'")).rows[0].active).toBe(false);
    page = (await o.get("/data?client=alpha")).body;
    expect(page).toContain("Stopped (1)");
    // add and resume
    await o.post("/data/alpha/keywords", { action: "add", add: "Marketing Agency Glendale\ninstagram ads agency" });
    const rows = (await admin.query("SELECT keyword, source, active FROM rank_keywords WHERE client_id = 'alpha' ORDER BY keyword")).rows;
    expect(rows.find((x) => x.keyword === "marketing agency glendale")).toMatchObject({ source: "target", active: true });
    expect(rows.find((x) => x.keyword === "instagram ads agency")).toMatchObject({ source: "gsc", active: true });
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'data.keywords.%'")).rows[0].n).toBe(2);
    await app.close();
  });
});

describe("scheduler", () => {
  it("the daily data task skips dormant clients and records every connector", async () => {
    const cfg = cfgWith();
    cfg.owner = { ...cfg.owner, clients: [{ id: "beta", status: "dormant" }] };
    await setUp("alpha"); await setUp("beta");
    const c = dataClients(cfg, { allowPrivateForTests: true }); (c.fetcher as any).opts.minIntervalMs = 0;
    const out = await runDataTask({ cfg, sys, raw: appRaw, mk: testMk(), backupUrl: null, alerter: null, data: c, log: () => {} } as any, "data", "2026-12-16");
    expect(out).toBe("ran");
    const kinds = (await admin.query("SELECT client_id, kind, status FROM connectors ORDER BY client_id, kind")).rows;
    expect(kinds.every((k) => k.client_id === "alpha")).toBe(true);
    expect(kinds.map((k) => k.kind).sort()).toEqual(["ga4", "gsc", "inspection", "ranks", "sitemap"]);
    expect(kinds.every((k) => k.status === "ok")).toBe(true);
    // the same slot never runs twice
    expect(await runDataTask({ cfg, sys, raw: appRaw, mk: testMk(), backupUrl: null, alerter: null, data: c, log: () => {} } as any, "data", "2026-12-16")).toBe("skipped");
  }, 60_000);
});
