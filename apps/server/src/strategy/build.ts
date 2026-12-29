/**
 * Builds a draft target keyword list (build prompt 8.2; docs/PHASE-3-SPEC.md, Part A):
 *   1. candidates: the client's own keywords, the top Search Console searches of 90 days, AI suggestions
 *   2. facts: volume and difficulty (DataForSEO, through the data budget), position and page (our own tables)
 *   3. one AI pass that sorts the table and proposes the money keywords
 *   4. a new draft version, with a summary of counts, cost and whatever was not available
 * A missing source never blocks a draft: it is named in summary.unavailable and the build goes on.
 */
import type pg from "pg";
import { createKernel, type SampleFn } from "@seo/kernel";
import type { Config } from "../config.js";
import { audit } from "../repo/audit.js";
import { checkDataBudget, recordDataCost, withBudget } from "../budgets.js";
import { clientStatus } from "../clients.js";
import { withTx } from "../db/client.js";
import type { DataForSeo } from "../data/dataforseo.js";
import { getDomain, type DomainConfig } from "../data/domains.js";
import { classify, classifyPrompt, MAX_SUGGESTIONS, suggestKeywords, suggestPrompt, type Classified, type TypeOption } from "./ai.js";
import { adsForm, containsName, MAX_KEYWORD_CHARS, nameKey, namesInProofPoints, normKeyword } from "./keywords.js";
import { decideInboxItem, listKeywords, ownerStopped, putInboxItem, type Action, type Intent, type KeywordSource, type TargetList } from "./lists.js";

export const GSC_DAYS = 90;
export const GSC_TOP = 150;

export interface BuildDeps { cfg: Config; q: pg.Pool; sys: pg.Pool; dfs: DataForSeo | null; sample: SampleFn | null }
export class BuildRefused extends Error {}

const GSC_NORM = "btrim(regexp_replace(lower(query), '\\s+', ' ', 'g'))"; // normKeyword() in SQL
const GSC_SINCE = `to_char((now() AT TIME ZONE 'America/Los_Angeles') - interval '${GSC_DAYS} days', 'YYYY-MM-DD')`;

/* ------------------------------------------------------------------ 1. candidates */
export interface Candidates {
  profile: any; list: Array<{ keyword: string; source: KeywordSource }>;
  excluded: { brand: string[]; clientNames: string[]; stopped: string[] };
  /** customers named in the client's own profile (other clients of the agency are never listed: editors see the summary) */
  names: string[]; blocked: (k: string) => "brand" | "clientNames" | "stopped" | null;
}

export async function gatherCandidates(q: pg.Pool, sys: pg.Pool, cfg: Config, clientId: string): Promise<Candidates> {
  const c = await q.query("SELECT name, data FROM clients WHERE id = $1", [clientId]);
  if (!c.rowCount) throw new BuildRefused("No such client.");
  const profile = { ...c.rows[0].data, name: c.rows[0].data?.name || c.rows[0].name };
  const dom = await getDomain(q, cfg, clientId);
  const domainLabel = (dom?.domain ?? "").split(".").slice(-2, -1)[0] ?? "";
  const brandKeys = [...new Set([nameKey(profile.name), nameKey(domainLabel)])].filter(Boolean);
  // "A named client": the agency's other clients on this machine, and customers named in this profile's proof points
  const others = (await sys.query("SELECT name FROM clients WHERE id <> $1", [clientId])).rows.map((r) => String(r.name));
  const names = namesInProofPoints(profile).filter((n) => !brandKeys.includes(nameKey(n)));
  const nameKeys = [...new Set([...others, ...names].map(nameKey))].filter((n) => !brandKeys.includes(n));
  const stopped = await ownerStopped(q, sys, clientId);
  const blocked: Candidates["blocked"] = (k) =>
    stopped.has(k) ? "stopped" : brandKeys.some((b) => containsName(k, b)) ? "brand" : nameKeys.some((n) => containsName(k, n)) ? "clientNames" : null;

  const seen = new Set<string>(); const list: Candidates["list"] = [];
  const add = (keyword: string, source: KeywordSource) => { if (keyword && keyword.length <= MAX_KEYWORD_CHARS && !seen.has(keyword)) { seen.add(keyword); list.push({ keyword, source }); } };
  for (const k of Array.isArray(profile.keywords) ? profile.keywords : []) add(normKeyword(typeof k === "string" ? k : k?.keyword), "profile");

  const gsc = (await q.query(
    `SELECT ${GSC_NORM} AS k FROM gsc_daily WHERE client_id = $1 AND date >= ${GSC_SINCE}
      GROUP BY 1 HAVING sum(impressions) > 0 ORDER BY sum(impressions) DESC, 1`, [clientId])).rows.map((r) => normKeyword(r.k));
  const excluded: Candidates["excluded"] = { brand: [], clientNames: [], stopped: [] };
  let taken = 0;
  for (const k of gsc) {
    if (taken >= GSC_TOP) break;
    const why = seen.has(k) ? null : blocked(k); // the client's own keywords always stay
    if (why) { excluded[why].push(k); continue; }
    add(k, "gsc"); taken++;
  }
  return { profile, list, excluded, names, blocked };
}

