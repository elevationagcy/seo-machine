/**
 * Golden-master parity: the v2 artifact (legacy/artifact/index.html, running in real Chromium)
 * is the oracle; @seo/kernel (Node + linkedom) must produce byte-identical output for the same
 * inputs. Inputs are the real legacy data (legacy/data) plus the v2 test fixtures.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { createKernel } from "../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const ORACLE = pathToFileURL(join(REPO, "legacy", "artifact", "index.html")).href;
const CASES_SRC = readFileSync(join(HERE, "cases.js"), "utf8");
// cases.js is a plain script shared with the browser; evaluate it the same way in Node.
// eslint-disable-next-line no-new-func
const goldenCases = new Function(CASES_SRC + "\nreturn goldenCases;")();
const fx = JSON.parse(readFileSync(join(HERE, "fixtures", "legacy-fixtures.json"), "utf8"));
const docs = (c: string) => JSON.parse(readFileSync(join(REPO, "legacy", "data", c + ".json"), "utf8")).documents.map((d: any) => Object.assign({}, d.data, { id: d.id }));
const D = { client: docs("clients")[0], assets: docs("assets"), pages: docs("pages"), fx };
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

let browser: Browser;
let page: Page;

beforeAll(async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= "/opt/pw-browsers";
  browser = await chromium.launch();
  page = await (await browser.newContext()).newPage();
  await page.goto(ORACLE);
  await page.waitForFunction(() => (window as any).__seoam && (window as any).__seoam.Lint);
  await page.addScriptTag({ content: CASES_SRC });
}, 60_000);
afterAll(async () => { await browser?.close(); });

describe("kernel inputs are the v2 files, unchanged", () => {
  const files = ["00-kb.js", "10-util.js", "15-types.js", "30-md.js", "40-lint.js", "45-data.js", "50-prompts.js", "60-sampler.js", "70-pipeline.js"];
  for (const f of files) {
    it(f + " is byte-identical to legacy/artifact/src", () => {
      expect(sha(readFileSync(join(HERE, "..", "legacy", f)))).toBe(sha(readFileSync(join(REPO, "legacy", "artifact", "src", f))));
    });
  }
  it("the knowledge files equal the text embedded in the live artifact", async () => {
    const oracleKB = await page.evaluate(() => (window as any).__seoam.KB);
    const k = createKernel();
    for (const key of ["playbook", "templates", "keywords", "aeo", "audit"]) expect(k.KB[key], key).toBe(oracleKB[key]);
  });
});

describe("pure functions: kernel vs artifact", () => {
  let oracle: Record<string, unknown>;
  let mine: Record<string, unknown>;
  beforeAll(async () => {
    oracle = await page.evaluate((d) => (window as any).goldenCases((window as any).__seoam, d), D);
    mine = JSON.parse(JSON.stringify(goldenCases(createKernel(), D)));
  }, 120_000);

  it("runs the same set of cases", () => {
    expect(Object.keys(mine).sort()).toEqual(Object.keys(oracle).sort());
    expect(Object.keys(mine).length).toBeGreaterThan(150);
  });
  it("no case threw in the oracle (a typo in a case would otherwise 'match' on both sides)", () => {
    const threw = Object.entries(oracle).filter(([, v]) => v && typeof v === "object" && "__threw" in (v as any)).map(([k, v]) => k + ": " + (v as any).__threw);
    expect(threw).toEqual([]);
  });
  it("the cases compare real output, not empty values", () => {
    const o: any = oracle;
    expect(String(o["prompt.writer.landing"]).length).toBeGreaterThan(20_000);
    expect(String(o["prompt.reviewer.landing"]).length).toBeGreaterThan(10_000);
    expect(o["extract.realistic"].wordCount).toBeGreaterThan(50);
    expect(o["extract.realistic"].schemaTypes.length).toBeGreaterThan(0);
    // Hostile markup survives only as inert text; no javascript: link is kept as a link.
    expect(o["extract.hostile"].internalLinks.every((l: any) => !/^\s*javascript:/i.test(l.href))).toBe(true);
    expect(o["extract.hostile"].text).toContain("<img src=x onerror=alert(1)>");
    expect(JSON.stringify(o["md.xss"])).toContain("&lt;img");
    expect(o["csv.KP_TSV"].records.length).toBe(3);
    expect(Object.keys(o).filter((k) => k.startsWith("audit.")).every((k) => Array.isArray(o[k]))).toBe(true);
    expect(Object.keys(o).filter((k) => k.startsWith("score.")).length).toBe(D.assets.length);
  });
  it("every case is byte-identical", () => {
    const diffs = Object.keys(oracle).filter((k) => JSON.stringify(oracle[k]) !== JSON.stringify(mine[k]));
    expect(diffs).toEqual([]);
  });
  it("scoring recomputed from each real asset's stored review reproduces the production score and status", () => {
    for (const a of D.assets) {
      const r = mine["score." + a.id] as any;
      expect(r.scored.overall, a.keyword).toBe(a.history[a.bestRound].overall);
      expect(r.status, a.keyword).toBe(a.status);
    }
  });
});

// ---------- full pipeline with the v2 mock, in both runtimes ----------
type Spec = { label: string; spec: any; dependsOn?: string };
const KW = (i: number) => D.client.keywords[i];
const SPECS: Spec[] = [
  { label: "new-landing", spec: { mode: "new", keywordId: KW(0).id, keyword: KW(0).keyword, assetType: "landing" } },
  { label: "round", spec: { mode: "round", assetType: "landing" }, dependsOn: "new-landing" },
  { label: "instruct", spec: { mode: "instruct", assetType: "landing", instructions: "Shorten the meta description.", limitFields: ["titleTag", "metaDescription"] }, dependsOn: "new-landing" },
  { label: "new-faq", spec: { mode: "new", keywordId: KW(1).id, keyword: KW(1).keyword, assetType: "faq" } },
  { label: "new-local", spec: { mode: "new", keywordId: KW(2).id, keyword: KW(2).keyword, assetType: "local" } },
  { label: "new-article", spec: { mode: "new", keywordId: KW(3).id, keyword: KW(3).keyword, assetType: "article" } },
  { label: "improve-infer", spec: { mode: "improve", keyword: "", assetType: "landing", pageId: D.pages[0].id, pageUrl: D.pages[0].url } },
];

const PIPELINE_SRC = `
async function goldenPipeline(S, mk, D, SPECS) {
  S.store.saveClient(D.client);
  for (const p of D.pages) S.store.savePage(p);
  S.AI.setSample(mk());
  const byLabel = {}, out = {};
  for (const s of SPECS) {
    const spec = Object.assign({ clientId: D.client.id, clientName: D.client.name }, s.spec);
    if (s.dependsOn) { const a = S.store.getAsset(byLabel[s.dependsOn]); spec.assetId = a.id; spec.keyword = a.keyword; spec.keywordId = a.keywordId; }
    const job = S.Runner.enqueue(spec);
    await S.Runner.start();
    if (job.status !== "done") { out[s.label] = { error: job.error || S.Runner.pauseMessage, status: job.status }; continue; }
    byLabel[s.label] = job.assetId;
    out[s.label] = JSON.parse(JSON.stringify(S.store.getAsset(job.assetId)));
  }
  out.__keywords = JSON.parse(JSON.stringify(S.store.getClient(D.client.id).keywords));
  out.__ids = byLabel;
  return out;
}`;

/** In-memory store with the v2 store's ordering and timestamp rules. */
function memoryStore() {
  const clone = (o: any) => JSON.parse(JSON.stringify(o));
  const now = () => new Date().toISOString();
  const cols: Record<string, Map<string, any>> = { clients: new Map(), assets: new Map(), pages: new Map(), settings: new Map() };
  return {
    getClient: (id: string) => cols.clients.get(id) || null,
    getSettings: () => cols.settings.get("house") || null,
    getAsset: (id: string) => cols.assets.get(id) || null,
    listAssets: (clientId?: string) => Array.from(cols.assets.values()).filter((a) => !clientId || a.clientId === clientId).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    getPage: (id: string) => cols.pages.get(id) || null,
    listPages: (clientId?: string) => Array.from(cols.pages.values()).filter((p) => !clientId || p.clientId === clientId).sort((a, b) => String(a.url || "").localeCompare(String(b.url || ""))),
    saveAsset(o: any) { const d = clone(Object.assign({}, o, { updatedAt: now() })); cols.assets.set(o.id, d); return d; },
    saveClient(o: any) { const d = clone(Object.assign({}, o, { updatedAt: now() })); if (!d.createdAt) d.createdAt = d.updatedAt; cols.clients.set(o.id, d); return d; },
    savePage(o: any) { const d = clone(Object.assign({}, o, { updatedAt: now() })); cols.pages.set(o.id, d); return d; },
  };
}

