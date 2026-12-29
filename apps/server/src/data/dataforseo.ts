/**
 * DataForSEO v3, one module (build prompt 6.2). Basic auth with the account login and API
 * password: https://docs.dataforseo.com/v3/auth/
 * Every response: {status_code, status_message, cost, tasks:[{id, status_code, status_message, cost, result}]}
 *   20000 = ok; 20100 = task created; 40000-50000 range = errors:
 *   https://docs.dataforseo.com/v3/appendix/errors/
 *
 * Ranks use the Standard queue (cheaper than Live), three calls:
 *   POST /v3/serp/google/organic/task_post            https://docs.dataforseo.com/v3/serp/google/organic/task_post/
 *   GET  /v3/serp/google/organic/tasks_ready          https://docs.dataforseo.com/v3/serp/google/organic/tasks_ready/
 *   GET  /v3/serp/google/organic/task_get/advanced/id https://docs.dataforseo.com/v3/serp/google/organic/task_get/advanced/
 * The advanced result lists every SERP feature as items with a `type`: organic, local_pack,
 * ai_overview, ... so one SERP call gives the rank, the local pack and AI Overview presence.
 * Volume:     POST /v3/keywords_data/google_ads/search_volume/live   https://docs.dataforseo.com/v3/keywords_data/google_ads/search_volume/live/
 * Difficulty: POST /v3/dataforseo_labs/google/bulk_keyword_difficulty/live https://docs.dataforseo.com/v3/dataforseo_labs/google/bulk_keyword_difficulty/live/
 * Balance:    GET  /v3/appendix/user_data                             https://docs.dataforseo.com/v3/appendix/user_data/
 * Locations:  GET  /v3/serp/google/locations (free)                   https://docs.dataforseo.com/v3/serp/google/locations/
 * The Backlinks API is not used (build prompt: off until the owner asks).
 *
 * Prices (https://dataforseo.com/pricing/serp/google-organic-serp-api, Dec 2026): Standard queue
 * $0.0012 for the first 10 results and $0.0006 for each further 10 (depth 100 = $0.0066; re-read 29 Dec 2026, was $0.006), and
 * load_async_ai_overview adds one more base price. HTTP is 200 even on errors: status_code decides.
 * Cost: every response carries `cost` in USD, which is what gets recorded. Before posting, the
 * budget check uses the configured estimate per call (owner.yaml dataforseo.estimates).
 */
export class DfsError extends Error {
  constructor(message: string, public code: number, public retryable: boolean) { super(message); this.name = "DfsError"; }
}

export interface DfsDeps { login: string; password: string; base?: string; fetchImpl?: typeof fetch }

export interface SerpItem { type: string; rank_group?: number; rank_absolute?: number; domain?: string; url?: string; title?: string; items?: any[] }

