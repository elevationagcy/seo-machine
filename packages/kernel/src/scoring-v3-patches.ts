/**
 * Scoring v3 (docs/SCORING-V3.md section 8): the v3 kernel variant is the verbatim v2 source
 * (dist/kernel-source.js) plus src/scoring-v3.js, joined by a few small text patches.
 *
 * Every patch names an anchor that must occur exactly once in the v2 source, so a change to the
 * v2 files can never produce a half-patched kernel: building the v3 variant stops with an Error
 * naming the patch. Patches only redirect control to ScoringV3 (defined in scoring-v3.js); the
 * logic lives there. Entries with `replace: null` change nothing: they assert that something the
 * added source relies on is still there.
 *
 * Internal module: imported by index.ts and by the tests, not re-exported from the package.
 */

export interface SourcePatch {
  /** Short name used in error messages and reports. */
  name: string;
  /** Why the patch is needed. */
  why: string;
  /** Text that must occur exactly once in the v2 source. */
  anchor: string;
  /** New text for the anchor (given the v3 added source), or null for an assert-only entry. */
  replace: ((anchor: string, v3Source: string) => string) | null;
}

export const V3_PATCHES: readonly SourcePatch[] = Object.freeze([
  {
    name: "fixed-rules-present",
    why: "scoring-v3.js appends the v3 writer rule to FIXED_RULES, which writer(), reviser() and improver() read through rules().",
    anchor: "const FIXED_RULES = [",
    replace: null,
  },
  {
    name: "prompts-reviewer-present",
    why: "scoring-v3.js replaces Prompts.reviewer (every call site goes through the Prompts object) and uses Prompts.brief and Prompts.serialize.",
    anchor: "  return { brief, writer, reviewer, reviser, improver, continuation, keywordSuggest, extract, serialize, parse,",
    replace: null,
  },
  {
    name: "install-runner-overrides",
    why: "validateReview, normReview, scoreVersion, issuesText and statusFor are private to the Runner closure; this rebinds them to the v3 versions (which wrap the v2 ones where v2 behaviour is kept). Placed before runJob and before the Runner's export of _scoreVersion/_statusFor, so those export the v3 versions.",
    anchor: "  /* ---- the job ---- */\n  async function runJob(job) {",
    replace: (a) => "  ;({ validateReview, normReview, scoreVersion, issuesText, statusFor } = ScoringV3.install({ CRIT, validateReview, normReview, scoreVersion, issuesText, statusFor })); // scoring v3\n" + a,
  },
  {
    name: "round-reuse",
    why: "\"Run another round\" reuses the stored review of the best version instead of reviewing it again. In v3 only a stored v3 review may be reused (a v2 review has no checks or claims), and it must be rebuilt with its checks and claims.",
    anchor:
      "        const reuse = !existing.edited && bestH && bestH.rawScores && criteria.every((c) => typeof bestH.rawScores[c] === \"number\");\n" +
      "        const v = { asset: clone(existing.final), kind: \"current\", round: existing.rounds || 0, review: null, seeded: true };\n" +
      "        if (reuse) {\n" +
      "          v.review = { scores: bestH.rawScores, modelOverall: bestH.modelOverall, issues: bestH.issues || [], inventedClaims: bestH.inventedClaims || [], missingFacts: bestH.missingFacts || [], clientFactsUsed: bestH.clientFactsUsed || [], verdict: bestH.verdict || \"\" };",
    replace: () =>
      "        const reuse = ScoringV3.canReuse(existing, bestH, criteria);\n" +
      "        const v = { asset: clone(existing.final), kind: \"current\", round: existing.rounds || 0, review: null, seeded: true };\n" +
      "        if (reuse) {\n" +
      "          v.review = ScoringV3.reviewFromHistory(bestH);",
  },
  {
    name: "loop-review-previous-findings",
    why: "Reviews inside the round loop get <previous_findings>: the failed/partial checks and claims of the version the reviser just revised. The existing-page review and the instruct review are other call sites and stay without it.",
    anchor: "v.review = await reviewCall(Prompts.reviewer(bctx, Prompts.serialize(v.asset), settings), job.mode === \"round\"",
    replace: () => "v.review = await reviewCall(Prompts.reviewer(bctx, Prompts.serialize(v.asset), settings, ScoringV3.reviewerOpts(ctx, v)), job.mode === \"round\"",
  },
  {
    name: "loop-open-claims",
    why: "Open claims gate: the loop keeps revising while openClaims > 0 and rounds remain, even when the overall has reached the target.",
    anchor: "      if (!mustRevise && v.scored.overall >= target) break;",
    replace: () => "      if (!mustRevise && v.scored.overall >= target && !ScoringV3.keepRevising(v)) break;",
  },
  {
    name: "history-fields",
    why: "History entries gain scoring, checks, claims (with verified) and openClaims, and carry v3-derived issues and inventedClaims in the v2 fields.",
    anchor: "      if (env.criteriaNames.length) e.criteria = env.criteriaNames;\n      return e;",
    replace: () => "      if (env.criteriaNames.length) e.criteria = env.criteriaNames;\n      ScoringV3.historyEntry(e, v);\n      return e;",
  },
  {
    name: "insert-v3-source",
    why: "Evaluates scoring-v3.js in the same function scope as the v2 core, after 00-kb..60-sampler (which it uses) and before 70-pipeline (whose patched lines call it).",
    anchor: "\n// ---- 70-pipeline ----\n",
    replace: (a, v3) => "\n// ---- scoring-v3 (added source, v3 variant only) ----\n" + v3.replace(/\s*$/, "\n") + a,
  },
]);

export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

function assertOnce(text: string, p: SourcePatch, where: string): void {
  const n = countOccurrences(text, p.anchor);
  if (n !== 1) {
    throw new Error(
      `scoring v3 patch "${p.name}": its anchor occurs ${n} times in ${where} (expected exactly once). ` +
        `The v2 kernel source has changed; update packages/kernel/src/scoring-v3-patches.ts before using scoring v3. Anchor: ${JSON.stringify(p.anchor.slice(0, 120))}`,
    );
  }
}

/** The v3 kernel source: v2 source + added source, patched. Throws naming the patch if any anchor is missing or ambiguous. */
export function applyV3Patches(v2Source: string, v3Source: string, patches: readonly SourcePatch[] = V3_PATCHES): string {
  if (!v3Source || !v3Source.includes("const ScoringV3 =")) throw new Error("scoring v3: the added source (scoring-v3.js) is missing or does not define ScoringV3");
  // Every anchor is checked against the untouched v2 source first, so the error names the first broken patch
  // and nothing is half-applied.
  for (const p of patches) assertOnce(v2Source, p, "the v2 kernel source");
  let out = v2Source;
  for (const p of patches) {
    if (!p.replace) continue;
    assertOnce(out, p, "the partly patched source");
    const i = out.indexOf(p.anchor);
    out = out.slice(0, i) + p.replace(p.anchor, v3Source) + out.slice(i + p.anchor.length);
  }
  return out;
}
