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
 *
 * Scoring v3 (docs/SCORING-V3.md, D-043) is a second variant: createKernel({ scoring: "v3" })
 * evaluates the same verbatim source with src/scoring-v3.js added by asserted patches
 * (src/scoring-v3-patches.ts). The default ("v2") variant evaluates the source unchanged.
 *
 * A job context (docs/PHASE-3-SPEC.md Part K) adds a live-SERP summary, competitor texts or YMYL
 * mode, each by its own asserted patches (src/job-context.ts). Without one nothing is patched.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOMParser } from "linkedom";
import { applyJobContextPatches, JOB_FEATURE_FILES, normaliseJobContext, variantKey, type JobFeature } from "./job-context.js";
import { applyV3Patches } from "./scoring-v3-patches.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// Compiled code lives in dist/ next to the assembled source; tests import src/ directly.
const DIST = existsSync(join(HERE, "kernel-source.js")) ? HERE : join(HERE, "..", "dist");
const SOURCE_PATH = join(DIST, "kernel-source.js");
// The v3 added source sits next to this module: src/scoring-v3.js (tests), dist/scoring-v3.js (copied by build-source.mjs).
const V3_SOURCE_PATH = join(HERE, "scoring-v3.js");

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
  /**
   * Which review scoring the pipeline uses (docs/SCORING-V3.md, D-043). "v2" (default) is the
   * verbatim v2 behaviour the golden-master tests cover. "v3" is checklist scoring with a claims ledger.
   */
  scoring?: ScoringVersion;
  /**
   * Phase 3 (docs/PHASE-3-SPEC.md): live-SERP summary for the brief, competitor texts for the distinctness check, YMYL mode.
   * Empty fields count as absent; with none present the kernel is exactly the default one. ymyl needs scoring "v2" (createKernel throws otherwise).
   */
  jobContext?: JobContext;
}
export interface JobContext {
  /** Summary of the live top 10 for the job's keyword. Untrusted data: cleaned, capped at 6,000 characters and shown to the models as data, never as instructions. */
  serp?: { summary: string };
  /** Main text of the top competitor pages (the first 3 with text, 40,000 characters each), for the distinctness check only. The text is never in a prompt; the URL is named in a finding. */
  competitors?: Array<{ url: string; text: string }>;
  /** The domain is "your money or your life" (8.1): stricter review, cited sources, named expert author. */
  ymyl?: boolean;
  /** The owner's approved outside sources for a YMYL client (config/owner.yaml approved_source_list). Used only with ymyl; when given, it replaces any list on the client record, which an editor could change. */
  approvedSources?: string[];
}
/** On a scored version and its history entry when the job has competitor texts: 5-word shingle similarity (0 to 1, two decimals), in the order given. */
export interface CompetitorSimilarity { url: string; score: number }
export type ScoringVersion = "v2" | "v3";
export const SCORING_VERSIONS: ScoringVersion[] = ["v2", "v3"];

