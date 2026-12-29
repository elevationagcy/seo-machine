/**
 * Live-SERP brief and job context (build prompt 8.3, 8.1; docs/PHASE-3-SPEC.md part B).
 *
 * Called by the worker before a live job runs. It gives the kernel:
 *   ymyl         the domain is "your money or your life"
 *   serp         a plain-text summary of the live top 10 (untrusted data, see summary.ts)
 *   competitors  the main text of up to 3 competing pages, for the distinctness check only
 * and saves one serp_snapshots row, also when there is no SERP section (its summary says why).
 *
 * Where the results come from, cheapest first: a snapshot under 7 days old, then the newest rank
 * check under 7 days old, then one paid DataForSEO Live call inside the data budget.
 *
 * It never throws and never holds a job longer than LIMITS.totalMs. Whatever is ready by then is
 * used. Competitor pages are only read through SafeFetcher (robots.txt, SSRF guard, pacing).
 */
import type pg from "pg";
import type { JobContext } from "@seo/kernel";
import { checkDataBudget, recordDataCost } from "../budgets.js";
import { clientStatus } from "../clients.js";
import type { Config } from "../config.js";
import { readSerp } from "../data/dataforseo.js";
import { getDomain, type DomainConfig } from "../data/domains.js";
import { FetchBlocked, robotsAllows, SafeFetcher } from "../data/fetcher.js";
import { LIVE_ENDPOINT, LiveSerpError, hasSearchOperator, isGoogleRedirect, liveEstimate, liveSerp } from "./dfs-live.js";
import { decodeHtml, extractPage, guessPageType } from "./extract.js";
import { buildSummary, type SerpFeatures, type SerpResultRow } from "./summary.js";
import { inert, normKeyword } from "./text.js";

export { forceV2ForYmyl } from "./ymyl.js";

/**
 * The owner's approved source list for a YMYL client: config/owner.yaml clients[].approved_source_list.
 * A list or a comma-separated line; an unfilled "TODO(owner)" counts as no sources, so the page may cite
 * only the client's own documents until the owner fills it in.
 */
export function ownerApprovedSources(cfg: { owner?: any }, clientId: string): string[] {
  const c = (Array.isArray(cfg.owner?.clients) ? cfg.owner.clients : []).find((x: any) => x?.id === clientId);
  const v = c?.approved_source_list;
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\n]/) : [];
  return items.map((x: any) => String(x ?? "").trim()).filter((x: string) => x && !/^TODO\b/i.test(x));
}

export interface BriefDeps {
  cfg: Config; q: pg.Pool; sys: pg.Pool; log?: (m: string) => void;
  /** Tests: a fetcher that may reach local servers, and shorter limits. */
  fetcher?: SafeFetcher; limits?: Partial<BriefLimits>;
}
export interface BriefLimits { totalMs: number; pagesMs: number; pageTimeoutMs: number; liveTimeoutMs: number; maxPageBytes: number }
export const LIMITS: BriefLimits = { totalMs: 235_000, pagesMs: 45_000, pageTimeoutMs: 15_000, liveTimeoutMs: 180_000, maxPageBytes: 2 * 1024 * 1024 };
export const FRESH_DAYS = 7;
const MAX_RESULTS = 10;
const MAX_COMPETITORS = 3;
/** Modes that write or rewrite a page. An extra round or an instructed edit gets no new SERP. */
const DRAFTING = new Set(["new", "improve", "regenerate"]);

interface FoundResult { rank: number; url: string; domain: string; title: string }
interface Serp { features: SerpFeatures; results: FoundResult[]; costUsd: number }
interface ReadPage { row: SerpResultRow; text: string }
interface Job { clientId: string; keyword?: string | null; assetType?: string | null; mode?: string | null }

/** Why there is no SERP section. The message is ours (never text from a page) and goes in the snapshot. */
class NoSerp extends Error { constructor(m: string, public costUsd = 0) { super(m); } }

/** One fetcher for the whole worker, so two jobs can't together exceed one request a second per host. Renewed daily, which also empties its robots.txt cache. */
let shared: { at: number; f: SafeFetcher } | null = null;
function sharedFetcher(): SafeFetcher {
  if (!shared || Date.now() - shared.at > 24 * 3600_000) shared = { at: Date.now(), f: new SafeFetcher() };
  return shared.f;
}

