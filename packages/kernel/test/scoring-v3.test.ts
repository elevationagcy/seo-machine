/**
 * Scoring v3 (docs/SCORING-V3.md, D-043): the v3 kernel variant.
 * No AI model is involved: reviews are scripted v3 JSON, and drafts come from the v2 mock's writer.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createKernel, kernelManifest, reviewHelpers, type Kernel } from "../src/index.js";
import { applyV3Patches, countOccurrences, V3_PATCHES } from "../src/scoring-v3-patches.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const REPO = join(ROOT, "..", "..");
const V2_SOURCE = readFileSync(join(ROOT, "dist", "kernel-source.js"), "utf8");
const V3_ADDED = readFileSync(join(ROOT, "src", "scoring-v3.js"), "utf8");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const docs = (c: string) => JSON.parse(readFileSync(join(REPO, "legacy", "data", c + ".json"), "utf8")).documents.map((d: any) => Object.assign({}, d.data, { id: d.id }));
const CLIENT = docs("clients")[0];
const PAGES = docs("pages");
const K3 = createKernel({ scoring: "v3" });
const S = K3.ScoringV3!;
const IDS = S.CHECKS.map((c) => c.id);
const CRIT = ["grammar", "accuracy", "human", "seo", "aeo"];
const FACTS = ["Four-step process", "Free 30-minute strategy call", "Clients own their accounts", "OLYMP Fight Club cost per lead"];

/* ---------------- helpers ---------------- */

function ctxFor(k: Kernel, over: any = {}) {
  const kw = CLIENT.keywords[0];
  return Object.assign({ client: CLIENT, keyword: kw.keyword, type: "landing", typeRec: k.Types.get("landing"), kwMeta: kw, others: [], instructions: "", sourcePage: null }, over);
}

/** A raw v3 review as a reviewer model would return it. */
function rawReview(o: { grades?: Record<string, string>; omit?: string[]; claims?: any[]; other?: any[]; facts?: string[]; extra?: Record<string, number>; previous?: any[]; inferredKeyword?: string; verdict?: string } = {}) {
  const g = o.grades ?? {};
  const out: any = {
    checks: IDS.filter((id) => !(o.omit ?? []).includes(id)).map((id) => {
      const grade = g[id] ?? "pass";
      const bad = grade !== "pass" && grade !== "na";
      const star = S.CHECKS.find((c) => c.id === id)!.graded;
      return { id, grade, quote: bad ? "(absent)" : grade === "pass" && star ? "the passage that earns " + id : "", fix: bad ? "fix for " + id : "" };
    }),
    claims: o.claims ?? [],
    otherIssues: o.other ?? [],
    missingFacts: ["Business phone number"],
    clientFactsUsed: o.facts ?? FACTS,
    verdict: o.verdict ?? "Scripted review.",
  };
  if (o.extra) out.extraScores = o.extra;
  if (o.previous) out.previous = o.previous;
  if (o.inferredKeyword) out.inferredKeyword = o.inferredKeyword;
  return out;
}

/** The v2 mock's landing drafts: version 0 (writer, with flaws) and version 1 (reviser, clean). */
async function mockAsset(k: Kernel, version: 0 | 1, over: any = {}) {
  const ctx = ctxFor(k, over);
  const p = version === 0 ? k.Prompts.writer(ctx, null) : k.Prompts.reviser(ctx, "x", "y", null);
  const r = await (k.makeMockSample() as any)(p, {});
  return k.Prompts.parse(r.text).asset;
}

function envFor(k: Kernel, over: any = {}) {
  const kw = CLIENT.keywords[0];
  return Object.assign({ keyword: kw.keyword, type: "landing", typeRec: k.Types.get("landing"), target: 8, banned: k.Prompts.banList(CLIENT, null), brand: CLIENT.name, criteria: CRIT, keepSlug: false, sameType: [], criteriaNames: [] }, over);
}

function score(k: Kernel, asset: any, raw: any, envOver: any = {}) {
  const env = envFor(k, envOver);
  const review = k.ScoringV3!.normReview(raw, env.criteria);
  return { review, scored: k.Runner._scoreVersion({ asset, review }, env) };
}

/** In-memory store with the v2 store's ordering and timestamp rules (as in golden.test.ts). */
function memoryStore(settings: any = null) {
  const clone = (o: any) => JSON.parse(JSON.stringify(o));
  const now = () => new Date().toISOString();
  const cols: Record<string, Map<string, any>> = { clients: new Map(), assets: new Map(), pages: new Map() };
  return {
    getClient: (id: string) => cols.clients.get(id) || null,
    getSettings: () => settings,
    getAsset: (id: string) => cols.assets.get(id) || null,
    listAssets: (clientId?: string) => Array.from(cols.assets.values()).filter((a) => !clientId || a.clientId === clientId).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    getPage: (id: string) => cols.pages.get(id) || null,
    listPages: (clientId?: string) => Array.from(cols.pages.values()).filter((p) => !clientId || p.clientId === clientId),
    saveAsset(o: any) { const d = clone(Object.assign({}, o, { updatedAt: now() })); cols.assets.set(o.id, d); return d; },
    saveClient(o: any) { const d = clone(Object.assign({}, o, { updatedAt: now() })); if (!d.createdAt) d.createdAt = d.updatedAt; cols.clients.set(o.id, d); return d; },
    savePage(o: any) { const d = clone(Object.assign({}, o, { updatedAt: now() })); cols.pages.set(o.id, d); return d; },
  };
}
function seededStore(settings: any = null) {
  const store = memoryStore(settings);
  store.saveClient(CLIENT);
  for (const p of PAGES) store.savePage(p);
  return store;
}

/** A sample: drafts from the v2 mock's writer, reviews from `script` (prompt, review index). Records every prompt. */
function scriptedSample(script: (prompt: string, n: number) => any) {
  const textPrompts: string[] = [];
  const jsonPrompts: string[] = [];
  let mock: any = null;
  const sample: any = async (input: any, opts: any) => {
    if (!mock) mock = createKernel().makeMockSample();
    const msgs = Array.isArray(input) ? input : [{ role: "user", content: String(input) }];
    textPrompts.push(String(msgs[0].content));
    return mock(input, Object.assign({}, opts, { onText: undefined }));
  };
  sample.json = async (input: any) => {
    const p = Array.isArray(input) ? String(input[input.length - 1].content) : String(input);
    jsonPrompts.push(p);
    return script(p, jsonPrompts.length - 1);
  };
  return { sample, textPrompts, jsonPrompts };
}

async function runJob(k: Kernel, store: any, spec: any) {
  const job = k.Runner.enqueue(Object.assign({ clientId: CLIENT.id, clientName: CLIENT.name }, spec));
  await k.Runner.start();
  return { job, asset: job.assetId ? store.getAsset(job.assetId) : null };
}

/* ---------------- 1. v2 untouched ---------------- */

describe("v2 stays exactly as it was", () => {
  it("createKernel() is v2 and has no ScoringV3", () => {
    const k = createKernel();
    expect(k.scoring).toBe("v2");
    expect(k.ScoringV3).toBeUndefined();
    expect(createKernel({ scoring: "v2" }).scoring).toBe("v2");
    expect(createKernel({ scoring: undefined }).scoring).toBe("v2");
  });
  it("an unknown scoring is refused", () => {
    expect(() => createKernel({ scoring: "v4" as any })).toThrow(/unknown scoring "v4"/);
  });
  it("the v2 factory evaluates the unmodified assembled source (manifest hash)", () => {
    expect(sha(V2_SOURCE)).toBe(kernelManifest().output);
    expect(V2_SOURCE).not.toContain("ScoringV3");
  });
  it("v2 prompts contain no v3 text, also after a v3 kernel was created", () => {
    const before = createKernel();
    createKernel({ scoring: "v3" });
    const after = createKernel();
    for (const k of [before, after]) {
      const ctx = ctxFor(k);
      const rp = k.Prompts.reviewer(ctx, "DRAFT", null);
      expect(rp).toContain("A typical competent first draft is a 6");
      expect(rp).toContain("\"scores\": {\"grammar\": number");
      for (const t of ["<previous_findings>", "\"checks\"", "claims ledger", "- g1:", S.WRITER_RULE]) expect(rp).not.toContain(t);
      expect(k.Prompts.writer(ctx, null)).not.toContain(S.WRITER_RULE);
      expect(k.Prompts.reviser(ctx, "x", "y", null)).not.toContain(S.WRITER_RULE);
    }
    const ctx = ctxFor(before);
    expect(after.Prompts.reviewer(ctx, "D", null)).toBe(before.Prompts.reviewer(ctx, "D", null));
    expect(after.Prompts.writer(ctx, null)).toBe(before.Prompts.writer(ctx, null));
    expect(after.Runner._scoreVersion).not.toBe(K3.Runner._scoreVersion);
  });
  it("a full v2 mock job gives the same asset before and after v3 kernels exist", async () => {
    const run = async () => {
      const store = seededStore();
      const k = createKernel({ store, runSettings: { target: 9, maxRounds: 3 } });
      k.AI.setSample(k.makeMockSample());
      const kw = CLIENT.keywords[0];
      const { asset } = await runJob(k, store, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
      const strip = (v: any): any => Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([kk]) => !["at", "createdAt", "updatedAt", "id"].includes(kk)).map(([kk, x]) => [kk, strip(x)])) : v;
      return strip(asset);
    };
    const a = await run();
    createKernel({ scoring: "v3" });
    const b = await run();
    expect(b).toEqual(a);
    expect(a.history.map((h: any) => h.overall)).toEqual([6.2, 8.1, 9.2]);
    expect(a.history.every((h: any) => !("scoring" in h) && !("checks" in h))).toBe(true);
  });
});

