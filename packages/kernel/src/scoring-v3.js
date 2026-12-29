/* ===== scoring v3: checklist scoring with a claims ledger (docs/SCORING-V3.md, D-043) =====
 * Added source for the v3 kernel variant only; the v2 variant never sees this file.
 *
 * It is a classic-script fragment, evaluated inside the same function scope as the verbatim
 * v2 core: src/scoring-v3-patches.ts inserts it just before 70-pipeline, so everything from
 * 00-kb to 60-sampler (House, Prompts, Lint, KBX, PRECEDENCE, FIXED_RULES, round1, asArray, ...)
 * is in scope. The pipeline's own functions (validateReview, normReview, scoreVersion,
 * issuesText, statusFor) live inside the Runner closure; a one-line patch there hands the v2
 * versions to install() and rebinds the names to the v3 versions returned here.
 *
 * Division of work:
 *   normReview(v, criteria)  review JSON -> checks, claims, otherIssues and the per-criterion
 *                            scores the review alone determines (checks minus otherIssues
 *                            penalty). Needs no asset.
 *   scoreVersion(v, env)     verifies claim quotes against v.asset, applies the claims ledger
 *                            to accuracy, then runs v2's scoreVersion unchanged for the caps.
 * So the calibration tool's sequence (reviewer -> AI.json(validateReview) -> normReview ->
 * Runner._scoreVersion) and the pipeline compute the same numbers.
 */
