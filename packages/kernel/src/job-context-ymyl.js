/* ===== job context: YMYL mode (docs/PHASE-3-SPEC.md Part K item 3; build prompt 8.1) =====
 * Added source, only in kernels created with jobContext.ymyl (scoring v2 only). A classic-script
 * fragment evaluated in the v2 core's function scope: src/job-context.ts inserts it before
 * 70-pipeline and patches the prompts and the pipeline to call it.
 */
const YmylMode = (() => {
  const UNCITED = "[YMYL uncited]", AUTHOR = "[YMYL author]";

  /** Added to the fixed rules (writer, reviser and improver read them through rules()). */
  const RULES = Object.freeze([
    "YMYL author: this is a \"your money or your life\" page, so it names one expert author. Take the person's name, role and credentials only from the founders (Founders and people) field of the client profile, exactly as written there; never add a degree, licence, title or year that field does not state. Put the byline on its own line directly under the H1 (\"By Name, Role, credentials\"), also when the asset type's page order does not mention one. If the field names no person, or gives no credentials for them, write [ADD: what is needed] in the byline for the missing part.",
    "YMYL author schema: when this asset type outputs schema and the profile names the author, mark the author up as a Person with name, jobTitle and sameAs, leaving out jobTitle or sameAs when the profile does not supply it. Use the author property of the Article; if this asset type has no Article, add one WebPage object carrying the author to the JSON-LD array (allowed on YMYL pages in addition to the types in the brief). Never put [ADD: ...] inside JSON.",
    "YMYL citations: every regulatory, legal, medical or compliance claim cites its source right where it is made, as a Markdown link or by naming the document. The only sources allowed are those in <approved_sources> and the client's own documents given in the brief. Your own knowledge, search results and competitor pages are never sources, the page being improved is not a source for itself, and you never write a source URL the brief does not give you. This also applies to claims kept from an existing page or an earlier draft.",
    "YMYL specifics: never state a date, deadline, fee or requirement unless it comes from such a cited source. If a needed fact or its source is missing, write [ADD: what is needed] in place of the claim; do not leave the uncited claim standing beside the placeholder. The labels " + UNCITED + " and " + AUTHOR + " in a review are notes to you: never copy them into the asset.",
  ]);

  /** Added to the reviewer prompt, after the scoring instructions. */
  const REVIEWER = [
    "YMYL review (this is a \"your money or your life\" page; these rules are added to the scoring above, and the stricter rule wins):",
    "- Judge the page against Google's expectations for YMYL pages: experience, expertise, authoritativeness and, above all, trust. Would a careful reader know who wrote it, why that person is qualified, and where each consequential statement comes from?",
    "- Uncited claims: every regulatory, legal, medical or compliance claim, and every date, deadline, fee or requirement, must cite a source listed in <approved_sources> or one of the client's own documents given in the brief. List each one that does not as its own issue, with criterion \"accuracy\", severity \"high\", the exact claim as quote, and a fix that begins with exactly " + UNCITED + " and then says which source is needed or gives the replacement text. Do this even when you believe the claim is true. A source outside those two places does not count, and neither do search results or competitor pages.",
    "- Author: the page must name an expert author in a byline, with credentials that match the founders (Founders and people) field of the client profile. If the author is missing, is a placeholder, has no credentials that show expertise in this topic, or has credentials the profile does not state, add one issue with criterion \"accuracy\", severity \"high\" and a fix that begins with exactly " + AUTHOR + " and then says what is needed.",
    "- An [ADD: ...] placeholder standing in place of a whole claim is correct and is not an uncited claim. A claim still stated beside a placeholder for its source is uncited.",
    "- If you list any " + UNCITED + " or " + AUTHOR + " issue, accuracy is below 9.",
  ].join("\n");

  /** The owner's approved source list from the client record, for the brief. */
  function sourcesBlock(c) {
    // The owner's list from config/owner.yaml wins when the caller gave one (even an empty one): the client record can be edited by editors.
    const given = __deps.jobContext && __deps.jobContext.approvedSources;
    const list = Array.isArray(given) ? given : [c.approvedSources, c.approvedSourceList, c.approved_source_list].map((v) => asArray(v)).find((a) => a.length) || [];
    const items = list.map((x) => (x && typeof x === "object" ? Object.values(x).filter((y) => y != null && y !== "").map(String).join(" | ") : String(x)).trim()).filter(Boolean);
    return "<approved_sources>\nThe only outside sources this client's pages may cite for regulatory, legal, medical or compliance claims.\n" +
      (items.length ? items.map((x) => "- " + x).join("\n") : "[none listed: only the client's own documents in this brief can be cited]") + "\n</approved_sources>";
  }

  const TAG = /\[\s*YMYL[\s:_-]*(uncited|author)\s*\]/i;
  const isBlocking = (i) => !!i && TAG.test(String(i.fix || ""));
  /** A tagged issue is always a high accuracy issue whose fix starts with the exact label, however the model wrote it. */
  function normaliseReview(rv) {
    rv.issues = rv.issues.map((i) => {
      const m = TAG.exec(i.fix);
      if (!m) return i;
      const rest = (i.fix.slice(0, m.index) + i.fix.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim();
      return Object.assign({}, i, { criterion: "accuracy", severity: "high", fix: (m[1].toLowerCase() === "author" ? AUTHOR : UNCITED) + (rest ? " " + rest : "") });
    });
    return rv;
  }
  /** True while the version's review has a [YMYL uncited] or [YMYL author] issue. */
  function blocked(v) { return asArray(v && v.review && v.review.issues).some(isBlocking); }

  return Object.freeze({ RULES, REVIEWER, sourcesBlock, normaliseReview, blocked });
})();