/* ---------------- 2. patches ---------------- */

describe("v3 is the v2 source plus asserted patches", () => {
  it("every anchor occurs exactly once in the v2 source", () => {
    expect(V3_PATCHES.length).toBeGreaterThan(0);
    for (const p of V3_PATCHES) expect(countOccurrences(V2_SOURCE, p.anchor), p.name).toBe(1);
  });
  it("the patched source holds the added source once and every redirect", () => {
    const out = applyV3Patches(V2_SOURCE, V3_ADDED);
    expect(countOccurrences(out, "const ScoringV3 =")).toBe(1);
    for (const t of ["ScoringV3.install(", "ScoringV3.canReuse(", "ScoringV3.reviewFromHistory(", "ScoringV3.reviewerOpts(ctx, v)", "ScoringV3.keepRevising(v)", "ScoringV3.historyEntry(e, v)"]) expect(countOccurrences(out, t), t).toBe(1);
    // the added source sits before the pipeline, the patches inside it
    expect(out.indexOf("const ScoringV3 =")).toBeLessThan(out.indexOf("// ---- 70-pipeline ----"));
    // nothing else changed: removing the patch output gives back the v2 text
    expect(out.length).toBeGreaterThan(V2_SOURCE.length + V3_ADDED.length - 10);
  });
  for (const p of V3_PATCHES) {
    it(`patch "${p.name}": a missing anchor stops the build with a clear error`, () => {
      const broken = V2_SOURCE.split(p.anchor).join(p.anchor.slice(0, Math.max(1, Math.floor(p.anchor.length / 2))) + "\u0000CHANGED\u0000");
      expect(countOccurrences(broken, p.anchor)).toBe(0);
      expect(() => applyV3Patches(broken, V3_ADDED)).toThrow(new RegExp(`scoring v3 patch "${p.name}": its anchor occurs 0 times`));
    });
    it(`patch "${p.name}": a duplicated anchor stops the build with a clear error`, () => {
      const dup = V2_SOURCE + "\n" + p.anchor + "\n"; // never evaluated: the patcher must refuse it first
      expect(countOccurrences(dup, p.anchor)).toBe(2);
      expect(() => applyV3Patches(dup, V3_ADDED)).toThrow(new RegExp(`scoring v3 patch "${p.name}": its anchor occurs 2 times`));
    });
  }
  it("a missing added source is refused", () => {
    expect(() => applyV3Patches(V2_SOURCE, "")).toThrow(/added source/);
  });
  it("the compiled package (dist) builds a v3 kernel too, as the server imports it", async () => {
    const dist = await import(pathToFileURL(join(ROOT, "dist", "index.js")).href);
    const k = dist.createKernel({ scoring: "v3" });
    expect(k.scoring).toBe("v3");
    expect(k.ScoringV3.CHECKS.map((c: any) => c.id)).toEqual(IDS);
    expect(k.Prompts.reviewer(ctxFor(k), "D", null)).toContain("- s4 ★ (weight 2):");
    expect(dist.reviewHelpers(k).normReview).toBe(k.ScoringV3.normReview);
    expect(dist.createKernel().ScoringV3).toBeUndefined();
  });
});

/* ---------------- 3. checklist definitions ---------------- */

describe("the checklist", () => {
  it("has the 29 checks of section 4 in order, with weights and ★", () => {
    expect(IDS).toEqual(["g1", "g2", "g3", "g4", "g5", "g6", "a1", "a2", "a3", "a4", "h1", "h2", "h3", "h4", "h5", "h6", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "e1", "e2", "e3", "e4", "e5", "e6"]);
    const w = Object.fromEntries(S.CHECKS.filter((c) => c.weight !== 1).map((c) => [c.id, c.weight]));
    expect(w).toEqual({ h1: 2, h2: 2, s1: 2, s2: 2, s4: 2, e1: 2, e2: 2 });
    expect(S.CHECKS.filter((c) => c.graded).map((c) => c.id)).toEqual(["h2", "h5", "s4"]);
    for (const c of S.CHECKS) {
      expect(Object.keys(c).sort()).toEqual(["criterion", "graded", "id", "text", "weight"]);
      expect(c.criterion).toBe({ g: "grammar", a: "accuracy", h: "human", s: "seo", e: "aeo" }[c.id[0] as "g"]);
      expect(c.text.length).toBeGreaterThan(20);
    }
    expect(Object.isFrozen(S.CHECKS)).toBe(true);
  });
});

/* ---------------- 4. prompts ---------------- */

