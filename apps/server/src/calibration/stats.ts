/**
 * Calibration statistics and the markdown report (docs/SCORING-V3.md section 7). Pure functions
 * only: no database, no AI, no kernel. calibrate.ts feeds them the review results; the tests
 * feed them hand-built inputs with exact expected numbers.
 *
 * Conventions:
 * - "Standard deviation" is the sample standard deviation (divides by n - 1): the usual estimate
 *   of a spread from a few draws. With two reviews a and b it is |a - b| / sqrt(2).
 * - Noise needs at least two successful reviews of the same text; otherwise it is "n/a".
 * - The v2 baseline comes from each asset's own stored history: the kept score is
 *   history[bestRound] (falling back to `after`), "all rounds" is every stored review round of a
 *   version the pipeline wrote (the existing-page "Before" review is not a round of the asset).
 */

export type Scoring = "v2" | "v3";
export const ACCURACY_CAP_PREFIX = "overall capped at accuracy + 1";
export const isAccuracyCap = (c: unknown) => String(c ?? "").startsWith(ACCURACY_CAP_PREFIX);

/** verified: the quote was found in the text. duplicate: the same quote listed again (counted once, as the kernel's ledger does). */
export interface Claim { quote: string; class: string; why: string; fix: string; verified: boolean; duplicate?: boolean }
export interface FailedCheck { id: string; grade: string; quote: string; fix: string }

/** One review of one kept text. ok = false: the call failed (error holds why). */
export interface ReviewResult {
  assetId: string;
  keyword: string;
  scoring: Scoring;
  /** 1-based repeat index */
  repeat: number;
  ok: boolean;
  error?: string;
  overall?: number;
  scores?: Record<string, number>;
  caps?: string[];
  accuracyCap?: boolean;
  /** what the reviewer listed as invented (v2: inventedClaims; v3: the claims ledger, one line each) */
  invented?: string[];
  /** v3 only */
  claims?: Claim[];
  failedChecks?: FailedCheck[];
  openClaims?: number | null;
  costUsd?: number;
  callIds?: number[];
  /** --explain only: the same stored reply scored again with the scoring rules installed now (free). */
  rescored?: { overall: number; scores: Record<string, number>; caps: string[] } | { error: string };
}

/** What each asset's own v2 history says. */
export interface AssetBaseline {
  assetId: string;
  keyword: string;
  kept: number;
  keptScores: Record<string, number> | null;
  /** overall of every stored v2 review round */
  rounds: number[];
  /** rounds whose caps include "overall capped at accuracy + 1" */
  roundCaps: number;
}

export interface CheckInfo { id: string; criterion?: string; weight?: number; graded?: boolean; text?: string }

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const mean = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : NaN);
export function sampleSd(xs: number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1));
}
/** Mean of |a - b| over every pair of values. */
export function meanPairAbsDiff(xs: number[]): number {
  if (xs.length < 2) return NaN;
  let t = 0, n = 0;
  for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) { t += Math.abs(xs[i] - xs[j]); n++; }
  return t / n;
}
export const fmt = (n: number, d = 2) => (Number.isFinite(n) ? n.toFixed(d) : "n/a");
const signed = (n: number) => (Number.isFinite(n) ? (n >= 0 ? "+" : "") + n.toFixed(2) : "n/a");
const round1 = (n: number) => Math.round(n * 10) / 10;

/** The comparison table calibrate has always printed (legacy kept score vs new score, per asset). */
export function pairStats(pairs: Array<[number, number]>) {
  const n = pairs.length;
  const d = pairs.map(([a, b]) => b - a);
  const ma = mean(pairs.map((p) => p[0])), mb = mean(pairs.map((p) => p[1]));
  const m0 = (x: number[]) => x.reduce((s, v) => s + v, 0) / (x.length || 1);
  const cov = m0(pairs.map(([a, b]) => (a - ma) * (b - mb)));
  const sa = Math.sqrt(m0(pairs.map(([a]) => (a - ma) ** 2))), sb = Math.sqrt(m0(pairs.map(([, b]) => (b - mb) ** 2)));
  if (!n) return { n, meanDiff: NaN, meanAbsDiff: NaN, maxAbsDiff: NaN, r: NaN, legacyMean: NaN, newMean: NaN };
  return { n, meanDiff: m0(d), meanAbsDiff: m0(d.map(Math.abs)), maxAbsDiff: Math.max(0, ...d.map(Math.abs)), r: sa && sb ? cov / (sa * sb) : NaN, legacyMean: ma, newMean: mb };
}

