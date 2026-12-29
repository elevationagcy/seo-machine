/**
 * Plain-text helpers for everything that comes from a competitor page or a results page.
 * That content is untrusted data. It is made inert by form, not by guessing at its meaning:
 * no control or invisible characters, nothing that looks like markup, one line, a length cap.
 * (The kernel then wraps the summary as untrusted data; no keyword filtering is attempted.)
 */

/** The one keyword normalisation of Phase 3: lower case, whitespace collapsed, trimmed. */
export function normKeyword(s: unknown): string {
  return String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Every string taken from a competitor is cut to this in the summary and in the stored results. */
export const MAX_COMPETITOR_STRING = 120;

// Cc/Cf = control and format characters (NUL, zero-width, right-to-left overrides, tag characters);
// Cs = lone surrogates, Co = private use. Postgres JSON also refuses NUL and lone surrogates.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}]/gu;

/** Printable text on one line: invisible characters become spaces, whitespace is collapsed. */
export function flatten(s: string): string {
  return s.replace(INVISIBLE, " ").replace(/\s+/g, " ").trim();
}

/** Cut to at most max UTF-16 units, "…" included, never through a surrogate pair. */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 1;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return s.slice(0, end).trimEnd() + "…";
}

/** One competitor string as inert text: no tags, angle brackets, backticks or straight double quotes; capped. */
export function inert(s: unknown, max = MAX_COMPETITOR_STRING): string {
  const raw = String(s ?? "").slice(0, 4000); // enough for any cap used here, and bounds the work below
  const t = raw.replace(/<[/!?]?[a-zA-Z][^<>]*>/g, " ").replace(/[<>`]/g, " ").replace(/"/g, "'");
  return cut(flatten(t), max);
}

export const countWords = (s: string): number => (s.match(/\S+/g) ?? []).length;