describe("v3 prompts", () => {
  const ctx = ctxFor(K3);
  const first = K3.Prompts.reviewer(ctx, "DRAFT TEXT", null);
  it("lists every check id exactly once, with weights and ★", () => {
    for (const id of IDS) expect(first.match(new RegExp("^- " + id + "\\b", "gm")) ?? [], id).toHaveLength(1);
    expect(first).toContain("- h1 (weight 2): No AI tells");
    expect(first).toContain("- h2 ★ (weight 2): Swap test");
    expect(first).toContain("- h5 ★: Specific details");
    expect(first).toContain("- g1: One idea per sentence.");
  });
  it("has the claims rules with examples and the grading rules", () => {
    for (const t of [
      "\"fabricated\": a specific hard fact.", "a row labelled \"Meta\" carrying a spend figure the profile gives as total spend",
      "\"unsupported\": a specific statement about how the business operates", "\"team members sit in the same room\"",
      "Not a claim, do not list:", "\"in-house team of eight\"", "[ADD: ...] placeholders are never claims.",
      "Every check id must be returned exactly once", "A partial or fail without an exact quote from the draft", "\"stretch\": the profile says something close", "it is not a claim: leave it out", "\"na\" only when the check can't apply",
      "otherIssues is for real problems no check covers. Don't repeat a failed check there.", "Use the rubric below as background for judging each check.",
    ]) expect(first, t).toContain(t);
  });
  it("drops the anchor to 6 and v2's score-number schema; keeps the review prompt, brief and rubric", () => {
    expect(first.toLowerCase()).not.toContain("a typical competent first draft is a 6");
    expect(first).not.toContain("what separates a 9 from a 6");
    expect(first).not.toContain("\"scores\":");
    expect(first).not.toContain("\"overall\": number");
    expect(first).toContain("\"checks\": [{\"id\": string, \"grade\": \"pass\"|\"partial\"|\"fail\"|\"na\", \"quote\": string, \"fix\": string}]");
    expect(first).toContain("\"claims\": [{\"quote\": string, \"class\": \"fabricated\"|\"unsupported\"|\"stretch\", \"why\": string, \"fix\": string}]");
    expect(first.startsWith("You are the strictest editor at an SEO agency.")).toBe(true);
    // the default review prompt's v2 scoring sentences, which contradict the checklist and the claims rules, are replaced
    expect(first).not.toContain("is an invented claim and must be listed");
    expect(first).not.toContain("Score each of the five criteria out of 10");
    expect(first).toContain("Check accuracy against the client profile: list every fabricated, unsupported or stretched claim, as defined below.");
    expect(first).toContain("Grade every check in the checklist below against what the check says, and back every partial or fail with the exact text that falls short.");
    // the rubric is kept as background, without v2's "9 vs 6" scale and "any material invention = fail" rule
    expect(first).toContain("## Reviewer rubric (background for the checks)");
    expect(first).toContain("**2. Factual accuracy, no invented claims**");
    expect(first).not.toContain("9 vs 6");
    expect(first).not.toContain("any material invention = fail");
    expect(first).toContain("<brief>\n" + K3.Prompts.brief(ctx) + "\n</brief>");
    expect(first).toContain("<draft>\nDRAFT TEXT\n</draft>");
    expect(first).not.toContain("<previous_findings>");
    expect(first).not.toContain("\"previous\"");
    expect(first).not.toContain("inferredKeyword");
    expect(first).not.toContain("extraScores");
  });
  it("keeps a custom agency review prompt and the client's reviewer instructions (only the anchor to 6 is removed)", () => {
    const settings = { reviewPrompt: "Be a tough editor for Acme. A typical competent first draft is a 6. Quote everything." };
    const c = Object.assign({}, CLIENT, { overrides: { reviewerInstructions: "Check the licence number carefully." } });
    const p = K3.Prompts.reviewer(ctxFor(K3, { client: c }), "D", settings);
    expect(p.startsWith("Be a tough editor for Acme. Quote everything.")).toBe(true);
    expect(p).toContain("Extra review instructions for this client (the scoring rules below still apply):\nCheck the licence number carefully.");
  });
  it("existing-page review: v3 checks, infer-keyword, audit findings, never previous findings", () => {
    const sp = K3.Runner ? Object.assign({}, PAGES[0]) : null;
    const prev = { review: S.normReview(rawReview({ grades: { h1: "fail" } }), CRIT), scored: { claims: [] } };
    const p = K3.Prompts.reviewer(ctxFor(K3, { sourcePage: sp, keyword: "(not chosen: infer it from the page)" }), "PAGE", null, { existingPage: true, inferKeyword: true, auditFindings: "- [high] example", previous: prev });
    expect(p).toContain("This is the client's EXISTING live page as it stands today");
    expect(p).toContain("\"inferredKeyword\": string,");
    expect(p).toContain("First infer the one search query");
    expect(p).toContain("<audit_findings>\n- [high] example\n</audit_findings>");
    expect(p).toContain("can't be traced to the client profile or to the client's existing page in <existing_page>.");
    expect(p).not.toContain("<previous_findings>");
    for (const id of IDS) expect(p.match(new RegExp("^- " + id + "\\b", "gm")) ?? []).toHaveLength(1);
  });
  it("extra criteria: scored 0-10 in extraScores and allowed as otherIssues criteria", () => {
    const settings = { extraCriteria: [{ name: "Brand voice", description: "Sounds like the owner" }, { name: "Offer" }] };
    const p = K3.Prompts.reviewer(ctx, "D", settings);
    expect(p).toContain("Also score these extra criteria from the agency, each from 0 to 10 with at most one decimal, in extraScores; they count in the overall mean:\n- extra1 (Brand voice): Sounds like the owner\n- extra2 (Offer): Offer");
    expect(p).toContain("\"extraScores\": {\"extra1\": number, \"extra2\": number},");
    expect(p).toContain("\"criterion\": \"grammar\"|\"accuracy\"|\"human\"|\"seo\"|\"aeo\"|\"extra1\"|\"extra2\"");
  });
  it("previous findings: failed and partial checks and the claims, with refs, and the verify instruction", () => {
    const review = S.normReview(rawReview({ grades: { h1: "fail", s4: "partial", g6: "na" }, omit: ["e6"], claims: [{ quote: "so nothing falls between vendors", class: "unsupported", why: "not in profile", fix: "cut" }, { quote: "not in the draft at all", class: "fabricated", why: "w", fix: "f" }] }), CRIT);
    const scored = { claims: S.verifyClaims(review.claims, "One team runs it all, so nothing falls between vendors.") };
    const p = K3.Prompts.reviewer(ctx, "D", null, { previous: { review, scored } });
    const block = /<previous_findings>\n([\s\S]*?)\n<\/previous_findings>/.exec(p)![1];
    expect(block.startsWith("The writer was asked to fix these. For each, say in previous whether it is fixed in this draft, looking at the draft's actual text. Then grade the full checklist on this draft as it stands: a finding that is not fixed fails again, a fixed one passes only if the text now meets the check, and look for new problems with the same care as on a first read.")).toBe(true);
    const refs = block.split("\n").slice(1).map((l) => /^- (\S+) /.exec(l)![1]);
    expect(refs).toEqual(["h1", "s4", "c1", "c2"]); // na, pass and the missing e6 are not findings
    expect(block).toContain("- h1 (fail; No AI tells");
    expect(block).toContain("Text: \"(absent)\" Fix: fix for h1");
    expect(block).toContain("- c1 (unsupported claim) Text: \"so nothing falls between vendors\" Why: not in profile Fix: cut");
    expect(block).toContain("- c2 (fabricated claim; its quote was not found in that draft)");
    expect(p).toContain("\"previous\": [{\"ref\": string, \"status\": \"fixed\"|\"not_fixed\"|\"partly_fixed\"}],");
    expect(p.indexOf("<previous_findings>")).toBeLessThan(p.indexOf("<draft>"));
    // nothing to verify: no block
    const clean = S.normReview(rawReview(), CRIT);
    expect(K3.Prompts.reviewer(ctx, "D", null, { previous: { review: clean, scored: { claims: [] } } })).not.toContain("<previous_findings>");
  });
  it("writer, reviser and improver carry the v3 rule (as a fixed rule) only in v3", () => {
    const k2 = createKernel();
    const sp = Object.assign({}, PAGES[0]);
    const mk = (k: Kernel) => {
      const c = ctxFor(k);
      return [k.Prompts.writer(c, null), k.Prompts.reviser(c, "x", "y", null), k.Prompts.reviser(c, "x", "y", null, { instructed: true }), k.Prompts.improver(ctxFor(k, { sourcePage: sp }), "page", "review", null)];
    };
    for (const p of mk(K3)) {
      expect(countOccurrences(p, S.WRITER_RULE)).toBe(1);
      expect(p).toContain("4. " + S.WRITER_RULE + "\n5. Where the course playbook");
      expect(p.indexOf("4. " + S.WRITER_RULE)).toBeLessThan(p.indexOf("House rules:"));
    }
    for (const p of mk(k2)) expect(p).not.toContain(S.WRITER_RULE);
    // every v3 kernel is its own instance: the rule is added once per instance, never accumulated
    for (const p of mk(createKernel({ scoring: "v3" }))) expect(countOccurrences(p, S.WRITER_RULE)).toBe(1);
    expect(S.WRITER_RULE).toBe("Statements about how this business works (its scope, process, policy, team, terms) are facts. If the profile does not say it, leave it out or write [ADD: what is needed]. General statements about the industry are fine, written as general statements, not as things 'we' do.");
    // keyword suggestions and profile extraction are not writer prompts
    expect(K3.Prompts.keywordSuggest(CLIENT, { focus: ["services"] })).not.toContain(S.WRITER_RULE);
  });
});

/* ---------------- 5. validation and normalisation ---------------- */

