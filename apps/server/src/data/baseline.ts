/**
 * Baseline snapshot (build prompt, Phase 2): before the machine publishes anything on a domain,
 * record where it starts, so later gains can be measured against it:
 *   - 90 days of Search Console performance (site totals + top pages + top queries)
 *   - ranks for the provisional keyword list (top 50 GSC queries + the client's own keywords)
 *   - sitemap index status (URL Inspection for every sitemap URL, within the daily quota)
 *   - Core Web Vitals (PageSpeed) for the home page and top pages
 *   - GA4 key events per landing page (90 days)
 * If Search Console or GA4 is not set up, the baseline FAILS and lists what is missing, rather
 * than recording a partial picture as if it were complete.
 *
 * Collecting it takes more than one run: rank results arrive from DataForSEO's queue over the
 * following minutes, and a site with more than 2,000 URLs needs more than a day of inspections.
 * `advanceBaseline` is called by the scheduler until the snapshot is complete.
 *
 * There are two kinds. "provisional" is taken from the Data page once the site is connected.
 * "final" is started by the publish service before a domain's first publish (Phase 4): the same
 * steps again, with ranks for every keyword on the approved list, and it isn't complete until
 * each of those has a rank check from the day it started or later.
 */
import type pg from "pg";
import { audit } from "../repo/audit.js";
import { approvedList } from "../strategy/lists.js";
import { getDomain } from "./domains.js";
import { addDays, collectRankChecks, laDate, postRankChecks, runConnector, syncGa4, syncGsc, syncInspection, syncPagespeed, syncSitemap, type ConnectorKind, type DataDeps } from "./sync.js";

/** Runs a sync through runConnector (status + alerts) and turns a failure back into an error for the step. */
async function viaConnector(d: DataDeps, clientId: string, kind: ConnectorKind, fn: () => Promise<any>) {
  const r = await runConnector(d, clientId, kind, fn);
  if (!r.ok) throw new Error(r.error ?? "failed");
  return r.detail;
}

export type BaselineKind = "provisional" | "final";
export interface BaselineRow { id: number; clientId: string; kind: string; status: string; startedAt: string; completedAt: string | null; missing: string[]; summary: any }
const toRow = (r: any): BaselineRow => ({ id: Number(r.id), clientId: r.client_id, kind: r.kind, status: r.status, startedAt: r.started_at, completedAt: r.completed_at, missing: r.missing ?? [], summary: r.summary });

export async function latestBaseline(q: pg.Pool, clientId: string): Promise<BaselineRow | null> {
  const r = await q.query("SELECT * FROM baselines WHERE client_id = $1 ORDER BY started_at DESC, id DESC LIMIT 1", [clientId]);
  return r.rowCount ? toRow(r.rows[0]) : null;
}

/** What must be in place before a baseline can be taken. */
export async function baselinePrerequisites(d: DataDeps, clientId: string, kind: BaselineKind = "provisional"): Promise<string[]> {
  const dom = await getDomain(d.q, d.cfg, clientId);
  const missing: string[] = [];
  if (!dom) return ["the client's domain"];
  if (!d.google) missing.push("the Google service account key (install.sh --google)");
  if (!dom.gscProperty) missing.push("the Search Console property (Data page)");
  if (!dom.ga4PropertyId) missing.push("the GA4 property ID (Data page)");
  if (!d.dfs) missing.push("DataForSEO (install.sh --dataforseo)");
  if (!dom.locationCode) missing.push("the rank location (Data page)");
  if (kind === "final" && !(await approvedList(d.q, clientId))) missing.push("an approved keyword list (Strategy page)");
  return missing;
}

/**
 * Starts a baseline. Fails at once, listing what is missing, if prerequisites are not met.
 * defer: only record it as started; the scheduler's "ranks" task does the collecting.
 */
export async function startBaseline(d: DataDeps, clientId: string, actor: { userId?: number | null } = {}, opts: { kind?: BaselineKind; defer?: boolean } = {}): Promise<BaselineRow> {
  const kind = opts.kind ?? "provisional";
  const missing = await baselinePrerequisites(d, clientId, kind);
  if (missing.length) {
    const r = await d.q.query("INSERT INTO baselines (client_id, kind, status, missing, completed_at, summary) VALUES ($1,$2,'failed',$3, now(), $4) RETURNING *",
      [clientId, kind, JSON.stringify(missing), { message: "Not taken: set these up first." }]);
    await audit(d.sys, { actorType: actor.userId ? "user" : "system", actorId: actor.userId != null ? String(actor.userId) : null, action: "baseline.failed", clientId, outputs: { missing } });
    return toRow(r.rows[0]);
  }
  await d.q.query("UPDATE baselines SET status = 'failed', completed_at = now(), summary = coalesce(summary, '{}'::jsonb) || '{\"message\":\"replaced by a newer baseline\"}' WHERE client_id = $1 AND status = 'collecting'", [clientId]);
  const r = await d.q.query("INSERT INTO baselines (client_id, kind, status, summary) VALUES ($1,$2,'collecting',$3) RETURNING *", [clientId, kind, { steps: {} }]);
  await audit(d.sys, { actorType: actor.userId ? "user" : "system", actorId: actor.userId != null ? String(actor.userId) : null, action: "baseline.start", clientId, outputs: { id: Number(r.rows[0].id), kind } });
  return opts.defer ? toRow(r.rows[0]) : advanceBaseline(d, toRow(r.rows[0]));
}