/* ------------------------------------------------------------------ 2. facts */
export interface Facts { position: number | null; mappedUrl: string | null; data: any }
/** Position and page from our own tables (free). */
export async function ownFacts(q: pg.Pool | pg.PoolClient, clientId: string, keywords: string[]): Promise<Map<string, Facts>> {
  const pages = (await q.query(
    `SELECT ${GSC_NORM} AS k, page, sum(impressions)::int AS impressions, sum(clicks)::int AS clicks,
            (sum(position * impressions) / nullif(sum(impressions), 0))::float AS position
       FROM gsc_daily WHERE client_id = $1 AND date >= ${GSC_SINCE} AND ${GSC_NORM} = ANY($2::text[])
      GROUP BY 1, 2 HAVING sum(impressions) > 0 ORDER BY 1, 3 DESC, 2`, [clientId, keywords])).rows;
  const ranks = new Map((await q.query(
    "SELECT DISTINCT ON (keyword) keyword, rank_group, day FROM rank_checks WHERE client_id = $1 AND keyword = ANY($2::text[]) ORDER BY keyword, checked_at DESC", [clientId, keywords])).rows.map((r) => [r.keyword as string, r]));
  const byKw = new Map<string, any[]>();
  for (const p of pages) { const l = byKw.get(p.k) ?? []; l.push(p); byKw.set(p.k, l); }
  const round = (n: number) => Math.round(n * 100) / 100;
  return new Map(keywords.map((k) => {
    const list = byKw.get(k) ?? []; const rank = ranks.get(k); const data: any = {};
    const imp = list.reduce((n, p) => n + p.impressions, 0);
    if (list.length) data.gsc = { days: GSC_DAYS, impressions: imp, clicks: list.reduce((n, p) => n + p.clicks, 0), pages: list.slice(0, 5).map((p) => ({ url: p.page, impressions: p.impressions, position: round(p.position) })) };
    let position: number | null = null;
    // the latest rank check wins, also when it says "not in the results checked"
    if (rank) { position = rank.rank_group; data.positionFrom = { source: "rank_check", day: rank.day }; }
    else if (imp) { position = round(list.reduce((n, p) => n + p.position * p.impressions, 0) / imp); data.positionFrom = { source: "gsc", days: GSC_DAYS }; }
    return [k, { position, mappedUrl: list[0]?.page ?? null, data }] as const;
  }));
}

/**
 * Prices, checked 29 December 2026.
 * Search volume, Live: $0.09 a task, up to 1,000 keywords, the same price for 1 or 1,000.
 *   https://dataforseo.com/pricing/keywords-data/google-ads
 * Labs (keyword difficulty), Live: $0.012 a task + $0.00012 an item. The page gives this as the rate for every
 *   Labs endpoint not listed as an exception; difficulty isn't listed.
 *   https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api
 * What is recorded is always the cost DataForSEO returns, not these numbers.
 */
export const VOLUME_TASK_USD = 0.09;
export const LABS_TASK_USD = 0.012;
export const LABS_ITEM_USD = 0.00012;
const BATCH = 1000;
/** To a hundredth of a cent and beyond, without floating-point dust. */
const usd6 = (n: number) => Math.round(n * 1e6) / 1e6;
export const volumeCost = (n: number) => usd6(Math.ceil(n / BATCH) * VOLUME_TASK_USD);
export const difficultyCost = (n: number) => usd6(Math.ceil(n / BATCH) * LABS_TASK_USD + n * LABS_ITEM_USD);