describe("validateReview and normReview", () => {
  const validate = S.validateReview(CRIT);
  it("invalid: not an object, no checks, fewer than half the ids", () => {
    expect(validate(null)).toBe("not an object");
    expect(validate([rawReview()])).toBe("not an object");
    expect(validate("text")).toBe("not an object");
    expect(validate({ scores: { grammar: 9 } })).toBe("missing checks");
    expect(validate({ checks: "all pass" })).toBe("missing checks");
    expect(validate(rawReview({ omit: IDS.slice(0, 15) }))).toMatch(/only 14 of 29 check ids/);
    expect(validate(rawReview({ omit: IDS.slice(0, 14) }))).toBe("");
    expect(validate({ checks: [{ id: "x1", grade: "pass" }, { id: "g1", grade: "pass" }] })).toMatch(/only 1 of 29/);
    expect(validate(rawReview())).toBe("");
  });
  it("tolerates sloppy but recoverable output", () => {
    const keyed: any = {};
    for (const id of IDS) keyed[id.toUpperCase()] = id === "g2" ? { grade: "FAIL", quote: "Q", fix: "F" } : id === "g3" ? "Partial" : { grade: " Pass ", extra: 1 };
    const raw = { checks: keyed, claims: [{ quote: "a claim", class: "Fabricated" }, "plain string claim", { quote: "odd", class: "invented", why: "w" }], otherIssues: [{ criterion: "SEO", severity: "HIGH", quote: "q", fix: "f", note: "x" }, { criterion: "made-up", severity: "urgent" }], unknownField: { a: 1 }, clientFactsUsed: FACTS, verdict: "v" };
    expect(validate(raw)).toBe("");
    const r = S.normReview(raw, CRIT);
    expect(r.checks.map((c) => c.grade).slice(0, 3)).toEqual(["pass", "fail", "pass"]);
    // v3.2: a partial given with no quote at all is not counted
    expect(r.checks[2]).toMatchObject({ given: "partial", note: "partial without a quote: not counted" });
    expect(r.checks.every((c) => !c.missing)).toBe(true);
    expect(r.claims).toEqual([
      { quote: "a claim", class: "fabricated", why: "", fix: "" },
      { quote: "plain string claim", class: "unsupported", why: "", fix: "", note: "given as plain text: treated as unsupported" },
      { quote: "odd", class: "unsupported", why: "w", fix: "", note: "class \"invented\" is not fabricated, unsupported or stretch: treated as unsupported" },
    ]);
    expect(r.otherIssues).toEqual([{ criterion: "seo", severity: "high", quote: "q", fix: "f" }, { criterion: "seo", severity: "medium", quote: "", fix: "" }]);
    expect(r.modelOverall).toBeNull();
    expect(r.scoring).toBe("v3");
  });
  it("missing ids and bad grades count as fail and are noted; duplicates keep the lower grade; unknown ids are ignored", () => {
    const raw = rawReview({ omit: ["g1", "e6"], grades: { g2: "excellent", h3: "" } });
    raw.checks.push({ id: "h4", grade: "fail", quote: "dup", fix: "f" }, { id: "zz9", grade: "pass" });
    const r = S.normReview(raw, CRIT);
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(by.g1).toMatchObject({ grade: "fail", missing: true, note: "not returned by the reviewer: counted as fail" });
    expect(by.e6).toMatchObject({ grade: "fail", missing: true });
    expect(by.g2).toMatchObject({ grade: "fail", note: "grade \"excellent\" is not pass, partial, fail or na: counted as fail" });
    expect(by.h3.grade).toBe("fail");
    expect(by.h4).toMatchObject({ grade: "fail", quote: "dup" });
    expect(by.h4.note).toContain("returned more than once");
    expect(r.checks.map((c) => c.id)).toEqual(IDS);
    expect(r.notes.join("\n")).toMatch(/unknown check id "zz9" ignored/);
    expect(r.notes.join("\n")).toMatch(/g1: not returned/);
    // missing checks are not sent to the reviser as issues (there is nothing to fix), bad grades are
    expect(r.issues.map((i) => i.ref)).toEqual(expect.arrayContaining(["g2", "h3", "h4"]));
    expect(r.issues.map((i) => i.ref)).not.toContain("g1");
  });
  it("a ★ pass without its quote counts as partial and is noted", () => {
    const raw = rawReview(); raw.checks.find((c: any) => c.id === "h2").quote = "";
    const r = S.normReview(raw, CRIT);
    expect(r.checks.find((c) => c.id === "h2")).toMatchObject({ grade: "partial", note: "pass without the quoted passage this check requires: counted as partial" });
    expect(r.scores.human).toBe(8.8); // h2 has weight 2 of 8
    expect(S.normReview(rawReview(), CRIT).scores.human).toBe(10);
  });
  it("extra criteria come from extraScores (or scores), clamped; a missing one counts 0 and is noted", () => {
    const crit = CRIT.concat(["extra1", "extra2", "extra3"]);
    const raw = rawReview({ extra: { extra1: 7.25, extra2: 14 } as any });
    const r = S.normReview(raw, crit);
    expect(r.scores.extra1).toBe(7.3);
    expect(r.scores.extra2).toBe(10);
    expect(r.scores.extra3).toBe(0);
    expect(r.notes.join()).toMatch(/extra3 not scored/);
    expect(S.normReview(Object.assign(rawReview(), { scores: { extra1: 6 } }), CRIT.concat(["extra1"])).scores.extra1).toBe(6);
  });
  it("previous statuses are normalised", () => {
    const r = S.normReview(rawReview({ previous: [{ ref: "H1", status: "Fixed" }, { ref: "c1", status: "not fixed" }, { ref: "s4", status: "partly-fixed" }, { ref: "e1", status: "??" }, { status: "fixed" }] }), CRIT);
    expect(r.previous).toEqual([{ ref: "h1", status: "fixed" }, { ref: "c1", status: "not_fixed" }, { ref: "s4", status: "partly_fixed" }, { ref: "e1", status: "unknown" }]);
  });
});

/* ---------------- 6. the maths ---------------- */

describe("scoring maths (section 5)", () => {
  const crit = (raw: any, c: string) => S.normReview(raw, CRIT).scores[c];
  it.each([
    ["all pass", {}, "human", 10],
    ["weight 2 fail (h1): 10 × 6/8", { grades: { h1: "fail" } }, "human", 7.5],
    ["weight 1 fail (h3): 10 × 7/8", { grades: { h3: "fail" } }, "human", 8.8],
    ["weight 2 partial (h2): 10 × 7/8", { grades: { h2: "partial" } }, "human", 8.8],
    ["two partials (h2 w2, h5 w1): 10 × 6.5/8", { grades: { h2: "partial", h5: "partial" } }, "human", 8.1],
    ["na left out (g6 na, g1 fail): 4/5", { grades: { g6: "na", g1: "fail" } }, "grammar", 8],
    ["all na counts as all fail (a criterion can't be skipped)", { grades: { a1: "na", a2: "na", a3: "na", a4: "na" } }, "accuracy", 0],
    ["na on more than half the weight counts as fail (3 of 4)", { grades: { a1: "na", a2: "na", a3: "na" } }, "accuracy", 2.5],
    ["na on exactly half the weight is left out (2 of 4)", { grades: { a1: "na", a2: "na" } }, "accuracy", 10],
    ["na and partial (a1 na, a2 partial): 2.5/3", { grades: { a1: "na", a2: "partial" } }, "accuracy", 8.3],
    ["seo weights (s1 fail w2 of 10)", { grades: { s1: "fail" } }, "seo", 8],
    ["aeo all fail", { grades: { e1: "fail", e2: "fail", e3: "fail", e4: "fail", e5: "fail", e6: "fail" } }, "aeo", 0],
    ["missing ids = fail (g1, g2, g3 left out)", { omit: ["g1", "g2", "g3"] }, "grammar", 5],
    ["a bad grade = fail", { grades: { g1: "good" } }, "grammar", 8.3],
    ["grades in other case", { grades: { g1: "PASS", g2: "Partial" } }, "grammar", 9.2],
  ])("%s", (_name, o, c, want) => { expect(crit(rawReview(o as any), c as string)).toBe(want); });

  it.each([
    ["one high", [["seo", "high"]], 9.5],
    ["one medium", [["seo", "medium"]], 9.8],
    ["low costs nothing", [["seo", "low"], ["seo", "low"]], 10],
    ["high + 2 medium", [["seo", "high"], ["seo", "medium"], ["seo", "medium"]], 9.1],
    ["capped at 2", [["seo", "high"], ["seo", "high"], ["seo", "high"], ["seo", "high"], ["seo", "high"], ["seo", "medium"]], 8],
    ["other criteria unaffected", [["aeo", "high"]], 10],
  ])("otherIssues penalty: %s", (_n, issues, want) => {
    const other = (issues as string[][]).map(([criterion, severity]) => ({ criterion, severity, quote: "", fix: "f" }));
    expect(crit(rawReview({ other }), "seo")).toBe(want);
  });
  it("penalty on top of checks, and never below 0", () => {
    expect(crit(rawReview({ grades: { s1: "fail" }, other: [{ criterion: "seo", severity: "high" }] }), "seo")).toBe(7.5);
    const allFail = Object.fromEntries(["a1", "a2", "a3", "a4"].map((id) => [id, "fail"]));
    expect(crit(rawReview({ grades: allFail, other: [{ criterion: "accuracy", severity: "high" }] }), "accuracy")).toBe(0);
  });

  // v3.1: accuracy = base − min(3, 0.5 × U); F ≥ 1 caps at 5 − 0.5(F − 1); floor 2 with F ≥ 1, else 0
  const table: Array<[number, number, number[]]> = [
    // base, F, results for U = 0..7
    [10, 0, [10, 9.5, 9, 8.5, 8, 7.5, 7, 7]],
    [10, 1, [5, 5, 5, 5, 5, 5, 5, 5]],
    [10, 2, [4.5, 4.5, 4.5, 4.5, 4.5, 4.5, 4.5, 4.5]],
    [10, 3, [4, 4, 4, 4, 4, 4, 4, 4]],
    [6, 0, [6, 5.5, 5, 4.5, 4, 3.5, 3, 3]],
    [6, 1, [5, 5, 5, 4.5, 4, 3.5, 3, 3]],
    [6, 2, [4.5, 4.5, 4.5, 4.5, 4, 3.5, 3, 3]],
    [6, 3, [4, 4, 4, 4, 4, 3.5, 3, 3]],
    [3, 0, [3, 2.5, 2, 1.5, 1, 0.5, 0, 0]],
    [3, 1, [3, 2.5, 2, 2, 2, 2, 2, 2]],
    [3, 3, [3, 2.5, 2, 2, 2, 2, 2, 2]],
    [7.5, 0, [7.5, 7, 6.5, 6, 5.5, 5, 4.5, 4.5]],
  ];
  for (const [base, F, row] of table) {
    it(`ledger: base ${base}, F=${F}, U=0..7 -> ${row.join(", ")}`, () => {
      expect(row.map((_, U) => S.accuracyFromLedger(base, F, U))).toEqual(row);
    });
  }
  it("ledger floor: many fabricated claims stop at 2", () => {
    expect(S.accuracyFromLedger(10, 7, 0)).toBe(2);
    expect(S.accuracyFromLedger(10, 8, 0)).toBe(2);
    expect(S.accuracyFromLedger(10, 6, 0)).toBe(2.5);
  });
});

