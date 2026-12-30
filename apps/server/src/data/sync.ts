/**
 * Phase 2 measurement syncs, one function per connector. Each records its status in
 * `connectors` (last sync, last success, last error) so the Data page can show it, and
 * raises a connector alert on failure (deduplicated per connector per day).
 *
 * All of these only READ from Google and DataForSEO. Nothing here changes a live site,
 * a Search Console property, or Google's index (guardrail 5; the Indexing API is not used).
 */
import type pg from "pg";
import type { Config } from "../config.js";
import type { Alerter } from "../alerts.js";
import { audit } from "../repo/audit.js";
import { checkDataBudget, recordDataCost } from "../budgets.js";
import { getDomain, type DomainConfig } from "./domains.js";
import { GoogleClient, ga4Report, gscQuery, inspectUrl, isIndexed, pagespeed } from "./google.js";
import { DataForSeo, readSerp } from "./dataforseo.js";
import { SafeFetcher } from "./fetcher.js";
import { readSitemaps } from "./sitemap.js";
import { refreshApprovedTracking } from "../strategy/lists.js";

export type ConnectorKind = "gsc" | "inspection" | "ga4" | "pagespeed" | "ranks" | "sitemap";
export const CONNECTOR_LABELS: Record<ConnectorKind, string> = {
  gsc: "Search Console performance", inspection: "Index status (URL Inspection)", sitemap: "Sitemap", ga4: "GA4 key events", pagespeed: "PageSpeed (Core Web Vitals)", ranks: "Rank tracking (DataForSEO)",
};

export interface DataDeps {
  cfg: Config;
  /** A pool scoped to this client (or "all"). */
  q: pg.Pool;
  /** The all-clients pool, for budgets and quotas. */
  sys: pg.Pool;
  google: GoogleClient | null;
  dfs: DataForSeo | null;
  fetcher: SafeFetcher;
  alerter?: Alerter | null;
  psiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (m: string) => void;
  /** For tests: overrides of quotas and pacing. */
  limits?: { inspectionPerDay?: number; inspectionPerMinute?: number; inspectionSpacingMs?: number };
}