/**
 * Labs works for whole countries only (https://dataforseo.com/help-center/why-does-dataforseo-labs-api-support-only-countries),
 * while rank tracking uses a city. Country codes are 2000 + the ISO number (2840 = United States); the Data page
 * looks up United States locations only, so any other code is a place in the United States.
 */
export const labsLocation = (code: number) => (code >= 2000 && code < 3000 ? code : 2840);

interface Paid { volume: Map<string, number>; difficulty: Map<string, number>; costUsd: number; unavailable: string[]; asked: number }
async function paidFacts(d: BuildDeps, clientId: string, dom: DomainConfig | null, keywords: string[]): Promise<Paid> {
  const out: Paid = { volume: new Map(), difficulty: new Map(), costUsd: 0, unavailable: [], asked: 0 };
  const none = (why: string) => { out.unavailable.push(`search volume not available: ${why}`, `keyword difficulty not available: ${why}`); return out; };
  if (!d.dfs) return none("DataForSEO not set up");
  if (!dom?.locationCode) return none("no rank location chosen on the Data page");
  const byForm = new Map<string, string[]>(); // what is sent -> our keywords
  for (const k of keywords) { const f = adsForm(k); if (f) byForm.set(f, [...(byForm.get(f) ?? []), k]); }
  const forms = [...byForm.keys()]; out.asked = forms.length;
  const unfit = keywords.length - [...byForm.values()].flat().length;
  if (unfit) out.unavailable.push(`${unfit} keyword${unfit === 1 ? " is" : "s are"} too long or odd for Google's keyword data (over 80 characters or 10 words), so no volume or difficulty`);
  if (!forms.length) return out;

  const run = async (label: string, endpoint: string, price: (n: number) => number, call: (batch: string[]) => Promise<{ rows: Array<{ keyword: string; value: number | null }>; cost: number }>, into: Map<string, number>) => {
    let answered = 0;
    for (let i = 0; i < forms.length; i += BATCH) {
      const batch = forms.slice(i, i + BATCH);
      const b = await checkDataBudget(d.sys, clientId, price(batch.length));
      if (!b.ok) { out.unavailable.push(`${label} not available: ${b.message}`); return; }
      try {
        const r = await call(batch);
        out.costUsd = usd6(out.costUsd + r.cost);
        await recordDataCost(d.sys, "dataforseo", clientId, endpoint, r.cost);
        answered += r.rows.length;
        for (const x of r.rows) if (x.value != null && Number.isFinite(Number(x.value))) for (const k of byForm.get(adsForm(x.keyword) ?? "") ?? []) into.set(k, Math.round(Number(x.value)));
      } catch (e: any) { out.unavailable.push(`${label} not available: ${String(e?.message ?? e).slice(0, 200)}`); return; }
    }
    if (!answered) out.unavailable.push(`${label} not available: DataForSEO returned no rows`); // a refused task comes back empty
  };
  await run("search volume", "keywords_data/google_ads/search_volume/live", volumeCost, async (b) => { const r = await d.dfs!.searchVolume(b, dom.locationCode!, dom.languageCode); return { cost: r.cost, rows: r.rows.map((x) => ({ keyword: x.keyword, value: x.volume })) }; }, out.volume);
  await run("keyword difficulty", "dataforseo_labs/google/bulk_keyword_difficulty/live", difficultyCost, async (b) => { const r = await d.dfs!.keywordDifficulty(b, labsLocation(dom.locationCode!), dom.languageCode); return { cost: r.cost, rows: r.rows.map((x) => ({ keyword: x.keyword, value: x.difficulty })) }; }, out.difficulty);
  return out;
}

/* ------------------------------------------------------------------ asset types and defaults */
let kernelTypes: any = null;
export async function assetTypes(sys: pg.Pool): Promise<TypeOption[]> {
  kernelTypes ??= createKernel().Types;
  const house = (await sys.query("SELECT data FROM settings WHERE id = 'house'")).rows[0]?.data ?? {};
  return kernelTypes.all(house).map((t: any) => ({ id: t.id as string, description: String(t.description || t.name) }));
}

