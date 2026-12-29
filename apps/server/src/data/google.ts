/**
 * Google APIs over plain fetch, signed in as one agency service account. Each client adds the
 * service account's email as a user on its own Search Console property and GA4 property, so no
 * shared logins are ever needed (guardrail 7).
 *
 * Service-account sign-in (OAuth 2.0 JWT bearer flow):
 *   https://developers.google.com/identity/protocols/oauth2/service-account#httprest
 *   A JWT {iss, scope, aud: token_uri, iat, exp <= iat+3600} signed RS256 with the key's
 *   private_key is posted as grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer.
 * Scopes (read-only; nothing here can change a property):
 *   webmasters.readonly: Search Analytics and URL Inspection
 *     https://developers.google.com/webmaster-tools/v1/searchanalytics/query#auth
 *     https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect#auth
 *   analytics.readonly: GA4 Data API
 *     https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport#authorization-scopes
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

export const SCOPES = ["https://www.googleapis.com/auth/webmasters.readonly", "https://www.googleapis.com/auth/analytics.readonly"];

export interface ServiceAccountKey { client_email: string; private_key: string; token_uri?: string; project_id?: string; type?: string }

export class GoogleError extends Error {
  constructor(message: string, public status: number, public reason: string, public retryable: boolean) { super(message); this.name = "GoogleError"; }
}

export function loadServiceAccount(path: string | undefined): ServiceAccountKey | null {
  if (!path) return null;
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return null; }
  const k = JSON.parse(raw);
  if (k.type !== "service_account" || !k.client_email || !k.private_key) throw new Error("the Google key file is not a service account JSON key");
  return k;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

export interface GoogleDeps {
  key: ServiceAccountKey; fetchImpl?: typeof fetch; tokenUri?: string; apiBase?: { searchconsole?: string; webmasters?: string; analyticsdata?: string; siteverification?: string };
  /** Defaults to the two read-only scopes. Only the one-off ownership command (site-verify.ts) asks for more. */
  scopes?: string[];
}

export class GoogleClient {
  private token: { value: string; exp: number } | null = null;
  readonly email: string;
  private f: typeof fetch;
  constructor(private d: GoogleDeps) { this.email = d.key.client_email; this.f = d.fetchImpl ?? fetch; }

  private get tokenUri() { return this.d.tokenUri ?? this.d.key.token_uri ?? "https://oauth2.googleapis.com/token"; }