export class DataForSeo {
  private f: typeof fetch; private base: string; private auth: string;
  constructor(d: DfsDeps) {
    this.f = d.fetchImpl ?? fetch; this.base = (d.base ?? "https://api.dataforseo.com").replace(/\/$/, "");
    this.auth = "Basic " + Buffer.from(`${d.login}:${d.password}`).toString("base64");
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      let r: Response;
      try { r = await this.f(this.base + path, { method, headers: { authorization: this.auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) }); }
      catch (e) {
        // A network error on a GET is retried. A POST is not: it may have created paid tasks already.
        if (method !== "GET" || attempt >= 3) throw e;
        await new Promise((res) => setTimeout(res, 2000 * 2 ** attempt)); continue;
      }
      const j: any = await r.json().catch(() => ({}));
      const code = Number(j.status_code ?? r.status);
      if (r.ok && code === 20000) return j;
      const retryable = r.status === 429 || r.status >= 500 || code >= 50000;
      if (retryable && attempt < 3) { await new Promise((res) => setTimeout(res, 2000 * 2 ** attempt)); continue; }
      if (r.status === 401 || code === 40100) throw new DfsError("DataForSEO refused the login (401). Check DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD.", code, false);
      if (code === 40200 || code === 40210) throw new DfsError("DataForSEO: the account balance is too low. Top it up at app.dataforseo.com.", code, false);
      throw new DfsError(`DataForSEO error ${code}: ${j.status_message ?? r.statusText}`, code, retryable);
    }
  }

  async balance(): Promise<{ balance: number; login: string }> {
    const j = await this.call("GET", "/v3/appendix/user_data");
    const r = j.tasks?.[0]?.result?.[0] ?? {};
    return { balance: Number(r.money?.balance ?? 0), login: String(r.login ?? "") };
  }

  /** Posts up to 100 rank tasks in one request. Returns created task ids with each one's cost. */
  async postSerpTasks(tasks: Array<{ keyword: string; location_code: number; language_code: string; device: string; depth?: number; tag?: string; load_async_ai_overview?: boolean }>): Promise<Array<{ id: string; tag: string | null; keyword: string; cost: number; ok: boolean; message: string }>> {
    if (!tasks.length) return [];
    if (tasks.length > 100) throw new Error("at most 100 tasks per request");
    const j = await this.call("POST", "/v3/serp/google/organic/task_post", tasks.map((t) => ({ depth: 100, ...t })));
    return (j.tasks ?? []).map((t: any, i: number) => ({ id: String(t.id), tag: t.data?.tag ?? tasks[i]?.tag ?? null, keyword: t.data?.keyword ?? tasks[i]?.keyword, cost: Number(t.cost ?? 0), ok: Number(t.status_code) === 20100, message: String(t.status_message ?? "") }));
  }

  /** Free; up to 1,000 ids; 20 calls a minute; only tasks finished in the last 3 days. */
  async tasksReady(): Promise<string[]> {
    const j = await this.call("GET", "/v3/serp/google/organic/tasks_ready");
    return (j.tasks ?? []).flatMap((t: any) => (t.result ?? []).map((r: any) => String(r.id)));
  }

  /** null = not ready yet (task status 40602 "Task In Queue" / 40601 "Task Handed"). */
  async serpResult(id: string): Promise<{ items: SerpItem[]; itemTypes: string[]; checkUrl: string | null } | null> {
    let j: any;
    try { j = await this.call("GET", `/v3/serp/google/organic/task_get/advanced/${encodeURIComponent(id)}`); }
    catch (e) { if (e instanceof DfsError && (e.code === 40601 || e.code === 40602)) return null; throw e; }
    const t = j.tasks?.[0];
    const tc = Number(t?.status_code);
    if (tc === 40601 || tc === 40602) return null;
    if (tc !== 20000) throw new DfsError(`DataForSEO task ${id}: ${t?.status_message ?? tc}`, tc, false);
    const res = t.result?.[0] ?? {};
    return { items: res.items ?? [], itemTypes: Array.isArray(res.item_types) ? res.item_types : [], checkUrl: res.check_url ?? null };
  }

  async searchVolume(keywords: string[], location_code: number, language_code: string): Promise<{ rows: Array<{ keyword: string; volume: number | null; competition: string | null; cpc: number | null }>; cost: number }> {
    const j = await this.call("POST", "/v3/keywords_data/google_ads/search_volume/live", [{ keywords: keywords.slice(0, 1000), location_code, language_code }]);
    taskOk(j, "search volume");
    const rows = (j.tasks?.[0]?.result ?? []).map((r: any) => ({ keyword: String(r.keyword), volume: r.search_volume ?? null, competition: r.competition ?? null, cpc: r.cpc ?? null }));
    return { rows, cost: Number(j.cost ?? 0) };
  }

  async keywordDifficulty(keywords: string[], location_code: number, language_code: string): Promise<{ rows: Array<{ keyword: string; difficulty: number | null }>; cost: number }> {
    const j = await this.call("POST", "/v3/dataforseo_labs/google/bulk_keyword_difficulty/live", [{ keywords: keywords.slice(0, 1000), location_code, language_code }]);
    taskOk(j, "keyword difficulty");
    const items = j.tasks?.[0]?.result?.[0]?.items ?? [];
    return { rows: items.map((r: any) => ({ keyword: String(r.keyword), difficulty: r.keyword_difficulty ?? null })), cost: Number(j.cost ?? 0) };
  }

  /** Free. Looks up a location code by name, e.g. "Los Angeles,California,United States". */
  async findLocation(name: string, country = "us"): Promise<Array<{ code: number; name: string; type: string }>> {
    const j = await this.call("GET", `/v3/serp/google/locations/${encodeURIComponent(country)}`);
    const want = name.toLowerCase();
    return (j.tasks?.[0]?.result ?? []).filter((l: any) => String(l.location_name).toLowerCase().includes(want)).slice(0, 20)
      .map((l: any) => ({ code: Number(l.location_code), name: String(l.location_name), type: String(l.location_type) }));
  }
}

/** Reads one SERP for the client's domain: best organic rank, local pack, AI Overview. */
/** A request can succeed while its task is refused (HTTP 200, top-level 20000, task-level error): surface the task's reason. */
function taskOk(j: any, what: string): void {
  const t = j?.tasks?.[0]; const code = Number(t?.status_code);
  if (t && code && code !== 20000) throw new DfsError(`DataForSEO ${what}: ${t.status_message ?? code}`, code, false);
}

export function readSerp(items: SerpItem[], domain: string, itemTypes: string[] = []): { rankGroup: number | null; rankAbsolute: number | null; url: string | null; localPack: boolean; inLocalPack: boolean; aiOverview: boolean; top: Array<{ rank: number; domain: string; url: string }> } {
  const d = domain.toLowerCase().replace(/^www\./, "");
  const mine = (host?: string) => { const h = (host ?? "").toLowerCase().replace(/^www\./, ""); return h === d || h.endsWith("." + d); };
  const organic = items.filter((i) => i.type === "organic").sort((a, b) => (a.rank_group ?? 999) - (b.rank_group ?? 999));
  const hit = organic.find((i) => mine(i.domain));
  const pack = items.find((i) => i.type === "local_pack" || i.type === "map");
  const packItems = items.filter((i) => i.type === "local_pack");
  const inPack = packItems.some((p) => mine(p.domain) || (p.items ?? []).some((x: any) => mine(x.domain)));
  return {
    rankGroup: hit?.rank_group ?? null, rankAbsolute: hit?.rank_absolute ?? null, url: hit?.url ?? null,
    localPack: !!pack, inLocalPack: inPack, aiOverview: itemTypes.includes("ai_overview") || items.some((i) => i.type === "ai_overview"),
    top: organic.slice(0, 10).map((i) => ({ rank: i.rank_group ?? 0, domain: i.domain ?? "", url: i.url ?? "" })),
  };
}