/* ------------------------------------------------------------------ cost shown before the owner confirms */
/** OpenRouter's price for anthropic/claude-sonnet-5.5, the support model in config/owner.yaml: $2 in, $10 out per million tokens. */
const AI_IN = 2 / 1e6, AI_OUT = 10 / 1e6, CHARS_PER_TOKEN = 3.5;
/** Output tokens assumed, thinking included. */
const SUGGEST_OUT = 3000, CLASSIFY_OUT_BASE = 5000, CLASSIFY_OUT_ROW = 40;
export interface Estimate {
  candidates: number; keywords: number; ai: boolean; location: boolean; dfs: boolean;
  volumeUsd: number; difficultyUsd: number; dataUsd: number; aiUsd: number; totalUsd: number; aiModel: string;
}
/** The build's cost with a full set of AI suggestions. The data part is exact for that many keywords; the AI part is an approximation. */
export async function estimateBuild(d: Pick<BuildDeps, "cfg" | "q" | "sys" | "dfs">, clientId: string, withAi: boolean): Promise<Estimate> {
  const c = await gatherCandidates(d.q, d.sys, d.cfg, clientId);
  const dom = await getDomain(d.q, d.cfg, clientId);
  const extra = withAi ? MAX_SUGGESTIONS : 0;
  const paid = !!d.dfs && !!dom?.locationCode;
  const n = new Set(c.list.map((x) => adsForm(x.keyword)).filter(Boolean)).size + extra;
  const volumeUsd = paid ? volumeCost(n) : 0, difficultyUsd = paid ? difficultyCost(n) : 0;
  let aiUsd = 0;
  if (withAi) {
    const types = await assetTypes(d.sys);
    const table = [...c.list, ...Array.from({ length: extra }, (_, i) => ({ keyword: `suggested keyword number ${i}`, source: "ai" }))].map((x) => ({ ...x, volume: 1000, difficulty: 50, position: 50.5, mappedUrl: null }));
    const inTokens = (suggestPrompt(c.profile, c.list.map((x) => x.keyword)).length + classifyPrompt(c.profile, table, types).length) / CHARS_PER_TOKEN;
    aiUsd = inTokens * AI_IN + (SUGGEST_OUT + CLASSIFY_OUT_BASE + CLASSIFY_OUT_ROW * table.length) * AI_OUT;
  }
  const dataUsd = usd6(volumeUsd + difficultyUsd);
  return { candidates: c.list.length, keywords: c.list.length + extra, ai: withAi, dfs: !!d.dfs, location: !!dom?.locationCode, volumeUsd, difficultyUsd, dataUsd, aiUsd: usd6(aiUsd), totalUsd: usd6(dataUsd + aiUsd), aiModel: d.cfg.llm.models.support };
}