type Step = "gsc" | "ga4" | "sitemap" | "inspection" | "pagespeed" | "ranks_post" | "ranks_collect";

/** Final baseline: approved keywords (that the owner hasn't stopped tracking) without a rank check since the day it started. */
async function unrankedApproved(q: pg.Pool, clientId: string, since: string): Promise<string[]> {
  const list = (await approvedList(q, clientId))?.keywords.map((k) => k.keyword) ?? [];
  const r = await q.query(
    `SELECT keyword FROM rank_keywords k WHERE client_id = $1 AND active AND keyword = ANY($2::text[])
        AND NOT EXISTS (SELECT 1 FROM rank_checks c WHERE c.client_id = k.client_id AND c.keyword = k.keyword AND c.day >= $3) ORDER BY keyword`, [clientId, list, laDate(new Date(since))]);
  return r.rows.map((x) => x.keyword as string);
}

/** Runs whatever steps are still open. Safe to call repeatedly. */
export async function advanceBaseline(d: DataDeps, b: BaselineRow): Promise<BaselineRow> {
  if (b.status !== "collecting") return b;
  const steps: Record<string, any> = { ...(b.summary?.steps ?? {}) };
  const run = async (s: Step, fn: () => Promise<any>) => {
    if (steps[s]?.ok) return;
    try { steps[s] = { ok: true, at: new Date().toISOString(), result: await fn() }; }
    catch (e: any) { steps[s] = { ok: false, at: new Date().toISOString(), error: String(e?.message ?? e).slice(0, 400) }; }
  };
  // Through runConnector so the Data page shows the same status (and the backfill is recorded once)
  await run("gsc", () => viaConnector(d, b.clientId, "gsc", () => syncGsc(d, b.clientId)));
  await run("ga4", () => viaConnector(d, b.clientId, "ga4", () => syncGa4(d, b.clientId)));
  await run("sitemap", () => viaConnector(d, b.clientId, "sitemap", () => syncSitemap(d, b.clientId)));
  await run("pagespeed", () => viaConnector(d, b.clientId, "pagespeed", () => syncPagespeed(d, b.clientId)));
  await run("ranks_post", () => viaConnector(d, b.clientId, "ranks", () => postRankChecks(d, b.clientId)));
  // inspections and rank results may take more than one pass
  // through runConnector, so the Data page's "Index status" row reflects this run too
  const insp = await runConnector(d, b.clientId, "inspection", () => syncInspection(d, b.clientId));
  const inspection: any = insp.ok ? insp.detail : { error: insp.error ?? "failed" };
  const ranks = await collectRankChecks(d, b.clientId).catch((e: any) => ({ error: String(e?.message ?? e) }));
  const pendingUrls = Number((await d.q.query("SELECT count(*)::int AS n FROM tracked_urls WHERE client_id = $1 AND in_sitemap AND last_inspected_at IS NULL", [b.clientId])).rows[0].n);
  const pendingRanks = Number((await d.q.query("SELECT count(*)::int AS n FROM dfs_tasks WHERE client_id = $1 AND status = 'posted'", [b.clientId])).rows[0].n);
  steps.inspection = { ok: pendingUrls === 0 && !("error" in inspection), at: new Date().toISOString(), result: { ...inspection, pendingUrls } };
  // A final baseline can't be complete with holes in the ranks: a keyword the data budget or a failed task left out is posted again next time.
  const unranked = b.kind === "final" ? await unrankedApproved(d.q, b.clientId, b.startedAt) : [];
  if (unranked.length && !pendingRanks && steps.ranks_post?.ok) steps.ranks_post = { ...steps.ranks_post, ok: false, error: `no rank yet for ${unranked.length} approved keyword(s)` };
  steps.ranks_collect = { ok: pendingRanks === 0 && !unranked.length && !("error" in ranks), at: new Date().toISOString(), result: { ...ranks, pendingRanks, ...(unranked.length ? { unranked: unranked.length } : {}) } };

  const hardFail = (["gsc", "ga4"] as Step[]).filter((s) => steps[s] && !steps[s].ok);
  const allOk = (["gsc", "ga4", "sitemap", "pagespeed", "ranks_post", "inspection", "ranks_collect"] as Step[]).every((s) => steps[s]?.ok);
  const ageDays = (Date.now() - new Date(b.startedAt).getTime()) / 86400_000;
  let status = "collecting"; let missing: string[] = [];
  if (hardFail.length) { status = "failed"; missing = hardFail.map((s) => `${s === "gsc" ? "Search Console" : "GA4"}: ${steps[s].error}`); }
  else if (allOk) status = "complete";
  else if (ageDays > 7) { status = "failed"; missing = Object.entries(steps).filter(([, v]) => !v.ok).map(([k, v]) => `${k}: ${v.error ?? "not finished after 7 days"}`); }
  const summary = { steps, ...(status === "complete" ? { snapshot: await snapshot(d.q, b.clientId) } : {}) };
  const r = await d.q.query("UPDATE baselines SET status = $2, missing = $3, summary = $4, completed_at = CASE WHEN $2 <> 'collecting' THEN now() END WHERE id = $1 RETURNING *",
    [b.id, status, JSON.stringify(missing), summary]);
  if (status !== "collecting") await audit(d.sys, { actorType: "system", action: `baseline.${status}`, clientId: b.clientId, outputs: { id: b.id, missing } });
  return toRow(r.rows[0]);
}