/** The asset's own v2 numbers, from its stored history. */
export function v2Baseline(asset: any): AssetBaseline {
  const hist: any[] = Array.isArray(asset?.history) ? asset.history : [];
  const rounds = hist.filter((h) => h && h.kind !== "original" && num(h.overall) !== null);
  const best = Number.isInteger(asset?.bestRound) ? hist[asset.bestRound] : null;
  const kept = num(best?.overall) ?? num(asset?.after) ?? NaN;
  const keptScores = best && best.scores && typeof best.scores === "object" ? Object.fromEntries(Object.entries(best.scores).filter(([, v]) => num(v) !== null)) as Record<string, number> : null;
  return {
    assetId: String(asset?.id ?? ""), keyword: String(asset?.keyword ?? ""), kept, keptScores,
    rounds: rounds.map((h) => h.overall), roundCaps: rounds.filter((h) => Array.isArray(h.caps) && h.caps.some(isAccuracyCap)).length,
  };
}

/** Fair baseline: kept mean, all-rounds mean, and how many reviews the kept score was the best of. */
export function fairBaseline(bases: AssetBaseline[]) {
  const counts = Array.from(new Set(bases.map((b) => b.rounds.length))).sort((a, b) => a - b);
  const all = bases.flatMap((b) => b.rounds);
  return {
    kept: mean(bases.map((b) => b.kept).filter(Number.isFinite)),
    allRounds: mean(all),
    rounds: all.length,
    bestOf: counts.length === 0 ? "" : counts.length === 1 ? String(counts[0]) : `${counts[0]}-${counts[counts.length - 1]}`,
    roundCaps: bases.reduce((s, b) => s + b.roundCaps, 0),
  };
}

const okReviews = (rs: ReviewResult[]) => rs.filter((r) => r.ok && num(r.overall) !== null);
function byAsset(rs: ReviewResult[]): Map<string, number[]> {
  const m = new Map<string, number[]>();
  for (const r of okReviews(rs)) { const a = m.get(r.assetId) ?? []; a.push(r.overall!); m.set(r.assetId, a); }
  return m;
}

/** Repeat-review noise: mean within-asset SD and mean |difference| between reviews of the same text. */
export function noiseStats(rs: ReviewResult[]) {
  const groups = Array.from(byAsset(rs).values()).filter((xs) => xs.length >= 2);
  return { assets: groups.length, meanSd: mean(groups.map(sampleSd)), meanAbsDiff: mean(groups.map(meanPairAbsDiff)) };
}

/** v2's spread across its stored rounds (different versions of the page: an upper bound on noise). */
export function v2Spread(bases: AssetBaseline[]) {
  const groups = bases.map((b) => b.rounds).filter((xs) => xs.length >= 2);
  return { assets: groups.length, meanSd: mean(groups.map(sampleSd)) };
}

export function capSummary(rs: ReviewResult[]) {
  const ok = okReviews(rs);
  return { reviews: ok.length, accuracyCap: ok.filter((r) => r.accuracyCap ?? (r.caps ?? []).some(isAccuracyCap)).length, accuracyAtMost5: ok.filter((r) => num(r.scores?.accuracy) !== null && r.scores!.accuracy <= 5).length };
}

/** v3 claims ledger totals. Unverified = the quote was not found in the text (kept, not scored). */
export function claimTotals(rs: ReviewResult[]) {
  const ok = okReviews(rs);
  let fabricated = 0, unsupported = 0, unverified = 0, stretch = 0;
  for (const r of ok) for (const c of r.claims ?? []) {
    if (!c.verified) unverified++;
    else if (c.duplicate) continue;
    else if (c.class === "fabricated") fabricated++;
    else if (c.class === "unsupported") unsupported++;
    else if (c.class === "stretch") stretch++;
  }
  const withOpen = ok.filter((r) => num(r.openClaims) !== null);
  return { fabricated, unsupported, stretch, unverified, zeroOpen: withOpen.filter((r) => r.openClaims === 0).length, reviewsWithLedger: withOpen.length };
}

