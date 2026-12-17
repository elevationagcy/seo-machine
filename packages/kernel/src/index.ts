/**
 * @seo/kernel: the v2 core running unchanged on the server.
 *
 * The nine v2 core files (knowledge base, utilities, asset types, Markdown renderer, lint,
 * extraction/audit/CSV/results/diff/link map/checklist, prompts, AI wrapper and mock,
 * pipeline) are assembled exactly as v2's build did and evaluated as one classic script
 * inside a function, with the browser pieces they touch replaced:
 *
 *   browser                      server replacement
 *   ---------------------------  ------------------------------------------------
 *   window.claude "sample"       KernelDeps.sample (OpenRouter or MockLLM)
 *   in-page store                KernelDeps.store (Postgres-backed snapshot)
 *   DOMParser                    linkedom's DOMParser
 *   App.requestRender()          KernelDeps.onChange (job checkpoint)
 *   toast()                      KernelDeps.toast (log)
 *   localStorage run settings    KernelDeps.runSettings
 *
 * Each createKernel() call returns fresh closures, so concurrent jobs never share state.
 * Golden-master tests (test/golden.test.ts) prove the outputs match the artifact's.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOMParser } from "linkedom";

const HERE = dirname(fileURLToPath(import.meta.url));
// Compiled code lives in dist/ next to the assembled source; tests import src/ directly.
const DIST = existsSync(join(HERE, "kernel-source.js")) ? HERE : join(HERE, "..", "dist");
const SOURCE_PATH = join(DIST, "kernel-source.js");

/** The store interface the v2 core calls (a subset of v2's store). */
export interface KernelStore {
  getClient(id: string): any | null;
  getSettings(): any | null;
  getAsset(id: string): any | null;
  listAssets(clientId?: string): any[];
  getPage(id: string): any | null;
  listPages(clientId?: string): any[];
  saveAsset(obj: any, opts?: { debounce?: number }): any;
  saveClient(obj: any, opts?: { debounce?: number }): any;
}

/** The v2 "sample" capability contract: text in, {text, truncated} out; .json for parsed JSON. */
export interface SampleFn {
  (input: string | Array<{ role: "user" | "assistant"; content: string }>, opts?: any): Promise<{ text: string; truncated: boolean }>;
  json?: (input: any, opts?: any) => Promise<unknown>;
}

export interface KernelDeps {
  store?: KernelStore;
  sample?: SampleFn | null;
  /** Called whenever the pipeline's visible state changes (v2: App.requestRender). */
  onChange?: () => void;
  toast?: (msg: string, kind?: string) => void;
  /** v2 kept these in the browser's localStorage under "seoam:runSettings". */
  runSettings?: { target: number; maxRounds: number };
  /** Flags the v2 mock reads from window (e.g. __MOCK_TRUNCATE__); tests only. */
  windowFlags?: Record<string, unknown>;
}

export interface Kernel {
  Runner: any; Lint: any; MD: any; Extract: any; PageAudit: any; CSV: any; KwData: any;
  Results: any; Diff: any; Changes: any; LinkMap: any; Checklist: any; Types: any; House: any;
  Url: any; Prompts: any; AI: any; KB: Record<string, string>; KBX: any; makeMockSample: () => SampleFn;
  caps: any;
  /** The shimmed browser window (holds the v2 mock's test flags, which the mock changes). */
  window: Record<string, unknown>;
  util: {
    esc(s: unknown): string; slugify(s: unknown, maxWords?: number): string; uid(prefix?: string): string;
    nowIso(): string; clone<T>(o: T): T; asArray(v: unknown): any[]; round1(n: number): number;
    fmtScore(n: unknown): string; wordCount(s: unknown): number; todayStr(): string;
  };
}

let factory: ((deps: any) => Kernel) | null = null;

