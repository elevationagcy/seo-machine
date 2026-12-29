/**
 * The SERP summary added to the brief (build prompt 8.3). Plain text built from fixed wording and
 * capped, inert competitor strings; at most MAX_SUMMARY characters, which is also where the
 * kernel cuts it. When it would be longer, the H2 outlines are shortened (never the two computed
 * lines at the end).
 */
import { inert } from "./text.js";

export const MAX_SUMMARY = 6000;

export interface SerpResultRow {
  rank: number; domain: string; url: string; title: string; pageType: string | null;
  h1: string; h2: string[]; words: number | null; fetched: boolean; note: string | null;
}
export interface SerpFeatures {
  localPack: boolean; aiOverview: boolean; itemTypes: string[];
  /** Where the results came from. */
  source?: "rank_check" | "live" | "snapshot";
  /** The client's own best position in this top 10, if it is there. */
  ownRank?: number | null; ownUrl?: string | null;
  /** True on a row that records why there is no SERP section. Such a row is never reused. */
  unavailable?: boolean;
}

export function median(ns: number[]): number | null {
  if (!ns.length) return null;
  const s = [...ns].sort((a, b) => a - b); const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/** H2 headings that appear on three or more of the pages (compared without case and punctuation). */
export function commonHeadings(rows: SerpResultRow[], min = 3): Array<{ text: string; pages: number }> {
  const seen = new Map<string, { text: string; pages: number }>();
  for (const r of rows) {
    if (!r.fetched) continue;
    const keys = new Set<string>();
    for (const h of r.h2) {
      const key = h.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
      if (!key || keys.has(key)) continue;
      keys.add(key);
      const e = seen.get(key); if (e) e.pages++; else seen.set(key, { text: h, pages: 1 });
    }
  }
  return [...seen.values()].filter((e) => e.pages >= min).sort((a, b) => b.pages - a.pages).slice(0, 10);
}

export function buildSummary(keyword: string, features: SerpFeatures, rows: SerpResultRow[], checkedOn: string): string {
  const others = features.itemTypes.filter((t) => !["organic", "local_pack", "ai_overview"].includes(t)).slice(0, 15).map((t) => inert(t.replace(/_/g, " "), 40)).filter(Boolean);
  const top = [
    `Google results for "${inert(keyword, 200)}", checked ${checkedOn}.`,
    `Features on the results page: local pack: ${features.localPack ? "yes" : "no"}; AI Overview: ${features.aiOverview ? "yes" : "not seen in this check"}; other features: ${features.source === "rank_check" && !others.length ? "not recorded" : others.join(", ") || "none"}.`,
  ];
  if (features.ownRank) top.push(`The client's own site is already at position ${features.ownRank}.`);
  top.push(rows.length ? "Competing results:" : "No competing results in the top 10.");
  const words = rows.filter((r) => r.fetched && r.words !== null).map((r) => r.words as number);
  const med = median(words); const common = commonHeadings(rows);
  const end = [
    `Median word count of the ${words.length} fetched page${words.length === 1 ? "" : "s"}: ${med ?? "not available"}.`,
    `Headings on three or more of the fetched pages: ${common.length ? common.map((c) => `"${inert(c.text)}" (${c.pages})`).join("; ") : "none"}.`,
  ];
  const render = (maxH2: number) => [
    ...top,
    ...rows.map((r) => {
      const at = `${r.rank}. ${r.domain ? inert(r.domain, 80) : "(site not known)"}`;
      if (!r.fetched) return `${at} | not fetched (${r.note ?? "unknown reason"})${r.title ? ` | title: "${inert(r.title)}"` : ""}`;
      const shown = r.h2.slice(0, maxH2); const more = r.h2.length - shown.length;
      return `${at} | ${r.pageType ?? "other"} | ${r.words ?? 0} words | ${r.h1 ? `H1: "${inert(r.h1)}"` : `no H1${r.title ? `, title: "${inert(r.title)}"` : ""}`} | H2: ${r.h2.length ? shown.map((h) => `"${inert(h)}"`).join("; ") + (more ? `${shown.length ? "; " : ""}${more} more` : "") : "none"}`;
    }),
    ...end,
  ].join("\n");
  let maxH2 = 20; let text = render(maxH2);
  while (text.length > MAX_SUMMARY && maxH2 > 0) text = render(--maxH2);
  return text.slice(0, MAX_SUMMARY);
}
