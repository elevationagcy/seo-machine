/** Keyword text helpers for the strategy module: normalising, name matching, and what Google Ads accepts. */

/** Same rule as rank_keywords and the Data page: lower case, single spaces. Control characters become spaces. */
export const normKeyword = (k: unknown): string =>
  String(k ?? "").toLowerCase().replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
/** The longest keyword the rank tables accept. */
export const MAX_KEYWORD_CHARS = 200;

const words = (s: string): string[] => s.normalize("NFKC").toLowerCase().replace(/['’]/g, "").split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);

const LEGAL_SUFFIX = new Set(["inc", "llc", "ltd", "corp", "co", "company", "corporation", "incorporated"]);
/** A business name reduced for matching: words joined, company suffixes dropped ("Consult Pros Inc" -> "consultpros"). */
export function nameKey(name: unknown): string {
  const w = words(String(name ?? ""));
  while (w.length > 1 && LEGAL_SUFFIX.has(w[w.length - 1])) w.pop();
  return w.join("");
}

/** True when consecutive whole words of the query spell the name, spaced or not ("monetize brands", "monetizebrands.com"). */
export function containsName(query: string, key: string): boolean {
  if (key.length < 3) return false;
  const w = words(query);
  for (let i = 0; i < w.length; i++) {
    let s = "";
    for (let j = i; j < w.length && s.length < key.length; j++) { s += w[j]; if (s === key) return true; }
  }
  return false;
}

const itemText = (v: any): string => (v && typeof v === "object" ? Object.values(v).filter((x) => x != null).join(" ") : String(v ?? ""));
const listText = (v: any): string => (Array.isArray(v) ? v.map(itemText).join(" \n ") : itemText(v));

/**
 * Client and customer names a profile mentions, read from the start of its proof points, for example
 * "OLYMP Fight Club (martial arts): ..." or "Testimonial, Joseph Basso, Pinnacle Life Group: ...".
 * Only capitalised names of 2 to 6 words count, and never a phrase the profile uses for its own services,
 * industry or places ("Google Ads: 5x return" must not hide every "google ads" search).
 * What gets left out is listed on the Strategy page, so a wrong guess is visible and can be added back by hand.
 */
export function namesInProofPoints(profile: any): string[] {
  const own = words([profile?.services, profile?.serviceAreas, profile?.industry, profile?.audience].map(listText).join(" \n ")).join(" ");
  const out: string[] = [];
  for (const p of Array.isArray(profile?.proofPoints) ? profile.proofPoints : []) {
    const head = itemText(p).split(":")[0];
    if (head === itemText(p)) continue; // no "Name: result" shape
    for (const part of head.replace(/\([^)]*\)/g, "").split(",").map((x) => x.trim())) {
      const w = part.split(/\s+/);
      if (w.length < 2 || w.length > 6 || /[\d$%]/.test(part)) continue;
      if (!w.every((x) => /^\p{Lu}/u.test(x) || /^(of|the|and|for|&|de|la)$/.test(x))) continue;
      if ((" " + own + " ").includes(" " + words(part).join(" ") + " ")) continue;
      out.push(part);
    }
  }
  return [...new Set(out)];
}

/**
 * The form of a keyword that may be sent to the Google Ads search-volume endpoint, or null.
 * At most 80 characters and 10 words: https://docs.dataforseo.com/v3/keywords_data/google_ads/search_volume/live/
 * Symbols such as , ! @ % ^ ( ) = { } ; ~ ` < > ? \ | and 4-byte characters are refused, and one bad keyword can
 * fail the whole batch: https://dataforseo.com/help-center/using-symbols-in-keywords-when-setting-a-google-ads-task
 * So anything outside a small safe set becomes a space.
 */
export function adsForm(k: string): string | null {
  const s = normKeyword(k.replace(/[’‘]/g, "'").replace(/[^\p{L}\p{M}\p{N}\s'&.+\-/#$_]/gu, " "));
  if (!/[\p{L}\p{N}]/u.test(s) || s.length > 80 || s.split(" ").length > 10) return null;
  for (const ch of s) if (ch.codePointAt(0)! > 0xffff) return null;
  return s;
}
