/**
 * Calibration records: how one review of one kept text is scored, stored and found again.
 *
 * Scoring goes through the kernel exactly as the pipeline does (prompt, validator, normaliser,
 * scoreVersion), for whichever scoring variant the kernel was created with.
 *
 * Storage (from 17 Dec 2026): each asset's reviews are written as one `calibration.review` audit
 * entry (outputs: runId, scoring, asset id, keyword, the asset's v2 numbers, and per review the
 * scores, overall, caps, claims, failed checks, cost and the llm_calls ids), and the run's summary
 * and report as one `calibration.run` entry with the same runId. One entry per asset keeps each
 * entry well inside the audit writer's limits (50 items per list, 500 characters per string).
 *
 * Runs from before that stored only the model calls (llm_calls + llm_payloads, kept 90 days).
 * Those are linked back to their asset from the stored prompt: first by the exact text reviewed
 * (the <draft> block equals the asset's kept text), then by the <keyword> in the prompt's <brief>.
 */
import { reviewHelpers, type Kernel } from "@seo/kernel";
import { parseJsonReply } from "../llm/openrouter.js";
import { isAccuracyCap, type CheckInfo, type Claim, type FailedCheck, type ReviewResult, type Scoring } from "./stats.js";

const str = (v: unknown, max: number) => String(v ?? "").slice(0, max);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

export interface ScoringWorld { client: any; clientId: string; assets: any[]; settings: any }

/** The pipeline's reviewer, validator, normaliser and scorer for one client, from kernel K. */
export function reviewKit(K: Kernel, w: ScoringWorld) {
  const { validateReview, normReview } = reviewHelpers(K);
  const H = K.House.get(w.settings);
  const criteria: string[] = (K.Runner as any).CRIT.concat((H.extraCriteria ?? []).map((x: any) => x.key));
  const catalogue: CheckInfo[] = arr(K.ScoringV3?.CHECKS).map((c: any) => ({ id: String(c.id), criterion: c.criterion, weight: c.weight, graded: c.graded, text: String(c.text ?? "") }));
  const ctxFor = (a: any) => {
    const typeRec = K.Types.get(a.assetType, w.settings);
    const kwMeta = (w.client.keywords ?? []).find((k: any) => k.id === a.keywordId) ?? null;
    const others = w.assets.filter((x) => x.id !== a.id && x.final);
    const sourcePage = a.kind === "improve" && a.original ? a.original : null;
    return { typeRec, others, sourcePage, ctx: { client: { ...w.client, id: w.clientId }, keyword: a.keyword, type: a.assetType, typeRec, kwMeta, others, instructions: a.instructions || "", sourcePage } };
  };
  return {
    criteria, catalogue,
    validate: validateReview(criteria),
    /** the kept text as the reviewer sees it */
    draftOf: (a: any) => K.Prompts.serialize(a.final) as string,
    prompt: (a: any) => K.Prompts.reviewer(ctxFor(a).ctx, K.Prompts.serialize(a.final), w.settings),
    /** v: the reviewer's parsed JSON (already validated). text: the version reviewed (default: the kept text). */
    score: (a: any, v: any, text?: any) => {
      const { typeRec, others, sourcePage } = ctxFor(a);
      const review = normReview(v, criteria);
      const env = {
        keyword: a.keyword, type: a.assetType, typeRec, banned: K.Prompts.banList(w.client, w.settings), brand: w.client.name || "", criteria, keepSlug: !!sourcePage,
        sameType: others.filter((x) => x.assetType === a.assetType).map((x) => ({ id: x.id, keyword: x.keyword, markdown: x.final.markdown || "" })),
      };
      const scored = (K.Runner as any)._scoreVersion({ asset: text ?? a.final, review }, env);
      return { review, scored };
    },
    parseText: (t: string) => K.Prompts.parse(t)?.asset ?? null,
  };
}
export type ReviewKit = ReturnType<typeof reviewKit>;

function normClaims(list: unknown): Claim[] {
  return arr(list).filter((c) => c && typeof c === "object").map((c: any) => ({
    quote: str(c.quote, 300), class: str(c.class, 20), why: str(c.why, 300), fix: str(c.fix, 300), verified: c.verified === true, ...(c.duplicate ? { duplicate: true } : {}),
  }));
}

/** Failed and partial checks; a check id missing from the review counts as failed (as v3 scores it). */
export function failedChecks(checks: unknown, catalogue: CheckInfo[]): FailedCheck[] {
  const given = arr(checks).filter((c) => c && typeof c === "object" && c.id);
  const seen = new Set(given.map((c: any) => String(c.id)));
  const out: FailedCheck[] = given
    .filter((c: any) => !["pass", "na"].includes(String(c.grade)))
    .map((c: any) => ({ id: String(c.id), grade: c.grade === "partial" ? "partial" : "fail", quote: str(c.quote, 300), fix: c.missing ? "(check missing from the review)" : str(c.fix, 300) }));
  for (const c of catalogue) if (!seen.has(c.id)) out.push({ id: c.id, grade: "fail", quote: "", fix: "(check missing from the review)" });
  return out;
}