/** The numbers frozen into the baseline (the raw rows stay in their tables forever). */
export async function snapshot(q: pg.Pool, clientId: string): Promise<any> {
  const to = (await q.query("SELECT max(date) AS m FROM gsc_totals WHERE client_id = $1", [clientId])).rows[0].m as string | null;
  const from = to ? addDays(to, -89) : null;
  const gsc = to ? (await q.query("SELECT coalesce(sum(clicks),0)::int AS clicks, coalesce(sum(impressions),0)::int AS impressions, CASE WHEN sum(impressions) > 0 THEN round(sum(position * impressions) / sum(impressions), 2) END AS position FROM gsc_totals WHERE client_id = $1 AND date BETWEEN $2 AND $3", [clientId, from, to])).rows[0] : null;
  const topPages = to ? (await q.query("SELECT page, sum(clicks)::int AS clicks, sum(impressions)::int AS impressions FROM gsc_daily WHERE client_id = $1 AND date BETWEEN $2 AND $3 GROUP BY page ORDER BY 2 DESC, 3 DESC LIMIT 20", [clientId, from, to])).rows : [];
  const topQueries = to ? (await q.query("SELECT query, sum(clicks)::int AS clicks, sum(impressions)::int AS impressions, round(sum(position * impressions) / nullif(sum(impressions),0), 1) AS position FROM gsc_daily WHERE client_id = $1 AND date BETWEEN $2 AND $3 GROUP BY query ORDER BY 3 DESC LIMIT 50", [clientId, from, to])).rows : [];
  const index = (await q.query("SELECT count(*)::int AS urls, count(*) FILTER (WHERE verdict = 'PASS')::int AS indexed, count(*) FILTER (WHERE last_inspected_at IS NULL)::int AS not_inspected FROM tracked_urls WHERE client_id = $1 AND in_sitemap", [clientId])).rows[0];
  const ranks = (await q.query(`SELECT DISTINCT ON (keyword) keyword, rank_group, url, in_local_pack, ai_overview, day FROM rank_checks WHERE client_id = $1 ORDER BY keyword, checked_at DESC`, [clientId])).rows;
  const cwv = (await q.query(`SELECT DISTINCT ON (url) url, lcp_ms, inp_ms, cls::float AS cls, field_category, perf_score FROM pagespeed WHERE client_id = $1 ORDER BY url, measured_at DESC`, [clientId])).rows;
  const ga4From = laDate(new Date(Date.now() - 90 * 86400_000));
  const ga4 = (await q.query(`SELECT event_name, sum(key_events)::float AS key_events FROM ga4_daily WHERE client_id = $1 AND date >= $2 AND event_name <> '(all)' GROUP BY 1 ORDER BY 2 DESC`, [clientId, ga4From])).rows;
  const ga4Pages = (await q.query(`SELECT landing_page, sum(sessions)::int AS sessions, sum(key_events)::float AS key_events FROM ga4_daily WHERE client_id = $1 AND date >= $2 AND event_name = '(all)' GROUP BY 1 ORDER BY 3 DESC, 2 DESC LIMIT 20`, [clientId, ga4From])).rows;
  return { gsc: { from, to, ...gsc, topPages, topQueries }, index, ranks: { keywords: ranks.length, ranked: ranks.filter((r) => r.rank_group != null).length, top10: ranks.filter((r) => r.rank_group != null && r.rank_group <= 10).length, rows: ranks }, cwv, ga4: { keyEvents: ga4, topLandingPages: ga4Pages } };
}
