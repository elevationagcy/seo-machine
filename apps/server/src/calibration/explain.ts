/**
 * `calibrate.js --explain`: what the last calibration run actually saw, for free (no AI calls).
 * docs/SCORING-V3.md section 1 point 5 and section 7.
 *
 * Finding the run: the newest `calibration.run` or `calibration.review` audit entry for the client.
 * - If it carries a runId, the run's `calibration.review` entries hold every review: nothing is guessed.
 * - Otherwise it is a run from before 17 Dec 2026, which stored only the model calls. Its calls are
 *   the reviewer calls calibrate made for this client (llm_calls with job_id NULL: no other code
 *   makes client calls outside a job) between the previous calibration run (or 6 hours before,
 *   whichever is later) and this run's audit entry. Each is linked to its asset (records.ts
 *   linkCalls) and its stored reply is re-scored with the kernel exactly as calibrate scored it.
 */
import type pg from "pg";
import { linkCalls, parseStoredOutput, toReviewRecord, type LinkHow, type ReviewKit, type StoredCall } from "./records.js";
import { capSummary, criterionMeans, fmt, isAccuracyCap, keptCriterionMeans, mean, overallWithoutAccuracyCap, v2Baseline, type AssetBaseline, type ReviewResult, type Scoring } from "./stats.js";

export interface ExplainRow {
  assetId: string;
  keyword: string;
  base: AssetBaseline;
  reviews: ReviewResult[];
  /** set when no usable record exists for this asset */
  note?: string;
  link?: "record" | LinkHow;
}
export interface ExplainRun { source: "record" | "calls"; at: string | null; runId: string | null; scoring: Scoring; rows: ExplainRow[]; notes: string[] }

const LEGACY_WINDOW_HOURS = 6;

type Latest = { kind: "record"; runId: string; at: string } | { kind: "calls"; from: Date; to: Date; at: string | null; fromAudit: boolean } | null;

/** Which run is "the most recent calibration run" for the client. sys: system scope (audit log). db: the client's scope. */
export async function findLatestRun(sys: pg.Pool, db: pg.Pool, clientId: string): Promise<Latest> {
  const last = (await sys.query(
    "SELECT id, at, action, outputs FROM audit_log WHERE client_id = $1 AND action IN ('calibration.run', 'calibration.review') ORDER BY id DESC LIMIT 1", [clientId])).rows[0];
  if (last && typeof last.outputs?.runId === "string") return { kind: "record", runId: last.outputs.runId, at: new Date(last.at).toISOString() };
  let to: Date; let fromAudit = false;
  if (last) { to = new Date(last.at); fromAudit = true; }
  else {
    const c = (await db.query("SELECT max(created_at) AS t FROM llm_calls WHERE client_id = $1 AND job_id IS NULL AND role = 'reviewer'", [clientId])).rows[0];
    if (!c?.t) return null;
    to = new Date(c.t);
  }
  const prev = last ? (await sys.query("SELECT max(at) AS t FROM audit_log WHERE client_id = $1 AND action = 'calibration.run' AND id < $2", [clientId, last.id])).rows[0]?.t : null;
  const floor = new Date(to.getTime() - LEGACY_WINDOW_HOURS * 3600_000);
  const from = prev && new Date(prev) > floor ? new Date(prev) : floor;
  return { kind: "calls", from, to, at: fromAudit ? to.toISOString() : null, fromAudit };
}