/* ---- scoring v3 shapes (docs/SCORING-V3.md sections 3-5) ---- */
export type V3Grade = "pass" | "partial" | "fail" | "na";
export interface V3CheckDef { id: string; criterion: "grammar" | "accuracy" | "human" | "seo" | "aeo"; weight: number; graded: boolean; text: string }
/** A normalised check. `note` explains a recovery (missing id, bad grade, duplicate); `missing` marks an id the reviewer left out (counted as fail). */
export interface V3Check { id: string; grade: V3Grade; quote: string; fix: string; note?: string; missing?: true }
export interface V3Claim { quote: string; class: "fabricated" | "unsupported" | "stretch"; why: string; fix: string; note?: string }
/** A claim after quote verification against the draft. Unverified claims are kept and shown, but not scored; a repeated quote counts once (duplicate). */
export interface V3VerifiedClaim extends V3Claim { verified: boolean; duplicate?: true }
export interface V3Issue { criterion: string; severity: "high" | "medium" | "low"; quote: string; fix: string; ref?: string }
/** normReview(v, criteria) on a v3 kernel. */
export interface V3Review {
  scoring: "v3";
  /** Per criterion from the review alone: checkScore − otherIssues penalty (extras: extraScores). Before the claims ledger and caps. */
  scores: Record<string, number>;
  modelOverall: null;
  checks: V3Check[]; claims: V3Claim[]; otherIssues: V3Issue[]; extraScores: Record<string, number>;
  previous: Array<{ ref: string; status: "fixed" | "not_fixed" | "partly_fixed" | "unknown" }>;
  /** v2-shaped views: failed/partial checks, claims and otherIssues as issues; claims as "[class] \"quote\" (why)" strings. */
  issues: V3Issue[]; inventedClaims: string[];
  missingFacts: string[]; clientFactsUsed: string[]; inferredKeyword: string; verdict: string;
  /** Recoveries made while normalising (ignored ids, missing checks, unscored extras). */
  notes: string[];
}
/** Runner._scoreVersion on a v3 kernel: v2's result plus the ledger. */
export interface V3Scored {
  scoring: "v3";
  scores: Record<string, number>; rawScores: Record<string, number>; overall: number; caps: string[];
  lint: any[]; placeholders: any[]; words: number; similarity: any;
  competitorSimilarity?: CompetitorSimilarity[];
  claims: V3VerifiedClaim[]; openClaims: number;
  ledger: { fabricated: number; unsupported: number; stretch: number; unverified: number; accuracyBefore: number; accuracyAfter: number };
}
export interface ScoringV3Api {
  /** The 29 checks in spec order. */
  CHECKS: readonly V3CheckDef[];
  CRITERIA: readonly string[];
  WRITER_RULE: string;
  validateReview(criteria: string[]): (v: any) => string;
  normReview(v: any, criteria: string[]): V3Review;
  scoreVersion(v: { asset: any; review: V3Review }, env: any): V3Scored;
  /** 10 × Σ(weight × grade) / Σ(weight), unrounded. */
  scoreChecks(checks: Array<{ id: string; grade: string }>, criterion: string): number;
  otherPenalty(otherIssues: Array<{ criterion: string; severity: string }>, criterion: string): number;
  criterionScore(checks: Array<{ id: string; grade: string }>, otherIssues: Array<{ criterion: string; severity: string }>, criterion: string): number;
  accuracyFromLedger(base: number, fabricated: number, unsupported: number, stretch?: number): number;
  verifyClaims(claims: V3Claim[], asset: any): V3VerifiedClaim[];
  quoteInDraft(quote: string, asset: any): boolean;
  [k: string]: any;
}

export interface Kernel {
  Runner: any; Lint: any; MD: any; Extract: any; PageAudit: any; CSV: any; KwData: any;
  Results: any; Diff: any; Changes: any; LinkMap: any; Checklist: any; Types: any; House: any;
  Url: any; Prompts: any; AI: any; KB: Record<string, string>; KBX: any; makeMockSample: () => SampleFn;
  caps: any;
  /** The shimmed browser window (holds the v2 mock's test flags, which the mock changes). */
  window: Record<string, unknown>;
  /** The scoring this kernel instance was created with. */
  scoring: ScoringVersion;
  /** Scoring v3 definitions and pure functions; present only on a kernel created with scoring "v3". */
  ScoringV3?: ScoringV3Api;
  util: {
    esc(s: unknown): string; slugify(s: unknown, maxWords?: number): string; uid(prefix?: string): string;
    nowIso(): string; clone<T>(o: T): T; asArray(v: unknown): any[]; round1(n: number): number;
    fmtScore(n: unknown): string; wordCount(s: unknown): number; todayStr(): string;
  };
}

/**
 * The source text a kernel variant evaluates: "v2" is dist/kernel-source.js exactly as it is; "v3" is
 * the same text with src/scoring-v3.js added by asserted patches; each job-context feature adds its own
 * patches on top. It never contains a job's data.
 * @internal exported for the tests
 */
