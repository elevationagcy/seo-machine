/**
 * Intent and cannibalisation gate (build prompt 8.4; docs/PHASE-3-SPEC.md part B). Runs before a
 * live job is created:
 *
 *   approved list has the keyword -> the owner's decision there counts (new / improve / skip, and
 *                                    the mapped page for an improvement)
 *   otherwise                     -> Search Console decides: a page on the domain that already gets
 *                                    impressions for that exact query makes it an overlap
 *
 * An extra round, a revision and a redraft of an existing asset add no page, so they pass.
 * A keyword that isn't on an approved list may still be drafted (drafting is not publishing);
 * the result says so in notOnApprovedList.
 */
import type pg from "pg";
import { clientStatus } from "../clients.js";
import type { Config } from "../config.js";
import { audit } from "../repo/audit.js";
import { currentApprovedKeywords } from "./approved.js";
import { normKeyword } from "./text.js";

export interface OverlapPage { page: string; impressions: number; clicks: number; position: number }
export interface OverlapEvidence { keyword: string; days: number; pages: OverlapPage[] }
export interface GateEvidence extends OverlapEvidence { mappedUrl?: string | null; listVersion?: number }

export interface GateResult {
  ok: boolean; code?: string; message?: string; evidence?: unknown;
  /** The keyword isn't on the client's approved target list (or there is none yet). To be stored on the job. */
  notOnApprovedList?: boolean;
  /** Set when an overlap was allowed because the person chose "new" and gave a reason. */
  overlapOverride?: { reason: string };
  /** On a refusal: sending overlapDecision "new" with a reason would let this job through. */
  overridable?: boolean;
}

export const OVERLAP_DAYS = 90;
const MAX_LISTED = 5;

/**
 * Pages on the domain that got impressions for exactly this query in the last 90 days, most
 * impressions first. Position is the impression-weighted average. "#section" links count towards
 * their page. Search Console queries are stored as Google sends them, in lower case.
 */
export async function overlapEvidence(q: pg.Pool, clientId: string, keyword: string): Promise<OverlapEvidence> {
  const kw = normKeyword(keyword);
  if (!kw) return { keyword: kw, days: OVERLAP_DAYS, pages: [] };
  const r = await q.query(
    `SELECT split_part(page, '#', 1) AS page, sum(impressions)::int AS impressions, sum(clicks)::int AS clicks,
            round(sum(position * impressions) / sum(impressions), 1)::float AS position
       FROM gsc_daily
      WHERE client_id = $1 AND query = ANY($2::text[]) AND impressions > 0
        AND date >= to_char((now() AT TIME ZONE 'America/Los_Angeles') - make_interval(days => $3), 'YYYY-MM-DD')
      GROUP BY 1 ORDER BY 2 DESC, 1`,
    [clientId, [...new Set([kw, String(keyword).trim()])], OVERLAP_DAYS]);
  return { keyword: kw, days: OVERLAP_DAYS, pages: r.rows.map((x) => ({ page: x.page, impressions: x.impressions, clicks: x.clicks, position: Number(x.position) })) };
}

/** The same page however it is written: http or https, www or not, trailing slash or not, any #section. */
export function samePage(a: string | null | undefined, b: string | null | undefined): boolean {
  const key = (s: string | null | undefined) => {
    try { const u = new URL(String(s)); return u.host.toLowerCase().replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search; } catch { return null; }
  };
  const x = key(a);
  return x !== null && x === key(b);
}

const describe = (pages: OverlapPage[]) =>
  pages.slice(0, MAX_LISTED).map((p) => `${p.page} (${p.impressions} impression${p.impressions === 1 ? "" : "s"}, average position ${p.position})`).join("; ") +
  (pages.length > MAX_LISTED ? `; and ${pages.length - MAX_LISTED} more` : "");