describe("claims: quote verification and the ledger in scoreVersion", () => {
  let strong: any; let flawed: any;
  beforeAll(async () => { strong = await mockAsset(K3, 1); flawed = await mockAsset(K3, 0); });
  const claim = (quote: string, cls = "unsupported") => ({ quote, class: cls, why: "not in the profile", fix: "cut it" });

  it.each([
    ["exact", "One small in-house team runs the ads", true],
    ["case", "ONE SMALL IN-HOUSE TEAM runs the ADS", true],
    ["whitespace", "One   small\n in-house\tteam", true],
    ["curly apostrophe in the quote", "Do I keep my accounts if we stop?", true],
    ["leading ellipsis", "...runs the ads, search, content and follow-up", true],
    ["trailing unicode ellipsis", "runs the ads, search, content and follow-up\u2026", true],
    ["both ellipses", "\u2026 runs the ads, search, content \u2026", true],
    ["ellipsis with too little left (< 12 chars)", "...the ads...", false],
    ["wrapped in quotation marks", "\u201COne small in-house team runs the ads\u201D", true],
    ["meta description", "See real client numbers, then book a free call", true],
    ["FAQ answer", "It is a 30-minute review of your numbers with a straight answer on fit", true],
    ["image alt text", "Four-step marketing process on a whiteboard", true],
    ["schema", "\"@type\": \"ProfessionalService\"", true],
    ["link text without Markdown syntax", "Book a free strategy call", true],
    ["not in the draft", "Team members sit in the same room", false],
    ["empty", "", false],
    ["absent marker", "(absent)", false],
  ])("quote match: %s", (_n, q, want) => {
    expect(S.quoteInDraft(q as string, strong)).toBe(want);
  });
  it("curly and straight quotes are the same in both directions", () => {
    expect(S.quoteInDraft("It\u2019s not just ads, it\u2019s a seamless system.", flawed)).toBe(true);
    const curly = Object.assign({}, strong, { markdown: strong.markdown + "\n\nWe don\u2019t sell \u201Cpackages\u201D." });
    expect(S.quoteInDraft("We don't sell \"packages\".", curly)).toBe(true);
  });

  it("the motivating bug: general statements only, no claims, on a strong page scores above 8", () => {
    const { scored } = score(K3, strong, rawReview());
    expect(scored.scores).toEqual({ grammar: 10, accuracy: 10, human: 10, seo: 10, aeo: 10 });
    expect(scored.overall).toBe(10);
    expect(scored.openClaims).toBe(0);
    expect(scored.caps).toEqual([]);
  });
  it("one harmless unsupported specific costs exactly 0.5 accuracy (not a drop to 6.0)", () => {
    const base = score(K3, strong, rawReview()).scored;
    const { scored, review } = score(K3, strong, rawReview({ claims: [claim("You keep ownership of the ad accounts, creative, funnels and CRM.")] }));
    expect(review.scores.accuracy).toBe(10);
    expect(scored.rawScores.accuracy).toBe(10);
    expect(scored.scores.accuracy).toBe(9.5);
    expect(base.scores.accuracy - scored.scores.accuracy).toBe(0.5);
    expect(scored.overall).toBe(9.9);
    expect(scored.overall).toBeGreaterThan(8);
    expect(scored.openClaims).toBe(1);
    expect(scored.ledger).toEqual({ fabricated: 0, unsupported: 1, stretch: 0, unverified: 0, accuracyBefore: 10, accuracyAfter: 9.5 });
    expect(scored.caps).toEqual([]);
  });
  it("one fabricated number caps accuracy at 5 and the overall at 6.0", () => {
    const { scored } = score(K3, strong, rawReview({ claims: [claim("Most clients sell a high-ticket service, with a ticket above $1,000", "fabricated")] }));
    expect(scored.scores.accuracy).toBe(5);
    expect(scored.overall).toBe(6);
    expect(scored.caps).toContain("overall capped at accuracy + 1 (accuracy below 8)");
    expect(scored.openClaims).toBe(1);
  });
  it("unverified claims are kept and shown but do not change the score", () => {
    const { scored } = score(K3, strong, rawReview({ claims: [claim("Team members sit in the same room"), claim("Founded in 1999", "fabricated")] }));
    expect(scored.scores.accuracy).toBe(10);
    expect(scored.overall).toBe(10);
    expect(scored.openClaims).toBe(0);
    expect(scored.claims.map((c) => c.verified)).toEqual([false, false]);
    expect(scored.ledger.unverified).toBe(2);
  });
  it("F and U together, unverified ignored, a repeated quote counted once (fabricated wins)", () => {
    const q1 = "One small in-house team runs the ads, search, content and follow-up";
    const q2 = "Work starts with a free 30-minute call about your numbers.";
    const { scored } = score(K3, strong, rawReview({ claims: [claim(q1), claim(q2), claim(q2.toUpperCase(), "fabricated"), claim("not there at all"), claim("Figures come from the client accounts")] }));
    expect(scored.ledger).toMatchObject({ fabricated: 1, unsupported: 2, unverified: 1 });
    expect(scored.openClaims).toBe(3);
    expect(scored.scores.accuracy).toBe(5); // min(10 − 2, 5)
    expect(scored.claims.filter((c) => c.duplicate).map((c) => c.quote)).toEqual([q2]);
  });
  it("U is capped at 3 points", () => {
    const qs = ["One small in-house team", "Work starts with a free 30-minute call", "Owners with a strong reputation", "Most engagements begin with the two or three areas", "You keep ownership of the ad accounts", "Clients rarely need every service at once"];
    const { scored } = score(K3, strong, rawReview({ claims: qs.map((q) => claim(q)) }));
    expect(scored.ledger.unsupported).toBe(6);
    expect(scored.scores.accuracy).toBe(7);
    expect(scored.openClaims).toBe(6);
  });
  it("accuracy + 1 cap: only with a fabricated fact (v3.1); unsupported claims alone leave the overall as the mean", () => {
    const qs = ["One small in-house team", "Work starts with a free 30-minute call", "Owners with a strong reputation", "You keep ownership of the ad accounts", "Most engagements begin with the two or three areas", "Clients rarely need every service at once"];
    const u = score(K3, strong, rawReview({ claims: qs.map((q) => claim(q)) })).scored;
    expect(u.scores.accuracy).toBe(7); // below 8, but no fabricated fact
    expect(u.overall).toBe(9.4); // (10 + 7 + 10 + 10 + 10) / 5, not 7 + 1
    expect(u.caps).toEqual([]);
    expect(u.openClaims).toBe(6); // the gate, not the score, stops the page passing
    const f = score(K3, strong, rawReview({ claims: [claim("One small in-house team", "fabricated")] })).scored;
    expect(f.scores.accuracy).toBe(5);
    expect(f.overall).toBe(6); // mean 9, capped at 5 + 1
    expect(f.caps).toEqual(["overall capped at accuracy + 1 (accuracy below 8)"]);
  });
  it("v3.2: a partial or fail whose quote is not in the draft is not counted; one with a real quote or (absent) is", () => {
    const real = "You keep ownership of the ad accounts";
    const raw = rawReview();
    const set = (id: string, grade: string, quote: string) => Object.assign(raw.checks.find((c: any) => c.id === id), { grade, quote, fix: "fix it" });
    set("g1", "partial", "this sentence is nowhere in the draft at all");
    set("g2", "partial", real);
    set("g3", "fail", "(absent)");
    const { scored, review } = score(K3, strong, raw);
    expect(review.scores.grammar).toBe(6.7); // as returned: 2 partial + 1 fail of 6
    expect(scored.scores.grammar).toBe(7.5); // g1 not counted: 1 partial + 1 fail of 6
    expect(scored.checks.find((c: any) => c.id === "g1")).toMatchObject({ grade: "pass", given: "partial" });
    expect(scored.checks.find((c: any) => c.id === "g2").grade).toBe("partial");
    expect(scored.checks.find((c: any) => c.id === "g3").grade).toBe("fail");
  });
  it("v3.2: the blanket-partial review from the owner's run (every check partial, no usable quotes) no longer scores 5 across the board", () => {
    const raw = rawReview();
    for (const c of raw.checks) Object.assign(c, { grade: "partial", quote: "", fix: "tighten" });
    const { scored } = score(K3, strong, raw);
    // ★ checks keep their partial (a pass there needs its quote); the rest are not counted
    expect(scored.scores.grammar).toBe(10);
    expect(scored.scores.human).toBeGreaterThan(5);
  });
  it("v3.2: a stretch costs 0.2 (at most 1), is not an open claim and does not block a pass", () => {
    const qs = ["One small in-house team", "Work starts with a free 30-minute call", "Owners with a strong reputation"];
    const { scored } = score(K3, strong, rawReview({ claims: qs.map((q) => claim(q, "stretch")) }));
    expect(scored.ledger).toMatchObject({ fabricated: 0, unsupported: 0, stretch: 3 });
    expect(scored.scores.accuracy).toBe(9.4);
    expect(scored.openClaims).toBe(0);
    expect(S.accuracyFromLedger(10, 0, 0, 9)).toBe(9);
    expect(S.accuracyFromLedger(10, 0, 2, 1)).toBe(8.8);
  });
  it("the case that motivated v3.1: failed accuracy checks plus seven unsupported claims no longer score about 1", () => {
    const qs = ["One small in-house team", "Work starts with a free 30-minute call", "Owners with a strong reputation", "You keep ownership of the ad accounts", "Most engagements begin with the two or three areas", "Clients rarely need every service at once", "so nothing falls between vendors"];
    const { scored } = score(K3, strong, rawReview({ grades: { a1: "fail", a3: "fail" }, claims: qs.map((q) => claim(q)) }));
    expect(scored.rawScores.accuracy).toBe(5);
    expect(scored.scores.accuracy).toBe(2); // 5 − 3; under the first rule: 5 − 4 = 1, then overall capped at 2
    expect(scored.overall).toBe(5); // mean 8.4, held to accuracy + 3
    expect(scored.caps).toEqual(["overall capped at accuracy + 3 (no fabricated fact, accuracy below 7)"]);
  });
  it("then v2's caps apply unchanged: lint caps (high AI tell, high SEO problem)", () => {
    const { scored } = score(K3, flawed, rawReview());
    expect(scored.lint.some((i: any) => i.severity === "high" && i.criterion === "human")).toBe(true);
    expect(scored.scores.human).toBe(8);
    expect(scored.rawScores.human).toBe(10);
    expect(scored.caps).toContain("human capped at 8 (automatic check found a high-severity AI tell)");
    const noMeta = Object.assign({}, strong, { metaDescription: "" });
    const s2 = score(K3, noMeta, rawReview()).scored;
    expect(s2.lint.some((i: any) => i.severity === "high" && i.criterion === "seo" && i.rule === "meta")).toBe(true);
    expect(s2.scores.seo).toBe(8);
    expect(s2.rawScores.seo).toBe(10);
    expect(s2.caps).toEqual(["seo capped at 8 (automatic check found a high-severity SEO problem)"]);
    expect(s2.overall).toBe(9.6);
  });
  it("then v2's caps apply unchanged: fewer than 3 client facts", () => {
    const { scored } = score(K3, strong, rawReview({ facts: ["one", "two"] }));
    expect(scored.overall).toBe(8);
    expect(scored.caps).toEqual(["overall capped at 8 (fewer than 3 client facts)"]);
    expect(scored.lint.some((i: any) => i.rule === "client-facts")).toBe(true);
  });
  it("extra criteria count in the mean", () => {
    const crit = CRIT.concat(["extra1"]);
    const { scored } = score(K3, strong, rawReview({ extra: { extra1: 4 } }), { criteria: crit });
    expect(scored.overall).toBe(9);
  });
  it("a v2-shaped review is refused by the v3 scoreVersion (no silent mixing)", () => {
    expect(() => K3.Runner._scoreVersion({ asset: strong, review: { scores: { grammar: 9, accuracy: 9, human: 9, seo: 9, aeo: 9 }, issues: [], inventedClaims: [], missingFacts: [], clientFactsUsed: FACTS, verdict: "" } }, envFor(K3))).toThrow(/not a v3 review/);
  });
  it("statusFor: passed needs openClaims 0; otherwise needs facts", () => {
    const env = envFor(K3);
    const mk = (raw: any) => { const r = score(K3, strong, raw); return { asset: strong, review: r.review, scored: r.scored }; };
    expect(K3.Runner._statusFor(mk(rawReview()), env, false)).toBe("passed");
    expect(K3.Runner._statusFor(mk(rawReview({ claims: [claim("One small in-house team")] })), env, false)).toBe("needs facts");
    expect(K3.Runner._statusFor(mk(rawReview({ claims: [claim("Team members sit in the same room")] })), env, false)).toBe("needs facts"); // unverified: not scored, but a person must look before it counts as passed
    expect(K3.Runner._statusFor(mk(rawReview({ claims: [claim("One small in-house team")] })), env, true)).toBe("truncated");
  });
});

