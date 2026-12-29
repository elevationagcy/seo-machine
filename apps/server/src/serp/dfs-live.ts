/**
 * One DataForSEO Live SERP call. The Standard queue used for rank tracking can take many minutes;
 * a brief needs the answer while the job waits.
 *
 * Checked in the official documentation on 2026-12-29:
 * - POST /v3/serp/google/organic/live/advanced, one task per call, body = an array with one task;
 *   keyword (max 700 characters, "%" sent as %25 and "+" as %2B), location_code, language_code,
 *   device (desktop | mobile), depth (default 10), load_async_ai_overview (default false):
 *   https://docs.dataforseo.com/v3/serp/google/organic/live/advanced/
 * - Response: tasks[0].result[0] = { item_types[], items[] }; organic items have rank_group,
 *   rank_absolute, domain, url, title. Same page. Same shape as the Standard queue's advanced
 *   result, so readSerp() reads it.
 * - Price: $0.004 for the first 10 results in Live mode, which includes the "poisoned results"
 *   check that is on by default; $0.002 more with load_async_ai_overview (the docs say that part
 *   is refunded when there is no AI Overview). So $0.006 at most per call here:
 *   https://dataforseo.com/pricing/serp/google-organic-serp-api
 * - Since late August 2026 Google's result links are google.com/goto redirects. In Live mode they
 *   are left as they are (url = the redirect, domain = google.com) unless the task sends
 *   "resolve_goto_urls": true. That is free, adds up to 40 seconds or more (their sample took 128
 *   seconds; never over 260), and in Live mode about half of the links are resolved because Google
 *   slows each further lookup on the same page. The Standard queue resolves all of them by default:
 *   https://dataforseo.com/help-center/how-to-resolve-google-goto-urls-with-dataforseo
 *   https://dataforseo.com/update/new-goto-url-limits-and-how-this-affects-your-results
 *   (both read 2026-12-29). So this call asks for resolution and waits much longer than before,
 *   and brief.ts treats a link that is still a redirect as "address hidden", never as google.com.
 * - A keyword with a search operator (site:, intitle:, ...) costs five times as much per
 *   operator (same two pages), so such keywords are not sent.
 * - 40102 "No Search Results" is billable: https://dataforseo.com/help-center/what-does-the-40102-error-mean
 * - Average turnaround about 6 seconds (pricing page). DataForSEO recommends a 120-second client
 *   timeout (https://dataforseo.com/help-center/best-practices-live-endpoints-in-dataforseo-api);
 *   with link resolution on, the answer can take two minutes or more, so this waits LIVE_TIMEOUT_MS.
 * - NOT stated in the documentation: whether a call the client abandoned is billed. It is
 *   recorded at the full estimate, so the budget can only over-count. There is no retry, for the
 *   same reason.
 */
import type { Config } from "../config.js";
import type { SerpItem } from "../data/dataforseo.js";

export const LIVE_ENDPOINT = "serp/google/organic/live/advanced";
export const LIVE_ESTIMATE_USD = 0.006;
export const LIVE_TIMEOUT_MS = 180_000;

/** A Google redirect in place of a result's own address (google.com/goto?url=..., or the older /url?q=...). */
export function isGoogleRedirect(url: string): boolean {
  try { const u = new URL(url); return /^(www\.)?google\.[a-z.]{2,6}$/i.test(u.hostname) && /^\/(goto|url)\/?$/.test(u.pathname); } catch { return false; }
}

export function liveEstimate(cfg: Config): number {
  const v = Number(cfg.owner?.dataforseo?.estimates?.serp_live_task_usd);
  return Number.isFinite(v) && v > 0 ? v : LIVE_ESTIMATE_USD;
}

/** "site:example.com roofing": priced five times higher, and never a keyword to write a page for. */
export const hasSearchOperator = (keyword: string): boolean => /(?:^|\s)-?[a-z]+:\S/i.test(keyword);

export interface LiveSerp { items: SerpItem[]; itemTypes: string[]; costUsd: number }
export class LiveSerpError extends Error {
  /** costUsd: what to record for the failed call (0 when it never reached DataForSEO). */
  constructor(message: string, public costUsd: number, public code: number | null = null) { super(message); this.name = "LiveSerpError"; }
}

const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

export async function liveSerp(cfg: Config, t: { keyword: string; locationCode: number; languageCode: string; device: string }, o: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<LiveSerp> {
  const { dataforseoLogin: login, dataforseoPassword: password } = cfg.data;
  if (!login || !password) throw new LiveSerpError("DataForSEO is not set up", 0);
  const base = (cfg.data.dataforseoBase ?? "https://api.dataforseo.com").replace(/\/$/, "");
  const task = {
    keyword: t.keyword.replace(/%/g, "%25").replace(/\+/g, "%2B"),
    location_code: t.locationCode, language_code: t.languageCode, device: t.device, depth: 10, load_async_ai_overview: true, resolve_goto_urls: true,
  };
  const estimate = liveEstimate(cfg);
  let j: any; let httpStatus = 0;
  try {
    const r = await (o.fetchImpl ?? fetch)(`${base}/v3/${LIVE_ENDPOINT}`, {
      method: "POST", headers: { authorization: "Basic " + Buffer.from(`${login}:${password}`).toString("base64"), "content-type": "application/json" },
      body: JSON.stringify([task]), signal: AbortSignal.timeout(o.timeoutMs ?? LIVE_TIMEOUT_MS),
    });
    httpStatus = r.status;
    j = await r.json();
  } catch (e: any) {
    if (httpStatus >= 400) throw new LiveSerpError(`DataForSEO answered HTTP ${httpStatus}`, 0);
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new LiveSerpError("DataForSEO did not answer in time", estimate);
    throw new LiveSerpError("DataForSEO could not be reached or its answer could not be read", NEVER_SENT.has(e?.cause?.code) ? 0 : estimate);
  }
  const task0 = j?.tasks?.[0];
  const reported = Number(j?.cost ?? task0?.cost ?? 0);
  const costUsd = Number.isFinite(reported) && reported > 0 ? reported : 0;
  const code = Number(j?.status_code ?? httpStatus);
  // Fixed wording for known codes: https://docs.dataforseo.com/v3/appendix/errors/
  if (httpStatus === 401 || code === 40100) throw new LiveSerpError("DataForSEO refused the login", costUsd, 40100);
  const tc = code === 20000 ? Number(task0?.status_code) : code;
  if (tc === 40200 || tc === 40210) throw new LiveSerpError("the DataForSEO account balance is too low", costUsd, tc);
  if (tc === 40102) throw new LiveSerpError("Google returned no results for this keyword", costUsd, tc);
  if (tc !== 20000) throw new LiveSerpError(`DataForSEO error ${Number.isFinite(tc) ? tc : "unknown"}`, costUsd, tc);
  const res = task0?.result?.[0] ?? {};
  return { items: Array.isArray(res.items) ? res.items : [], itemTypes: Array.isArray(res.item_types) ? res.item_types.map(String) : [], costUsd };
}