/** Rows from a run with the persistent record. */
export async function loadRecordedRun(sys: pg.Pool, clientId: string, runId: string, assets: any[]): Promise<ExplainRun> {
  const entries = (await sys.query("SELECT at, outputs FROM audit_log WHERE client_id = $1 AND action = 'calibration.review' AND outputs->>'runId' = $2 ORDER BY id", [clientId, runId])).rows;
  const run = (await sys.query("SELECT at, outputs FROM audit_log WHERE client_id = $1 AND action = 'calibration.run' AND outputs->>'runId' = $2 ORDER BY id DESC LIMIT 1", [clientId, runId])).rows[0];
  const byId = new Map(assets.map((a) => [a.id, a]));
  const rows: ExplainRow[] = [];
  const notes: string[] = [];
  let scoring: Scoring = run?.outputs?.scoring === "v3" ? "v3" : "v2";
  for (const e of entries) {
    const o = e.outputs ?? {};
    if (o.scoring === "v3") scoring = "v3";
    const a = byId.get(o.assetId);
    const stored = o.legacy && typeof o.legacy === "object" ? o.legacy : null;
    const base: AssetBaseline = stored
      ? { assetId: String(o.assetId), keyword: String(o.keyword ?? ""), kept: Number(stored.kept), keptScores: stored.keptScores ?? null, rounds: Array.isArray(stored.rounds) ? stored.rounds : [], roundCaps: Number(stored.roundCaps) || 0 }
      : v2Baseline(a ?? { id: o.assetId, keyword: o.keyword });
    const reviews: ReviewResult[] = (Array.isArray(o.reviews) ? o.reviews : []).map((r: any) => ({ ...r, assetId: String(o.assetId), keyword: String(o.keyword ?? ""), scoring: o.scoring === "v3" ? "v3" : "v2" }));
    rows.push({ assetId: String(o.assetId), keyword: String(o.keyword ?? ""), base, reviews, link: "record", note: reviews.some((r) => r.ok) ? undefined : "no review completed for this asset in that run" });
  }
  const planned = Array.isArray(run?.outputs?.assetIds) ? run.outputs.assetIds as string[] : [];
  for (const id of planned) if (!rows.some((r) => r.assetId === id)) {
    const a = byId.get(id);
    rows.push({ assetId: id, keyword: String(a?.keyword ?? id), base: v2Baseline(a ?? { id }), reviews: [], note: "record not available (the run stopped before this asset)" });
  }
  if (!run) notes.push("This run has no summary entry (it did not finish); showing the assets it recorded.");
  return { source: "record", at: run ? new Date(run.at).toISOString() : entries.length ? new Date(entries[entries.length - 1].at).toISOString() : null, runId, scoring, rows, notes };
}

/**
 * Scores each recorded review's stored reply again with the kernel installed now. Free: it reads
 * llm_payloads only. It shows what a change to the scoring rules does to reviews already paid for.
 * The reply was written under the prompt of its day, so this shows the effect of the maths, not of
 * any change to the reviewer's instructions.
 */
export async function rescoreRecordedRun(db: pg.Pool, run: ExplainRun, assets: any[], kitFor: (scoring: Scoring) => ReviewKit): Promise<void> {
  const byId = new Map(assets.map((a) => [a.id, a]));
  for (const row of run.rows) for (const v of row.reviews) {
    if (!v.ok) continue;
    const id = (v.callIds ?? []).slice(-1)[0];
    const a = byId.get(row.assetId);
    try {
      if (!id || !a?.final) throw new Error("no stored reply for this review");
      const p = (await db.query("SELECT output FROM llm_payloads WHERE call_id = $1", [id])).rows[0];
      const parsed: any = parseStoredOutput(p?.output ?? null);
      const kit = kitFor(v.scoring);
      if (!parsed || kit.validate(parsed)) throw new Error("the stored reply is no longer available or can't be read");
      const { scored } = kit.score(a, parsed);
      v.rescored = { overall: scored.overall, scores: scored.scores, caps: scored.caps ?? [] };
    } catch (e: any) { v.rescored = { error: String(e?.message ?? e).slice(0, 140) }; }
  }
}