/** Called by POST /api/jobs before a live job is created (mock jobs and dormant clients are handled there first). */
export async function checkJobGate(q: pg.Pool, sys: pg.Pool, cfg: Config, spec: any): Promise<GateResult> {
  const clientId = String(spec?.clientId ?? "");
  if (cfg.llm?.mode === "mock" || spec?.mock === true) return { ok: true };
  if (clientStatus(cfg, clientId) === "dormant") return { ok: false, code: "client_dormant", message: "This client is dormant. No jobs run until the owner switches it to active." };

  const mode = String(spec?.mode ?? "new");
  const keyword = normKeyword(spec?.keyword);
  const list = await currentApprovedKeywords(q, clientId);
  const entry = keyword ? list?.byKeyword.get(keyword) ?? null : null;
  const mark = entry ? {} : { notOnApprovedList: true };

  // Work on an asset that already exists adds no page.
  if (mode === "round" || mode === "instruct") return { ok: true, ...mark };
  if (mode === "regenerate" && spec?.assetId) {
    const a = await q.query("SELECT 1 FROM assets WHERE id = $1 AND client_id = $2", [String(spec.assetId), clientId]);
    if (a.rowCount) return { ok: true, ...mark };
  }
  // An improve job may leave the keyword open; the pipeline then infers it from the page it improves.
  if (!keyword) return { ok: true, ...mark };

  const found = await overlapEvidence(q, clientId, keyword);
  const evidence: GateEvidence = { ...found, pages: found.pages.slice(0, MAX_LISTED), ...(entry ? { mappedUrl: entry.mappedUrl, listVersion: list!.version } : {}) };
  const improve = mode === "improve";
  const target = improve && spec?.pageId ? String((await q.query("SELECT url FROM pages WHERE id = $1 AND client_id = $2", [String(spec.pageId), clientId])).rows[0]?.url ?? "") : "";
  const refuse = (code: string, message: string): GateResult => ({ ok: false, code, message, evidence, ...mark });

  if (entry) {
    if (entry.action === "skip") return refuse("skipped", `"${entry.keyword}" is marked "skip" on the approved target list${entry.reason ? ` (${entry.reason})` : ""}. Change its action on the Strategy page to work on it.`);
    if (improve) {
      if (entry.mappedUrl && !samePage(target, entry.mappedUrl)) return refuse("overlap", `The approved target list maps "${entry.keyword}" to ${entry.mappedUrl}${target ? `, but this job improves ${target}` : ""}. Queue the improve job for the mapped page, or change the keyword on the Strategy page.`);
      return { ok: true, evidence };
    }
    if (entry.action === "improve") {
      return refuse("overlap", entry.mappedUrl
        ? `The approved target list says to improve ${entry.mappedUrl} for "${entry.keyword}", not to write a new page. Queue an improve job for that page, or change the action on the Strategy page.`
        : `The approved target list says to improve an existing page for "${entry.keyword}", not to write a new one. Queue an improve job for that page, or change the action on the Strategy page.`);
    }
    return { ok: true, evidence }; // the owner approved a new page for this keyword
  }

  if (!found.pages.length) return { ok: true, evidence, ...mark };
  if (improve && found.pages.some((p) => samePage(p.page, target))) return { ok: true, evidence, ...mark };
  const reason = String(spec?.overlapReason ?? "").trim().slice(0, 500);
  if (spec?.overlapDecision === "new" && reason) {
    // Recorded here so the decision is never lost; the caller's own audit entry names the person.
    await audit(sys, { actorType: "system", action: "job.overlap_decision", clientId, target: spec?.id ? String(spec.id) : null, reason, inputs: { keyword, mode, decision: "new", pages: evidence.pages } });
    return { ok: true, evidence, ...mark, overlapOverride: { reason } };
  }
  return { overridable: true, ...refuse("overlap", `Google already shows ${found.pages.length === 1 ? "a page" : `${found.pages.length} pages`} of this site for "${keyword}" (last ${OVERLAP_DAYS} days): ${describe(found.pages)}. ${improve ? "Improve one of those pages instead" : `Queue an improve job for ${found.pages.length === 1 ? "that page" : "one of them"}`}, or choose "new" and give a reason.`) };
}