/** Resolves to null when the time is up. The work itself keeps its own timeouts and can't reject unhandled. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  p.catch(() => {});
  let t: NodeJS.Timeout | undefined;
  try { return await Promise.race([p, new Promise<null>((r) => { t = setTimeout(() => r(null), Math.max(0, ms)); })]); }
  finally { clearTimeout(t); }
}

/** Called by the worker before the kernel is created for a live job. Never throws: a failure is logged and returns what there is. */
export async function prepareJobContext(d: BriefDeps, job: Job): Promise<JobContext> {
  const ctx: JobContext = {};
  const log = (m: string) => { try { (d.log ?? console.log)(`[serp] ${job?.clientId}: ${m}`); } catch { /* logging must not stop a job */ } };
  try {
    const lim = { ...LIMITS, ...d.limits };
    let done = false;
    const work = fill(d, job, ctx, lim, log).then(() => { done = true; }, (e) => { done = true; log(`brief stopped: ${String(e?.message ?? e)}`); });
    await within(work, lim.totalMs);
    if (!done) log(`brief stopped after ${Math.round(lim.totalMs / 1000)} s; continuing with what is ready`);
  } catch (e: any) { log(`brief failed: ${String(e?.message ?? e)}`); }
  const out: JobContext = { ...ctx }; // a copy: work that finishes late can't change a running job
  if (out.ymyl) out.approvedSources = ownerApprovedSources(d.cfg, job.clientId);
  return out;
}

async function fill(d: BriefDeps, job: Job, ctx: JobContext, lim: BriefLimits, log: (m: string) => void): Promise<void> {
  // The owner's file is used only when the domain can't be read, so a YMYL client never runs without YMYL rules.
  const ownerYmyl = () => (Array.isArray(d.cfg.owner?.clients) ? d.cfg.owner.clients : []).find((c: any) => c?.id === job.clientId)?.ymyl === true;
  let dom: DomainConfig | null = null;
  try { dom = await getDomain(d.q, d.cfg, job.clientId); }
  catch (e: any) { if (ownerYmyl()) ctx.ymyl = true; throw e; }
  if (dom ? dom.ymyl : ownerYmyl()) ctx.ymyl = true;

  const keyword = normKeyword(job.keyword);
  if (!keyword || !DRAFTING.has(String(job.mode ?? "new")) || clientStatus(d.cfg, job.clientId) === "dormant") return;
  const fetcher = d.fetcher ?? sharedFetcher();

  let serp: Serp | null = null;
  try {
    if (!dom) throw new NoSerp("this client has no domain set");
    const snap = await freshSnapshot(d.q, dom, keyword);
    if (snap && snap.rows.some((r) => r.fetched)) {
      ctx.serp = { summary: snap.summary };
      log(`"${keyword}": reused the results saved ${snap.day}`);
      // The snapshot keeps no page text, so the pages for the distinctness check are read again (free).
      const again = snap.rows.filter((r) => r.fetched).slice(0, MAX_COMPETITORS * 2);
      const until = Date.now() + lim.pagesMs;
      const texts: ReadPage[] = [];
      for (let i = 0; i < again.length && texts.length < MAX_COMPETITORS; i += MAX_COMPETITORS) {
        texts.push(...(await readPages(fetcher, again.slice(i, i + MAX_COMPETITORS), dom.domain, until, lim)).filter((p) => p.row.fetched));
      }
      setCompetitors(ctx, texts);
      return;
    }
    // A snapshot whose pages all failed still has the results: only the pages are tried again. One with no
    // real address at all (Google hid every link) has nothing to try again, so the results are asked for anew.
    const hasAddress = !!snap && snap.rows.some((r) => r.url && !isGoogleRedirect(r.url));
    serp = snap && hasAddress ? { features: { ...snap.features, source: "snapshot" }, results: snap.rows, costUsd: 0 }
      : await fromRankCheck(d.q, dom, keyword) ?? await fromLive(d, dom, keyword, lim, log);
  } catch (e: any) {
    const why = e instanceof NoSerp ? e.message : "the search results could not be read";
    if (!(e instanceof NoSerp)) log(`"${keyword}": ${String(e?.message ?? e)}`);
    log(`"${keyword}": no search results in the brief: ${why}`);
    await save(d.q, dom, job.clientId, keyword, { localPack: false, aiOverview: false, itemTypes: [], unavailable: true }, null, `No live search results were added to this brief: ${why}.`, e instanceof NoSerp ? e.costUsd : 0, log);
    return;
  }

  const pages = await readPages(fetcher, serp.results, dom.domain, Date.now() + lim.pagesMs, lim);
  const rows = pages.map((p) => p.row);
  const summary = buildSummary(keyword, serp.features, rows, new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date()));
  ctx.serp = { summary };
  setCompetitors(ctx, pages);
  log(`"${keyword}": ${rows.length} competing results from ${serp.features.source}, ${rows.filter((r) => r.fetched).length} pages read, $${serp.costUsd.toFixed(4)}`);
  await save(d.q, dom, job.clientId, keyword, serp.features, rows, summary, serp.costUsd, log);
}

