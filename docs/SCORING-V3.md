# Scoring v3: why the scores were stuck, and the fix

**Date:** 17 December 2026. **Decision record:** DECISIONS.md D-043. **Status:** specification for the build; v2 scoring stays available and is the default until the owner switches (section 8).

## 1. What was found

The owner asked why the new server scored the same 12 pages lower than v2 did (7.14 → 6.02, D-031). The cause is in the scoring design that v2 and the server share. It is not a defect in the new server, and the pages did not get worse.

Evidence, from the 48 stored v2 review rounds in `legacy/data/assets.json`:

| Fact | Number |
|---|---|
| Rounds scoring exactly 6.0 | 18 of 48 |
| Of those, rounds where accuracy was exactly 5 and the cap "overall capped at accuracy + 1" fired | **18 of 18** |
| Mean score of capped rounds | 6.00 |
| Mean score of uncapped rounds | 6.89 |
| Mean of all 48 rounds | 6.56 |
| Mean of the 12 **kept** versions (the "after" score) | 7.14 |
| Kept versions that came from a capped round | 0 of 12 |
| Kept versions where the reviewer listed no invented claim at all | 8 of 12 |
| Spread of the other criteria over 48 rounds (standard deviation) | grammar 0.29, human 0.37, seo 0.53, aeo 0.55 |

How it works:

1. **A cliff.** The reviewer prompt says "Any material invention means accuracy is 5 or lower", and the code then caps the overall at accuracy + 1. So one sentence the reviewer can't trace to the client profile sets the page to exactly 6.0, whatever the other four scores are.
2. **"Invented claim" is far too broad.** The stored lists mix real problems with harmless copy:
   - Real: a client result shown under the wrong channel; a target niche presented as existing clients; "team members sit in the same room".
   - Harmless: "we will tell you plainly whether we can help"; "from day one"; "the ad largely decides who sees it".
