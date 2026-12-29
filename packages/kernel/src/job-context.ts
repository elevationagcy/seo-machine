/**
 * Job context (docs/PHASE-3-SPEC.md Part K): live-SERP summary in the brief, competitor texts in
 * the distinctness check, and YMYL mode, each as its own small set of asserted text patches on the
 * kernel source (the same mechanism as scoring-v3-patches.ts) plus its own added source file.
 *
 * - A feature's patches are applied only when its field is present. With no feature the source is
 *   returned untouched, for both scoring variants.
 * - The patched text depends only on (scoring, features), so it is cached. A job's own data
 *   (summary, competitor texts) is normalised here and handed to the kernel as data (__deps.jobContext).
 *
 * Internal module: imported by index.ts and by the tests, not re-exported from the package.
 */
import type { JobContext, ScoringVersion } from "./index.js";
import { countOccurrences, type SourcePatch } from "./scoring-v3-patches.js";

export type JobFeature = "serp" | "competitors" | "ymyl";
/** Fixed order: the order patches are applied in and the order in the variant key. */
export const JOB_FEATURES: readonly JobFeature[] = Object.freeze(["serp", "competitors", "ymyl"] as const);
/** The added source file of each feature, next to this module in src/ and dist/. */
export const JOB_FEATURE_FILES: Readonly<Record<JobFeature, string>> = Object.freeze({
  serp: "job-context-serp.js", competitors: "job-context-competitors.js", ymyl: "job-context-ymyl.js",
});

export const SERP_SUMMARY_MAX = 6_000;
export const COMPETITORS_MAX = 3;
export const COMPETITOR_TEXT_MAX = 40_000;

/** What the added sources read from __deps.jobContext. */
export interface JobData {
  serp: { summary: string } | null;
  competitors: ReadonlyArray<{ url: string; label: string; text: string }>;
  ymyl: boolean;
  /** null: no list was given by the caller (the client record's list, if any, is used). */
  approvedSources: ReadonlyArray<string> | null;
}

/* ---------------- the job's data ---------------- */

/** Cut without leaving half of a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

// Controls (not tab or newline), soft hyphen, zero-width, bidi and invisible "tag" characters: text a person would not see.
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;

/**
 * The SERP summary as it goes into the prompt. It holds text from competitor pages, so nothing in
 * it may look like markup: angle brackets (also look-alikes and HTML entities) become parentheses,
 * the block's own tag name and the ===FIELD=== markers of the output format are broken up, and
 * invisible characters are removed. At most SERP_SUMMARY_MAX characters, including the cut notice.
 */
export function cleanSerpSummary(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw
    .replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(INVISIBLE, "")
    .replace(/&(?:amp;)*(?:lt|#0*60|#x0*3c);?/gi, "(").replace(/&(?:amp;)*(?:gt|#0*62|#x0*3e);?/gi, ")")
    .replace(/[<\u02C2\u2039\u2329\u276C\u276E\u2770\u27E8\u3008\uFE64\uFF1C]/g, "(")
    .replace(/[>\u02C3\u203A\u232A\u276D\u276F\u2771\u27E9\u3009\uFE65\uFF1E]/g, ")")
    .replace(/live[\s_-]*serp[\s_-]*data/gi, "search data")
    .replace(/={3,}/g, "=")
    .replace(/\n{3,}/g, "\n\n").trim();
  if (s.length <= SERP_SUMMARY_MAX) return s;
  const notice = "\n[search data cut at " + SERP_SUMMARY_MAX + " characters]";
  return cut(s, SERP_SUMMARY_MAX - notice.length).trimEnd() + notice;
}

/** How a finding names the competitor page: host and path only, percent-encoded, so a URL can't carry prose into the reviser's prompt. */
function urlLabel(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "http:") return cut(u.origin + u.pathname, 200);
  } catch { /* not a URL */ }
  return "(address not readable)";
}

