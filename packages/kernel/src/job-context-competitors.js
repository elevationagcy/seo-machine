/* ===== job context: competitor distinctness (docs/PHASE-3-SPEC.md Part K item 2) =====
 * Added source, only in kernels created with jobContext.competitors. A classic-script fragment
 * evaluated in the v2 core's function scope: src/job-context.ts inserts it before 70-pipeline and
 * patches scoreVersion() to call check(). The texts are per-job data from __deps; they go into
 * Lint.distinctness and nowhere else. Only the page's URL appears in a finding.
 */
const CompetitorCheck = (() => {
  const THRESHOLD = 0.35; // the same as v2's check against the client's own assets (asserted by patch "competitors-threshold")
  const pages = __deps.jobContext.competitors; // [{ url, label, text }]
  /** Similarity to each competitor page; pushes a high SEO issue for each one at or above the threshold. */
  function check(markdown, env, issues) {
    return pages.map((p) => {
      const score = Lint.distinctness(markdown, env.keyword, [{ id: p.url, keyword: "", markdown: p.text }], env.brand).score;
      if (score >= THRESHOLD) issues.push({ rule: "distinct-competitor", severity: "high", criterion: "seo", message: "Reads like a variant of a competitor's page, " + p.label + " (5-word shingle similarity " + score.toFixed(2) + "). Rewrite shared passages in this client's own words, around what is specific to this keyword.", quote: "" });
      return { url: p.url, score };
    });
  }
  return Object.freeze({ check });
})();