/** Rows from a run that stored only its model calls: link each call to its asset and re-score its stored reply. */
export async function loadCallsRun(db: pg.Pool, clientId: string, from: Date, to: Date, scored: any[], kitFor: (scoring: Scoring) => ReviewKit): Promise<ExplainRun> {
  const r = await db.query(
    `SELECT c.id, c.status, p.call_id IS NOT NULL AS has_payload, p.prompt, p.output
       FROM llm_calls c LEFT JOIN llm_payloads p ON p.call_id = c.id
      WHERE c.client_id = $1 AND c.job_id IS NULL AND c.role = 'reviewer' AND c.created_at > $2 AND c.created_at <= $3
      ORDER BY c.id`, [clientId, from, to]);
  const all: StoredCall[] = r.rows.map((x) => ({ id: Number(x.id), status: String(x.status), prompt: x.prompt, output: x.output, hasPayload: !!x.has_payload }));
  const calls = all.filter((c) => c.status === "ok" || c.status === "cache_hit");
  const kit2 = kitFor("v2");
  const { linked, unlinked } = linkCalls(calls, scored.map((a) => ({ id: a.id, keyword: String(a.keyword ?? ""), draft: kit2.draftOf(a) })));
  const notes: string[] = [];
  let anyV3 = false;
  const rows: ExplainRow[] = scored.map((a) => {
    const base = v2Baseline(a);
    const mine = linked.get(a.id) ?? [];
    const reviews: ReviewResult[] = [];
    let unreadable = 0;
    for (const m of mine) {
      const v: any = parseStoredOutput(m.call.output);
      const scoring: Scoring = v && Array.isArray(v.checks) ? "v3" : "v2";
      const kit = kitFor(scoring);
      if (!v || kit.validate(v)) { unreadable++; continue; } // a reply calibrate couldn't use either (it retried)
      // The text reviewed: the kept text if it still matches, else the stored copy from the prompt.
      const text = m.how === "text" || !m.draft ? undefined : kit.parseText(m.draft) ?? undefined;
      try {
        const { review, scored: s } = kit.score(a, v, text);
        if (scoring === "v3") anyV3 = true;
        reviews.push(toReviewRecord(a, reviews.length + 1, scoring, review, s, kit.catalogue, { usd: 0, callIds: [m.call.id] }));
      } catch (e: any) { unreadable++; notes.push(`call ${m.call.id} (${a.keyword}) could not be re-scored: ${String(e?.message ?? e).slice(0, 120)}`); }
    }
    const how = mine.some((m) => m.how === "keyword") ? "keyword" : "text";
    const note = reviews.length ? undefined : mine.length ? `record not available (${unreadable} stored repl${unreadable === 1 ? "y" : "ies"} could not be read)` : "record not available (no stored review found for this asset in that run)";
    return { assetId: a.id, keyword: String(a.keyword ?? ""), base, reviews, link: reviews.length ? how : undefined, note };
  });
  const failed = all.length - calls.length;
  if (failed) notes.push(`${failed} call${failed === 1 ? "" : "s"} in that run failed and stored no review.`);
  for (const u of unlinked) notes.push(`call ${u.call.id} not linked to an asset: ${u.reason}.`);
  return { source: "calls", at: to.toISOString(), runId: null, scoring: anyV3 ? "v3" : "v2", rows, notes };
}