/* ------------------------------------------------------------------ dates */
export function laDate(d: Date, tz = "America/Los_Angeles"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
/** Google's API quotas reset at midnight Pacific time. */
export const pacificDate = (d: Date) => laDate(d, "America/Los_Angeles");
export function addDays(date: string, n: number): string { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

/* ------------------------------------------------------------------ connector status */
export async function setConnector(q: pg.Pool, clientId: string, kind: ConnectorKind, status: "ok" | "error" | "paused" | "not_set_up", detail: any = null, error: string | null = null) {
  await q.query(
    `INSERT INTO connectors (client_id, kind, status, last_sync_at, last_ok_at, last_error, detail)
     VALUES ($1, $2, $3, now(), CASE WHEN $3 = 'ok' THEN now() END, $4, $5)
     ON CONFLICT (client_id, kind) DO UPDATE SET status = EXCLUDED.status, last_sync_at = now(),
       last_ok_at = CASE WHEN EXCLUDED.status = 'ok' THEN now() ELSE connectors.last_ok_at END,
       last_error = EXCLUDED.last_error, detail = coalesce(EXCLUDED.detail, connectors.detail)`,
    [clientId, kind, status, error, detail]);
}

async function failed(d: DataDeps, clientId: string, kind: ConnectorKind, e: any) {
  const msg = String(e?.message ?? e).slice(0, 500);
  await setConnector(d.q, clientId, kind, "error", null, msg);
  await audit(d.sys, { actorType: "system", action: `data.${kind}.failed`, clientId, outputs: { error: msg } });
  await d.alerter?.send("connector", `${CONNECTOR_LABELS[kind]} failed for ${clientId}`, msg, { dedupeKey: `connector:${clientId}:${kind}:${laDate(d.now?.() ?? new Date())}` }).catch(() => {});
  (d.log ?? console.log)(`[data] ${clientId} ${kind} failed: ${msg}`);
}

export class NotSetUp extends Error { constructor(m: string) { super(m); this.name = "NotSetUp"; } }

async function domainOrThrow(d: DataDeps, clientId: string): Promise<DomainConfig> {
  const dom = await getDomain(d.q, d.cfg, clientId);
  if (!dom) throw new NotSetUp("this client has no domain");
  return dom;
}

/** Runs one sync, recording status. "Not set up" is recorded quietly (no alert). */
export async function runConnector(d: DataDeps, clientId: string, kind: ConnectorKind, fn: () => Promise<any>): Promise<{ ok: boolean; detail?: any; error?: string; notSetUp?: boolean }> {
  try {
    const detail = await fn();
    await setConnector(d.q, clientId, kind, "ok", detail);
    return { ok: true, detail };
  } catch (e: any) {
    if (e instanceof NotSetUp) { await setConnector(d.q, clientId, kind, "not_set_up", null, e.message); return { ok: false, error: e.message, notSetUp: true }; }
    if (e instanceof BudgetPaused) { await setConnector(d.q, clientId, kind, "paused", null, e.message); return { ok: false, error: e.message }; }
    await failed(d, clientId, kind, e);
    return { ok: false, error: String(e?.message ?? e) };
  }
}
export class BudgetPaused extends Error { constructor(m: string) { super(m); this.name = "BudgetPaused"; } }

/* ------------------------------------------------------------------ Search Console performance */
/**
 * First sync: the last 16 months (all Search Console keeps). After that, the last 5 days are
 * fetched again each day, since recent data is still being finalized; older rows are kept forever.
 */
export async function syncGsc(d: DataDeps, clientId: string, opts: { days?: number } = {}): Promise<any> {
  const dom = await domainOrThrow(d, clientId);
  if (!d.google) throw new NotSetUp("the Google service account key is not installed (install.sh --google)");
  if (!dom.gscProperty) throw new NotSetUp("no Search Console property set for this domain");
  const today = laDate(d.now?.() ?? new Date());
  const last = (await d.q.query("SELECT max(date) AS m FROM gsc_totals WHERE client_id = $1", [clientId])).rows[0].m as string | null;
  const prev = (await d.q.query("SELECT detail FROM connectors WHERE client_id = $1 AND kind = 'gsc'", [clientId])).rows[0]?.detail;
  const end = addDays(today, -1);
  // The 16-month backfill happens once (even if a shorter fetch ran first); after that, the last 5 days again
  const backfill = !opts.days && !prev?.backfilled;
  const start = opts.days ? addDays(end, -(opts.days - 1)) : backfill || !last ? addDays(end, -486) : addDays(last, -4);
  const totals = await gscQuery(d.google, dom.gscProperty, { startDate: start, endDate: end, dimensions: ["date"] });
  const rows = await gscQuery(d.google, dom.gscProperty, { startDate: start, endDate: end, dimensions: ["date", "page", "query", "device"] });
  const c = await d.q.connect();
  try {
    await c.query("BEGIN");
    await c.query("DELETE FROM gsc_daily WHERE client_id = $1 AND date BETWEEN $2 AND $3", [clientId, start, end]);
    await c.query("DELETE FROM gsc_totals WHERE client_id = $1 AND date BETWEEN $2 AND $3", [clientId, start, end]);
    for (const t of totals) await c.query("INSERT INTO gsc_totals (client_id, date, clicks, impressions, ctr, position) VALUES ($1,$2,$3,$4,$5,$6)", [clientId, t.keys[0], t.clicks, t.impressions, t.ctr, t.position]);
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500); const vals: any[] = []; const ph: string[] = [];
      chunk.forEach((r, j) => { const b = j * 9; ph.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`); vals.push(clientId, r.keys[0], r.keys[1], r.keys[2], r.keys[3], r.clicks, r.impressions, r.ctr, r.position); });
      await c.query(`INSERT INTO gsc_daily (client_id, date, page, query, device, clicks, impressions, ctr, position) VALUES ${ph.join(",")} ON CONFLICT DO NOTHING`, vals);
    }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  return { from: start, to: end, days: totals.length, rows: rows.length, backfilled: !!(prev?.backfilled || backfill), note: "Search Console data usually lags 2-3 days; anonymized queries appear only in the site totals." };
}

/* ------------------------------------------------------------------ sitemap */
export async function syncSitemap(d: DataDeps, clientId: string): Promise<any> {
  const dom = await domainOrThrow(d, clientId);
  const res = await readSitemaps(d.fetcher, dom.domain, dom.sitemapUrl);
  if (!res.urls.length) throw new Error(res.problems.join("; ") || "no URLs in the sitemap");
  const c = await d.q.connect();
  try {
    await c.query("BEGIN");
    await c.query("UPDATE tracked_urls SET in_sitemap = false WHERE client_id = $1 AND source = 'sitemap'", [clientId]);
    for (const u of res.urls) {
      await c.query(`INSERT INTO tracked_urls (client_id, url, source, lastmod, in_sitemap) VALUES ($1,$2,'sitemap',$3,true)
                     ON CONFLICT (client_id, url) DO UPDATE SET lastmod = EXCLUDED.lastmod, in_sitemap = true`, [clientId, u.loc, u.lastmod]);
    }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  return { sitemaps: res.sitemaps, urls: res.urls.length, problems: res.problems };
}

/* ------------------------------------------------------------------ URL Inspection with a quota budget */
/**
 * Google allows 2,000 URL Inspection calls per day and 600 per minute, per property
 * (https://developers.google.com/webmaster-tools/limits#url-inspection). The budgeter:
 *   1. never goes past the daily limit (counted per property per Pacific day, in the database,
 *      so restarts and several clients on one property share one count);
 *   2. spends the day's calls on new URLs first: published by the machine or first seen in the
 *      last 30 days and not yet indexed, then URLs never inspected, then the oldest inspection;
 *   3. inspects a URL at most once a day, and indexed older URLs at most once a week;
 *      a page published by the machine: every day for 30 days (indexed or not), then once a week
 *      until day 90 (indexed or not), then like any other URL;
 *   4. stays under the per-minute limit.
 */
export const INSPECTION_DAILY_LIMIT = 2000;
export const INSPECTION_MINUTE_LIMIT = 600;

export async function pickUrlsToInspect(q: pg.Pool, clientId: string, max: number, now: Date = new Date()): Promise<Array<{ url: string; isNew: boolean }>> {
  if (max <= 0) return [];
  const r = await q.query(
    `SELECT url,
            ((published_at IS NOT NULL AND published_at > $3::timestamptz - interval '30 days') OR first_seen_at > $3::timestamptz - interval '30 days')
              AND coalesce(verdict, '') <> 'PASS' AS is_new
       FROM tracked_urls
      WHERE client_id = $1 AND (in_sitemap OR source <> 'sitemap')
        AND (last_inspected_at IS NULL OR last_inspected_at < $3::timestamptz - interval '20 hours')
        AND NOT (coalesce(verdict, '') = 'PASS' AND coalesce(last_inspected_at > $3::timestamptz - interval '7 days', false)
                 AND NOT ((published_at IS NOT NULL AND published_at > $3::timestamptz - interval '30 days') OR first_seen_at > $3::timestamptz - interval '30 days'))
        -- Phase 4: days 30 to 90 after publishing are weekly, also for a page that isn't indexed
        AND NOT coalesce(published_at <= $3::timestamptz - interval '30 days' AND published_at > $3::timestamptz - interval '90 days'
                         AND last_inspected_at > $3::timestamptz - interval '6 days 20 hours', false)
      ORDER BY is_new DESC, (published_at IS NOT NULL) DESC, last_inspected_at ASC NULLS FIRST, url
      LIMIT $2`, [clientId, max, now.toISOString()]);
  return r.rows.map((x) => ({ url: x.url, isNew: !!x.is_new }));
}

/** Reserves `n` calls for today; returns how many were granted. Atomic, so parallel runs can't overspend. */
export async function reserveInspections(sys: pg.Pool, property: string, day: string, n: number, newCount: number, limit = INSPECTION_DAILY_LIMIT): Promise<number> {
  if (n <= 0) return 0;
  await sys.query("INSERT INTO inspection_quota (property, day, used) VALUES ($1, $2, 0) ON CONFLICT DO NOTHING", [property, day]);
  // FOR UPDATE: a parallel run waits here and then sees the other run's count
  const r = await sys.query(
    `WITH cur AS (SELECT used FROM inspection_quota WHERE property = $1 AND day = $2 FOR UPDATE),
          g AS (SELECT GREATEST(0, LEAST($3::int, $4::int - used)) AS granted FROM cur)
     UPDATE inspection_quota q SET used = q.used + g.granted, used_new = q.used_new + LEAST($5::int, g.granted)
       FROM g WHERE q.property = $1 AND q.day = $2 RETURNING g.granted`,
    [property, day, n, limit, newCount]);
  return Number(r.rows[0]?.granted ?? 0);
}

export async function quotaUsed(sys: pg.Pool, property: string, day: string): Promise<number> {
  const r = await sys.query("SELECT used FROM inspection_quota WHERE property = $1 AND day = $2", [property, day]);
  return r.rowCount ? Number(r.rows[0].used) : 0;
}

export async function syncInspection(d: DataDeps, clientId: string, opts: { max?: number } = {}): Promise<any> {
  const dom = await domainOrThrow(d, clientId);
  if (!d.google) throw new NotSetUp("the Google service account key is not installed (install.sh --google)");
  if (!dom.gscProperty) throw new NotSetUp("no Search Console property set for this domain");
  const day = pacificDate(d.now?.() ?? new Date());
  const perDay = Math.min(INSPECTION_DAILY_LIMIT, d.limits?.inspectionPerDay ?? INSPECTION_DAILY_LIMIT);
  const remaining = perDay - (await quotaUsed(d.sys, dom.gscProperty, day));
  const want = await pickUrlsToInspect(d.q, clientId, Math.min(remaining, opts.max ?? remaining), d.now?.());
  const granted = await reserveInspections(d.sys, dom.gscProperty, day, want.length, want.filter((w) => w.isNew).length, perDay);
  const batch = want.slice(0, granted);
  const perMinute = Math.min(INSPECTION_MINUTE_LIMIT, d.limits?.inspectionPerMinute ?? 500);
  const spacing = d.limits?.inspectionSpacingMs ?? Math.ceil(60_000 / perMinute);
  let indexed = 0, done = 0, errors = 0; let lastError = "";
  for (const w of batch) {
    const t0 = Date.now();
    try {
      const i = await inspectUrl(d.google, dom.gscProperty, w.url);
      await d.q.query(`INSERT INTO url_inspections (client_id, url, coverage_state, verdict, indexing_state, robots_txt_state, page_fetch_state, last_crawl_time, google_canonical, user_canonical, raw)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [clientId, w.url, i.coverageState, i.verdict, i.indexingState, i.robotsTxtState, i.pageFetchState, i.lastCrawlTime, i.googleCanonical, i.userCanonical, i.raw]);
      await d.q.query("UPDATE tracked_urls SET last_inspected_at = now(), coverage_state = $3, verdict = $4 WHERE client_id = $1 AND url = $2", [clientId, w.url, i.coverageState, i.verdict]);
      if (isIndexed(i)) indexed++;
      done++;
    } catch (e: any) {
      errors++; lastError = String(e?.message ?? e);
      if (e?.status === 429 || e?.status === 403 || e?.status === 401) break; // quota or access problem: stop for today
    }
    const wait = spacing - (Date.now() - t0);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  if (errors && !done) throw new Error(lastError);
  return { day, inspected: done, indexed, errors, newFirst: batch.filter((b) => b.isNew).length, quotaUsed: await quotaUsed(d.sys, dom.gscProperty, day), quotaLimit: perDay, skippedForQuota: want.length - batch.length, ...(errors ? { lastError } : {}) };
}

/** Called when the machine publishes a page (publish/service.ts, inside its transaction): tracks it so it is inspected first. */
export async function trackPublishedUrl(q: pg.Pool | pg.PoolClient, clientId: string, url: string, at: Date = new Date()): Promise<void> {
  // source becomes "published" for a sitemap URL too, so it is still inspected if it drops out of the sitemap
  await q.query(`INSERT INTO tracked_urls (client_id, url, source, published_at, in_sitemap) VALUES ($1, $2, 'published', $3, false)
                 ON CONFLICT (client_id, url) DO UPDATE SET published_at = EXCLUDED.published_at, source = 'published'`, [clientId, url, at.toISOString()]);
}

/* ------------------------------------------------------------------ GA4 key events */
/**
 * Two reports per day range:
 *   sessions and keyEvents by date x landingPage x sessionDefaultChannelGroup (eventName "(all)");
 *   keyEvents by date x landingPage x channel x eventName, only rows with keyEvents > 0
 *   (which key event: generate_lead / form submit, click-to-call, ...).
 * First sync: 14 months; then the last 3 days again each day (GA4 can still process late hits).
 */
export async function syncGa4(d: DataDeps, clientId: string, opts: { days?: number } = {}): Promise<any> {
  const dom = await domainOrThrow(d, clientId);
  if (!d.google) throw new NotSetUp("the Google service account key is not installed (install.sh --google)");
  if (!dom.ga4PropertyId) throw new NotSetUp("no GA4 property set for this domain");
  const today = laDate(d.now?.() ?? new Date());
  const last = (await d.q.query("SELECT max(date) AS m FROM ga4_daily WHERE client_id = $1", [clientId])).rows[0].m as string | null;
  const prev = (await d.q.query("SELECT detail FROM connectors WHERE client_id = $1 AND kind = 'ga4'", [clientId])).rows[0]?.detail;
  const end = addDays(today, -1);
  const backfill = !opts.days && !prev?.backfilled;
  const start = opts.days ? addDays(end, -(opts.days - 1)) : backfill || !last ? addDays(end, -425) : addDays(last, -2);
  const base = await ga4Report(d.google, dom.ga4PropertyId, { startDate: start, endDate: end, dimensions: ["date", "landingPage", "sessionDefaultChannelGroup"], metrics: ["sessions", "keyEvents"] });
  const byEvent = await ga4Report(d.google, dom.ga4PropertyId, {
    startDate: start, endDate: end, dimensions: ["date", "landingPage", "sessionDefaultChannelGroup", "eventName"], metrics: ["keyEvents"],
    metricFilter: { filter: { fieldName: "keyEvents", numericFilter: { operation: "GREATER_THAN", value: { doubleValue: 0 } } } },
  });
  const iso = (g: string) => (/^\d{8}$/.test(g) ? `${g.slice(0, 4)}-${g.slice(4, 6)}-${g.slice(6, 8)}` : g);
  const c = await d.q.connect(); const events = new Set<string>();
  try {
    await c.query("BEGIN");
    await c.query("DELETE FROM ga4_daily WHERE client_id = $1 AND date BETWEEN $2 AND $3", [clientId, start, end]);
    const ins = async (date: string, lp: string, ch: string, ev: string, ke: number, s: number) =>
      c.query(`INSERT INTO ga4_daily (client_id, date, landing_page, channel_group, event_name, key_events, sessions) VALUES ($1,$2,$3,$4,$5,$6,$7)
               ON CONFLICT (client_id, date, landing_page, channel_group, event_name) DO UPDATE SET key_events = EXCLUDED.key_events, sessions = EXCLUDED.sessions`, [clientId, date, lp, ch, ev, ke, s]);
    for (const r of base.rows) await ins(iso(r.d[0]), r.d[1], r.d[2], "(all)", r.m[1], r.m[0]);
    for (const r of byEvent.rows) { events.add(r.d[3]); await ins(iso(r.d[0]), r.d[1], r.d[2], r.d[3], r.m[0], 0); }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  const keyEventNames = [...events].sort();
  return { from: start, to: end, rows: base.rows.length, keyEventNames, backfilled: !!(prev?.backfilled || backfill), warning: keyEventNames.length ? undefined : "No key events recorded in this period. Mark form submissions and click-to-call as key events in GA4 (RUNBOOK, GA4 key events)." };
}

/* ------------------------------------------------------------------ PageSpeed (weekly) */
/** The home page plus the 9 pages with the most Search Console clicks in the last 28 days, mobile. */
export async function syncPagespeed(d: DataDeps, clientId: string, opts: { maxUrls?: number } = {}): Promise<any> {
  const dom = await domainOrThrow(d, clientId);
  const home = `https://${dom.domain}/`;
  const top = await d.q.query(
    `SELECT page FROM gsc_daily WHERE client_id = $1 AND date >= to_char(now() - interval '31 days', 'YYYY-MM-DD')
      GROUP BY page ORDER BY sum(clicks) DESC, sum(impressions) DESC LIMIT 20`, [clientId]);
  const urls = [home, ...top.rows.map((r) => r.page as string).filter((u) => u.replace(/\/$/, "") !== home.replace(/\/$/, ""))].slice(0, opts.maxUrls ?? 10);
  let ok = 0; const problems: string[] = [];
  for (const url of urls) {
    try {
      const p = await pagespeed(url, dom.device, d.psiKey, d.fetchImpl, d.cfg.data?.pagespeedBase);
      await d.q.query("INSERT INTO pagespeed (client_id, url, strategy, lcp_ms, inp_ms, cls, field_category, perf_score, raw) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [clientId, url, dom.device, p.lcpMs, p.inpMs, p.cls, p.fieldCategory, p.perfScore, p.raw]);
      ok++;
    } catch (e: any) { problems.push(`${url}: ${e.message}`); }
  }
  if (!ok) throw new Error(problems[0] ?? "no URLs measured");
  return { measured: ok, of: urls.length, strategy: dom.device, problems };
}

/* ------------------------------------------------------------------ ranks (DataForSEO Standard queue) */
/** The provisional keyword list: the top 50 Search Console queries (90 days) plus the client's own keywords. */
export async function refreshRankKeywords(d: DataDeps, clientId: string): Promise<{ added: number; total: number }> {
  // Phase 3: once the owner has approved a target list, tracking covers that list and nothing is added from Search Console.
  const approved = await refreshApprovedTracking(d.q, clientId);
  if (approved) return approved;
  const gsc = await d.q.query(
    `SELECT query FROM gsc_daily WHERE client_id = $1 AND date >= to_char(now() - interval '93 days', 'YYYY-MM-DD')
      GROUP BY query ORDER BY sum(impressions) DESC LIMIT 50`, [clientId]);
  const cl = await d.q.query("SELECT data FROM clients WHERE id = $1", [clientId]);
  const own = (Array.isArray(cl.rows[0]?.data?.keywords) ? cl.rows[0].data.keywords : []).map((k: any) => String(k?.keyword ?? "").trim()).filter(Boolean);
  let added = 0;
  const add = async (kw: string, source: string) => {
    const k = kw.toLowerCase().replace(/\s+/g, " ").trim(); if (!k || k.length > 200) return;
    const r = await d.q.query("INSERT INTO rank_keywords (client_id, keyword, source) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [clientId, k, source]);
    added += r.rowCount ?? 0;
  };
  for (const r of gsc.rows) await add(r.query, "gsc");
  for (const k of own) await add(k, "profile");
  const total = Number((await d.q.query("SELECT count(*)::int AS n FROM rank_keywords WHERE client_id = $1 AND active", [clientId])).rows[0].n);
  return { added, total };
}

/** Configured price estimate per Standard-queue SERP task, used only for the before-posting budget check. */
export function serpTaskEstimate(cfg: Config): number {
  const v = Number(cfg.owner?.dataforseo?.estimates?.serp_standard_task_usd);
  return Number.isFinite(v) && v > 0 ? v : 0.0066; // Standard queue, depth 100: $0.0012 + 9 x $0.0006
}
/** AI Overview content is loaded on one day a week only (it doubles the SERP price). Monday, LA time. */
export const aiOverviewDay = (day: string) => new Date(day + "T12:00:00Z").getUTCDay() === 1;

/** Posts today's rank checks (once per keyword per day). Pauses, without failing, at a budget cap. */
export async function postRankChecks(d: DataDeps, clientId: string): Promise<any> {
  const dom = await domainOrThrow(d, clientId);
  if (!d.dfs) throw new NotSetUp("DataForSEO is not set up (install.sh --dataforseo)");
  if (!dom.locationCode) throw new NotSetUp("no rank location set for this domain (choose it on the Data page)");
  const day = laDate(d.now?.() ?? new Date());
  await refreshRankKeywords(d, clientId);
  const kws = (await d.q.query(
    `SELECT keyword FROM rank_keywords k WHERE client_id = $1 AND active
        AND NOT EXISTS (SELECT 1 FROM rank_checks r WHERE r.client_id = k.client_id AND r.keyword = k.keyword AND r.day = $2 AND r.device = $3)
        AND NOT EXISTS (SELECT 1 FROM dfs_tasks t WHERE t.client_id = k.client_id AND t.keyword = k.keyword AND t.day = $2 AND t.device = $3 AND t.status IN ('posted','done'))
      ORDER BY source = 'profile' DESC, added_at`, [clientId, day, dom.device])).rows.map((r) => r.keyword as string);
  if (!kws.length) return { posted: 0, day, note: "all keywords already checked today" };
  const withAio = aiOverviewDay(day);
  const est = serpTaskEstimate(d.cfg) + (withAio ? 0.0006 : 0); // load_async_ai_overview adds one base price
  const budget = await checkDataBudget(d.sys, clientId, est * kws.length);
  let list = kws;
  if (!budget.ok) {
    // Post as many as fit; if none fit, pause.
    let fit = 0; while (fit < kws.length && (await checkDataBudget(d.sys, clientId, est * (fit + 1))).ok) fit++;
    if (!fit) throw new BudgetPaused(budget.message);
    list = kws.slice(0, fit);
  }
  let posted = 0, cost = 0;
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    const res = await d.dfs.postSerpTasks(chunk.map((keyword) => ({ keyword, location_code: dom.locationCode!, language_code: dom.languageCode, device: dom.device, depth: 100, tag: `${clientId}|${day}`, ...(withAio ? { load_async_ai_overview: true } : {}) })));
    for (const t of res) {
      if (!t.ok) { (d.log ?? console.log)(`[data] DataForSEO did not create a task for "${t.keyword}": ${t.message}`); continue; }
      await d.q.query("INSERT INTO dfs_tasks (task_id, client_id, kind, keyword, day, device, location_code, cost_usd) VALUES ($1,$2,'serp',$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
        [t.id, clientId, t.keyword, day, dom.device, dom.locationCode, t.cost]);
      await recordDataCost(d.sys, "dataforseo", clientId, "serp/google/organic/task_post", t.cost);
      posted++; cost += t.cost;
    }
  }
  return { day, posted, of: kws.length, costUsd: Math.round(cost * 10000) / 10000, ...(list.length < kws.length ? { pausedForBudget: kws.length - list.length } : {}) };
}

/** Collects finished rank tasks (Standard queue results are usually ready within minutes, up to ~45). */
export async function collectRankChecks(d: DataDeps, clientId: string): Promise<any> {
  const dom = await domainOrThrow(d, clientId);
  if (!d.dfs) throw new NotSetUp("DataForSEO is not set up (install.sh --dataforseo)");
  const open = (await d.q.query("SELECT task_id, keyword, day, device, location_code, cost_usd, posted_at FROM dfs_tasks WHERE client_id = $1 AND status = 'posted' ORDER BY posted_at", [clientId])).rows;
  if (!open.length) return { collected: 0, waiting: 0 };
  let collected = 0, waiting = 0;
  const ready = new Set(await d.dfs.tasksReady());
  for (const t of open) {
    const res = ready.has(t.task_id) || Date.now() - new Date(t.posted_at).getTime() > 2 * 3600_000 ? await d.dfs.serpResult(t.task_id) : null;
    if (!res) {
      waiting++;
      if (Date.now() - new Date(t.posted_at).getTime() > 3 * 24 * 3600_000) await d.q.query("UPDATE dfs_tasks SET status = 'error', error = 'no result after 3 days' WHERE task_id = $1", [t.task_id]);
      continue;
    }
    const s = readSerp(res.items, dom.domain, res.itemTypes);
    await d.q.query(`INSERT INTO rank_checks (client_id, keyword, day, location_code, device, rank_group, rank_absolute, url, local_pack, in_local_pack, ai_overview, top, cost_usd)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (client_id, keyword, day, device) DO NOTHING`,
      [clientId, t.keyword, t.day, t.location_code, t.device, s.rankGroup, s.rankAbsolute, s.url, s.localPack, s.inLocalPack, s.aiOverview, JSON.stringify(s.top), t.cost_usd]);
    await d.q.query("UPDATE dfs_tasks SET status = 'done' WHERE task_id = $1", [t.task_id]);
    collected++;
  }
  return { collected, waiting };
}

/* ------------------------------------------------------------------ test connection */
export async function testConnector(d: DataDeps, clientId: string, kind: ConnectorKind): Promise<{ ok: boolean; message: string }> {
  try {
    const dom = await domainOrThrow(d, clientId);
    if (kind === "gsc" || kind === "inspection") {
      if (!d.google) return { ok: false, message: "The Google service account key is not installed yet (install.sh --google)." };
      if (!dom.gscProperty) return { ok: false, message: "Set the Search Console property first." };
      const end = addDays(laDate(new Date()), -3);
      const rows = await gscQuery(d.google, dom.gscProperty, { startDate: addDays(end, -6), endDate: end, dimensions: ["date"] });
      if (kind === "inspection") { await inspectUrl(d.google, dom.gscProperty, `https://${dom.domain}/`); await reserveInspections(d.sys, dom.gscProperty, pacificDate(new Date()), 1, 0); }
      return { ok: true, message: kind === "gsc" ? `Connected. ${rows.length} days of data in the last week (as ${d.google.email}).` : `Connected. The home page was inspected (1 of today's 2,000 inspections).` };
    }
    if (kind === "ga4") {
      if (!d.google) return { ok: false, message: "The Google service account key is not installed yet (install.sh --google)." };
      if (!dom.ga4PropertyId) return { ok: false, message: "Set the GA4 property ID first." };
      const end = addDays(laDate(new Date()), -1);
      const r = await ga4Report(d.google, dom.ga4PropertyId, { startDate: addDays(end, -27), endDate: end, dimensions: ["eventName"], metrics: ["keyEvents"], metricFilter: { filter: { fieldName: "keyEvents", numericFilter: { operation: "GREATER_THAN", value: { doubleValue: 0 } } } } });
      const names = r.rows.map((x) => `${x.d[0]} (${x.m[0]})`);
      return { ok: true, message: names.length ? `Connected. Key events in the last 28 days: ${names.join(", ")}.` : "Connected, but there were no key events in the last 28 days. Mark form submissions and click-to-call as key events in GA4 (see the runbook)." };
    }
    if (kind === "pagespeed") {
      const p = await pagespeed(`https://${dom.domain}/`, dom.device, d.psiKey, d.fetchImpl, d.cfg.data?.pagespeedBase);
      return { ok: true, message: `Connected. Home page performance score ${p.perfScore ?? "n/a"}${p.fieldCategory ? `, real-user rating ${p.fieldCategory}` : ", not enough real-user data yet"}.${d.psiKey ? "" : " (No API key: fine for testing; add one for the weekly runs.)"}` };
    }
    if (kind === "ranks") {
      if (!d.dfs) return { ok: false, message: "DataForSEO is not set up yet (install.sh --dataforseo)." };
      const b = await d.dfs.balance();
      return { ok: true, message: `Connected as ${b.login}. Balance $${b.balance.toFixed(2)}.${dom.locationCode ? "" : " Choose the rank location next."}` };
    }
    if (kind === "sitemap") {
      const r = await readSitemaps(d.fetcher, dom.domain, dom.sitemapUrl);
      return r.urls.length ? { ok: true, message: `Found ${r.urls.length} URLs in ${r.sitemaps.join(", ")}.${r.problems.length ? " Notes: " + r.problems.join("; ") : ""}` } : { ok: false, message: r.problems.join("; ") };
    }
    return { ok: false, message: "unknown connector" };
  } catch (e: any) { return { ok: false, message: String(e?.message ?? e) }; }
}