function setCompetitors(ctx: JobContext, pages: ReadPage[]): void {
  const top = pages.filter((p) => p.row.fetched && p.text).sort((a, b) => a.row.rank - b.row.rank).slice(0, MAX_COMPETITORS);
  if (!top.length) return;
  // The address is shown in the finding the reviser reads, so its free-form part (the query string) is left off.
  ctx.competitors = top.map((p) => { const u = new URL(p.row.url); return { url: (u.origin + u.pathname).slice(0, 300), text: p.text }; });
}

async function save(q: pg.Pool, dom: DomainConfig | null, clientId: string, keyword: string, features: SerpFeatures, rows: SerpResultRow[] | null, summary: string, costUsd: number, log: (m: string) => void): Promise<void> {
  try {
    await q.query("INSERT INTO serp_snapshots (client_id, keyword, location_code, device, features, results, summary, cost_usd) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [clientId, keyword, dom?.locationCode ?? null, dom?.device ?? null, JSON.stringify(features), rows ? JSON.stringify(rows) : null, summary, costUsd]);
  } catch (e: any) { log(`could not save the search results: ${String(e?.message ?? e)}`); }
}

/* ------------------------------------------------------------------ where the results come from */

/** The newest usable snapshot for this keyword, place and device from the last 7 days. */
async function freshSnapshot(q: pg.Pool, dom: DomainConfig, keyword: string): Promise<{ features: SerpFeatures; rows: SerpResultRow[]; summary: string; day: string } | null> {
  const r = await q.query(
    `SELECT features, results, summary, to_char(fetched_at, 'YYYY-MM-DD') AS day FROM serp_snapshots
      WHERE client_id = $1 AND keyword = $2 AND fetched_at > now() - make_interval(days => $3)
        AND location_code IS NOT DISTINCT FROM $4 AND device IS NOT DISTINCT FROM $5
        AND coalesce(summary, '') <> '' AND jsonb_typeof(results) = 'array' AND jsonb_array_length(results) > 0
      ORDER BY fetched_at DESC, id DESC LIMIT 1`, [dom.clientId, keyword, FRESH_DAYS, dom.locationCode, dom.device]);
  const x = r.rows[0];
  return x ? { features: x.features, rows: x.results, summary: x.summary, day: x.day } : null;
}

/** Whether a host is the client's own domain or a subdomain of it. */
const isOwn = (host: string, domain: string) => { const h = host.toLowerCase().replace(/^www\./, ""); const o = domain.toLowerCase().replace(/^www\./, ""); return h === o || h.endsWith("." + o); };

/** Usable web addresses only, the client's own pages left out, each page once. */
function competing(list: Array<{ rank: number; url: string; title?: string }>, domain: string): FoundResult[] {
  const out: FoundResult[] = []; const seen = new Set<string>();
  for (const x of list.slice(0, MAX_RESULTS)) {
    // Google hid this result's address behind a redirect and it was not resolved: keep the position and the
    // title, but never read the redirect or show google.com as the site that ranks.
    if (isGoogleRedirect(String(x.url))) { out.push({ rank: Number(x.rank) || out.length + 1, url: "", domain: "", title: inert(x.title) }); continue; }
    let u: URL; try { u = new URL(String(x.url)); } catch { continue; }
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.href.length > 2000 || isOwn(u.hostname, domain)) continue;
    u.hash = "";
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    out.push({ rank: Number(x.rank) || out.length + 1, url: u.href, domain: u.hostname.replace(/^www\./, ""), title: inert(x.title) });
  }
  return out;
}

async function fromRankCheck(q: pg.Pool, dom: DomainConfig, keyword: string): Promise<Serp | null> {
  const r = await q.query(
    `SELECT top, local_pack, ai_overview, rank_group, url FROM rank_checks
      WHERE client_id = $1 AND lower(regexp_replace(btrim(keyword), '\\s+', ' ', 'g')) = $2 AND checked_at > now() - make_interval(days => $3)
        AND ($4::int IS NULL OR location_code = $4) AND device = $5
      ORDER BY checked_at DESC, id DESC LIMIT 1`, [dom.clientId, keyword, FRESH_DAYS, dom.locationCode, dom.device]);
  const x = r.rows[0];
  if (!x || !Array.isArray(x.top) || !x.top.length) return null;
  const own = x.rank_group !== null && x.rank_group <= MAX_RESULTS;
  return {
    features: { localPack: x.local_pack, aiOverview: x.ai_overview, itemTypes: [], source: "rank_check", ownRank: own ? x.rank_group : null, ownUrl: own ? x.url : null },
    results: competing(x.top, dom.domain), costUsd: 0,
  };
}