/** The checks failed (or partly met) most often, most first; ties by check id. */
export function topFailedChecks(rs: ReviewResult[], catalogue: CheckInfo[], limit = 10) {
  const text = new Map(catalogue.map((c) => [c.id, c.text ?? ""]));
  const tally = new Map<string, { fail: number; partial: number }>();
  for (const r of okReviews(rs)) for (const f of r.failedChecks ?? []) {
    const t = tally.get(f.id) ?? { fail: 0, partial: 0 };
    if (f.grade === "partial") t.partial++; else t.fail++;
    tally.set(f.id, t);
  }
  return Array.from(tally.entries())
    .map(([id, t]) => ({ id, text: text.get(id) ?? "", fail: t.fail, partial: t.partial, count: t.fail + t.partial }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id, "en", { numeric: true }))
    .slice(0, limit);
}

/** Mean of each criterion over the successful reviews. */
export function criterionMeans(rs: ReviewResult[], criteria: string[]): Record<string, number> {
  const ok = okReviews(rs);
  return Object.fromEntries(criteria.map((c) => [c, mean(ok.map((r) => r.scores?.[c]).filter((v): v is number => num(v) !== null))]));
}
export function keptCriterionMeans(bases: AssetBaseline[], criteria: string[]): Record<string, number> {
  return Object.fromEntries(criteria.map((c) => [c, mean(bases.map((b) => b.keptScores?.[c]).filter((v): v is number => num(v) !== null))]));
}

/**
 * The overall each review would have had without the accuracy cap: the plain mean of its
 * criterion scores (as scoreVersion computes it before that cap), still held at 8 when the
 * fewer-than-3-client-facts cap fired. Reviews the cap didn't touch keep their overall.
 */
export function overallWithoutAccuracyCap(r: ReviewResult, criteria: string[]): number {
  if (!(r.accuracyCap ?? (r.caps ?? []).some(isAccuracyCap))) return r.overall!;
  const vals = criteria.map((c) => r.scores?.[c]).filter((v): v is number => num(v) !== null);
  let o = mean(vals);
  if ((r.caps ?? []).some((c) => String(c).startsWith("overall capped at 8 (fewer than 3"))) o = Math.min(8, o);
  return round1(o);
}

/** Per asset: mean of its successful reviews. */
export function assetMeans(rs: ReviewResult[]): Map<string, number> {
  return new Map(Array.from(byAsset(rs).entries()).map(([k, xs]) => [k, mean(xs)]));
}

export interface ReportInput {
  date: string;
  clientId: string;
  scoring: Scoring;
  repeat: number;
  model: string;
  reasoning: string;
  target: number;
  criteria: string[];
  /** the assets the run set out to review */
  bases: AssetBaseline[];
  reviews: ReviewResult[];
  catalogue: CheckInfo[];
  costUsd: number;
  /** set when the run stopped before the end (a budget), with the reason */
  stoppedBy: string | null;
}

