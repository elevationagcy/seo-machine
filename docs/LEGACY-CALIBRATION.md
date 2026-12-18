# What the 12 live v2 assets tell us about the scoring

> **Correction, 17 Dec 2026 (D-043).** Two statements below were wrong: that no score caps were applied, and that the 6.0 scores came from the reviewer anchoring on "a typical first draft is a 6". All 18 of the exact-6.0 rounds had accuracy 5 and the cap "overall capped at accuracy + 1". The lint caps didn't fire; the accuracy cap did. The corrected analysis and the fix are in `docs/SCORING-V3.md`.

**Source:** the 12 assets in `legacy/data/assets.json`. All were produced in one live run on 3 Dec 2026 for Monetize Brands (10 landing pages, 2 local packs), target 9.0, 3 revision rounds, on whatever model the artifact's "complex" tier gave the viewer. The model isn't recorded on the assets.

**Why this matters now:** the build prompt says to keep the pipeline and the 9.0 target exactly. This is the only real-world evidence of how that pipeline behaves, and it shows the target has never been reachable and that revisions don't reliably improve pages. Phase 1a should port the pipeline unchanged **and** measure this. Any change is the owner's call.

---

## 1. Results

| Keyword | Type | Score per round (draft, rev 1, rev 2, rev 3) | Kept | Status | Placeholders |
|---|---|---|---|---|---|
| facebook ads agency for local businesses | landing | 7.0, 6.0, 6.6, 6.0 | 7.0 (draft) | needs facts | 2 |
| glendale marketing agency | local | 7.3, 6.0, 7.6, 7.4 | 7.6 | needs facts | 13 |
| google ads agency for service businesses | landing | 6.0, 7.1, 6.0, 6.0 | 7.1 | needs facts | 13 |
| google business profile optimization service | landing | 6.2, 6.7, 6.3, 6.9 | 6.9 | needs facts | 16 |
| los angeles marketing agency for service businesses | landing | 6.4, 6.0, 7.2, 6.8 | 7.2 | needs facts | 11 |
| marketing agency for founder-led companies | landing | 7.0, 6.0, 7.3, 6.0 | 7.3 | needs facts | 11 |
| marketing agency for home service businesses | landing | 6.0, 6.9, 7.1, 6.0 | 7.1 | needs facts | 12 |
| marketing agency for local service businesses | landing | 7.2, 6.0, 6.8, 6.0 | 7.2 (draft) | below target | 3 |
| marketing agency for multi-location businesses | landing | 7.3, 6.0, 6.2, 6.4 | 7.3 (draft) | needs facts | 4 |
| meta ads agency | landing | 6.0, 7.2, 7.4, 7.2 | 7.4 | needs facts | 8 |
| san fernando valley marketing agency | local | 6.0, 6.4, 6.7, 6.4 | 6.7 | needs facts | 24 |
| short form video production for local businesses | landing | 6.0, 6.9, 6.0, 6.9 | 6.9 | needs facts | 18 |

## 2. What the numbers show

| Measure | Value | Meaning |
|---|---|---|
| Review rounds | 48 | 12 jobs x 4 reviews |
| Rounds scoring 9.0 or more | **0** | The target was never reached. The highest score was **7.6**. |
| Rounds scoring exactly 6.0 | **18 of 48 (38%)** | ~~The reviewer lands on the "6" anchor.~~ Corrected: all 18 are the accuracy cap (accuracy 5, overall capped at 6.0). |
| Revisions that raised the score | 18 of 36 | |
| Revisions that lowered it | 17 of 36 | |
| Average change per revision | **-0.01** | **Revising does not improve the score on average.** |
| Average size of a change | 0.74 points | Round-to-round movement is about 0.7 points either way. |
| Average Before / After | 6.53 / 7.14 | The +0.6 "improvement" is what you'd expect from keeping the best of four noisy scores, even with no real improvement. |
| Kept version was the first draft | 3 of 12 | All three revisions were worse for those pages. |
| Score caps | lint caps: none. **Accuracy cap: 18 of 48 rounds** (corrected) | The "any material invention = accuracy 5" rule plus the accuracy + 1 cap set those rounds to exactly 6.0. |
| Client facts used per asset | 16 to 31 | Thin facts were not the cause either. |
| Placeholders left for a person to fill | **135** (2 to 24 per asset) | Real review work for the owner before anything can publish. |

## 3. Interpretation

1. **The reviewer is noisy, about ±0.7 points per review.** A cold reviewer re-reads each version fresh and re-anchors near 6. It finds a new set of issues every time, so fixing the last round's issues doesn't move the next score in a consistent direction.
2. **With noise that size, "keep the best version" picks the luckiest review, not the best page.** The Before/After shown in the Library overstates how much the revision loop helps.
3. **A 9.0 target with this rubric guarantees every job runs every round.** That is the maximum cost per job, every time, with no pass at the end.
4. **The placeholders are the real bottleneck to publishing.** The top missing facts across the 12:
   - Stepan's surname (4 assets)
   - the period for the 7.4x return on ad spend (3)
   - typical time from first call to live campaigns (2 to 4, asked several ways)
   - a business phone number (2)
   - the period for the Athinas figures and for Aram Grigorian's testimonial result
   - minimum budget and management fee
   - the Google Business Profile URL and review profiles

   Filling these in the profile once removes most placeholders from every future page.

## 4. Proposed measurement in Phase 1a (no pipeline change)

| Test | How | Cost estimate |
|---|---|---|
| **Reviewer noise** | Review the same final text of 6 assets 5 times each on Sonnet 5.5 with caching off; report the spread per criterion | 30 reviews, about $2 |
| **Model shift** | Review the 12 kept versions once on Sonnet 5.5 and once on Opus 5.5; compare with the v2 scores | 24 reviews, about $3 |
| **Revision effect** | Run 6 jobs with a second, blind review of each version; check whether revisions improve on a fixed review, not just a fresh one | about $4 |

The results go in the Phase 1a report. **Options the owner can then choose from** (none are applied without approval):
- keep everything as is, and treat scores as a rough signal;
- set a lower target per asset type, based on the measured distribution;
- review each version twice and average, which halves the noise at the cost of one more call per round;
- stop the loop early when a round fails to beat the best version by more than the measured noise.