async function fromLive(d: BriefDeps, dom: DomainConfig, keyword: string, lim: BriefLimits, log: (m: string) => void): Promise<Serp> {
  if (!d.cfg.data?.dataforseoLogin || !d.cfg.data?.dataforseoPassword) throw new NoSerp("DataForSEO is not set up, and there is no rank check from the last 7 days");
  if (!dom.locationCode) throw new NoSerp("no search location is set for this domain (choose it on the Data page)");
  if (keyword.length > 200 || hasSearchOperator(keyword)) throw new NoSerp("the keyword is too long or contains a search operator");
  const b = await checkDataBudget(d.sys, dom.clientId, liveEstimate(d.cfg));
  if (!b.ok) throw new NoSerp(`the ${b.which === "client" ? "monthly data budget for this domain" : "monthly data budget"} is used up`);
  const record = async (usd: number) => {
    try { await recordDataCost(d.sys, "dataforseo", dom.clientId, LIVE_ENDPOINT, usd); }
    catch (e: any) { log(`could not record the $${usd} DataForSEO cost: ${String(e?.message ?? e)}`); }
  };
  let live;
  try { live = await liveSerp(d.cfg, { keyword, locationCode: dom.locationCode, languageCode: dom.languageCode, device: dom.device }, { timeoutMs: lim.liveTimeoutMs }); }
  catch (e) {
    if (!(e instanceof LiveSerpError)) throw e;
    await record(e.costUsd);
    throw new NoSerp(e.message, e.costUsd);
  }
  await record(live.costUsd);
  const s = readSerp(live.items, dom.domain, live.itemTypes);
  const titles = new Map(live.items.filter((i) => i.type === "organic").map((i) => [i.url ?? "", i.title ?? ""]));
  if (!s.top.length) throw new NoSerp("the results page had no organic results", live.costUsd);
  const own = s.rankGroup !== null && s.rankGroup <= MAX_RESULTS;
  return {
    features: { localPack: s.localPack || live.itemTypes.includes("local_pack"), aiOverview: s.aiOverview, itemTypes: live.itemTypes.slice(0, 40).map((t) => inert(t, 60)), source: "live", ownRank: own ? s.rankGroup : null, ownUrl: own ? s.url : null },
    results: competing(s.top.map((t) => ({ ...t, title: titles.get(t.url) })), dom.domain), costUsd: live.costUsd,
  };
}

/* ------------------------------------------------------------------ competitor pages */

/** Our own words for a failure: an error message can carry text from the page's address. */
function whyNotFetched(e: any): string {
  const m = String(e?.message ?? "");
  if (e instanceof FetchBlocked) {
    if (m.startsWith("robots.txt disallows")) return "robots.txt disallows it";
    if (m.startsWith("response larger")) return "larger than the size limit";
    return "the address was refused or redirects too often";
  }
  return e?.name === "TimeoutError" || e?.name === "AbortError" ? "timed out" : "could not be reached";
}

/** Reads the pages side by side (one request a second per host), at most until `until`. Order is kept. */
async function readPages(fetcher: SafeFetcher, results: FoundResult[], ownDomain: string, until: number, lim: BriefLimits): Promise<ReadPage[]> {
  return Promise.all(results.slice(0, MAX_RESULTS).map(async (r): Promise<ReadPage> => {
    const base = { rank: r.rank, domain: r.domain, url: r.url, title: r.title };
    const no = (note: string): ReadPage => ({ row: { ...base, pageType: null, h1: "", h2: [], words: null, fetched: false, note }, text: "" });
    if (!r.url) return no("Google did not give this result's address");
    try {
      const got = await within(readPage(fetcher, r.url, ownDomain, until, lim), until - Date.now());
      if (!got) return no("ran out of time");
      if (typeof got === "string") return no(got);
      return { row: { ...base, title: got.title || r.title, pageType: guessPageType(r.url, got), h1: got.h1, h2: got.h2, words: got.words, fetched: true, note: null }, text: got.text };
    } catch (e) { return no(whyNotFetched(e)); }
  }));
}

/** The page's facts, or a string saying why it wasn't used. */
async function readPage(fetcher: SafeFetcher, url: string, ownDomain: string, until: number, lim: BriefLimits) {
  const f = await fetcher.get(url, { maxBytes: lim.maxPageBytes, timeoutMs: Math.max(1, Math.min(lim.pageTimeoutMs, until - Date.now())), accept: "text/html,application/xhtml+xml" });
  if (f.status < 200 || f.status >= 300) return `HTTP ${f.status}`;
  if (f.contentType && !/html/i.test(f.contentType)) return "not a web page";
  if (f.url !== url) {
    // SafeFetcher checks robots.txt for the first address only; a page we were sent on to counts too.
    const u = new URL(f.url);
    if (isOwn(u.hostname, ownDomain)) return "redirects to the client's own site";
    if (!robotsAllows(await fetcher.robotsFor(u), u.pathname + u.search)) return "robots.txt disallows it";
  }
  if (Date.now() >= until) return "ran out of time"; // don't spend parsing time on a page nobody waits for
  const facts = extractPage(decodeHtml(f.body, f.contentType));
  return facts.words ? facts : "no readable text (the page may need JavaScript)";
}