export function buildReport(i: ReportInput) {
  const ok = okReviews(i.reviews);
  const means = assetMeans(i.reviews);
  const compared = i.bases.filter((b) => means.has(b.assetId) && Number.isFinite(b.kept));
  const st = pairStats(compared.map((b) => [b.kept, means.get(b.assetId)!]));
  const planned = i.bases.length * i.repeat;
  const complete = !i.stoppedBy && i.bases.every((b) => okReviews(i.reviews.filter((r) => r.assetId === b.assetId)).length === i.repeat);
  const base = fairBaseline(compared);
  const newMean = mean(ok.map((r) => r.overall!));
  const noise = noiseStats(i.reviews);
  const spread = v2Spread(compared);
  const caps = capSummary(i.reviews);
  const claims = claimTotals(i.reviews);
  const top = i.scoring === "v3" ? topFailedChecks(i.reviews, i.catalogue) : [];
  const crit = criterionMeans(i.reviews, i.criteria);
  const keptCrit = keptCriterionMeans(compared, i.criteria);
  const withoutCap = mean(ok.map((r) => overallWithoutAccuracyCap(r, i.criteria)));
  const reachedTarget = compared.filter((b) => means.get(b.assetId)! >= i.target).length;
  const passLike = ok.filter((r) => r.overall! >= i.target && r.openClaims === 0).length;
  const T = i.target.toFixed(1);

  const L: string[] = [];
  L.push(`## Calibration report (${i.date})`, "");
  L.push(`Scoring: ${i.scoring}. Reviewer: ${i.model}, reasoning ${i.reasoning}. Reviews: ${ok.length} of ${planned} (${i.repeat} per text). Assets compared: ${st.n} of ${i.bases.length}. Cost: $${i.costUsd.toFixed(2)}.`, "");
  if (i.stoppedBy) L.push(`**Stopped early:** ${i.stoppedBy} The numbers below cover only the reviews done.`, "");
  L.push(`| Measure | Value |`, `|---|---|`,
    `| Mean legacy score | ${fmt(st.legacyMean)} |`, `| Mean new score | ${fmt(st.newMean)} |`,
    `| Mean difference (new - legacy) | ${fmt(st.meanDiff)} |`, `| Mean absolute difference | ${fmt(st.meanAbsDiff)} |`,
    `| Largest difference | ${fmt(st.maxAbsDiff)} |`, `| Correlation | ${fmt(st.r)} |`, "");

  L.push(`### Fair baseline`, "");
  L.push(`- v2 kept (best of ${base.bestOf || "?"} reviews): ${fmt(base.kept)}`);
  L.push(`- v2 all rounds: ${fmt(base.allRounds)}`);
  L.push(`- New mean (${i.scoring}, ${ok.length} review${ok.length === 1 ? "" : "s"}): ${fmt(newMean)}`, "");
  L.push(`v2 kept the best-scoring of several reviews of each page, and each review is noisy, so the kept score is the luckiest of several draws: a fresh single review of the same text is expected to come out lower. The mean of all v2 rounds is the fairer comparison.`, "");

  L.push(`### Noise`, "");
  L.push(`| Measure | New (${i.scoring}, ${i.repeat} review${i.repeat === 1 ? "" : "s"} per text) | v2 stored rounds |`, `|---|---|---|`);
  L.push(`| Mean within-asset standard deviation | ${noise.assets ? fmt(noise.meanSd) : "n/a"} | ${spread.assets ? fmt(spread.meanSd) : "n/a"} |`);
  L.push(`| Mean absolute difference between repeat reviews | ${noise.assets ? fmt(noise.meanAbsDiff) : "n/a"} | n/a |`, "");
  if (!noise.assets) L.push(`Noise is n/a: it needs at least two reviews of the same text (run with --repeat 2 or more).`);
  L.push(`v2's rounds were different versions of each page, so its spread is an upper bound on its noise, not a like-for-like noise figure.`, "");

  L.push(`### Caps and claims`, "");
  L.push(`- Reviews that hit "overall capped at accuracy + 1": ${caps.accuracyCap} of ${caps.reviews} (v2 stored rounds: ${base.roundCaps} of ${base.rounds})`);
  L.push(`- Reviews with accuracy 5 or lower: ${caps.accuracyAtMost5} of ${caps.reviews}`);
  if (i.scoring === "v3") {
    L.push(`- Verified fabricated claims: ${claims.fabricated}; verified unsupported claims: ${claims.unsupported}; stretches (low risk, not blocking): ${claims.stretch}; unverified claims (quote not found in the text, not scored): ${claims.unverified}`);
    L.push(`- Reviews with no open claims (openClaims = 0): ${claims.zeroOpen} of ${claims.reviewsWithLedger}`);
  }
  L.push("");
  if (i.scoring === "v3") {
    L.push(`### Checks failed most often`, "");
    if (top.length) {
      L.push(`| Check | What it checks | Failed | Partial | Total |`, `|---|---|---|---|---|`);
      for (const t of top) L.push(`| ${t.id} | ${t.text.replace(/\|/g, "/")} | ${t.fail} | ${t.partial} | ${t.count} |`);
    } else L.push(`No check failed.`);
    L.push("");
  }
  L.push(`### Criterion means`, "");
  L.push(`| Criterion | New (${i.scoring}) | v2 kept |`, `|---|---|---|`);
  for (const c of i.criteria) L.push(`| ${c} | ${fmt(crit[c])} | ${fmt(keptCrit[c])} |`);
  L.push("");

  // Verdict: facts only, each sentence backed by a number shown above.
  const V: string[] = [];
  if (!ok.length) V.push("No review completed, so there is nothing to compare.");
  else {
    V.push(`The new mean is ${fmt(newMean)} (scoring ${i.scoring}, ${ok.length} review${ok.length === 1 ? "" : "s"} of ${st.n} text${st.n === 1 ? "" : "s"}): ${signed(newMean - base.allRounds)} against the mean of all v2 rounds (${fmt(base.allRounds)}) and ${signed(newMean - base.kept)} against the v2 kept mean (${fmt(base.kept)}).`);
    V.push(`${caps.accuracyCap} of ${caps.reviews} reviews were held at accuracy + 1 by the cap (v2 stored rounds: ${base.roundCaps} of ${base.rounds})` + (caps.accuracyCap ? `; without that cap the new mean would be ${fmt(withoutCap)}.` : "."));
    if (noise.assets) {
      V.push(`Repeat reviews of the same text differed by ${fmt(noise.meanAbsDiff)} on average (mean standard deviation ${fmt(noise.meanSd)}); v2's spread across its stored rounds was ${fmt(spread.meanSd)}, an upper bound` +
        (Number.isFinite(spread.meanSd) && noise.meanSd < spread.meanSd ? ", so the noise measured here is below that upper bound." : Number.isFinite(spread.meanSd) && noise.meanSd >= spread.meanSd ? ", and the noise measured here is not below it." : "."));
    }
    if (i.scoring === "v3") V.push(`The reviewers found ${claims.fabricated} verified fabricated and ${claims.unsupported} verified unsupported claim${claims.unsupported === 1 ? "" : "s"} (${claims.unverified} more could not be found in the text); ${claims.zeroOpen} of ${claims.reviewsWithLedger} reviews had no open claims.`);
    V.push(`${reachedTarget} of ${st.n} text${st.n === 1 ? "" : "s"} averaged at or above the ${T} target` + (i.scoring === "v3" ? `; ${passLike} of ${ok.length} reviews reached it with no open claims, which v3 needs for "passed".` : "."));
    if (i.scoring === "v2") {
      V.push(st.n < 5 ? "Too few results to judge whether the reviewer scores like v2." : st.meanAbsDiff <= 0.5 && Math.abs(st.meanDiff) <= 0.3
        ? `Close to v2: the ${T} target means the same thing as before.`
        : `Different from v2 by ${signed(st.meanDiff)} on average: share this report in the build chat before relying on the ${T} target.`);
    } else V.push(`Whether the ${T} target suits v3 is to be decided from these numbers (docs/SCORING-V3.md section 8).`);
  }
  if (i.stoppedBy) V.push(`The run stopped early (${ok.length} of ${planned} reviews done), so these figures are partial.`);
  const verdict = V.join(" ");
  L.push(`Verdict: ${verdict}`);

  return {
    markdown: L.join("\n"),
    verdict,
    complete,
    summary: {
      ...st, scoring: i.scoring, repeat: i.repeat, reviewsDone: ok.length, reviewsPlanned: planned, complete, stoppedBy: i.stoppedBy,
      baseline: { kept: base.kept, allRounds: base.allRounds, bestOf: base.bestOf, rounds: base.rounds, roundCaps: base.roundCaps }, newMean,
      noise: { assets: noise.assets, meanSd: noise.meanSd, meanAbsDiff: noise.meanAbsDiff, v2MeanSd: spread.meanSd },
      caps, claims: i.scoring === "v3" ? claims : null, topChecks: top, criterionMeans: crit, keptCriterionMeans: keptCrit,
      meanWithoutAccuracyCap: withoutCap, reachedTarget, target: i.target,
    },
  };
}

/** Split text into pieces of at most `max` characters, at line ends where possible (the audit log keeps strings up to 500). */
export function chunkText(s: string, max = 480): string[] {
  const out: string[] = [];
  let cur = "";
  const push = () => { if (cur) out.push(cur); cur = ""; };
  for (const line of s.split("\n")) {
    const piece = line + "\n";
    if (piece.length > max) { push(); for (let k = 0; k < piece.length; k += max) out.push(piece.slice(k, k + max)); continue; }
    if (cur.length + piece.length > max) push();
    cur += piece;
  }
  push();
  return out;
}