const ScoringV3 = (() => {
  const CRIT5 = ["grammar", "accuracy", "human", "seo", "aeo"];
  const CRITERION_OF = { g: "grammar", a: "accuracy", h: "human", s: "seo", e: "aeo" };
  const GROUPS = [
    ["grammar", "Grammar and clarity"],
    ["accuracy", "Accuracy (the claims ledger is applied on top)"],
    ["human", "Sounds human"],
    ["seo", "SEO"],
    ["aeo", "AEO"],
  ];
  const chk = (id, weight, graded, text) => Object.freeze({ id, criterion: CRITERION_OF[id[0]], weight, graded, text });
  /** The checklist, in spec order (section 4). graded = the ★ checks, where a pass must quote the passage that earns it. */
  const CHECKS = Object.freeze([
    chk("g1", 1, false, "One idea per sentence. No run-ons, no fragments that confuse."),
    chk("g2", 1, false, "Every heading says what its section answers. No clever or vague headings."),
    chk("g3", 1, false, "No typos, agreement, tense or punctuation errors. US spelling throughout."),
    chk("g4", 1, false, "No filler openers, padding or repeated points."),
    chk("g5", 1, false, "Plain words the customer uses. Any jargon is explained where it first appears."),
    chk("g6", 1, false, "All fields complete and clean: no broken Markdown, links, or leftover notes to self."),
    chk("a1", 1, false, "Every client result carries its period and basis as the profile gives them."),
    chk("a2", 1, false, "No guarantees or absolute promises. Uncertain things are hedged."),
    chk("a3", 1, false, "Every [ADD: ...] placeholder says exactly what is needed, specifically enough for the owner to fill it. Judge the placeholders only: statements that should have been placeholders are listed under claims, not failed here. A page with no placeholders passes."),
    chk("a4", 1, false, "Business name, people, address, phone, prices and service area match the profile exactly wherever they appear (including schema)."),
    chk("h1", 2, false, "No AI tells: em dashes, contrast constructions (\"it's not X, it's Y\", \"don't X, do Y\"), banned words and phrases from the brief, stacked triplets."),
    chk("h2", 2, true, "Swap test: no paragraph could sit unchanged on a competitor's site. Fail names the worst paragraph."),
    chk("h3", 1, false, "Sentence and paragraph lengths vary. No uniform list cadence."),
    chk("h4", 1, false, "Written to one reader in one situation, not to \"businesses\"."),
    chk("h5", 1, true, "Specific details, numbers or opinions from the profile carry the page, not adjectives."),
    chk("h6", 1, false, "The opening and the close are specific to this page. No generic opener or sign-off."),
    chk("s1", 2, false, "One search intent. Title and H1 match the keyword in the searcher's words, are unique and not stuffed."),
    chk("s2", 2, false, "The asset type's requirements in the brief are met: keyword placement, length, required sections."),
    chk("s3", 1, false, "Meta description and slug are unique, clean and within the type's limits."),
    chk("s4", 2, true, "Specific to this keyword: if the city or service were swapped it would not still read true."),
    chk("s5", 1, false, "Internal links to services, proof and contact, with descriptive anchors. Descriptive alt text."),
    chk("s6", 1, false, "Schema is valid JSON-LD, uses only the types the brief allows, matches the visible content, and the name, address and phone are exact."),
    chk("s7", 1, false, "One clear primary call to action, worded the same way each time it appears."),
    chk("e1", 2, false, "The first one or two sentences answer the main question directly."),
    chk("e2", 2, false, "Question headings are ones customers really ask, each answered in the first sentence under it."),
    chk("e3", 1, false, "Each answer makes sense lifted out on its own."),
    chk("e4", 1, false, "Entities are explicit in the text: business, service, area, people, credentials."),
    chk("e5", 1, false, "Steps, costs and comparisons are in lists or tables."),
    chk("e6", 1, false, "Proof is attributable: named clients, periods, and links to third-party proof where the profile has them."),
  ]);
  const BY_ID = {};
  CHECKS.forEach((c) => { BY_ID[c.id] = c; });
  const GRADE_VALUE = { pass: 1, partial: 0.5, fail: 0 }; // "na" is left out of the sums
  const GRADES = ["pass", "partial", "fail", "na"];
  const CLASSES = ["fabricated", "unsupported", "stretch"]; // "stretch" added in v3.2 (D-050)
  const SEVERITIES = ["high", "medium", "low"];
  const SEV_RANK = { high: 0, medium: 1, low: 2 };

  /** Section 6: the one rule writers, revisers and improvers gain in v3 (a fixed rule). */
  const WRITER_RULE = "Statements about how this business works (its scope, process, policy, team, terms) are facts. If the profile does not say it, leave it out or write [ADD: what is needed]. General statements about the industry are fine, written as general statements, not as things 'we' do.";

  const str = (x, max) => (x == null ? "" : typeof x === "string" ? x : typeof x === "number" || typeof x === "boolean" ? String(x) : "").trim().slice(0, max);
  const isObj = (x) => !!x && typeof x === "object" && !Array.isArray(x);
  const normId = (x) => String(x == null ? "" : x).trim().toLowerCase();
  const normWord = (x) => (typeof x === "string" ? x.trim().toLowerCase() : "");

  /* ---------- review JSON: tolerant reading ---------- */

  /** checks as an array, or as an object keyed by id ({"g1": {...}} or {"g1": "pass"}); null when absent. */
  function checksList(c) {
    if (Array.isArray(c)) return c;
    if (isObj(c)) return Object.keys(c).map((id) => (isObj(c[id]) ? Object.assign({}, c[id], { id }) : { id, grade: c[id] }));
    return null;
  }
  /** Distinct known check ids present in a raw review (for validation). */
  function idsReturned(v) {
    const list = checksList(v && v.checks) || [];
    const ids = new Set();
    for (const x of list) if (isObj(x) && BY_ID[normId(x.id)]) ids.add(normId(x.id));
    return ids;
  }

  /** Section 5: invalid if not an object, no checks, or fewer than half of the check ids. Then AI.json retries once. */
  function validateReview(criteria) { // eslint-disable-line no-unused-vars
    return (v) => {
      if (!isObj(v)) return "not an object";
      if (!checksList(v.checks)) return "missing checks";
      const n = idsReturned(v).size;
      if (n * 2 < CHECKS.length) return "only " + n + " of " + CHECKS.length + " check ids returned (at least half are required)";
      return "";
    };
  }

  function normIssue(i, criteria) {
    const crit = normWord(i.criterion);
    const sev = normWord(i.severity);
    // Same defaults as v2's normReview: an unknown criterion counts as seo, an unknown severity as medium.
    return { criterion: criteria.includes(crit) ? crit : "seo", severity: SEVERITIES.includes(sev) ? sev : "medium", quote: str(i.quote, 400), fix: str(i.fix, 600) };
  }
  function normClaim(x) {
    if (typeof x === "string") return x.trim() ? { quote: x.trim().slice(0, 400), class: "unsupported", why: "", fix: "", note: "given as plain text: treated as unsupported" } : null;
    if (!isObj(x)) return null;
    const cls = normWord(x.class != null ? x.class : x.type);
    const c = { quote: str(x.quote != null ? x.quote : x.text, 400), class: CLASSES.includes(cls) ? cls : "unsupported", why: str(x.why, 400), fix: str(x.fix, 600) };
    if (!CLASSES.includes(cls)) c.note = "class " + JSON.stringify(x.class == null ? null : x.class) + " is not fabricated, unsupported or stretch: treated as unsupported";
    return c;
  }
  function normPrevStatus(s) {
    const w = normWord(s).replace(/[\s-]+/g, "_");
    if (w === "fixed") return "fixed";
    if (w === "not_fixed" || w === "unfixed") return "not_fixed";
    if (w === "partly_fixed" || w === "partially_fixed" || w === "partial") return "partly_fixed";
    return "unknown";
  }
  const strs = (a) => asArray(a).map((x) => (typeof x === "string" ? x : (x && (x.claim || x.text || x.fact)) || JSON.stringify(x))).filter(Boolean);

  /* ---------- the maths (section 5), pure ---------- */

  /** 10 × Σ(weight × grade) / Σ(weight) over the criterion's checks; "na" left out; all "na" scores 10. Unrounded. */
  function scoreChecks(checks, criterion) {
    let num = 0, den = 0;
    // "na" is for the odd check that can't apply to an asset type. If more than half of a criterion's
    // weight is marked na, the na grades count as fail, so a reviewer can't score a criterion 10 by skipping it.
    let naW = 0, allW = 0;
    for (const c of checks) { const d = BY_ID[c.id]; if (d && d.criterion === criterion) { allW += d.weight; if (c.grade === "na") naW += d.weight; } }
    const naCounts = naW * 2 > allW;
    for (const c of checks) {
      const def = BY_ID[c.id];
      if (!def || def.criterion !== criterion || (c.grade === "na" && !naCounts)) continue;
      const g = GRADE_VALUE[c.grade] != null ? GRADE_VALUE[c.grade] : 0;
      num += def.weight * g; den += def.weight;
    }
    return den ? (10 * num) / den : 10;
  }
  /** min(2, 0.5 × high + 0.2 × medium) from otherIssues for the criterion (low = 0). */
  function otherPenalty(otherIssues, criterion) {
    let high = 0, medium = 0;
    for (const i of otherIssues || []) if (i && i.criterion === criterion) { if (i.severity === "high") high++; else if (i.severity === "medium") medium++; }
    return Math.min(2, 0.5 * high + 0.2 * medium);
  }
  /** score = max(0, checkScore − otherPenalty), one decimal. */
  function criterionScore(checks, otherIssues, criterion) {
    return round1(Math.max(0, scoreChecks(checks, criterion) - otherPenalty(otherIssues, criterion)));
  }
  /** The claims ledger on accuracy: −1.0 per unsupported (at most −4); fabricated caps at 5 − 0.5 × (F − 1); floor 2 with F ≥ 1, else 0. */
  function accuracyFromLedger(base, F, U, S) {
    // v3.1 (D-048): 0.5 per unsupported claim, at most 3. The first rule (1.0 each, at most 4) stacked with
    // failed accuracy checks and the accuracy + 1 cap and put pages with no fabricated fact at about 1 out of 10.
    let a = base - Math.min(3, 0.5 * U) - Math.min(1, 0.2 * (S || 0)); // v3.2: a stretch costs 0.2, at most 1
    if (F >= 1) a = Math.min(a, 5 - 0.5 * (F - 1));
    a = F >= 1 ? Math.max(2, a) : Math.max(0, a);
    return round1(a);
  }

  /* ---------- quote verification ---------- */
  const SINGLE_Q = /[\u2018\u2019\u201A\u201B\u2032\u0060\u00B4]/g;
  const DOUBLE_Q = /[\u201C\u201D\u201E\u201F\u2033\u00AB\u00BB]/g;
  /** case-insensitive, whitespace collapsed, straight and curly quotes the same. */
  function normText(s) {
    return String(s == null ? "" : s).replace(SINGLE_Q, "'").replace(DOUBLE_Q, "\"").replace(/\s+/g, " ").trim().toLowerCase();
  }
  /** Markdown emphasis, inline code and link syntax removed, so a quote of the visible text matches. */
  function stripMd(s) {
    return String(s == null ? "" : s).replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1").replace(/\*\*|__|[*`]/g, "");
  }
  /** Everything the reviewer saw of the draft: all fields, as Prompts.serialize lays them out. */
  function draftText(asset) {
    if (typeof asset === "string") return asset;
    try { return Prompts.serialize(asset || {}); } catch (e) { return Object.values(asset || {}).map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n"); }
  }
  function haystacks(asset) {
    const t = draftText(asset);
    return [normText(t), normText(stripMd(t))];
  }
  const ELLIPSIS = /^(?:\.{3,}|\u2026)\s*|\s*(?:\.{3,}|\u2026)$/g;
  /** Is the quote in the draft? (section 5: plus a leading/trailing ellipsis trimmed for quotes of 12+ characters) */
  function quoteInDraft(quote, hay) {
    let q = normText(quote);
    // one pair of quotation marks wrapped around the whole quote is not part of it
    if (q.length > 2 && /^["']/.test(q) && q[q.length - 1] === q[0]) q = q.slice(1, -1).trim();
    if (!q || q === "(absent)") return false;
    const cands = [q, normText(stripMd(q))];
    const trimmed = q.replace(ELLIPSIS, "").trim();
    // the 12-character minimum applies to what is left after trimming, so "... a ..." cannot match anywhere
    if (trimmed !== q && trimmed.length >= 12) cands.push(trimmed, normText(stripMd(trimmed)));
    return cands.some((c) => c && hay.some((h) => h.includes(c)));
  }
  /** Each claim with verified: true/false. A repeated quote counts once (marked duplicate; fabricated wins over unsupported). */
  function verifyClaims(claims, asset) {
    const hay = haystacks(asset);
    const out = (claims || []).map((c) => Object.assign({}, c, { verified: quoteInDraft(c.quote, hay) }));
    const firstByQuote = {};
    out.forEach((c, i) => {
      if (!c.verified) return;
      const key = normText(stripMd(c.quote)).replace(ELLIPSIS, "");
      const j = firstByQuote[key];
      if (j == null) { firstByQuote[key] = i; return; }
      if (c.class === "fabricated" && out[j].class !== "fabricated") { out[j].duplicate = true; firstByQuote[key] = i; } else c.duplicate = true;
    });
    return out;
  }
  function ledgerCounts(claims) {
    let F = 0, U = 0, S = 0, unverified = 0;
    for (const c of claims) {
      if (!c.verified) { unverified++; continue; }
      if (c.duplicate) continue;
      if (c.class === "fabricated") F++; else if (c.class === "stretch") S++; else U++;
    }
    return { F, U, S, unverified };
  }

  /* ---------- normReview: the review in v3 shape, with v2-shaped fields for the existing screens ---------- */
  function normReview(v, criteria) {
    if (!isObj(v)) v = {};
    criteria = criteria && criteria.length ? criteria : CRIT5;
    const notes = [];
    const got = {};
    for (const x of checksList(v.checks) || []) {
      if (!isObj(x)) continue;
      const id = normId(x.id);
      if (!BY_ID[id]) { if (id) notes.push("unknown check id " + JSON.stringify(id) + " ignored"); continue; }
      const g = normWord(x.grade);
      const e = { id, grade: GRADES.includes(g) ? g : "fail", quote: str(x.quote, 400), fix: str(x.fix, 600) };
      if (!GRADES.includes(g)) e.note = "grade " + JSON.stringify(x.grade == null ? null : x.grade) + " is not pass, partial, fail or na: counted as fail";
      else if (g === "pass" && BY_ID[id].graded && !e.quote) { e.grade = "partial"; e.note = "pass without the quoted passage this check requires: counted as partial"; }
      // v3.2 (D-050): a partial or fail must show its evidence. With no quote at all it is the reviewer's unease, not a finding.
      else if ((g === "partial" || g === "fail") && !e.quote) { e.given = g; e.grade = "pass"; e.note = g + " without a quote: not counted"; }
      const prev = got[id];
      if (!prev) { got[id] = e; continue; }
      // returned twice: the lower grade stands
      const val = (c) => (c.grade === "na" ? 2 : GRADE_VALUE[c.grade]);
      const keep = val(e) < val(prev) ? e : prev;
      keep.note = (keep.note ? keep.note + "; " : "") + "returned more than once: the lower grade counts";
      got[id] = keep;
    }
    const checks = CHECKS.map((c) => got[c.id] || { id: c.id, grade: "fail", quote: "", fix: "", note: "not returned by the reviewer: counted as fail", missing: true });
    checks.forEach((c) => { if (c.note) notes.push(c.id + ": " + c.note); });
    const claims = asArray(v.claims).map(normClaim).filter(Boolean);
    const otherIssues = asArray(v.otherIssues).filter(isObj).map((i) => normIssue(i, criteria));
    const scores = {};
    for (const c of CRIT5) scores[c] = criterionScore(checks, otherIssues, c);
    const extraIn = isObj(v.extraScores) ? v.extraScores : isObj(v.scores) ? v.scores : {};
    const extraScores = {};
    for (const k of criteria) {
      if (CRIT5.includes(k)) continue;
      const n = parseFloat(extraIn[k]);
      if (isFinite(n)) scores[k] = extraScores[k] = Math.max(0, Math.min(10, round1(n)));
      else { scores[k] = extraScores[k] = 0; notes.push("extra criterion " + k + " not scored by the reviewer: counted as 0"); }
    }
    const rv = {
      scoring: "v3",
      scores, modelOverall: null,
      checks, claims, otherIssues, extraScores,
      previous: asArray(v.previous).filter(isObj).map((p) => ({ ref: normId(p.ref), status: normPrevStatus(p.status) })).filter((p) => p.ref),
      missingFacts: strs(v.missingFacts), clientFactsUsed: strs(v.clientFactsUsed),
      inferredKeyword: typeof v.inferredKeyword === "string" ? v.inferredKeyword.trim().slice(0, 120) : "",
      verdict: String(v.verdict || "").slice(0, 400),
      notes,
    };
    // v2-shaped views (the Library screens and statusFor read these); claims not yet verified here
    rv.issues = issuesOf(rv, null);
    rv.inventedClaims = inventedOf(rv.claims);
    return rv;
  }

  /* ---------- what the reviser and the screens see ---------- */
  function claimLine(c) {
    return "[" + c.class + "] \"" + c.quote + "\"" + (c.why ? " (" + c.why + ")" : "") + (c.verified === false ? " [unverified: this exact text was not found in the draft]" : "");
  }
  /** v2-shaped issues: failed/partial checks (fail = high, partial = medium), every claim as a high accuracy issue, then otherIssues; most serious first. */
  function issuesOf(rv, verifiedClaims) {
    const out = [];
    for (const c of rv.checks || []) {
      const def = BY_ID[c.id];
      if (!def || c.missing || (c.grade !== "fail" && c.grade !== "partial")) continue;
      out.push({ criterion: def.criterion, severity: c.grade === "fail" ? "high" : "medium", quote: c.quote, fix: "[" + c.id + ": " + def.text + "] " + (c.fix || "(no fix given)"), ref: c.id });
    }
    const claims = verifiedClaims || rv.claims || [];
    claims.forEach((c, i) => {
      if (c.duplicate) return;
      out.push({ criterion: "accuracy", severity: c.class === "stretch" ? "low" : "high", quote: c.quote, fix: "[" + c.class + "] " + (c.why ? c.why + ". " : "") + (c.fix || "Replace it with an [ADD: what is needed] placeholder or cut it.") + (c.verified === false ? " [unverified: this exact text was not found in the draft]" : ""), ref: "c" + (i + 1) });
    });
    for (const o of rv.otherIssues || []) out.push({ criterion: o.criterion, severity: o.severity, quote: o.quote, fix: o.fix });
    return out.map((x, i) => [x, i]).sort((a, b) => (SEV_RANK[a[0].severity] - SEV_RANK[b[0].severity]) || a[1] - b[1]).map((p) => p[0]);
  }
  function inventedOf(claims) { return (claims || []).filter((c) => !c.duplicate).map(claimLine); }
  const openClaimsOf = (v) => (v && v.scored && v.scored.openClaims) || 0;

  /* ---------- reviewer prompt (sections 3, 4 and 6) ---------- */
  const DEFAULT_SCORE_SENTENCE = "Score each of the five criteria out of 10 and be very critical: 10 means a senior editor would publish it untouched; a typical competent first draft is a 6. Do not round up.";
  const DEFAULT_INVENTED_SENTENCE = "Check accuracy against the client profile: any fact, number, name or claim that is not in the profile is an invented claim and must be listed.";
  /** The agency's review prompt, kept, minus v2's scoring instructions that contradict the checklist. */
  function reviewPromptV3(p) {
    return String(p)
      .replace(DEFAULT_SCORE_SENTENCE, "Grade every check in the checklist below against what the check says, and back every partial or fail with the exact text that falls short.")
      .replace(DEFAULT_INVENTED_SENTENCE, "Check accuracy against the client profile: list every fabricated, unsupported or stretched claim, as defined below.")
      .replace(/\s*[;,]\s*a typical competent first draft is a 6(?=[.;,!]|\s*$)/gi, "")
      .replace(/(^|\s)a typical competent first draft is a 6\s*[.;,!]?/gi, "$1")
      .replace(/[ \t]{2,}/g, " ").trim();
  }
  function checklistText() {
    const out = ["The checklist (weight 1 unless shown; ★ = a pass must quote the passage that earns it):"];
    for (const [crit, label] of GROUPS) {
      out.push("", label + ":");
      for (const c of CHECKS) if (c.criterion === crit) out.push("- " + c.id + (c.graded ? " ★" : "") + (c.weight !== 1 ? " (weight " + c.weight + ")" : "") + ": " + c.text);
    }
    return out.join("\n");
  }
  function instructions(facts) {
    return [
      "How to review (checklist scoring; code computes every score from your grades, so do not return scores for the five criteria or an overall):",
      "- Every check id must be returned exactly once in checks, with grade \"pass\", \"partial\", \"fail\" or \"na\". A check left out counts as a fail.",
      "- quote is the exact text copied from the draft (at most 200 characters): for fail or partial, the text that shows the problem; for a pass on a check marked ★, the strongest passage that earns the pass. It may be empty for a pass on other checks, and is \"(absent)\" when the failure is that something is missing.",
      "- fix is required for fail and partial: the concrete replacement text or a precise instruction.",
      "- Grade each check against what it says, nothing more. \"pass\": the draft meets the check. \"partial\": it meets most of it, and you can quote the one passage that falls short. \"fail\": it plainly does not meet it, or the thing it requires is missing. \"na\" only when the check can't apply to this asset type.",
      "- A partial or fail without an exact quote from the draft (or \"(absent)\" for something missing) is not counted, so do not give one on a general impression. A competent draft passes most checks. If you are about to give partial to most of them, you are grading unease, not the checks: go back and keep only the ones you can point to.",
      "",
      checklistText(),
      "",
      "Claims (the claims list, applied on top of the accuracy checks):",
      "- claims lists only statements presented as fact about this business (or its clients, results, people, prices, places, credentials) that can't be traced to " + facts + ".",
      "- \"fabricated\": a specific hard fact. A number, name, date, year, price, credential, licence, award, review, client, or a result; also a real figure attached to the wrong channel, client, period or basis. Examples: a row labelled \"Meta\" carrying a spend figure the profile gives as total spend; \"clients include ADU builders\" when the profile lists that as a target niche.",
      "- \"unsupported\": a specific statement about how the business operates (scope, process, policy, team, terms) that the profile neither states nor directly implies. Examples: \"team members sit in the same room\"; \"landing pages are included as standard\"; \"fees are set by scope\".",
      "- \"stretch\": the profile says something close, and the page words it more strongly or more specifically. Example: the profile says content is produced in house; the page says \"our in-house team plans, films and edits every ad\". Low risk: it costs little and the owner confirms it at the fact check.",
      "- Not a claim, do not list: general statements about the industry or how marketing works; opinions and advice; call-to-action wording; a faithful paraphrase or summary of a profile fact; a reasonable everyday implication of a stated fact (the profile says \"in-house team of eight\", the page says \"our in-house team\"). If such a sentence is weak, it belongs under the human checks.",
      "- Also not claims: a suggested photo, image or screenshot (if it may not exist, say so in missingFacts); a difference of emphasis from the profile's wording, such as \"usually\" for \"often\" (if it overstates, fail check a2); another way of naming the service area the profile states.",
      "- The test for a claim: a customer could rely on the statement, and it could be untrue of this business. If either part fails, it is not a claim.",
      "- If your own reason for listing something would be \"the profile supports this\", \"the figures match\" or \"a general statement\", it is not a claim: leave it out.",
      "- [ADD: ...] placeholders are never claims. List what each needs in missingFacts.",
      "- For each claim, quote is the exact claim text copied character for character from one place in the draft (the shortest span that carries the claim, at most 200 characters; never paraphrase or join separate passages, because code checks that the quote is in the draft), why says what the profile does or does not say, and fix is the replacement text or the [ADD: ...] placeholder to use.",
      "",
      "Other fields:",
      "- otherIssues is for real problems no check covers. Don't repeat a failed check there. quote is the exact offending text (empty only for something missing); fix is the concrete replacement text or a precise instruction. high = blocks publishing; medium = clearly weakens the asset; low = polish.",
      "- clientFactsUsed: list every specific fact from the client profile that appears in the text (a named client result, a number, a named person, a process step, a place served, a differentiator). Generic statements do not count.",
      "- missingFacts: facts the team should add to the client profile to make this asset stronger, including what each [ADD: ...] placeholder needs.",
      "- verdict: at most 40 words.",
    ].join("\n");
  }
  function reviewSchema(extra, opts) {
    extra = extra || []; opts = opts || {};
    const crit = CRIT5.concat(extra.map((x) => x.key)).map((x) => "\"" + x + "\"").join("|");
    return [
      "{",
      "  \"checks\": [{\"id\": string, \"grade\": \"pass\"|\"partial\"|\"fail\"|\"na\", \"quote\": string, \"fix\": string}],",
      "  \"claims\": [{\"quote\": string, \"class\": \"fabricated\"|\"unsupported\"|\"stretch\", \"why\": string, \"fix\": string}],",
      "  \"otherIssues\": [{\"criterion\": " + crit + ", \"severity\": \"high\"|\"medium\"|\"low\", \"quote\": string, \"fix\": string}],",
      extra.length ? "  \"extraScores\": {" + extra.map((x) => "\"" + x.key + "\": number").join(", ") + "}," : null,
      opts.previous ? "  \"previous\": [{\"ref\": string, \"status\": \"fixed\"|\"not_fixed\"|\"partly_fixed\"}]," : null,
      "  \"missingFacts\": [string],",
      "  \"clientFactsUsed\": [string],",
      opts.inferKeyword ? "  \"inferredKeyword\": string," : null,
      "  \"verdict\": string",
      "}",
      "checks holds one entry for each of the " + CHECKS.length + " check ids in the checklist.",
    ].filter((x) => x != null).join("\n");
  }
  const PREVIOUS_INSTRUCTION = "The writer was asked to fix these. For each, say in previous whether it is fixed in this draft, looking at the draft's actual text. Then grade the full checklist on this draft as it stands: a finding that is not fixed fails again, a fixed one passes only if the text now meets the check, and look for new problems with the same care as on a first read.";
  /** The previous version's failed and partial checks and its claims, each with a ref (check id, or c1, c2... for claims). [] when there are none. */
  function previousFindings(prev) {
    if (!prev || !prev.review || prev.review.scoring !== "v3") return [];
    const out = [];
    for (const c of (prev.scored && prev.scored.checks) || prev.review.checks || []) {
      if (c.missing || (c.grade !== "fail" && c.grade !== "partial")) continue;
      out.push({ ref: c.id, text: c.id + " (" + c.grade + "; " + BY_ID[c.id].text + ")" + (c.quote ? " Text: \"" + c.quote + "\"" : "") + (c.fix ? " Fix: " + c.fix : "") });
    }
    const claims = (prev.scored && prev.scored.claims) || prev.review.claims || [];
    claims.forEach((c, i) => {
      if (c.duplicate) return;
      out.push({ ref: "c" + (i + 1), text: "c" + (i + 1) + " (" + c.class + " claim" + (c.verified === false ? "; its quote was not found in that draft" : "") + ") Text: \"" + c.quote + "\"" + (c.why ? " Why: " + c.why : "") + (c.fix ? " Fix: " + c.fix : "") });
    });
    return out;
  }
  /** v3 Prompts.reviewer. opts: {auditFindings, inferKeyword, existingPage, previous: {review, scored}} */
  function reviewer(ctx, assetText, settings, opts = {}) {
    const H = House.get(settings || null);
    const o = House.overrides(ctx.client);
    const extra = H.extraCriteria;
    const facts = ctx.sourcePage ? "the client profile or to the client's existing page in <existing_page>" : "the client profile";
    // The existing-page ("Before") review never gets previous findings.
    const prev = opts.existingPage ? [] : previousFindings(opts.previous);
    return [
      reviewPromptV3(H.reviewPrompt),
      PRECEDENCE,
      extra.length ? "Also score these extra criteria from the agency, each from 0 to 10 with at most one decimal, in extraScores; they count in the overall mean:\n" + extra.map((x) => "- " + x.key + " (" + x.name + "): " + (x.description || x.name)).join("\n") : "",
      String(o.reviewerInstructions || "").trim() ? "Extra review instructions for this client (the scoring rules below still apply):\n" + String(o.reviewerInstructions).trim() : "",
      opts.existingPage ? "This is the client's EXISTING live page as it stands today, captured before any rewrite. Review it exactly like a draft, with the same rubric and the same strictness; this score is the page's \"Before\" score. The automatic audit findings for the page are listed in <audit_findings>." : "You are seeing this asset cold. The brief below says what the asset was supposed to be: the target keyword, the asset type with its required shape, length and schema, and the client profile. The client profile (including its site text) is the only source of truth for facts. Use the rubric below as background for judging each check.",
      opts.inferKeyword ? "The team did not choose a target keyword. First infer the one search query this page is currently built to rank for (from its title, H1, headings and copy), return it as inferredKeyword in the searcher's words, and review the page against that query." : "",
      instructions(facts),
      "Return only one JSON object, with no prose before or after it, matching this schema:\n" + reviewSchema(extra, { inferKeyword: !!opts.inferKeyword, previous: prev.length > 0 }),
      "<brief>\n" + Prompts.brief(ctx) + "\n</brief>",
      "<rubric>\n" + rubricV3() + "\n</rubric>",
      opts.auditFindings ? "<audit_findings>\n" + opts.auditFindings + "\n</audit_findings>" : "",
      prev.length ? "<previous_findings>\n" + PREVIOUS_INSTRUCTION + "\n" + prev.map((f) => "- " + f.text).join("\n") + "\n</previous_findings>" : "",
      "<draft>\n" + assetText + "\n</draft>",
      "Review the draft now and return the JSON object.",
    ].filter(Boolean).join("\n\n");
  }

  /* ---------- pipeline hooks (called from the patched v2 Runner) ---------- */
  const v2 = {};
  /** Patch "install-runner-overrides": receives the v2 functions, returns the v3 ones the Runner rebinds to. */
  function install(fns) {
    Object.assign(v2, fns);
    return { validateReview, normReview, scoreVersion, issuesText, statusFor };
  }

  /** Claims verified against the draft, the ledger on accuracy, then v2's scoreVersion (lint caps, mean, accuracy + 1, client facts) unchanged. */
  function scoreVersion(v, env) {
    const rv = v.review;
    if (!rv || rv.scoring !== "v3") throw new Error("scoring v3: this review is not a v3 review (normalise it with the same kernel's normReview / reviewHelpers)");
    if (!v2.scoreVersion) throw new Error("scoring v3: not installed in the Runner");
    const claims = verifyClaims(rv.claims || [], v.asset);
    const { F, U, S, unverified } = ledgerCounts(claims);
    // v3.2 (D-050): a partial or fail whose quoted text is not in the draft is not counted (the same
    // evidence rule as for claims). "(absent)" stays valid for something that is missing.
    const hay = haystacks(v.asset);
    let dropped = 0;
    const checks = (rv.checks || []).map((c) => {
      if ((c.grade !== "partial" && c.grade !== "fail") || c.missing || !c.quote || /^\(?absent\)?$/i.test(String(c.quote).trim()) || quoteInDraft(c.quote, hay)) return c;
      dropped++;
      return Object.assign({}, c, { given: c.grade, grade: "pass", note: (c.note ? c.note + "; " : "") + c.grade + " with a quote that is not in the draft: not counted" });
    });
    const base = Object.assign({}, rv.scores);
    if (dropped) for (const c of CRIT5) base[c] = criterionScore(checks, rv.otherIssues, c);
    const before = base.accuracy;
    const after = accuracyFromLedger(before, F, U, S);
    const scored = v2.scoreVersion({ asset: v.asset, review: Object.assign({}, rv, { scores: Object.assign({}, base, { accuracy: after }) }) }, env);
    // v3.1 (D-048): "overall capped at accuracy + 1" is for fabricated facts. With none, unsupported
    // claims are enforced by the open-claims gate (no "passed", keep revising), and the overall is
    // the mean of the criteria, held to accuracy + 3 at most, so the number still tells pages apart.
    const CAP = "overall capped at accuracy + 1 (accuracy below 8)";
    if (F === 0 && scored.caps.indexOf(CAP) >= 0) {
      const used = (env.criteria || Object.keys(scored.scores)).filter((c) => typeof scored.scores[c] === "number" && isFinite(scored.scores[c]));
      let overall = used.reduce((t, c) => t + scored.scores[c], 0) / Math.max(1, used.length);
      scored.caps = scored.caps.filter((c) => c !== CAP);
      const FACTS = "overall capped at 8 (fewer than 3 client facts)";
      // A softer cap keeps a very low accuracy visible in the overall without the old cliff.
      const SOFT = "overall capped at accuracy + 3 (no fabricated fact, accuracy below 7)";
      if (scored.scores.accuracy < 7 && overall > scored.scores.accuracy + 3) { overall = scored.scores.accuracy + 3; scored.caps.push(SOFT); }
      if ((rv.clientFactsUsed || []).length < 3 && overall > 8) { overall = 8; if (scored.caps.indexOf(FACTS) < 0) scored.caps.push(FACTS); }
      scored.overall = round1(overall);
    }
    scored.rawScores = base; // check-derived (evidence verified), before the ledger and the caps
    scored.checks = checks;
    scored.scoring = "v3";
    scored.claims = claims;
    scored.openClaims = F + U;
    scored.ledger = { fabricated: F, unsupported: U, stretch: S, unverified, accuracyBefore: before, accuracyAfter: after };
    return scored;
  }
  function issuesText(v) {
    const rv = v.review;
    if (!rv || rv.scoring !== "v3") return v2.issuesText(v);
    const claims = (v.scored && v.scored.claims) || rv.claims || [];
    const eff = v.scored && v.scored.checks ? Object.assign({}, rv, { checks: v.scored.checks }) : rv;
    return v2.issuesText({ review: { verdict: rv.verdict, issues: issuesOf(eff, claims), inventedClaims: inventedOf(claims), missingFacts: rv.missingFacts }, scored: v.scored });
  }
  /** The knowledge-base rubric as background, without v2's "9 vs 6" scale and its "any invention = fail" rule (the claims rules replace it). */
  function rubricV3() {
    return String(KBX.rubric || "").replace(/^(## Reviewer rubric)[^\n]*/m, "$1 (background for the checks)").replace(/ \(any material invention = fail\)/g, "");
  }
  /** v2's status, except that "passed" needs openClaims === 0; target reached with claims open is "needs facts". */
  function statusFor(best, env, truncated) {
    const s = v2.statusFor(best, env, truncated);
    // An unverified claim (the reviewer's quote isn't in the draft) can't be scored or sent back for a fix,
    // but it still needs a person's eye before the page counts as passed.
    const unverified = best && best.scored && best.scored.ledger ? best.scored.ledger.unverified : 0;
    return s === "passed" && (openClaimsOf(best) > 0 || unverified > 0) ? "needs facts" : s;
  }
  /** Patch "loop-review-previous-findings": reviewer opts for a review inside the round loop. */
  function reviewerOpts(ctx, v) {
    const vs = (ctx && ctx.versions) || [];
    const i = vs.indexOf(v);
    const parent = i > 0 ? vs[i - 1] : i === 0 ? ctx.original || null : null;
    return parent && parent.review && parent.review.scoring === "v3" && parent.scored ? { previous: { review: parent.review, scored: parent.scored } } : {};
  }
  /** Patch "loop-open-claims": keep revising while verified claims are open. */
  function keepRevising(v) { return openClaimsOf(v) > 0; }
  /** Patch "round-reuse": a stored review is reused only when it is a v3 review with every criterion. */
  function canReuse(existing, bestH, criteria) {
    return !existing.edited && !!bestH && bestH.scoring === "v3" && Array.isArray(bestH.checks) && !!bestH.rawScores && criteria.every((c) => typeof bestH.rawScores[c] === "number");
  }
  function reviewFromHistory(h) {
    const rv = {
      scoring: "v3",
      scores: Object.assign({}, h.rawScores), modelOverall: null,
      checks: (h.checks || []).map((c) => Object.assign({}, c)),
      claims: (h.claims || []).map((c) => { const x = { quote: c.quote || "", class: c.class, why: c.why || "", fix: c.fix || "" }; if (c.note) x.note = c.note; return x; }),
      otherIssues: (h.issues || []).filter((i) => i && !i.ref).map((i) => ({ criterion: i.criterion, severity: i.severity, quote: i.quote || "", fix: i.fix || "" })),
      extraScores: {}, previous: [],
      missingFacts: h.missingFacts || [], clientFactsUsed: h.clientFactsUsed || [], inferredKeyword: "", verdict: h.verdict || "", notes: [],
    };
    rv.issues = issuesOf(rv, null);
    rv.inventedClaims = inventedOf(rv.claims);
    return rv;
  }
  /** Patch "history-fields": the v3 fields on a history entry; the v2 fields keep their meaning and types. */
  function historyEntry(e, v) {
    const rv = v.review;
    if (!rv || rv.scoring !== "v3") return e;
    const claims = (v.scored && v.scored.claims) || rv.claims || [];
    e.scoring = "v3";
    e.modelOverall = null;
    e.issues = issuesOf(rv, claims);
    e.inventedClaims = inventedOf(claims);
    e.checks = ((v.scored && v.scored.checks) || rv.checks).map((c) => { const x = { id: c.id, grade: c.grade, quote: c.quote, fix: c.fix }; if (c.note) x.note = c.note; if (c.missing) x.missing = true; if (c.given) x.given = c.given; return x; });
    e.claims = claims.map((c) => { const x = { quote: c.quote, class: c.class, why: c.why, fix: c.fix, verified: !!c.verified }; if (c.duplicate) x.duplicate = true; if (c.note) x.note = c.note; return x; });
    e.openClaims = openClaimsOf(v);
    return e;
  }

  // The writer, reviser and improver prompts gain the v3 rule as a fixed rule (their rules() reads FIXED_RULES).
  if (!Array.isArray(FIXED_RULES) || typeof Prompts.reviewer !== "function") throw new Error("scoring v3: the v2 core does not have FIXED_RULES and Prompts.reviewer as expected");
  FIXED_RULES.push(WRITER_RULE);
  Prompts.reviewer = reviewer;

  return Object.freeze({
    CHECKS, WRITER_RULE, CRITERIA: CRIT5,
    validateReview, normReview, scoreVersion, issuesText, statusFor,
    scoreChecks, otherPenalty, criterionScore, accuracyFromLedger, verifyClaims, quoteInDraft: (quote, asset) => quoteInDraft(quote, haystacks(asset)), normText,
    issuesOf, inventedOf, reviewer, reviewSchema, previousFindings, checklistText,
    install, reviewerOpts, keepRevising, canReuse, reviewFromHistory, historyEntry,
  });
})();