/** One review as stored and reported. */
export function toReviewRecord(a: any, repeat: number, scoring: Scoring, review: any, s: any, catalogue: CheckInfo[], cost: { usd: number; callIds: number[] }): ReviewResult {
  const caps = arr(s.caps).map((c) => str(c, 200));
  const base: ReviewResult = {
    assetId: String(a.id), keyword: String(a.keyword ?? ""), scoring, repeat, ok: true,
    overall: s.overall, scores: { ...(s.scores ?? {}) }, caps, accuracyCap: caps.some(isAccuracyCap),
    costUsd: Math.round(cost.usd * 1e6) / 1e6, callIds: cost.callIds.slice(0, 20),
  };
  if (scoring === "v3") {
    const claims = normClaims(s.claims ?? review.claims);
    return {
      ...base, claims,
      invented: claims.filter((c) => !c.duplicate).map((c) => `[${c.class}] ${c.quote}${c.why ? " (" + c.why + ")" : ""}${c.verified ? "" : " [quote not found in the text]"}`),
      failedChecks: failedChecks(review.checks, catalogue),
      openClaims: typeof s.openClaims === "number" ? s.openClaims : null,
    };
  }
  return { ...base, invented: arr(review.inventedClaims).map((c) => str(c, 300)) };
}

export function failedRecord(a: any, repeat: number, scoring: Scoring, error: string, cost: { usd: number; callIds: number[] }): ReviewResult {
  return { assetId: String(a.id), keyword: String(a.keyword ?? ""), scoring, repeat, ok: false, error: str(error, 200), costUsd: Math.round(cost.usd * 1e6) / 1e6, callIds: cost.callIds.slice(0, 20) };
}

/* ---------------- runs recorded before the persistent record existed ---------------- */

/** The reviewer prompt text from a stored llm_payloads.prompt: a JSON array of {role, content} messages (or, defensively, a plain string). */
export function promptText(prompt: unknown): string {
  if (typeof prompt === "string") {
    try { return promptText(JSON.parse(prompt)); } catch { return prompt; }
  }
  if (Array.isArray(prompt)) {
    const user = prompt.find((m) => m && m.role === "user");
    return typeof user?.content === "string" ? user.content : "";
  }
  return "";
}
export function promptKeyword(text: string): string | null {
  const m = /<brief>[\s\S]*?<keyword>([\s\S]*?)<\/keyword>/.exec(text);
  return m ? m[1].trim() : null;
}
/** The text that was reviewed: the last <draft> block of the reviewer prompt. */
export function promptDraft(text: string): string | null {
  const a = text.lastIndexOf("<draft>\n");
  if (a < 0) return null;
  const b = text.indexOf("\n</draft>", a);
  return b < 0 ? null : text.slice(a + "<draft>\n".length, b);
}

export interface StoredCall { id: number; status: string; prompt: unknown; output: string | null; hasPayload: boolean }
export interface LinkAsset { id: string; keyword: string; draft: string }
export type LinkHow = "text" | "keyword";

/**
 * Which stored calls belong to which asset. Exact text first (the asset's kept text is what was
 * reviewed: certain), then keyword (unique keyword among this client's assets: reliable unless the
 * keyword is shared). Calls with no payload, a prompt we can't read, or no unique match are
 * returned as unlinked.
 */
export function linkCalls(calls: StoredCall[], assets: LinkAsset[]) {
  const byDraft = new Map<string, string[]>();
  const byKw = new Map<string, string[]>();
  const norm = (k: string) => k.trim().toLowerCase().replace(/\s+/g, " ");
  for (const a of assets) {
    byDraft.set(a.draft, [...(byDraft.get(a.draft) ?? []), a.id]);
    byKw.set(norm(a.keyword), [...(byKw.get(norm(a.keyword)) ?? []), a.id]);
  }
  const linked = new Map<string, Array<{ call: StoredCall; how: LinkHow; draft: string | null }>>();
  const unlinked: Array<{ call: StoredCall; reason: string }> = [];
  for (const call of calls) {
    if (!call.hasPayload) { unlinked.push({ call, reason: "payload no longer stored (prompts and replies are kept 90 days)" }); continue; }
    const text = promptText(call.prompt);
    const draft = promptDraft(text);
    const kw = promptKeyword(text);
    const exact = draft !== null ? byDraft.get(draft) ?? [] : [];
    let id: string | null = null; let how: LinkHow = "text";
    if (exact.length === 1) id = exact[0];
    else if (kw !== null) {
      const ids = byKw.get(norm(kw)) ?? [];
      if (ids.length === 1) { id = ids[0]; how = "keyword"; }
      else { unlinked.push({ call, reason: ids.length ? `keyword "${kw}" is shared by ${ids.length} assets` : `no asset has the keyword "${kw}" any more` }); continue; }
    } else { unlinked.push({ call, reason: "the stored prompt has no keyword" }); continue; }
    linked.set(id, [...(linked.get(id) ?? []), { call, how, draft }]);
  }
  return { linked, unlinked };
}

/** Parse a stored reply as the openrouter client does; null if it isn't readable JSON. */
export function parseStoredOutput(output: string | null): unknown | null {
  if (!output || !output.trim()) return null;
  try { return parseJsonReply(output); } catch { return null; }
}