/* ------------------------------------------------------------------ the build */
export async function buildList(d: BuildDeps, clientId: string, who: { actorType: "user"; actorId: string | null; ip?: string }): Promise<TargetList> {
  if (clientStatus(d.cfg, clientId) === "dormant") throw new BuildRefused("This client is dormant, so nothing is built or bought for it.");
  const mark = Number((await d.sys.query("SELECT coalesce(max(id), 0) AS m FROM llm_calls")).rows[0].m);
  const c = await gatherCandidates(d.q, d.sys, d.cfg, clientId);
  const unavailable: string[] = [];
  const hit = { hit: null as string | null };
  const sample = d.sample ? withBudget(d.sample as any, d.sys, clientId, null, hit) as SampleFn : null;
  const aiProblem = (e: any) => hit.hit ?? String(e?.message ?? e?.code ?? e).slice(0, 300);

  const ai = { used: !!sample, suggested: 0, duplicates: 0, excluded: 0, invented: 0, invalid: 0, unclassified: 0 };
  const have = new Set(c.list.map((x) => x.keyword));
  if (!sample) unavailable.push("AI suggestions and intents not available: no AI on this build, so intent, action, asset type and money keywords are for you to set");
  else {
    try {
      let room = MAX_SUGGESTIONS;
      for (const k of await suggestKeywords(sample, c.profile, c.list.map((x) => x.keyword))) {
        if (!room) break;
        if (have.has(k)) { ai.duplicates++; continue; }
        if (c.blocked(k)) { ai.excluded++; continue; }
        have.add(k); c.list.push({ keyword: k, source: "ai" }); ai.suggested++; room--;
      }
    } catch (e: any) { unavailable.push(`AI suggestions not available: ${aiProblem(e)}`); }
  }
  if (!c.list.length) throw new BuildRefused("There are no keywords to start from: the profile has none, Search Console has no searches yet, and there are no AI suggestions.");
  if (!c.list.some((x) => x.source === "gsc") && !Object.values(c.excluded).some((x) => x.length)) unavailable.push(`Search Console searches not available: none stored for the last ${GSC_DAYS} days`);

  const keywords = c.list.map((x) => x.keyword);
  const dom = await getDomain(d.q, d.cfg, clientId);
  const facts = await ownFacts(d.q, clientId, keywords);
  const paid = await paidFacts(d, clientId, dom, keywords);
  unavailable.push(...paid.unavailable);

  const types = await assetTypes(d.sys);
  const table = c.list.map((x) => ({ ...x, volume: paid.volume.get(x.keyword) ?? null, difficulty: paid.difficulty.get(x.keyword) ?? null, ...facts.get(x.keyword)! }));
  let sorted: Classified | null = null;
  if (sample) {
    try { sorted = await classify(sample, c.profile, table, types); }
    catch (e: any) { unavailable.push(`AI intents and money keywords not available: ${aiProblem(e)}`); }
  }
  if (sorted) { ai.invented = sorted.invented; ai.invalid = sorted.invalid; ai.unclassified = sorted.missing; }
  if (sorted?.missing) unavailable.push(`the AI gave no usable answer for ${sorted.missing} keyword${sorted.missing === 1 ? "" : "s"}; their action and type are defaults`);

  // Without a verdict: improve when a page already shows for the search, the profile's own asset type, else a landing page
  const typeIds = new Set(types.map((t) => t.id));
  const ownType = new Map((Array.isArray(c.profile.keywords) ? c.profile.keywords : []).map((k: any) => [normKeyword(k?.keyword), String(k?.assetType ?? "")]));
  const money = new Set(sorted?.money ?? []);
  const rows = table.map((t) => {
    const v = sorted?.verdicts.get(t.keyword); const own = String(ownType.get(t.keyword) ?? "");
    const action: Action = v?.action ?? (t.mappedUrl ? "improve" : "new");
    return {
      ...t, intent: (v?.intent ?? null) as Intent | null, action, assetType: v?.assetType ?? (typeIds.has(own) ? own : "landing"), money: money.has(t.keyword),
      keep: action !== "skip", // the AI's skips start unticked, so approving never starts paid tracking of off-topic searches
      reason: v?.reason ?? null, data: { ...t.data, classifiedBy: v ? "ai" : "default" },
    };
  });

  const aiUsd = Number((await d.sys.query("SELECT coalesce(sum(cost_usd), 0)::float AS s FROM llm_calls WHERE id > $1 AND client_id = $2 AND job_id IS NULL AND role = 'support'", [mark, clientId])).rows[0].s);
  const bySource = (s: string) => rows.filter((r) => r.source === s).length;
  const summary = {
    counts: { total: rows.length, profile: bySource("profile"), gsc: bySource("gsc"), ai: bySource("ai"), skipped: rows.filter((r) => r.action === "skip").length, money: rows.filter((r) => r.money).length },
    excluded: Object.fromEntries(Object.entries(c.excluded).map(([k, v]) => [k, { count: v.length, examples: v.slice(0, 10) }])), names: c.names,
    ai: { ...ai, classified: !!sorted }, cost: { dataUsd: paid.costUsd, aiUsd: usd6(aiUsd), totalUsd: usd6(paid.costUsd + aiUsd) }, unavailable,
  };

  const list = await withTx(d.q, async (tx) => {
    await tx.query("SELECT 1 FROM clients WHERE id = $1 FOR UPDATE", [clientId]); // one version number at a time
    const older = (await tx.query("SELECT id FROM target_lists WHERE client_id = $1 AND status = 'draft'", [clientId])).rows;
    const r = (await tx.query(
      `INSERT INTO target_lists (client_id, version, created_by, summary)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3 FROM target_lists WHERE client_id = $1 RETURNING *`, [clientId, who.actorId, summary])).rows[0];
    await tx.query(
      `INSERT INTO target_keywords (list_id, client_id, keyword, source, intent, volume, difficulty, position, mapped_url, action, asset_type, money, keep, reason, data)
       SELECT $1, $2, x.keyword, x.source, x.intent, x.volume, x.difficulty, x.position, x."mappedUrl", x.action, x."assetType", x.money, x.keep, x.reason, x.data
         FROM jsonb_to_recordset($3::jsonb) AS x(keyword text, source text, intent text, volume int, difficulty int, position numeric, "mappedUrl" text, action text, "assetType" text, money boolean, keep boolean, reason text, data jsonb)`,
      [r.id, clientId, JSON.stringify(rows)]);
    const l: TargetList = { id: Number(r.id), clientId, version: r.version, status: "draft", createdAt: r.created_at, createdBy: r.created_by, approvedAt: null, approvedBy: null, summary };
    // Only the newest draft waits for a decision; the older lists themselves are not touched
    for (const o of older) await decideInboxItem(tx, clientId, Number(o.id), "rejected", null, `Replaced by a newer draft (version ${l.version})`);
    await putInboxItem(tx, l, await listKeywords(tx, clientId, l.id), true);
    return l;
  });
  await audit(d.sys, { ...who, action: "strategy.list.built", clientId, target: String(list.id), outputs: { version: list.version, ...summary.counts, unavailable }, costUsd: summary.cost.totalUsd });
  return list;
}