function getFactory(): (deps: any) => Kernel {
  if (factory) return factory;
  const source = readFileSync(SOURCE_PATH, "utf8");
  // Classic-script (sloppy mode) semantics, like the browser <script> v2 ran in.
  // The prelude declares the browser globals the core reads; the epilogue swaps in the
  // server's toast and returns the core's namespaces.
  const prelude = [
    "var window = __deps.window, document = __deps.document, localStorage = __deps.localStorage;",
    "var requestAnimationFrame = __deps.requestAnimationFrame, DOMParser = __deps.DOMParser;",
    "var store = __deps.store, App = __deps.App, location = { hash: '' }, navigator = {};",
  ].join("\n");
  const epilogue = [
    ";toast = __deps.toast;",
    "return { Runner, Lint, MD, Extract, PageAudit, CSV, KwData, Results, Diff, Changes, LinkMap, Checklist,",
    "  Types, House, Url, Prompts, AI, KB, KBX, makeMockSample, caps,",
    "  util: { esc, slugify, uid, nowIso, clone, asArray, round1, fmtScore, wordCount, todayStr } };",
  ].join("\n");
  // eslint-disable-next-line no-new-func
  factory = new Function("__deps", prelude + "\n" + source + "\n" + epilogue) as (deps: any) => Kernel;
  return factory;
}

const nullStore: KernelStore = {
  getClient: () => null, getSettings: () => null, getAsset: () => null, listAssets: () => [],
  getPage: () => null, listPages: () => [], saveAsset: (o) => o, saveClient: (o) => o,
};

/** Create an isolated instance of the v2 core. */
export function createKernel(deps: KernelDeps = {}): Kernel {
  const runSettings = deps.runSettings ?? { target: 9.0, maxRounds: 3 };
  const ls = new Map<string, string>([["seoam:runSettings", JSON.stringify(runSettings)]]);
  const localStorage = {
    getItem: (k: string) => (ls.has(k) ? ls.get(k)! : null),
    setItem: (k: string, v: string) => void ls.set(k, String(v)),
    removeItem: (k: string) => void ls.delete(k),
    key: (i: number) => Array.from(ls.keys())[i] ?? null,
    get length() { return ls.size; },
  };
  const onChange = deps.onChange ?? (() => {});
  const win: Record<string, unknown> = Object.assign({}, deps.windowFlags ?? {});
  const k = getFactory()({
    window: win,
    // The pipeline only touches the DOM inside a requestAnimationFrame callback that updates
    // the live-output panel; on the server there is no panel, so the callback never runs.
    document: { getElementById: () => null, querySelector: () => null },
    localStorage,
    requestAnimationFrame: () => 0,
    DOMParser,
    store: deps.store ?? nullStore,
    App: { requestRender: onChange, updateAiStatus: () => {} },
    toast: deps.toast ?? (() => {}),
  });
  if (deps.sample) k.AI.setSample(deps.sample);
  k.window = win;
  return k;
}

/** Hash of the knowledge files the kernel embeds (stored on every asset). */
export function kernelManifest(): { output: string; kbVersion: string; inputs: Record<string, string>; kb: Record<string, string> } {
  return JSON.parse(readFileSync(join(DIST, "kernel-manifest.json"), "utf8"));
}

/**
 * The pipeline's own review validator and normaliser (70-pipeline.js, validateReview and
 * normReview). They live inside the Runner's closure, so they're taken from the verbatim
 * source text and evaluated with the kernel's own helpers: the calibration tool reviews
 * exactly the way the pipeline does, without a copy that could drift.
 */
export function reviewHelpers(k: Kernel): { validateReview(criteria: string[]): (v: any) => string; normReview(v: any, criteria: string[]): any } {
  const src = readFileSync(SOURCE_PATH, "utf8");
  const a = src.indexOf("  function validateReview(criteria) {");
  const b = src.indexOf("  /* ---- scoring: the page's computed overall is the score of record ---- */", a);
  if (a < 0 || b < 0) throw new Error("validateReview/normReview not found in the kernel source");
  // eslint-disable-next-line no-new-func
  return new Function("asArray", "round1", src.slice(a, b) + "\nreturn { validateReview, normReview };")(k.util.asArray, k.util.round1);
}