  async accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.exp - 120 > now) return this.token.value;
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iss: this.d.key.client_email, scope: (this.d.scopes ?? SCOPES).join(" "), aud: this.tokenUri, iat: now, exp: now + 3600 }));
    const signer = createSign("RSA-SHA256"); signer.update(`${header}.${claims}`);
    const jwt = `${header}.${claims}.${b64url(signer.sign(this.d.key.private_key))}`;
    const r = await this.f(this.tokenUri, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }).toString() });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new GoogleError(`Google sign-in failed: ${j.error_description || j.error || r.status}. Check the service account key.`, r.status, j.error || "auth", r.status >= 500);
    this.token = { value: j.access_token, exp: now + Number(j.expires_in ?? 3600) };
    return j.access_token;
  }

  /** JSON POST with up to 3 retries on 429/5xx (exponential back-off). */
  async post(url: string, body: unknown): Promise<any> {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      let r: Response;
      try { r = await this.f(url, { method: "POST", headers: { authorization: `Bearer ${await this.accessToken()}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) }); }
      catch (e) {
        // network error or timeout: these calls only read, so retrying is safe
        if (e instanceof GoogleError || attempt >= 3) throw e;
        await new Promise((res) => setTimeout(res, Math.min(30_000, 1000 * 2 ** attempt))); continue;
      }
      const j: any = await r.json().catch(() => ({}));
      if (r.ok) return j;
      if (r.status === 401 && !refreshed) { refreshed = true; this.token = null; attempt--; continue; } // token revoked or expired early: sign in again once
      const reason = j?.error?.status || j?.error?.errors?.[0]?.reason || String(r.status);
      const retryable = r.status === 429 || r.status >= 500;
      if (retryable && attempt < 3) { await new Promise((res) => setTimeout(res, Math.min(30_000, 1000 * 2 ** attempt))); continue; }
      throw new GoogleError(explain(r.status, j?.error?.message, this.email), r.status, reason, retryable);
    }
  }

  /** One plain call with any method, no retries (used by the one-off ownership command). Returns {} for an empty body. */
  async call(method: "GET" | "POST" | "PUT", url: string, body?: unknown): Promise<any> {
    const r = await this.f(url, { method, headers: { authorization: `Bearer ${await this.accessToken()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await r.text(); let j: any = {}; try { j = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
    if (r.ok) return j;
    throw new GoogleError(`Google API error ${r.status}: ${j?.error?.message ?? (text.slice(0, 200) || "no detail")}`, r.status, j?.error?.status || String(r.status), r.status === 429 || r.status >= 500);
  }

  get bases() {
    return {
      webmasters: this.d.apiBase?.webmasters ?? "https://www.googleapis.com/webmasters/v3",
      searchconsole: this.d.apiBase?.searchconsole ?? "https://searchconsole.googleapis.com/v1",
      analyticsdata: this.d.apiBase?.analyticsdata ?? "https://analyticsdata.googleapis.com/v1beta",
      siteverification: this.d.apiBase?.siteverification ?? "https://www.googleapis.com/siteVerification/v1",
    };
  }
}

function explain(status: number, message: string | undefined, email: string): string {
  if (status === 403) return `Google refused access (403). Add ${email} as a user on this property, then test again. (${message ?? ""})`.trim();
  if (status === 404) return `Google could not find that property (404). Check the property name. (${message ?? ""})`;
  if (status === 429) return `Google's quota was reached (429); it will try again later.`;
  return `Google API error ${status}: ${message ?? "no detail"}`;
}

/* ------------------------------------------------------------------ Search Console: Search Analytics */
/**
 * POST /webmasters/v3/sites/{siteUrl}/searchAnalytics/query
 * https://developers.google.com/webmaster-tools/v1/searchanalytics/query
 * rowLimit max 25,000; page by adding the row count to startRow until a call returns 0 rows
 * (https://developers.google.com/webmaster-tools/v1/how-tos/all-your-data). dataState "final"
 * (default) is finalized data only; "data is typically available after 2-3 days". Grouping by
 * page or query may drop some data, so accurate totals are fetched without those dimensions
 * (date only) and kept beside the detail rows.
 */
export interface GscRow { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }
export async function gscQuery(g: GoogleClient, property: string, body: { startDate: string; endDate: string; dimensions: string[]; rowLimit?: number; startRow?: number; dataState?: "final" | "all"; type?: string }): Promise<GscRow[]> {
  const url = `${g.bases.webmasters}/sites/${encodeURIComponent(property)}/searchAnalytics/query`;
  const all: GscRow[] = []; const rowLimit = Math.min(body.rowLimit ?? 25000, 25000) /* API maximum */; let startRow = body.startRow ?? 0;
  for (let page = 0; page < 200; page++) {
    const j = await g.post(url, { type: "web", dataState: "final", ...body, rowLimit, startRow });
    const rows: GscRow[] = j.rows ?? [];
    if (!rows.length) break;
    all.push(...rows);
    startRow += rows.length;
  }
  return all;
}

/* ------------------------------------------------------------------ Search Console: URL Inspection */
/**
 * POST /v1/urlInspection/index:inspect  {inspectionUrl, siteUrl, languageCode}
 * https://developers.google.com/webmaster-tools/v1/urlInspection.index/inspect
 * Result fields: https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult
 * Quota: 2,000 queries per day and 600 per minute, per property:
 *   https://developers.google.com/webmaster-tools/limits#url-inspection
 * This reads Google's index status only. It never requests indexing (the Indexing API is not used).
 */
export interface Inspection { verdict: string | null; coverageState: string | null; indexingState: string | null; robotsTxtState: string | null; pageFetchState: string | null; lastCrawlTime: string | null; googleCanonical: string | null; userCanonical: string | null; raw: any }
export async function inspectUrl(g: GoogleClient, property: string, url: string): Promise<Inspection> {
  const j = await g.post(`${g.bases.searchconsole}/urlInspection/index:inspect`, { inspectionUrl: url, siteUrl: property, languageCode: "en-US" });
  const s = j?.inspectionResult?.indexStatusResult ?? {};
  return {
    verdict: s.verdict ?? null, coverageState: s.coverageState ?? null, indexingState: s.indexingState ?? null, robotsTxtState: s.robotsTxtState ?? null,
    pageFetchState: s.pageFetchState ?? null, lastCrawlTime: s.lastCrawlTime ?? null, googleCanonical: s.googleCanonical ?? null, userCanonical: s.userCanonical ?? null,
    raw: j?.inspectionResult ?? null,
  };
}
/** verdict is PASS | FAIL | NEUTRAL (excluded) | PARTIAL; coverageState is free display text, not an enum, so only verdict decides. */
export const isIndexed = (i: Pick<Inspection, "verdict">) => i.verdict === "PASS";

/* ------------------------------------------------------------------ GA4 Data API */
/**
 * POST /v1beta/properties/{propertyId}:runReport
 * https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport
 * Dimensions and metrics: https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema
 *   date, landingPage, sessionDefaultChannelGroup, eventName; metrics keyEvents, sessions.
 * limit up to 250,000 rows; page with offset; rowCount is the total.
 */
export interface Ga4Report { dimensions: string[]; metrics: string[]; rows: Array<{ d: string[]; m: number[] }> }
export async function ga4Report(g: GoogleClient, propertyId: string, req: { startDate: string; endDate: string; dimensions: string[]; metrics: string[]; metricFilter?: any; dimensionFilter?: any }): Promise<Ga4Report> {
  const url = `${g.bases.analyticsdata}/properties/${encodeURIComponent(propertyId)}:runReport`;
  const rows: Ga4Report["rows"] = []; const limit = 100000; let offset = 0;
  for (let page = 0; page < 50; page++) {
    const j = await g.post(url, {
      dateRanges: [{ startDate: req.startDate, endDate: req.endDate }],
      dimensions: req.dimensions.map((name) => ({ name })), metrics: req.metrics.map((name) => ({ name })),
      ...(req.metricFilter ? { metricFilter: req.metricFilter } : {}), ...(req.dimensionFilter ? { dimensionFilter: req.dimensionFilter } : {}),
      limit: String(limit), offset: String(offset), keepEmptyRows: false,
    });
    for (const r of j.rows ?? []) rows.push({ d: (r.dimensionValues ?? []).map((v: any) => String(v.value ?? "")), m: (r.metricValues ?? []).map((v: any) => Number(v.value ?? 0)) });
    const total = Number(j.rowCount ?? 0);
    offset += (j.rows ?? []).length;
    if (!(j.rows ?? []).length || offset >= total) break;
  }
  return { dimensions: req.dimensions, metrics: req.metrics, rows };
}

/* ------------------------------------------------------------------ PageSpeed Insights v5 */
/**
 * GET https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=&strategy=&category=performance&key=
 * https://developers.google.com/speed/docs/insights/v5/get-started  (an API key is recommended
 * for automated queries; https://developers.google.com/speed/docs/insights/v5/reference/pagespeedapi/runpagespeed)
 * loadingExperience = real-user (CrUX) field data when Google has enough; lighthouseResult = lab run.
 * The reference does not list the metric key names, so they are read defensively (missing = null).
 * CUMULATIVE_LAYOUT_SHIFT_SCORE percentile is CLS x 100. Google says it plans to stop including
 * CrUX field data in this API, so the lab score is always stored and field data is a bonus.
 */
export interface PsiResult { lcpMs: number | null; inpMs: number | null; cls: number | null; fieldCategory: string | null; perfScore: number | null; raw: any }
export async function pagespeed(url: string, strategy: "mobile" | "desktop", key: string | undefined, fetchImpl: typeof fetch = fetch, base = "https://www.googleapis.com/pagespeedonline/v5"): Promise<PsiResult> {
  const q = new URLSearchParams({ url, strategy, category: "performance" }); if (key) q.set("key", key);
  for (let attempt = 0; ; attempt++) {
    const r = await fetchImpl(`${base}/runPagespeed?${q}`, { signal: AbortSignal.timeout(120_000) });
    const j: any = await r.json().catch(() => ({}));
    if (r.ok) {
      const m = j.loadingExperience?.metrics ?? {};
      const p = (k: string) => (typeof m[k]?.percentile === "number" ? m[k].percentile : null);
      const cls = p("CUMULATIVE_LAYOUT_SHIFT_SCORE");
      const score = j.lighthouseResult?.categories?.performance?.score;
      return {
        lcpMs: p("LARGEST_CONTENTFUL_PAINT_MS"), inpMs: p("INTERACTION_TO_NEXT_PAINT"), cls: cls == null ? null : cls / 100,
        fieldCategory: j.loadingExperience?.overall_category ?? null, perfScore: typeof score === "number" ? Math.round(score * 100) : null,
        raw: { loadingExperience: j.loadingExperience ?? null, audits: pickAudits(j.lighthouseResult?.audits) },
      };
    }
    if ((r.status === 429 || r.status >= 500) && attempt < 2) { await new Promise((res) => setTimeout(res, 5000 * (attempt + 1))); continue; }
    throw new GoogleError(`PageSpeed error ${r.status}: ${j?.error?.message ?? "no detail"}${!key && r.status === 429 ? " (add a PageSpeed API key: see RUNBOOK)" : ""}`, r.status, String(r.status), r.status >= 500);
  }
}
function pickAudits(a: any) {
  if (!a) return null;
  const keep = ["largest-contentful-paint", "cumulative-layout-shift", "total-blocking-time", "first-contentful-paint", "speed-index", "server-response-time"];
  return Object.fromEntries(keep.filter((k) => a[k]).map((k) => [k, { score: a[k].score ?? null, value: a[k].numericValue ?? null }]));
}