3. **So each review is close to a coin flip** between 6.0 (the reviewer flagged something) and about 6.9 (it didn't). A revision can't change that reliably, which is why revisions moved the score by −0.01 on average.
4. **The "after" score is the luckiest of four flips.** v2 kept the best-scoring version. All 12 kept versions came from rounds where the reviewer happened not to flag anything material.
5. **The calibration re-reviewed those 12 kept texts once, fresh.** *Corrected 17 Dec 2026 after the owner ran `calibrate.js --explain`.* The first version of this document guessed that the new reviewer put nearly every page on the 6.0 cliff. The saved records refute that: the cap fired on **1 of 12** reviews and accounts for 0.02 of the 1.12 gap. What the records show instead:
   - The new reviewer scored **every** criterion lower than the kept v2 review: grammar −0.73, accuracy −1.53, human −0.78, seo −1.35, aeo −1.12.
   - About 0.58 of the 1.12 gap is expected from point 4 alone (kept mean 7.14 against the all-rounds mean 6.56). The remaining 0.54 or so is the new reviewer (Sonnet 5.5 with reasoning) grading about half a point harder across the board.
   - It listed 2 to 7 "invented claims" on every page but gave accuracy 6 to 6.5 on ten of them, not 5. So the cliff, which shaped v2's history (18 of 48 rounds), was not what shaped this run.
   - The claim lists confirm point 2. Real problems (paid results presented as video results; "operating since 2016"; Valley cities not in the profile) sit beside general facts that are not claims about the business ("Meta owns both Facebook and Instagram"; "map pack position depends on category, reviews and proximity").
   - One writer habit recurs: "Glendale to Duarte corridor" as a named place, flagged on 8 of 12 pages. Image ideas that assume photos exist are flagged on 4.
6. **The other four criteria barely move.** Each is one gut-feel number, anchored by "a typical competent first draft is a 6". They sit between 6 and 7.6 regardless of the page, so even without the cliff no page could reach 8. The new run shows the same clustering, half a point lower (means 5.6 to 7.0).

**What v3 will and won't do for these 12 texts.** They carry real unsupported and fabricated statements, so v3 is expected to score their accuracy low as well and mark them "needs facts". The gain to measure is different: scores that move when a finding is fixed, less disagreement between two reviews of the same text, and general copy no longer counted against the page.

A correction to `docs/LEGACY-CALIBRATION.md`: it said no score caps were applied and blamed the 6.0s on the reviewer anchoring on "6". That was wrong. The lint caps didn't fire, but the accuracy cap fired in every one of the 18 rounds.

## 2. The fix in one paragraph

Scores are computed by code from things that can be checked, instead of from five gut-feel numbers. The reviewer fills in a fixed checklist per criterion (pass, partial or fail, with the quoted evidence and the fix) and a **claims ledger** that separates fabricated facts from unsupported specifics and from ordinary general copy. Code verifies the quotes exist in the draft and computes each criterion's score. The reviser gets the exact failed checks and claims. From the second review on, the reviewer first verifies the previous findings. A page can't be "passed" while any fabricated or unsupported claim remains. Guardrail 1 (no invented facts) gets stricter where it matters and stops punishing ordinary copy.

Outside view (Jeremy AI, asked 17 Dec 2026) agreed with the three-way claim split and added three points the design uses: pure pass/fail gets gamed, so keep graded checks and the owner's gate; feed the reviser the failed checks, not a number; and the real bottleneck is a thin client profile, so surface the missing facts (section 9).

## 3. Review output (what the reviewer returns in v3)

One JSON object:

```
{
  "checks": [ { "id": "g1", "grade": "pass"|"partial"|"fail"|"na", "quote": string, "fix": string } , ... one entry per check id in section 4 ],
  "claims": [ { "quote": string, "class": "fabricated"|"unsupported"|"stretch", "why": string, "fix": string } ],
  "otherIssues": [ { "criterion": "grammar"|"accuracy"|"human"|"seo"|"aeo"|<extra key>, "severity": "high"|"medium"|"low", "quote": string, "fix": string } ],
  "extraScores": { "<extra key>": number },          // only when the agency defined extra criteria (House.extraCriteria)
  "previous": [ { "ref": string, "status": "fixed"|"not_fixed"|"partly_fixed" } ],   // only when previous findings were given
  "missingFacts": [string],
  "clientFactsUsed": [string],
  "inferredKeyword": string,                           // only when asked to infer it
  "verdict": string
}
```

Rules given to the reviewer:
- **Every check id must be returned exactly once.** `quote` is the exact text from the draft that shows the problem (for fail or partial), or the strongest passage that earns the pass for the graded checks marked ★ in section 4; it may be empty for a pass on other checks, and `"(absent)"` when the failure is that something is missing. `fix` is required for fail and partial.
- **Grade strictly.** "pass" means a skeptical senior editor would change nothing for this check. When in doubt between two grades, give the lower. "na" only when the check can't apply to this asset type.
- **`claims` lists only statements presented as fact about this business** (or its clients, results, people, prices, places, credentials) that can't be traced to the client profile (or, for an improve job, the existing page):
  - `fabricated`: a specific hard fact. A number, name, date, year, price, credential, licence, award, review, client, or a result; also a real figure attached to the wrong channel, client, period or basis. Examples from this client's history: a row labelled "Meta" carrying a spend figure the profile gives as total spend; "clients include ADU builders" when the profile lists that as a target niche.
  - `unsupported`: a specific statement about how the business operates (scope, process, policy, team, terms) that the profile neither states nor directly implies. Examples: "team members sit in the same room"; "landing pages are included as standard"; "fees are set by scope".
  - **Not a claim, do not list:** general statements about the industry or how marketing works; opinions and advice; call-to-action wording; a faithful paraphrase or summary of a profile fact; a reasonable everyday implication of a stated fact (the profile says "in-house team of eight", the page says "our in-house team"). If such a sentence is weak, it belongs under the human checks.
  - `[ADD: ...]` placeholders are never claims. List what each needs in `missingFacts`.
- `otherIssues` is for real problems no check covers. Don't repeat a failed check there.

## 4. The checklist

Weights are 1 unless shown. ★ marks graded checks where a pass must quote the passage that earns it.

**Grammar and clarity**
- `g1` One idea per sentence. No run-ons, no fragments that confuse.
- `g2` Every heading says what its section answers. No clever or vague headings.
- `g3` No typos, agreement, tense or punctuation errors. US spelling throughout.
- `g4` No filler openers, padding or repeated points.
- `g5` Plain words the customer uses. Any jargon is explained where it first appears.
- `g6` All fields complete and clean: no broken Markdown, links, or leftover notes to self.

**Accuracy** (the claims ledger in section 5 is applied on top)
- `a1` Every client result carries its period and basis as the profile gives them.
- `a2` No guarantees or absolute promises. Uncertain things are hedged.
- `a3` Every `[ADD: ...]` placeholder says exactly what is needed, specifically enough for the owner to fill it. (Statements that should have been placeholders are claims, not a failure of this check.)
- `a4` Business name, people, address, phone, prices and service area match the profile exactly wherever they appear (including schema).

**Sounds human**
- `h1` (weight 2) No AI tells: em dashes, contrast constructions ("it's not X, it's Y", "don't X, do Y"), banned words and phrases from the brief, stacked triplets.
- `h2` ★ (weight 2) Swap test: no paragraph could sit unchanged on a competitor's site. Fail names the worst paragraph.
- `h3` Sentence and paragraph lengths vary. No uniform list cadence.
- `h4` Written to one reader in one situation, not to "businesses".
- `h5` ★ Specific details, numbers or opinions from the profile carry the page, not adjectives.
- `h6` The opening and the close are specific to this page. No generic opener or sign-off.

**SEO**
- `s1` (weight 2) One search intent. Title and H1 match the keyword in the searcher's words, are unique and not stuffed.
- `s2` (weight 2) The asset type's requirements in the brief are met: keyword placement, length, required sections.
- `s3` Meta description and slug are unique, clean and within the type's limits.
- `s4` ★ (weight 2) Specific to this keyword: if the city or service were swapped it would not still read true.
- `s5` Internal links to services, proof and contact, with descriptive anchors. Descriptive alt text.
- `s6` Schema is valid JSON-LD, uses only the types the brief allows, matches the visible content, and the name, address and phone are exact.
- `s7` One clear primary call to action, worded the same way each time it appears.

**AEO**
- `e1` (weight 2) The first one or two sentences answer the main question directly.
- `e2` (weight 2) Question headings are ones customers really ask, each answered in the first sentence under it.
- `e3` Each answer makes sense lifted out on its own.
- `e4` Entities are explicit in the text: business, service, area, people, credentials.
- `e5` Steps, costs and comparisons are in lists or tables.
- `e6` Proof is attributable: named clients, periods, and links to third-party proof where the profile has them.

Agency extra criteria (`House.extraCriteria`, up to three) keep working: the reviewer scores each 0 to 10 in `extraScores`, as in v2, and they count in the overall mean.

## 5. How code computes the scores

For each of the five criteria:

```
checkScore = 10 × Σ(weight × grade) / Σ(weight)        pass = 1, partial = 0.5, fail = 0, "na" left out
                                                        (if more than half of a criterion's weight is "na",
                                                         its "na" grades count as fail: a criterion can't be skipped)
otherPenalty = min(2, 0.5 × high + 0.2 × medium)        from otherIssues for that criterion (low = 0)
score = max(0, checkScore − otherPenalty)               one decimal
```

A missing check id, or a grade that isn't one of the four words, counts as **fail** (and is noted), so a reviewer can't raise a score by leaving checks out. A ★ check graded "pass" without its quoted passage counts as **partial**. A review that returns fewer than half the check ids is invalid (the existing JSON retry applies).

**Claims ledger.** Each claim's `quote` is looked up in the draft (all fields joined; compare case-insensitively with whitespace collapsed and straight/curly quotes treated the same; a quote of at least 12 characters also matches if the draft contains it after trimming a leading or trailing ellipsis). Claims whose quote isn't in the draft are **unverified**: they are kept and shown to the reviser, but don't change the score. With `F` verified fabricated claims and `U` verified unsupported claims:

```
accuracy = checkScore(a1..a4) − otherPenalty − min(3, 0.5 × U)        (v3.1; first version: min(4, 1.0 × U))
if F ≥ 1: accuracy = min(accuracy, 5 − 0.5 × (F − 1))
accuracy = max(2, accuracy) when F ≥ 1, else max(0, accuracy)
```

**v3.1 correction (28 Dec 2026, D-048).** The owner's first v3 run (5 reviews) averaged 1.22 overall with accuracy 0.22, with no fabricated claim and about 7 unsupported claims per review. Three rules had stacked: 1.0 per unsupported claim up to 4; check `a3` failing for the same statements the ledger already counted; and v2's "overall capped at accuracy + 1". Changes:
- 0.5 per unsupported claim, at most 3.
- `a3` now judges only the placeholders that exist; statements that should have been placeholders are counted once, in the ledger.
- "Overall capped at accuracy + 1" applies only when there is a fabricated fact. With none, the overall is the mean of the criteria, held to accuracy + 3 when accuracy is below 7. Unsupported claims are enforced by the open-claims gate, which is unchanged: no "passed" and keep revising.
- The claim rules gained a two-part test (a customer could rely on it, and it could be untrue of this business) and three more "not a claim" cases: suggested images, differences of emphasis, and other names for the stated service area.

**v3.2 correction (28 Dec 2026, D-050).** The saved records of that run showed two reviewer habits the first prompt had invited:
- **Blanket partials.** 22 to 28 of the 29 checks came back "partial" on every review, which puts every criterion near 5 whatever the page says. The prompt had said "when in doubt, give the lower grade". Now: a check is graded against what it says; a partial or fail must quote the exact text that falls short (or "(absent)" for something missing); one with no quote, or with a quote that is not in the draft, is **not counted** and is not sent to the reviser.
- **Listing non-claims.** Several listed claims carried the reviewer's own note that the profile supports them, that the figures match, or that the sentence is a general statement. Most of the rest were the page wording a profile fact more specifically. Now: the reviewer is told to leave out anything its own reason would call supported, matching or general, and a third class exists, **stretch** (the profile says something close and the page words it more strongly). A stretch costs 0.2 accuracy (at most 1), is shown to the owner and the reviser as a low-severity item, and does not block a pass.

Then v2's existing rules apply (`scoreVersion`): the two lint caps, the overall as the plain mean of the criteria used, the accuracy cap as corrected above, and the fewer-than-3-client-facts cap.

**Open claims gate.** `openClaims = F + U` (verified only) is stored on the scored version. In v3:
- the round loop keeps revising while `openClaims > 0` and rounds remain, even if the overall has reached the target;
- the status is "passed" only when the overall reaches the target **and** `openClaims` is 0 **and** there is no unverified claim; otherwise, with the target reached, the status is "needs facts" (an unverified claim can't be scored or sent back for a fix, but a person must look at it);
- "best version" selection is unchanged (highest overall, later wins ties).

**What the reviser receives** (through the existing `issuesText`, so no reviser prompt change is needed beyond section 6): every failed or partial check as an issue (fail = high, partial = medium, with its quote and fix, criterion taken from the check id), every claim as a high accuracy issue and in the invented-claims list, prefixed `[fabricated]` or `[unsupported]`, plus `otherIssues`, `missingFacts` and the lint findings as today.

**Stored on each history entry** (added fields; the v2 fields keep their meaning so the Library screens work unchanged): `scoring: "v3"`, `checks` (id, grade, quote, fix), `claims` (quote, class, why, fix, verified), `openClaims`. `rawScores` holds the check-derived scores before the ledger and caps; `modelOverall` is null.

## 6. Prompt changes (v3 only)

- **Reviewer.** The "How to score" block and the JSON schema are replaced by the v3 instructions (sections 3 and 4). The line "The rubric below shows what separates a 9 from a 6" becomes "Use the rubric below as background for judging each check", and the rubric is shown without its "9 vs 6" heading and its "any material invention = fail" note. In the agency's default review prompt, the two sentences that define every untraceable statement as an invented claim and anchor a first draft at 6 are replaced by checklist wording. The sentence "A typical competent first draft is a 6" is removed. The agency's review prompt (`House.reviewPrompt`), client reviewer instructions, the brief, the rubric, audit findings, the infer-keyword instruction and the existing-page wording all stay.
- **Second and later reviews in a job** get a `<previous_findings>` block: the previous version's failed and partial checks and its claims, each with a short ref (the check id, or `c1`, `c2`… for claims). Instruction: "The writer was asked to fix these. For each, say in `previous` whether it is fixed in this draft, looking at the draft's actual text. Then grade the full checklist on this draft as it stands: a finding that is not fixed fails again, a fixed one passes only if the text now meets the check, and look for new problems with the same care as on a first read." The existing-page ("Before") review never gets this block.
- **Writer, reviser and improver rules** gain one rule: "Statements about how this business works (its scope, process, policy, team, terms) are facts. If the profile does not say it, leave it out or write `[ADD: what is needed]`. General statements about the industry are fine, written as general statements, not as things 'we' do."

## 7. Measuring it (owner runs on the server; nothing changes on the assets)

`calibrate.js` gains:
- `--explain` (free): reads the saved records of the last calibration run and prints, per asset, the criterion scores, the invented claims listed, and whether the accuracy cap fired. This confirms section 1, point 5.
- `--limit N`: only the first N assets, for a cheap trial of a scoring change.
- `--scoring v3 [--repeat N]` (default N = 2): reviews each kept text N times with v3 and reports, next to the v2 numbers: mean, the spread between repeat reviews of the same text (noise), how many reviews hit a cap, the number of fabricated and unsupported claims, and the checks that fail most often. Cost is shown before spending (about $0.07 per review).
- A fair baseline in every report: the new mean is compared with the mean of **all** v2 rounds (6.56) as well as the kept mean (7.14), with a line explaining the difference.
- At the end of a v3 run it asks "Switch the machine to v3 scoring now? (y/N)" and records the switch in the audit log.

## 8. Rollout and limits

- **Default stays v2** so v2 parity (897 checks) and the golden-master tests are untouched. v3 is a kernel option (`createKernel({ scoring: "v3" })`), implemented as asserted patches on the verbatim v2 source plus one added source file; a patch whose anchor text is missing or ambiguous stops the build of the v3 variant with a clear error.
- The owner switches on the Account page ("Scoring method", fresh 2FA, audited) or at the end of the calibration run. The setting is `settings.runner.scoring`. The Run screen's target and rounds controls must not reset it.
- **Mock jobs always use v2 scoring** (the mock is v2's scripted reviewer). Tests of v3 use scripted v3 reviews.
- **Not proven yet:** the build environment has no AI key, so v3's behaviour with the real reviewer is measured by section 7 on the server, not asserted here. The 8.0 target is kept; whether 8.0 is right under v3 is decided from that measurement.
- **Not in this change:** a writer-side ledger (the writer citing a profile line for every claim as it writes), a sixth "conversion" criterion (offer, proof, call to action), and a blind confirmation review of the kept version. Each is a candidate after the measurement.

## 9. Profile gaps (the root cause of most placeholders)

The 12 v2 assets carry 135 `[ADD: ...]` placeholders, many asking for the same few facts. A "Facts to add" list per client groups the placeholders and `missingFacts` across all of a client's assets (normalised text, counted, most-asked first, with the assets that ask) so the owner can fill each once in the client profile. It is shown on the Data page and available as JSON. It reads stored assets only and costs nothing.