/** Read a caller's jobContext: empty fields count as absent, sizes are capped, nothing is shared with the caller's object. */
export function normaliseJobContext(jc: JobContext | null | undefined): { features: JobFeature[]; data: JobData } {
  const summary = cleanSerpSummary(jc?.serp?.summary);
  const competitors = (Array.isArray(jc?.competitors) ? jc.competitors : [])
    .filter((c) => c && typeof c.text === "string" && /[a-z0-9]/i.test(c.text))
    .slice(0, COMPETITORS_MAX)
    .map((c) => {
      const url = String(c.url ?? "");
      // The text is plain text. The check reads Markdown and drops punctuation anyway; dropping Markdown
      // characters first keeps a hostile page from making its Markdown patterns slow.
      return Object.freeze({ url, label: urlLabel(url), text: cut(c.text, COMPETITOR_TEXT_MAX).replace(/[\\`*_[\]()!]/g, " ") });
    });
  const data: JobData = Object.freeze({ serp: summary ? Object.freeze({ summary }) : null, competitors: Object.freeze(competitors), ymyl: !!jc?.ymyl,
    approvedSources: Array.isArray(jc?.approvedSources) ? Object.freeze(jc.approvedSources.map((x) => cut(String(x ?? "").replace(/[<>\u0000-\u001f]/g, " ").trim(), 200)).filter(Boolean).slice(0, 50)) : null });
  const on: Record<JobFeature, boolean> = { serp: !!data.serp, competitors: competitors.length > 0, ymyl: data.ymyl };
  return { features: JOB_FEATURES.filter((f) => on[f]), data };
}

/** Cache key of a kernel source: the scoring alone when no feature is on. */
export function variantKey(scoring: ScoringVersion, features: readonly JobFeature[]): string {
  return [scoring, ...JOB_FEATURES.filter((f) => features.includes(f))].join("+");
}

/* ---------------- the patches ---------------- */

const insertSource = (feature: JobFeature): SourcePatch => ({
  name: feature + "-insert-source",
  why: "Evaluates " + JOB_FEATURE_FILES[feature] + " in the v2 core's function scope, before 70-pipeline (whose patched lines, and the prompts at call time, use it).",
  anchor: "\n// ---- 70-pipeline ----\n",
  replace: (a, added) => "\n// ---- job context: " + feature + " (added source) ----\n" + added.replace(/\s*$/, "\n") + a,
});

export const JOB_CONTEXT_PATCHES: Readonly<Record<JobFeature, readonly SourcePatch[]>> = Object.freeze({
  serp: Object.freeze([
    insertSource("serp"),
    {
      name: "serp-brief-block",
      why: "brief() is what the writer, reviser, improver and both reviewers (v2 and v3) embed: the live-SERP section goes last in it.",
      anchor: "othersBlock(c, others) + \"\\n</other_assets>\",",
      replace: (a) => a + "\n      SerpBrief.block(),",
    },
  ] satisfies SourcePatch[]),
  competitors: Object.freeze([
    insertSource("competitors"),
    {
      name: "competitors-threshold",
      why: "CompetitorCheck uses the threshold v2 uses for the client's own assets; this asserts that it is still 0.35.",
      anchor: "if (sim.score >= 0.35) issues.push({ rule: \"distinct\", severity: \"high\", criterion: \"seo\",",
      replace: null,
    },
    {
      name: "competitors-check",
      why: "scoreVersion() compares the draft with each competitor text before it looks for high SEO issues, so v2's own SEO cap applies to the finding.",
      anchor: "    const rv = v.review;\n    const s = Object.assign({}, rv.scores);\n",
      replace: (a) => "    const competitorSimilarity = CompetitorCheck.check(v.asset.markdown, env, issues);\n" + a,
    },
    {
      name: "competitors-scored-field",
      why: "The scored version carries competitorSimilarity.",
      anchor: "words: lint.words, similarity: sim };",
      replace: () => "words: lint.words, similarity: sim, competitorSimilarity };",
    },
    {
      name: "competitors-history-field",
      why: "The history entry carries competitorSimilarity (left out for a version scored before the job had competitor texts).",
      anchor: "similarity: v.scored.similarity, words: v.scored.words,\n",
      replace: (a) => a + "        ...(v.scored.competitorSimilarity ? { competitorSimilarity: v.scored.competitorSimilarity } : {}),\n",
    },
  ] satisfies SourcePatch[]),
  ymyl: Object.freeze([
    insertSource("ymyl"),
    {
      name: "ymyl-approved-sources",
      why: "The YMYL rules allow only sources on the client's approved list, which v2's brief does not show.",
      anchor: "      \"<existing_pages>\\nThe client's live pages. Do not duplicate any of them;",
      replace: (a) => "      YmylMode.sourcesBlock(c),\n" + a,
    },
    {
      name: "ymyl-writer-rules",
      why: "writer(), reviser() and improver() read the fixed rules through rules(): the YMYL rules join them, above the editable house rules.",
      anchor: "const fixed = FIXED_RULES.map((r) => r.replace(\"{pageFacts}\", pageFacts));",
      replace: () => "const fixed = FIXED_RULES.map((r) => r.replace(\"{pageFacts}\", pageFacts)).concat(YmylMode.RULES);",
    },
    {
      name: "ymyl-reviewer-section",
      why: "The reviewer prompt gains the YMYL section right after the scoring instructions.",
      anchor: "      SCORING.replace(\"{pageFacts}\", pageFacts),\n",
      replace: (a) => a + "      YmylMode.REVIEWER,\n",
    },
    {
      name: "ymyl-review-labels",
      why: "A [YMYL ...] issue is stored as a high accuracy issue with the exact label first, whatever severity, criterion or spacing the model returned.",
      anchor: "    const n = normReview(v, criteria);\n",
      replace: () => "    const n = YmylMode.normaliseReview(normReview(v, criteria));\n",
    },
    {
      name: "ymyl-accuracy-cap",
      why: "Below 9 accuracy the overall can't exceed accuracy + 0.5 (replaces v2's below 8, accuracy + 1).",
      anchor: "if (s.accuracy < 8 && overall > s.accuracy + 1) { overall = s.accuracy + 1; capsApplied.push(\"overall capped at accuracy + 1 (accuracy below 8)\"); }",
      replace: () => "if (s.accuracy < 9 && overall > s.accuracy + 0.5) { overall = s.accuracy + 0.5; capsApplied.push(\"overall capped at accuracy + 0.5 (YMYL, accuracy below 9)\"); }",
    },
    {
      name: "ymyl-status",
      why: "While the kept version has a [YMYL uncited] or [YMYL author] issue the status is \"needs facts\", whatever the score.",
      anchor: "  function statusFor(best, env, truncated) {\n",
      replace: (a) => a + "    if (YmylMode.blocked(best)) return \"needs facts\";\n",
    },
    {
      name: "ymyl-round-reuse",
      why: "\"Run another round\" reuses the stored review of the best version. A review made without YMYL mode never looked for uncited claims, so it can't be reused here (the version is reviewed again).",
      anchor: "const reuse = !existing.edited && bestH && bestH.rawScores && ",
      replace: (a) => a + "bestH.ymyl === true && ",
    },
    {
      name: "ymyl-history-flag",
      why: "The history entry carries ymyl: true.",
      anchor: "      if (env.criteriaNames.length) e.criteria = env.criteriaNames;\n",
      replace: (a) => a + "      e.ymyl = true;\n",
    },
  ] satisfies SourcePatch[]),
});

function assertOnce(text: string, p: SourcePatch, where: string): void {
  const n = countOccurrences(text, p.anchor);
  if (n !== 1) {
    throw new Error(
      `job context patch "${p.name}": its anchor occurs ${n} times in ${where} (expected exactly once). ` +
        `The kernel source has changed; update packages/kernel/src/job-context.ts before using this feature. Anchor: ${JSON.stringify(p.anchor.slice(0, 120))}`,
    );
  }
}

/**
 * The kernel source with the given features. `source` is the v2 source, or the v3 source built from it.
 * With no features it is returned as it is. Throws naming the patch if any anchor is missing or ambiguous.
 */
export function applyJobContextPatches(
  source: string, features: readonly JobFeature[], added: Readonly<Partial<Record<JobFeature, string>>>,
  patches: Readonly<Record<JobFeature, readonly SourcePatch[]>> = JOB_CONTEXT_PATCHES,
): string {
  const on = JOB_FEATURES.filter((f) => features.includes(f));
  // Every anchor is checked against the unpatched source first, so nothing is half-applied.
  for (const f of on) {
    if (!added[f]?.trim()) throw new Error(`job context: the added source of "${f}" (${JOB_FEATURE_FILES[f]}) is missing`);
    for (const p of patches[f]) assertOnce(source, p, "the kernel source");
  }
  let out = source;
  for (const f of on) {
    for (const p of patches[f]) {
      assertOnce(out, p, "the partly patched source");
      if (!p.replace) continue;
      const i = out.indexOf(p.anchor);
      out = out.slice(0, i) + p.replace(p.anchor, added[f]!) + out.slice(i + p.anchor.length);
    }
  }
  return out;
}