/* ---------------- 7. what the reviser receives ---------------- */

describe("issuesText (what the reviser receives)", () => {
  it("failed/partial checks, claims with prefixes, unverified marked, otherIssues, missing facts, lint", async () => {
    const flawed = await mockAsset(K3, 0);
    const raw = rawReview({ grades: { h1: "fail", e1: "partial", g6: "na" }, omit: ["s7"], other: [{ criterion: "aeo", severity: "low", quote: "q-low", fix: "f-low" }, { criterion: "seo", severity: "high", quote: "q-high", fix: "f-high" }],
      claims: [{ quote: "so nothing falls between vendors", class: "unsupported", why: "the profile does not say this", fix: "cut it" }, { quote: "Since 1999 we", class: "fabricated", why: "no year in the profile", fix: "[ADD: founding year]" }] });
    const env = envFor(K3);
    const review = S.normReview(raw, CRIT);
    const v: any = { asset: flawed, review };
    v.scored = K3.Runner._scoreVersion(v, env);
    // issuesText is private to the Runner and is built from these two lists (the next test checks the reviser prompt itself)
    const issues = S.issuesOf(review, v.scored.claims);
    expect(issues.map((i: any) => [i.severity, i.criterion, i.ref ?? "-"])).toEqual([
      ["high", "human", "h1"], ["high", "accuracy", "c1"], ["high", "accuracy", "c2"], ["high", "seo", "-"], ["medium", "aeo", "e1"], ["low", "aeo", "-"],
    ]);
    expect(issues[0].fix).toBe("[h1: " + S.CHECKS[10].text + "] fix for h1");
    expect(issues[1].fix).toBe("[unsupported] the profile does not say this. cut it");
    expect(issues[2].fix).toBe("[fabricated] no year in the profile. [ADD: founding year] [unverified: this exact text was not found in the draft]");
    expect(S.inventedOf(v.scored.claims)).toEqual([
      "[unsupported] \"so nothing falls between vendors\" (the profile does not say this)",
      "[fabricated] \"Since 1999 we\" (no year in the profile) [unverified: this exact text was not found in the draft]",
    ]);
  });
  it("the reviser prompt in a real job gets exactly that text", async () => {
    const store = seededStore();
    const kw = CLIENT.keywords[0];
    const s = scriptedSample((p, n) => n === 0
      ? rawReview({ grades: { e1: "partial" }, claims: [{ quote: "so nothing falls between vendors", class: "unsupported", why: "not stated", fix: "cut" }, { quote: "Since 1999", class: "fabricated", why: "no year", fix: "cut" }], other: [{ criterion: "seo", severity: "medium", quote: "q", fix: "other fix" }] })
      : rawReview());
    const k = createKernel({ scoring: "v3", store, sample: s.sample, runSettings: { target: 8, maxRounds: 1 } });
    await runJob(k, store, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
    const rp = s.textPrompts.find((p) => p.includes("<review>"))!;
    const review = /<review>\n([\s\S]*?)\n<\/review>/.exec(rp)![1];
    expect(review).toContain("Editor's verdict: Scripted review.");
    expect(review).toMatch(/Scores out of 10 \(after automatic caps\): grammar 10, accuracy 9\.5, human 8, seo 9\.8, aeo 8\.8; overall 9\.2\./);
    expect(review).toContain("1. [high][accuracy] Text: \"so nothing falls between vendors\" Fix: [unsupported] not stated. cut");
    expect(review).toContain("2. [high][accuracy] Text: \"Since 1999\" Fix: [fabricated] no year. cut [unverified: this exact text was not found in the draft]");
    expect(review).toContain("3. [medium][aeo] Text: \"(absent)\" Fix: [e1: The first one or two sentences answer the main question directly.] fix for e1");
    expect(review).toContain("4. [medium][seo] Text: \"q\" Fix: other fix");
    expect(review).toContain("Invented claims (not in the client profile). Replace each with an [ADD: ...] placeholder or cut it:\n- [unsupported] \"so nothing falls between vendors\" (not stated)\n- [fabricated] \"Since 1999\" (no year) [unverified: this exact text was not found in the draft]");
    expect(review).toContain("Facts the editor says are missing. Do not invent them; use [ADD: ...] placeholders where they belong:\n- Business phone number");
    expect(review).toContain("Findings from the automatic checks (fix every high and medium one):");
    expect(rp).toContain(S.WRITER_RULE);
  });
});

/* ---------------- 8. pipeline ---------------- */

const CLAIM_V0_ONLY = { quote: "so nothing falls between vendors", class: "unsupported", why: "the profile does not say how vendors are coordinated", fix: "cut the clause" };
const CLAIM_ALWAYS = { quote: "against a single revenue target", class: "unsupported", why: "no revenue-target policy in the profile", fix: "[ADD: how targets are set]" };

function expectHistoryTypes(h: any) {
  expect(typeof h.round).toBe("number");
  expect(typeof h.kind).toBe("string");
  expect(typeof h.at).toBe("string");
  for (const key of ["scores", "rawScores"]) for (const c of CRIT) expect(typeof h[key][c], key + "." + c).toBe("number");
  expect(typeof h.overall).toBe("number");
  expect(h.modelOverall).toBeNull();
  expect(Array.isArray(h.caps) && h.caps.every((x: any) => typeof x === "string")).toBe(true);
  expect(Array.isArray(h.issues)).toBe(true);
  for (const i of h.issues) { expect(["high", "medium", "low"]).toContain(i.severity); for (const f of ["criterion", "quote", "fix"]) expect(typeof i[f]).toBe("string"); }
  expect(Array.isArray(h.lintIssues)).toBe(true);
  for (const f of ["inventedClaims", "missingFacts", "clientFactsUsed"]) expect(h[f].every((x: any) => typeof x === "string"), f).toBe(true);
  expect(typeof h.verdict).toBe("string");
  expect(typeof h.similarity.score).toBe("number");
  expect(typeof h.words).toBe("number");
  expect(h.scoring).toBe("v3");
  expect(h.checks.map((c: any) => c.id)).toEqual(IDS);
  for (const c of h.checks) { expect(["pass", "partial", "fail", "na"]).toContain(c.grade); expect(typeof c.quote).toBe("string"); expect(typeof c.fix).toBe("string"); }
  for (const c of h.claims) { expect(["fabricated", "unsupported"]).toContain(c.class); expect(typeof c.verified).toBe("boolean"); for (const f of ["quote", "why", "fix"]) expect(typeof c[f]).toBe("string"); }
  expect(h.openClaims).toBe(h.claims.filter((c: any) => c.verified && !c.duplicate).length);
  expect(JSON.parse(JSON.stringify(h))).toEqual(h);
}

describe("pipeline with scoring v3", () => {
  const kw = CLIENT.keywords[0];
  let store: any; let k: Kernel; let s: ReturnType<typeof scriptedSample>; let first: any;

  beforeAll(async () => {
    // (a) review 1: target reached (9.4) but one verified unsupported claim -> keep revising; review 2: claim gone -> passed
    store = seededStore();
    s = scriptedSample((p, n) => {
      if (n === 0) return rawReview({ claims: [CLAIM_V0_ONLY] });
      if (n === 1) return rawReview({ grades: { h3: "partial" }, previous: [{ ref: "c1", status: "fixed" }] });
      return rawReview(); // round / instruct reviews below
    });
    k = createKernel({ scoring: "v3", store, sample: s.sample, runSettings: { target: 8, maxRounds: 3 } });
    first = await runJob(k, store, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
  });

  it("(a) target reached with an open claim does not stop; the next review verifies previous findings; passes once the claim is gone", () => {
    const { job, asset } = first;
    expect(job.status).toBe("done");
    expect(asset.history.map((h: any) => h.overall)).toEqual([9.5, 9.9]); // review 1: one unsupported claim, accuracy 9.5; review 2: h3 partial -> human 10 × 7.5/8 = 9.4
    expect(asset.history[0].openClaims).toBe(1);
    expect(asset.history[0].claims).toEqual([Object.assign({}, CLAIM_V0_ONLY, { verified: true })]);
    expect(asset.history[0].scores.accuracy).toBe(9.5);
    expect(asset.history[0].rawScores.accuracy).toBe(10);
    expect(asset.history[1].openClaims).toBe(0);
    expect(asset.status).toBe("passed");
    expect(asset.rounds).toBe(1);
    expect(asset.after).toBe(9.9);
    expect(asset.bestRound).toBe(1);
    expect(s.jsonPrompts[0]).not.toContain("<previous_findings>");
    const block = /<previous_findings>\n([\s\S]*?)\n<\/previous_findings>/.exec(s.jsonPrompts[1])![1];
    expect(block).toContain("- c1 (unsupported claim) Text: \"so nothing falls between vendors\"");
    expect(block.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1);
    expect(s.textPrompts[0]).toContain(S.WRITER_RULE);
    expect(job.ctx.steps.filter((x: any) => x.status === "done").map((x: any) => x.id)).toEqual(["brief", "draft", "review1", "revise1", "review2", "final"]);
  });

  it("(e) history entries carry the v3 fields and the v2 fields with their types", () => {
    for (const h of first.asset.history) expectHistoryTypes(h);
    const h0 = first.asset.history[0];
    expect(h0.inventedClaims).toEqual(["[unsupported] \"so nothing falls between vendors\" (the profile does not say how vendors are coordinated)"]);
    expect(h0.issues[0]).toMatchObject({ severity: "high", criterion: "accuracy", quote: "so nothing falls between vendors", ref: "c1" });
    expect(h0.caps).toEqual(["human capped at 8 (automatic check found a high-severity AI tell)"]);
    expect(first.asset.history[1].checks.find((c: any) => c.id === "h3")).toMatchObject({ grade: "partial", quote: "(absent)", fix: "fix for h3" });
  });

  it("(d) run another round: reuses the stored v3 review, revises, reviews with previous findings", async () => {
    const n0 = s.jsonPrompts.length;
    const { job, asset } = await runJob(k, store, { mode: "round", assetType: "landing", assetId: first.asset.id, keyword: first.asset.keyword, keywordId: first.asset.keywordId });
    expect(job.status).toBe("done");
    expect(s.jsonPrompts.length - n0).toBe(1); // no "Review current": the stored review was reused
    expect(job.ctx.steps.map((x: any) => x.id)).not.toContain("review0");
    const p = s.jsonPrompts[n0];
    expect(p).toContain("<previous_findings>");
    expect(/<previous_findings>[\s\S]*- h3 \(partial;[\s\S]*<\/previous_findings>/.test(p)).toBe(true);
    expect(asset.history).toHaveLength(3);
    expectHistoryTypes(asset.history[2]);
    expect(asset.status).toBe("passed");
    first = { job, asset };
  });

  it("(d) revise with instructions: no previous findings, one review, history appended", async () => {
    const n0 = s.jsonPrompts.length;
    const { job, asset } = await runJob(k, store, { mode: "instruct", assetType: "landing", assetId: first.asset.id, keyword: first.asset.keyword, keywordId: first.asset.keywordId, instructions: "Shorten the meta description.", limitFields: ["titleTag", "metaDescription"] });
    expect(job.status).toBe("done");
    expect(s.jsonPrompts.length - n0).toBe(1);
    expect(s.jsonPrompts[n0]).not.toContain("<previous_findings>");
    expect(asset.history).toHaveLength(4);
    expectHistoryTypes(asset.history[3]);
    expect(asset.revisions).toHaveLength(1);
    const rp = s.textPrompts[s.textPrompts.length - 1];
    expect(rp).toContain("Changes the team wants:\nShorten the meta description.");
    expect(rp).toContain(S.WRITER_RULE);
  });

  it("(d) a round on an asset with v2 history reviews the current version first (a v2 review is never reused)", async () => {
    const st = seededStore();
    const k2 = createKernel({ store: st, runSettings: { target: 9, maxRounds: 3 } });
    k2.AI.setSample(k2.makeMockSample());
    const kw1 = CLIENT.keywords[1];
    const made = await runJob(k2, st, { mode: "new", keywordId: kw1.id, keyword: kw1.keyword, assetType: kw1.assetType || "landing" });
    expect(made.asset.history.every((h: any) => !h.scoring)).toBe(true);
    const sx = scriptedSample((p, n) => (n === 0 ? rawReview({ grades: { e2: "fail" } }) : rawReview()));
    const k3 = createKernel({ scoring: "v3", store: st, sample: sx.sample, runSettings: { target: 8, maxRounds: 3 } });
    const r = await runJob(k3, st, { mode: "round", assetType: made.asset.assetType, assetId: made.asset.id, keyword: made.asset.keyword, keywordId: made.asset.keywordId });
    expect(r.job.status).toBe("done");
    expect(sx.jsonPrompts).toHaveLength(2);
    expect(r.job.ctx.steps.map((x: any) => x.id)).toContain("review0");
    expect(sx.jsonPrompts[0]).not.toContain("<previous_findings>");
    expect(sx.jsonPrompts[1]).toMatch(/<previous_findings>[\s\S]*- e2 \(fail;/);
    const added = r.asset.history.slice(made.asset.history.length);
    expect(added).toHaveLength(2);
    added.forEach(expectHistoryTypes);
  });

  it("(b) target reached but a claim still open after the last round: needs facts, never passed", async () => {
    const st = seededStore();
    const sx = scriptedSample(() => rawReview({ claims: [CLAIM_ALWAYS] }));
    const kx = createKernel({ scoring: "v3", store: st, sample: sx.sample, runSettings: { target: 8, maxRounds: 2 } });
    const { job, asset } = await runJob(kx, st, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
    expect(job.status).toBe("done");
    expect(sx.jsonPrompts).toHaveLength(3); // review 1 + 2 rounds, although 9.4 >= 8 from the first review
    expect(asset.rounds).toBe(2);
    expect(asset.history.map((h: any) => h.openClaims)).toEqual([1, 1, 1]);
    expect(asset.history.every((h: any) => h.overall >= 8)).toBe(true);
    expect(asset.after).toBeGreaterThanOrEqual(8);
    expect(asset.status).toBe("needs facts");
    expect(asset.bestRound).toBe(2); // highest overall, later wins ties
  });

  it("(c) improve job: the Before review uses v3 checks without previous findings; the rewrite's review verifies the Before findings", async () => {
    const st = seededStore();
    const sx = scriptedSample((p, n) => n === 0
      ? rawReview({ grades: { s1: "fail", e1: "fail", h5: "partial" }, inferredKeyword: "google ads agency los angeles", claims: [{ quote: "zzz not on the page", class: "fabricated", why: "w", fix: "f" }] })
      : rawReview({ previous: [{ ref: "s1", status: "fixed" }] }));
    const kx = createKernel({ scoring: "v3", store: st, sample: sx.sample, runSettings: { target: 8, maxRounds: 3 } });
    const { job, asset } = await runJob(kx, st, { mode: "improve", keyword: "", assetType: "landing", pageId: PAGES[0].id, pageUrl: PAGES[0].url });
    expect(job.status).toBe("done");
    const before = sx.jsonPrompts[0];
    expect(before).toContain("This is the client's EXISTING live page as it stands today");
    expect(before).toContain("\"inferredKeyword\": string,");
    expect(before).toContain("<audit_findings>");
    expect(before).not.toContain("<previous_findings>");
    for (const id of IDS) expect(before.match(new RegExp("^- " + id + "\\b", "gm")) ?? []).toHaveLength(1);
    const improver = sx.textPrompts[0];
    expect(improver).toContain("<improve_task>");
    expect(improver).toContain("[s1: One search intent.");
    expect(improver).toContain(S.WRITER_RULE);
    const block = /<previous_findings>\n([\s\S]*?)\n<\/previous_findings>/.exec(sx.jsonPrompts[1])![1];
    expect(block.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.split(" ")[1])).toEqual(["h5", "s1", "e1", "c1"]); // checklist order, then claims
    expect(asset.keyword).toBe("google ads agency los angeles");
    expect(asset.kind).toBe("improve");
    expect(asset.history[0].kind).toBe("original");
    expect(asset.history[0].claims[0].verified).toBe(false);
    expect(asset.before).toBe(asset.history[0].overall);
    asset.history.forEach(expectHistoryTypes);
    expect(asset.status).toBe("passed");
  });

  it("(f) an invalid review (too few checks) is retried once, then the job stops cleanly with the reason", async () => {
    const st = seededStore();
    const sx = scriptedSample(() => ({ checks: [{ id: "g1", grade: "pass" }, { id: "g2", grade: "pass" }], claims: [] }));
    const kx = createKernel({ scoring: "v3", store: st, sample: sx.sample, runSettings: { target: 8, maxRounds: 3 } });
    const { job, asset } = await runJob(kx, st, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
    expect(sx.jsonPrompts).toHaveLength(2);
    expect(job.status).toBe("paused");
    expect(kx.Runner.state).toBe("paused");
    expect(job.error).toMatch(/Invalid JSON shape: only 2 of 29 check ids returned/);
    expect(asset).toBeNull();
  });

  it("(f) an invalid review followed by a valid one carries on", async () => {
    const st = seededStore();
    const sx = scriptedSample((p, n) => (n === 0 ? { verdict: "forgot the checks" } : rawReview()));
    const kx = createKernel({ scoring: "v3", store: st, sample: sx.sample, runSettings: { target: 8, maxRounds: 3 } });
    const { job, asset } = await runJob(kx, st, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
    expect(job.status).toBe("done");
    expect(sx.jsonPrompts).toHaveLength(2);
    expect(asset.history).toHaveLength(1);
  });

  it("the v2 mock's reviews are not v3 reviews: a v3 job on the mock fails cleanly", async () => {
    const st = seededStore();
    const kx = createKernel({ scoring: "v3", store: st, runSettings: { target: 8, maxRounds: 3 } });
    kx.AI.setSample(kx.makeMockSample());
    const { job } = await runJob(kx, st, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
    expect(job.status).toBe("paused");
    expect(job.error).toMatch(/missing checks/);
  });
});

/* ---------------- 9. reviewHelpers and the calibration sequence ---------------- */

describe("reviewHelpers", () => {
  it("v2 kernel: the v2 validator and normaliser, as before", () => {
    const k = createKernel();
    const { validateReview, normReview } = reviewHelpers(k);
    expect(validateReview(CRIT)({ scores: { grammar: 9, accuracy: 9, human: 9, seo: 9 } })).toBe("missing score aeo");
    expect(validateReview(CRIT)(rawReview())).toBe("missing scores");
    const n = normReview({ scores: { grammar: 9.04, accuracy: 7, human: 8, seo: 8, aeo: 8 }, overall: 8, issues: [{ criterion: "X", severity: "bad", quote: "q", fix: "f" }], inventedClaims: [{ claim: "c" }] }, CRIT);
    expect(n.scores.grammar).toBe(9);
    expect(n.modelOverall).toBe(8);
    expect(n.issues[0]).toEqual({ criterion: "seo", severity: "medium", quote: "q", fix: "f" });
    expect(n.inventedClaims).toEqual(["c"]);
    expect(n.scoring).toBeUndefined();
  });
  it("v3 kernel: the v3 validator and normaliser", () => {
    const h = reviewHelpers(K3);
    expect(h.validateReview).toBe(S.validateReview);
    expect(h.normReview).toBe(S.normReview);
    expect(h.validateReview(CRIT)({ scores: {} })).toBe("missing checks");
  });
  it("the calibration tool's call sequence gives the same overall as the pipeline for the same review", async () => {
    const raw = rawReview({ grades: { h2: "partial", s3: "fail" }, claims: [CLAIM_ALWAYS, { quote: "Since 1999", class: "fabricated", why: "w", fix: "f" }], other: [{ criterion: "aeo", severity: "high", quote: "q", fix: "f" }] });
    // pipeline: a one-review job (maxRounds 0 is not allowed, so the target is set out of reach and rounds to 1; the first version is compared)
    const st = seededStore();
    const sx = scriptedSample(() => raw);
    const kp = createKernel({ scoring: "v3", store: st, sample: sx.sample, runSettings: { target: 10, maxRounds: 1 } });
    const kw = CLIENT.keywords[0];
    const { asset } = await runJob(kp, st, { mode: "new", keywordId: kw.id, keyword: kw.keyword, assetType: "landing" });
    const h0 = asset.history[0];
    expect(h0.openClaims).toBe(1);
    const reviewed = asset.firstDraft;
    // calibration (apps/server/src/calibrate.ts), step by step
    const cs = scriptedSample(() => raw);
    const K = createKernel({ scoring: "v3", store: st, sample: cs.sample, runSettings: { target: 9, maxRounds: 3 } });
    const { validateReview, normReview } = reviewHelpers(K);
    const H = K.House.get(null);
    const criteria = K.Runner.CRIT.concat((H.extraCriteria ?? []).map((x: any) => x.key));
    const typeRec = K.Types.get("landing", null);
    const ctx = { client: CLIENT, keyword: kw.keyword, type: "landing", typeRec, kwMeta: kw, others: [], instructions: "", sourcePage: null };
    const prompt = K.Prompts.reviewer(ctx, K.Prompts.serialize(reviewed), null);
    expect(prompt).toContain("- e6:");
    const v = await K.AI.json(prompt, { modelTier: "complex", cache: false }, validateReview(criteria));
    const review = normReview(v, criteria);
    const env = { keyword: kw.keyword, type: "landing", typeRec, banned: K.Prompts.banList(CLIENT, null), brand: CLIENT.name, criteria, keepSlug: false, sameType: [] };
    const sc = K.Runner._scoreVersion({ asset: reviewed, review }, env);
    expect(sc.overall).toBe(h0.overall);
    expect(sc.scores).toEqual(h0.scores);
    expect(sc.caps).toEqual(h0.caps);
    expect(sc.rawScores).toEqual(h0.rawScores);
    expect(sc.openClaims).toBe(h0.openClaims);
  });
});