const trim = (s: string, n = 160) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** The --explain printout. Pure: takes the rows, returns the text. */
export function formatExplain(run: ExplainRun, criteria: string[], clientId: string): string {
  const L: string[] = [];
  const reviews = run.rows.flatMap((r) => r.reviews.filter((x) => x.ok));
  const linkCounts = { record: 0, text: 0, keyword: 0, none: 0 };
  for (const r of run.rows) linkCounts[r.link ?? "none"]++;
  L.push(`## Last calibration run for ${clientId}${run.at ? ` (${run.at.slice(0, 16).replace("T", " ")} UTC)` : ""}`, "");
  L.push(run.source === "record"
    ? `Source: the run's saved record (run ${run.runId}). Scoring: ${run.scoring}.`
    : `Source: the stored model calls (this run is older than the saved record). Linked by the exact text reviewed: ${linkCounts.text}; by keyword only: ${linkCounts.keyword}; not available: ${linkCounts.none}. Scoring: ${run.scoring}.`);
  L.push("");
  run.rows.forEach((r, n) => {
    L.push(`### ${n + 1}. ${r.keyword}`);
    L.push(`Legacy kept score: ${fmt(r.base.kept, 1)}${r.base.keptScores ? " (" + criteria.map((c) => `${c} ${r.base.keptScores?.[c] ?? "n/a"}`).join(", ") + ")" : ""}`);
    if (r.note) L.push(r.note);
    if (r.link === "keyword") L.push("(linked by keyword; the stored copy of the reviewed text was used for re-scoring)");
    for (const v of r.reviews) {
      const tag = r.reviews.length > 1 ? ` [review ${v.repeat}]` : "";
      if (!v.ok) { L.push(`- New${tag}: failed (${v.error ?? "unknown error"})`); continue; }
      L.push(`- New overall${tag}: ${fmt(v.overall!, 1)}  ·  ${criteria.map((c) => `${c} ${v.scores?.[c] ?? "n/a"}`).join(", ")}`);
      L.push(`  Capped at accuracy + 1: ${v.accuracyCap ?? (v.caps ?? []).some(isAccuracyCap) ? "yes" : "no"}${(v.caps ?? []).filter((c) => !isAccuracyCap(c)).length ? "; other caps: " + (v.caps ?? []).filter((c) => !isAccuracyCap(c)).join("; ") : ""}${v.scoring === "v3" && typeof v.openClaims === "number" ? `; open claims: ${v.openClaims}` : ""}`);
      if (v.rescored) L.push("error" in v.rescored
        ? `  With today's scoring rules: not available (${v.rescored.error})`
        : `  With today's scoring rules: overall ${fmt(v.rescored.overall, 1)}  ·  ${criteria.map((c) => `${c} ${(v.rescored as any).scores?.[c] ?? "n/a"}`).join(", ")}${v.rescored.caps.length ? "  ·  caps: " + v.rescored.caps.join("; ") : ""}`);
      if (v.scoring === "v3") {
        const cl = v.claims ?? [];
        L.push(`  Claims: ${cl.filter((c: any) => c.class === "fabricated" && c.verified).length} fabricated, ${cl.filter((c: any) => c.class === "unsupported" && c.verified).length} unsupported, ${cl.filter((c: any) => c.class === "stretch" && c.verified).length} stretch, ${cl.filter((c: any) => !c.verified).length} unverified`);
        const fc = v.failedChecks ?? [];
        if (fc.length) L.push(`  Checks not passed (${fc.length}): ${fc.map((c: any) => `${c.id} ${c.grade}`).join(", ")}`);
      }
      const inv = v.invented ?? [];
      if (!inv.length) L.push("  Invented claims listed: none");
      else { L.push(`  Invented claims listed (${inv.length}):`); inv.forEach((c, k) => L.push(`    ${k + 1}. ${trim(String(c))}`)); }
    }
    L.push("");
  });

  const caps = capSummary(reviews);
  const withRows = run.rows.filter((r) => r.reviews.some((x) => x.ok));
  const newCrit = criterionMeans(reviews, criteria);
  const keptCrit = keptCriterionMeans(withRows.map((r) => r.base), criteria);
  const newMean = mean(reviews.map((r) => r.overall!));
  const keptMean = mean(withRows.map((r) => r.base.kept).filter(Number.isFinite));
  const noCap = mean(reviews.map((r) => overallWithoutAccuracyCap(r, criteria)));
  L.push(`### Summary`, "");
  L.push(`- Reviews with accuracy 5 or lower: ${caps.accuracyAtMost5} of ${caps.reviews}`);
  L.push(`- Reviews that hit "overall capped at accuracy + 1": ${caps.accuracyCap} of ${caps.reviews}`);
  L.push(`- Mean overall: new ${fmt(newMean)}, legacy kept ${fmt(keptMean)}`, "");
  L.push(`| Criterion | New (mean) | Legacy kept (mean) |`, `|---|---|---|`);
  for (const c of criteria) L.push(`| ${c} | ${fmt(newCrit[c])} | ${fmt(keptCrit[c])} |`);
  L.push("");
  const gap = keptMean - newMean;
  let conclusion: string;
  if (!caps.reviews) conclusion = "No stored review could be read, so nothing can be concluded from this run.";
  else if (!caps.accuracyCap) conclusion = `No review hit the accuracy cap, so the ${fmt(gap)}-point gap to the legacy kept mean comes from the criterion scores themselves.`;
  else {
    const explained = noCap - newMean;
    const head = `${caps.accuracyCap} of ${caps.reviews} reviews were held at accuracy + 1 by the cap; without it the new mean would be ${fmt(noCap)} instead of ${fmt(newMean)}`;
    conclusion = !(gap > 0) ? `${head}. The new mean is not below the legacy kept mean (${fmt(keptMean)}).`
      : explained >= gap ? `${head}, so the cap alone accounts for the whole ${fmt(gap)}-point gap to the legacy kept mean (${fmt(keptMean)}).`
      : `${head}, so the cap accounts for ${fmt(explained)} of the ${fmt(gap)}-point gap to the legacy kept mean (${fmt(keptMean)}); the rest comes from the criterion scores.`;
  }
  L.push(`Conclusion: ${conclusion}`);
  const re = reviews.filter((r) => r.rescored && !("error" in r.rescored));
  if (re.length) L.push("", `With today's scoring rules, the same ${re.length} stored review${re.length === 1 ? "" : "s"} average ${fmt(mean(re.map((r) => (r.rescored as any).overall)))} overall and ${fmt(mean(re.map((r) => (r.rescored as any).scores?.accuracy).filter((x) => typeof x === "number")))} for accuracy (recorded at the time: ${fmt(mean(re.map((r) => r.overall!)))} overall). No AI calls were made for this.`);
  if (run.notes.length) { L.push("", "Notes:"); for (const n of run.notes) L.push(`- ${n}`); }
  return L.join("\n");
}