export function kernelSource(scoring: ScoringVersion = "v2", features: readonly JobFeature[] = []): string {
  const v2Source = readFileSync(SOURCE_PATH, "utf8");
  const source = scoring === "v3" ? applyV3Patches(v2Source, readFileSync(V3_SOURCE_PATH, "utf8")) : v2Source;
  if (!features.length) return source;
  const added = Object.fromEntries(features.map((f) => [f, readFileSync(join(HERE, JOB_FEATURE_FILES[f]), "utf8")]));
  return applyJobContextPatches(source, features, added);
}

// One cached factory per (scoring, job-context features): see variantKey. The per-job data is passed in deps.
const factories = new Map<string, (deps: any) => Kernel>();

function getFactory(scoring: ScoringVersion, features: readonly JobFeature[]): (deps: any) => Kernel {
  const key = variantKey(scoring, features);
  const cached = factories.get(key);
  if (cached) return cached;
  const source = kernelSource(scoring, features);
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
    "  Types, House, Url, Prompts, AI, KB, KBX, makeMockSample, caps," + (scoring === "v3" ? " ScoringV3," : ""),
    "  util: { esc, slugify, uid, nowIso, clone, asArray, round1, fmtScore, wordCount, todayStr } };",
  ].join("\n");
  // eslint-disable-next-line no-new-func
  const factory = new Function("__deps", prelude + "\n" + source + "\n" + epilogue) as (deps: any) => Kernel;
  factories.set(key, factory);
  return factory;
}

const nullStore: KernelStore = {
  getClient: () => null, getSettings: () => null, getAsset: () => null, listAssets: () => [],
  getPage: () => null, listPages: () => [], saveAsset: (o) => o, saveClient: (o) => o,
};

/** Create an isolated instance of the v2 core (with scoring "v3": the v2 core plus scoring v3, docs/SCORING-V3.md). */
export function createKernel(deps: KernelDeps = {}): Kernel {
  const scoring: ScoringVersion = deps.scoring ?? "v2";
  if (!SCORING_VERSIONS.includes(scoring)) throw new Error(`createKernel: unknown scoring ${JSON.stringify(scoring)} (expected one of ${SCORING_VERSIONS.join(", ")})`);
  const job = normaliseJobContext(deps.jobContext);
  if (job.data.ymyl && scoring !== "v2") throw new Error(`createKernel: YMYL mode (jobContext.ymyl) works with scoring "v2" only, not ${JSON.stringify(scoring)}. Create the kernel for a YMYL job with scoring "v2".`);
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
  const k = getFactory(scoring, job.features)({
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
    jobContext: job.data, // read only by the job-context added sources
  });
  if (deps.sample) k.AI.setSample(deps.sample);
  k.window = win;
  k.scoring = scoring; // docs/SCORING-V3.md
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
 * On a v3 kernel they are the v3 validator and normaliser (docs/SCORING-V3.md section 5).
 */
export function reviewHelpers(k: Kernel): { validateReview(criteria: string[]): (v: any) => string; normReview(v: any, criteria: string[]): any } {
  // A v3 kernel validates and normalises v3 reviews; its Runner._scoreVersion then verifies the claims
  // against the asset and applies the ledger and the v2 caps, so the calibration tool's sequence
  // (reviewer -> AI.json(validateReview) -> normReview -> _scoreVersion) matches the pipeline.
  if (k.scoring === "v3") {
    const S = k.ScoringV3;
    if (!S) throw new Error("reviewHelpers: this kernel says scoring v3 but has no ScoringV3");
    return { validateReview: S.validateReview, normReview: S.normReview };
  }
  const src = readFileSync(SOURCE_PATH, "utf8");
  const a = src.indexOf("  function validateReview(criteria) {");
  const b = src.indexOf("  /* ---- scoring: the page's computed overall is the score of record ---- */", a);
  if (a < 0 || b < 0) throw new Error("validateReview/normReview not found in the kernel source");
  // eslint-disable-next-line no-new-func
  return new Function("asArray", "round1", src.slice(a, b) + "\nreturn { validateReview, normReview };")(k.util.asArray, k.util.round1);
}