/**
 * A new draft that starts as a copy of the approved list, for changing it without paying for a new
 * build: nothing is fetched and no AI runs. The approved list stays in force until the copy is approved.
 */
export async function reviseApproved(q: pg.Pool, sys: pg.Pool, clientId: string, who: { actorType: "user"; actorId: string | null; ip?: string }): Promise<TargetList> {
  const list = await withTx(q, async (tx) => {
    await tx.query("SELECT 1 FROM clients WHERE id = $1 FOR UPDATE", [clientId]); // one version number at a time
    const from = (await tx.query("SELECT id, version, summary FROM target_lists WHERE client_id = $1 AND status = 'approved' ORDER BY version DESC LIMIT 1", [clientId])).rows[0];
    if (!from) throw new ReviseRefused("There is no approved list to change yet. Build a draft first.");
    const open = (await tx.query("SELECT version FROM target_lists WHERE client_id = $1 AND status = 'draft' AND version > $2 ORDER BY version DESC LIMIT 1", [clientId, from.version])).rows[0];
    if (open) throw new ReviseRefused(`Draft version ${open.version} is already open. Change that one, or delete it first.`);
    const n = Number((await tx.query("SELECT count(*)::int AS n FROM target_keywords WHERE list_id = $1", [from.id])).rows[0].n);
    const summary = { copiedFrom: { version: from.version }, counts: { total: n }, cost: { dataUsd: 0, aiUsd: 0, totalUsd: 0 }, unavailable: [], ai: { classified: true } };
    const r = (await tx.query(
      `INSERT INTO target_lists (client_id, version, created_by, summary)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3 FROM target_lists WHERE client_id = $1 RETURNING *`, [clientId, who.actorId, summary])).rows[0];
    await tx.query(
      `INSERT INTO target_keywords (list_id, client_id, keyword, source, intent, volume, difficulty, position, mapped_url, action, asset_type, money, keep, reason, data)
       SELECT $1, client_id, keyword, source, intent, volume, difficulty, position, mapped_url, action, asset_type, money, keep, reason, data FROM target_keywords WHERE list_id = $2 ORDER BY id`, [r.id, from.id]);
    const l: TargetList = { id: Number(r.id), clientId, version: r.version, status: "draft", createdAt: r.created_at, createdBy: r.created_by, approvedAt: null, approvedBy: null, summary };
    await putInboxItem(tx, l, await listKeywords(tx, clientId, l.id), true);
    return { l, from: Number(from.version) };
  });
  await audit(sys, { ...who, action: "strategy.list.revised", clientId, target: String(list.l.id), inputs: { fromVersion: list.from }, outputs: { version: list.l.version } });
  return list.l;
}
export class ReviseRefused extends Error {}

/** One keyword typed by the owner. Returns "added", or "kept" when it was already in the list (then it is ticked). */
export async function addManual(tx: pg.PoolClient, clientId: string, listId: number, keyword: string): Promise<"added" | "kept"> {
  const was = await tx.query("UPDATE target_keywords SET keep = true WHERE list_id = $1 AND keyword = $2", [listId, keyword]);
  if (was.rowCount) return "kept";
  const f = (await ownFacts(tx, clientId, [keyword])).get(keyword)!;
  await tx.query(
    `INSERT INTO target_keywords (list_id, client_id, keyword, source, position, mapped_url, action, asset_type, data) VALUES ($1,$2,$3,'manual',$4,$5,$6,'landing',$7)`,
    [listId, clientId, keyword, f.position, f.mappedUrl, f.mappedUrl ? "improve" : "new", { ...f.data, classifiedBy: "owner" }]);
  return "added";
}