/** Remove values that are time- or random-based so two runs can be compared. */
function normalise(out: any): any {
  const ids: Record<string, string> = {};
  Object.entries(out.__ids || {}).forEach(([label, id]) => { ids[id as string] = "<asset:" + label + ">"; });
  const walk = (v: any, key = ""): any => {
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === "object") { const o: any = {}; for (const k of Object.keys(v)) o[k] = walk(v[k], k); return o; }
    if (typeof v === "string") {
      if (ids[v]) return ids[v];
      if (["at", "createdAt", "updatedAt", "addedAt", "publishedAt"].includes(key) && /^\d{4}-\d\d-\d\dT/.test(v)) return "<time>";
    }
    return v;
  };
  const { __ids, ...rest } = out;
  return walk(rest);
}

describe("full pipeline with the v2 mock: kernel vs artifact", () => {
  let oracle: any; let mine: any;
  beforeAll(async () => {
    await page.addScriptTag({ content: PIPELINE_SRC });
    oracle = normalise(await page.evaluate(({ D, SPECS }) => (window as any).goldenPipeline((window as any).__seoam, (window as any).makeMockSample, D, SPECS), { D, SPECS }));
    const store = memoryStore();
    const k = createKernel({ store });
    // eslint-disable-next-line no-new-func
    const goldenPipeline = new Function("return " + PIPELINE_SRC.trim().replace(/^async function goldenPipeline/, "async function"))();
    mine = normalise(await goldenPipeline({ store, AI: k.AI, Runner: k.Runner }, k.makeMockSample, D, SPECS));
  }, 300_000);

  for (const s of SPECS) {
    it(s.label + " produces the same asset", () => {
      expect(oracle[s.label].error, "oracle job failed").toBeUndefined();
      expect(mine[s.label]).toEqual(oracle[s.label]);
    });
  }
  it("keyword statuses end up the same", () => { expect(mine.__keywords).toEqual(oracle.__keywords); });
});
