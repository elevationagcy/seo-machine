/**
 * "Facts to add to the profile" (docs/SCORING-V3.md section 9).
 *
 * The writer may only use facts from the client profile. When it needs one the profile lacks it
 * writes a placeholder `[ADD: what is needed]`, and the reviewer lists the fact in `missingFacts`.
 * Every placeholder blocks publishing, and across a client's pages the same few facts are asked
 * for again and again in different words. This module groups those asks so the owner can add
 * each fact to the profile once.
 *
 * Read-only: it reads stored assets and the client profile through the caller's pool (on a
 * request that is `req.db`, so row-level security decides which client's rows are visible),
 * makes no AI call and writes nothing. The grouping is deterministic.
 *
 * Sources, per asset:
 *   (a) every `[ADD: ...]` placeholder in the asset's current kept content (`data.final`, every
 *       text field: markdown, title, meta, H1, schema, schema notes, images, links, FAQ, ...).
 *       Detection is the kernel's own `Lint.placeholders`, the function v2's Library uses, so
 *       the counts match what the Library shows (one per distinct wording per asset).
 *   (b) `missingFacts` from the review of the kept version only (`history[bestRound]`, with the
 *       pipeline's own fallback to the last round), so abandoned drafts don't inflate the list.
 */
import { createKernel } from "@seo/kernel";

/* ------------------------------------------------------------------ limits */

/** Groups returned (the rest are counted in totalGroups). */
export const MAX_GROUPS = 200;
/** Assets read per client (newest first). */
export const MAX_ASSETS = 2000;
/** Distinct asks clustered by similarity; beyond this, asks only merge when worded identically. */
export const MAX_FUZZY = 3000;
/** Asset references kept per group (assetCount always has the full number). */
export const MAX_GROUP_ASSETS = 100;
export const MAX_EXAMPLES = 3;
/** Longest ask, example, keyword or context string returned. */
export const MAX_TEXT = 200;
const MAX_SCAN_CHARS = 400_000;
const MAX_LEAVES = 5_000;
const MAX_DEPTH = 10;
const MAX_FACTS_PER_ASSET = 200;

/* ------------------------------------------------------------------ types */

export interface GapAsset { id: string; keyword: string; status: string }
export interface GapGroup {
  /** The clearest original wording of the fact. */
  ask: string;
  /** How many times it was asked (each placeholder wording per asset, each reviewer entry). */
  count: number;
  /** Distinct assets asking (at most MAX_GROUP_ASSETS listed). */
  assets: GapAsset[];
  assetCount: number;
  sources: { placeholder: number; reviewer: number };
  /** Up to three distinct original wordings, the ask first. */
  examples: string[];
  /** Where the first placeholder of this group sits in its page (helps with vague asks such as "period this figure covers"). */
  context?: string;
}
export interface ProfileGaps {
  /** Assets with at least one placeholder. */
  assets: number;
  /** Placeholders across those assets (distinct wordings per asset, as the Library counts them). */
  placeholders: number;
  /** Assets read. */
  scanned: number;
  /** missingFacts entries from the kept versions' reviews. */
  reviewerFacts: number;
  /** Distinct facts before the MAX_GROUPS cap. */
  totalGroups: number;
  truncated: boolean;
  groups: GapGroup[];
}

export interface Ask { text: string; source: "placeholder" | "reviewer"; asset: GapAsset; context?: string }
export interface GroupOptions {
  /** Names of the client's founders (from the profile): "Stepan" and "the founder" are the same person. */
  founders?: string[];
  /** Words of the client's own name; they say nothing about which fact is asked. */
  brand?: string[];
  /** Extra text (the profile) in which capitalised words count as names. */
  namesFrom?: string[];
}

/* ------------------------------------------------------------------ helpers */

const clip = (s: string, n = MAX_TEXT) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const straight = (s: string) => s.replace(/[‘’ʼ`]/g, "'").replace(/[“”]/g, '"');

let lintCache: { placeholders(text: string): string[] } | null = null;
/** The kernel's placeholder detector (one kernel instance; Lint is pure). */
export function kernelPlaceholders(text: string): string[] {
  if (!lintCache) lintCache = createKernel().Lint;
  const out = lintCache!.placeholders(text);
  return Array.isArray(out) ? out.map(String) : [];
}

/** Every string inside a value, depth- and size-bounded, in document order. */
export function textLeaves(v: unknown): string[] {
  const out: string[] = []; let chars = 0;
  const walk = (x: unknown, depth: number) => {
    if (out.length >= MAX_LEAVES || chars >= MAX_SCAN_CHARS || depth > MAX_DEPTH) return;
    if (typeof x === "string") { const s = x.slice(0, MAX_SCAN_CHARS - chars); out.push(s); chars += s.length; return; }
    if (Array.isArray(x)) { for (const y of x) walk(y, depth + 1); return; }
    if (x && typeof x === "object") for (const y of Object.values(x as Record<string, unknown>)) walk(y, depth + 1);
  };
  walk(v, 0);
  return out;
}

/** About a line of text around the first occurrence of a placeholder, Markdown stripped. */
function contextOf(text: string, ph: string): string | undefined {
  const i = text.indexOf(ph);
  if (i < 0) return undefined;
  const lineStart = text.lastIndexOf("\n", i) + 1;
  const nl = text.indexOf("\n", i + ph.length);
  const lineEnd = nl < 0 ? text.length : nl;
  const a = Math.max(lineStart, i - 110), b = Math.min(lineEnd, i + ph.length + 50);
  const s = text.slice(a, b).replace(/[#*_|>`]+/g, " ").replace(/\s+/g, " ").trim();
  return clip((a > lineStart ? "…" : "") + s + (b < lineEnd ? "…" : ""), MAX_TEXT + 60);
}

/* ------------------------------------------------------------------ extraction */

export interface AssetRow { id: unknown; keyword?: unknown; status?: unknown; final?: unknown; history?: unknown; bestRound?: unknown }

/** The missingFacts of the kept version: history[bestRound], or the last round when bestRound is absent (as the pipeline does). */
export function keptMissingFacts(history: unknown, bestRound: unknown): string[] {
  if (!Array.isArray(history) || !history.length) return [];
  let i: number;
  if (bestRound == null) i = history.length - 1;
  else if (typeof bestRound === "number" && Number.isInteger(bestRound) && bestRound >= 0 && bestRound < history.length) i = bestRound;
  else return [];
  const h = history[i];
  // history may hold whole round entries or just their missingFacts arrays (the query sends only those)
  const mf = Array.isArray(h) ? h : h && typeof h === "object" ? (h as any).missingFacts : null;
  if (!Array.isArray(mf)) return [];
  return mf.slice(0, MAX_FACTS_PER_ASSET).map(str).map((s) => s.slice(0, 500).trim()).filter(Boolean);
}

/** The asks of one asset; never throws on malformed data. */
export function extractAsks(row: AssetRow): { asks: Ask[]; placeholders: number } {
  const asset: GapAsset = { id: String(row?.id ?? ""), keyword: clip(str(row?.keyword)), status: clip(str(row?.status), 60) };
  const asks: Ask[] = [];
  const text = textLeaves(row?.final).join("\n");
  const phs = text.includes("[ADD:") ? kernelPlaceholders(text) : [];
  for (const p of phs) asks.push({ text: p, source: "placeholder", asset, context: contextOf(text, p) });
  for (const f of keptMissingFacts(row?.history, row?.bestRound)) asks.push({ text: f, source: "reviewer", asset });
  return { asks, placeholders: phs.length };
}

/* ------------------------------------------------------------------ normalising */

const LEADING_FILLER = new Set(["the", "a", "an", "exact", "specific", "real", "actual", "client's", "clients'", "your", "our", "any", "current"]);

/**
 * Normalised wording: lower case, `[ADD:` wrapper and trailing punctuation removed, whitespace
 * collapsed, leading filler ("the", "a", "exact", "specific", "real", "client's", "your", ...) dropped.
 * Two asks with the same normalised wording are the same ask.
 */
export function normaliseAsk(raw: unknown): string {
  let s = straight(str(raw).slice(0, 600)).trim();
  s = s.replace(/^\[\s*add\s*:?/i, "").replace(/\]$/, "");
  s = s.toLowerCase().replace(/\s+/g, " ").trim();
  s = s.replace(/^[\s\-–—:;,.*"'(]+/, "").replace(/[\s.,;:!?…*"')]+$/, "");
  if (/^(\.\.\.|…)?$/.test(s)) return "";
  for (;;) {
    const m = /^(\S+)\s+/.exec(s);
    if (!m || !LEADING_FILLER.has(m[1])) break;
    s = s.slice(m[0].length);
  }
  return s.slice(0, 300);
}

/* ------------------------------------------------------------------ tokens
 *
 * THE GROUPING RULE (no AI, deterministic, conservative)
 *
 * 1. Tokens. Phrase synonyms are folded first ("last name", "full name" -> surname; "phone
 *    number" -> phone; "Google Business Profile" -> gbp; "first call", "kickoff", "onboarding",
 *    "live ads", "campaigns live" -> launch; "timeline", "turnaround" -> time; "as-of date",
 *    "month", "reporting period" -> period; "price", "pricing", "fee", "retainer" -> price;
 *    "URL", "link" -> link; the founder's first name and "founder", "owner", "CEO" -> founder).
 *    Then stop words and filler are dropped ("whether", "confirm", "typical", "public", "local",
 *    "business", "starting", "range", the client's own name...), plurals and -ed/-ing trimmed.
 *    Instructions to the writer ("; if confirmed, open with ...", "(if service-area only, ...)"),
 *    example lists ("such as Burbank, Van Nuys", "(verification, categories, posts)") and
 *    clauses that only say where the fact is used ("matching the GBP", "identical on every
 *    directory") are dropped, and usage words in the tail ("for NAP and schema") weigh nothing.
 * 2. Head and tail. The words before the first preposition or comma are the HEAD (what is
 *    asked: "phone", "period", "surname"); the rest is the TAIL (which thing, what for: "for the
 *    Athinas figures"). Head words weigh 1, tail words 0.5, names and figures 1 wherever they are.
 *    Each weight is multiplied by the token's rarity among this client's asks
 *    (idf = ln(1 + asks / asks containing it)), so a shared common subject ("ADU builder or
 *    remodeler") counts for less than the words that say what is wanted about it.
 * 3. Anchors are names and figures: tokens with a figure in them ("7.4x", "$40K", "2026",
 *    "417"), the founder, and words capitalised inside some ask or in the profile (Athinas,
 *    OLYMP, Crescendo, Aram, Valley...), but not product or channel names (Google, Meta, GBP...).
 *    A token that only ever appears together with a name is folded into it ("Grigorian" into
 *    "Aram", "Cake Studio" into "Athinas", "trailing-12-month ROAS" into "7.4x"), so a long
 *    name or a figure's description counts once.
 * 4. Two asks are the same fact only if ALL of these hold:
 *    a. anchors compatible: neither names anything, or both do and one set contains the other
 *       (keeps "period for the 7.4x ROAS" apart from "period for the Athinas figures", and a
 *       vague "period this figure covers" apart from both);
 *    b. a channel (Google, GBP, Meta, Local Services Ads, video, SEO...) named in one head is
 *       named somewhere in the other ask (keeps "Meta-only engagements" apart from "video-only
 *       engagements", and "a Google Ads result" apart from "a client result");
 *    c. the heads share a word when both have non-name words in them (keeps "period for
 *       Aram Grigorian's result" apart from "channel behind Aram Grigorian's result");
 *    d. weighted Jaccard similarity (sum of min weights / sum of max weights) >= 0.55.
 * 5. Complete linkage: an ask joins a group only if it is the same fact as EVERY member, so a
 *    chain (A~B, B~C, A not ~C) never puts A with C. Asks are placed most-asked first; each
 *    joins the qualifying group with the highest mean similarity, or starts a new group.
 *
 * Rule and threshold were tuned on the 135 real placeholders and 152 kept-version missing facts
 * in legacy/data (test/profile-gaps.test.ts holds the must-merge and must-not-merge cases). The
 * paraphrases score 0.56 to 1.0 there; at 0.50 to 0.55 sat pairs that are different or doubtful
 * facts ("opening hours" / "hours per week", "channel(s) behind these results" / "... figures"),
 * so the line is 0.55. Wrong merges are worse than missed ones: when unsure, asks stay separate.
 */

export const THRESHOLD = 0.55;

const STOP = new Set((
  "a an the and or nor of for to from in on at by with without as is are be been being was were this that these those it its " +
  "any each every such e g eg ex example examples if whether which what who whom whose how when where why there their them they " +
  "our ours your yours you we us i me my client clients customer use used using before after once here please etc one least more most " +
  "much many some all also only just than then so very can could should would will may might must do does did done have has had not no " +
  "yes add adding added confirm confirmation confirmed confirming current currently real specific exact actual typical typically usual usually " +
  "named existing whatever info information detail details fact facts public business local own official main ad ads campaign campaigns " +
  "regular daily general overall approximate rough roughly new about available into onto per via over under within up out " +
  "cover covers covered covering starting start range ranges model models structure monthly willing able want wants need needs needed " +
  "required require note listed list given provide provided share shared team often set first"
).split(/\s+/).filter(Boolean));

const BOUNDARY = new Set((
  "for of from to on in at by with without that which who whom where when if before after once because since including such " +
  "eg e via per across behind used so while unless until against versus vs"
).split(/\s+/));

/** Instructions to the writer, not part of the fact: "; if the client confirms ..., open with ...", "(if service-area only, hide ...)", ", and if so, add it here". */
const INSTRUCTIONS = /;.*$|\((?:if|e\.?g\.?|for example|ie|i\.e\.)\b[^)]*\)?|,? and if so\b.*$|,? then\b.*$/g;
/** Example lists illustrate the ask ("such as Burbank, Van Nuys or Sherman Oaks"); they don't say which fact it is. */
const EXAMPLE_LIST = /,?\s*\b(?:such as|e\.?g\.?|eg|for example|for instance|like)\b[^;)]*|\([^)]*,[^)]*,[^)]*\)?/g;
/** "matching the GBP", "identical on GBP, site footer and every directory": where it is used, not what it is. */
const USAGE_CLAUSE = /\b(?:matching|matches|match|identical|consistent|same as|to match)\b.*$/;
/** Tail words that say what the fact is for, not which fact it is. */
const USAGE_WORDS = new Set(["nap", "schema", "credibility", "author", "footer", "copy", "proof", "citation", "trust", "area"]);

/** Channels and products: two asks must name the same ones. */
const CHANNELS = new Set(["google", "gbp", "meta", "facebook", "instagram", "tiktok", "youtube", "video", "seo", "aeo", "geo", "lsa", "email", "sms", "crm", "linkedin", "yelp"]);

/** Capitalised words that are products, channels or document parts, not the name of a client, person or place. */
const GENERIC_CAPS = new Set((
  "google gbp meta facebook instagram tiktok youtube reels shorts chatgpt perplexity gemini openai ai nap url urls seo aeo geo crm roas " +
  "cpl cpa cta faq faqs q adu adus la ads ad local services service search business profile person schema lsa lsas performance max " +
  "pmax llc inc ceo founder owner yes no ok id api html json pdf usa us ca january february march april may june july august " +
  "september october november december monday tuesday wednesday thursday friday saturday sunday i"
).split(/\s+/));

const ROLE = new Set(["founder", "founders", "cofounder", "co-founder", "owner", "owners", "ceo"]);

/** Phrase synonyms, applied in order to the normalised wording. */
const PHRASES: Array<[RegExp, string]> = [
  [/\bday[- ]to[- ]day\b/g, "daily"],
  [/\b(?:point of contact|contact person)\b/g, "contact"],
  [/\blocal services? ads?\b|\blsas?\b/g, " lsa "],
  [/\bgoogle my business\b|\bgoogle business profiles?\b|\bbusiness profiles?\b|\bgbps\b/g, " gbp "],
  [/\bgoogle (reviews?|ratings?)\b/g, "gbp $1"],
  [/\b(?:last|family|full|second) names?\b|\bsurnames\b/g, " surname "],
  [/\b(?:tele)?phone(?: numbers?)?\b|\bphone no\b/g, " phone "],
  [/\b(?:web ?site )?urls?\b|\blinks?\b|\bweb addresses\b|\bweb address\b/g, " link "],
  [/\btime ?lines?\b|\btime ?frames?\b|\bturn ?around(?: times?)?\b|\bhow long\b|\blead times?\b/g, " time "],
  [/\bfirst (?:strategy |discovery |sales )?calls?\b|\bkick[- ]?offs?\b|\bonboarding\b|\bgo(?:es|ing)? live\b|\bgo-live\b/g, " launch "],
  [/\b(?:ads?|campaigns?) (?:go |going |are |is )?live\b|\blive (?:(?:meta|google|facebook|instagram|search) )?(?:ads?|campaigns?)\b/g, " launch "],
  [/\blaunch(?:es|ed|ing)?\b/g, " launch "],
  [/\bas[- ]of dates?\b|\bdate ranges?\b|\breporting periods?\b|\btime periods?\b|\bdates?\b|\bmonths?\b|\bperiods?\b/g, " period "],
  [/\bpric(?:e|es|ing)\b|\bfees?\b|\bretainers?\b|\brates?\b/g, " price "],
  [/\bad spend\b|\bmedia spend\b|\bad budgets?\b|\bbudgets?\b|\bspend(?:ing)?\b/g, " budget "],
  [/\bhours? (?:a|per|each|every) (?:week|month|day)\b/g, " time commitment "],
  [/\bon (?:its|their) own\b|\bby (?:itself|themselves)\b|\bstand-?alone\b|\bseparately\b/g, " standalone "],
  [/\bopening hours\b|\bbusiness hours\b|\bhours of operation\b/g, " hours "],
  [/\bwhere (?:shoots?|filming) happens?\b|\bfilming locations?\b|\bshoot locations?\b/g, " shoot location "],
];

const FIGURE = /\d/;
const isFigureAnchor = (t: string) => FIGURE.test(t) && (t.replace(/\D/g, "").length >= 3 || /[.x%km]/.test(t));

function stem(w: string): string {
  if (w.length <= 3 || FIGURE.test(w)) return w;
  if (/ies$/.test(w) && w.length > 4) return w.slice(0, -3) + "y";
  if (/(ss|us|is|ous)$/.test(w)) return w;
  if (/(ches|shes|xes|sses)$/.test(w)) return w.slice(0, -2);
  if (/s$/.test(w)) return w.slice(0, -1);
  if (/ing$/.test(w) && w.length > 5) return w.slice(0, -3);
  if (/ed$/.test(w) && w.length > 5) return w.slice(0, -2);
  return w;
}

/** Words written with a capital letter somewhere other than at the start of a sentence. */
export function capitalisedNames(texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of texts) {
    const t = straight(str(raw).slice(0, 20_000)).replace(/^\s*\[\s*ADD\s*:?/i, "");
    const re = /(\S*)\s+([A-Z][A-Za-z0-9]*)/g; let m: RegExpExecArray | null;
    while ((m = re.exec(t))) {
      re.lastIndex = m.index + m[0].length - m[2].length + 1;
      const prev = m[1];
      if (!prev || /[.!?:]["')]*$/.test(prev)) continue;
      const w = m[2].toLowerCase();
      if (w.length >= 2 && !GENERIC_CAPS.has(w) && !STOP.has(w)) out.add(w);
    }
  }
  return out;
}

export interface TokenContext { names: Set<string>; founders: Set<string>; brand: Set<string> }

export function makeContext(asks: string[], opts: GroupOptions = {}): TokenContext {
  const founders = new Set<string>();
  for (const f of opts.founders ?? []) {
    const first = /[A-Za-z][A-Za-z'-]+/.exec(straight(str(f)));
    if (first && !ROLE.has(first[0].toLowerCase())) founders.add(first[0].toLowerCase());
  }
  const brand = new Set<string>();
  for (const b of opts.brand ?? []) for (const w of str(b).toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 3) brand.add(w);
  const names = capitalisedNames([...asks, ...(opts.namesFrom ?? [])]);
  for (const f of founders) names.delete(f);
  for (const b of brand) names.delete(b);
  return { names, founders, brand };
}

/** Tokens of one ask before rarity weighting: position weight, anchors, head words, channels. */
export interface AskTokens { weights: Map<string, number>; anchors: Set<string>; head: Set<string>; channels: Set<string>; allChannels: Set<string> }

export function askTokens(norm: string, ctx: TokenContext): AskTokens {
  let s = " " + norm + " ";
  s = s.replace(/(\w)'s\b/g, "$1").replace(/(\w)s'(?=\s)/g, "$1s");
  s = s.replace(INSTRUCTIONS, " ").replace(EXAMPLE_LIST, " ");
  for (const [re, rep] of PHRASES) s = s.replace(re, rep);
  s = s.replace(USAGE_CLAUSE, " ");
  // split, keeping figures such as 7.4x, $40k, 1.5k
  const words = s.match(/[a-z0-9]+(?:[.,][0-9]+)*[a-z%+]*|[,;:()]/g) ?? [];
  const out: AskTokens = { weights: new Map(), anchors: new Set(), head: new Set(), channels: new Set(), allChannels: new Set() };
  let inHead = true, headSeen = false;
  for (const raw of words) {
    if (/^[,;:()]$/.test(raw)) { if (headSeen) inHead = false; continue; }
    let w = raw.replace(/\+$/, "").replace(/^0+(?=\d)/, "");
    if (BOUNDARY.has(w)) { if (headSeen) inHead = false; continue; }
    if (STOP.has(w) || ctx.brand.has(w)) continue;
    let anchor = false;
    if (ROLE.has(w) || ctx.founders.has(w)) { w = "founder"; anchor = true; }
    else if (isFigureAnchor(w)) anchor = true;
    else if (ctx.names.has(w)) anchor = true;
    if (!anchor) w = stem(w);
    if (!w || STOP.has(w) || (w.length < 2 && !FIGURE.test(w))) continue;
    headSeen = true;
    if (CHANNELS.has(w)) { out.allChannels.add(w); if (inHead) out.channels.add(w); }
    if (!inHead && !anchor && USAGE_WORDS.has(w)) continue;
    const weight = anchor || inHead ? 1 : 0.5;
    if ((out.weights.get(w) ?? 0) < weight) out.weights.set(w, weight);
    if (anchor) out.anchors.add(w);
    else if (inHead) out.head.add(w);
  }
  return out;
}

/**
 * Tokens implied by a name in the same ask. If every ask that has token t also has the name a
 * ("grigorian" with "aram", "cake studio" with "athinas", "trailing 12-month ROAS" with "7.4x"),
 * t describes a and adds nothing: it is dropped wherever a is present, so a multi-word name or a
 * figure's description counts once. Head words that are not names are never dropped.
 */
export function dropImplied(all: AskTokens[]): void {
  const docs = new Map<string, Set<number>>();
  all.forEach((t, i) => { for (const w of t.weights.keys()) { let d = docs.get(w); if (!d) docs.set(w, (d = new Set())); d.add(i); } });
  const within = (x: Set<number>, y: Set<number>) => x.size <= y.size && [...x].every((i) => y.has(i));
  for (const t of all) {
    const drop: string[] = [];
    for (const w of t.weights.keys()) {
      if (t.head.has(w)) continue;
      const dw = docs.get(w)!;
      for (const a of t.anchors) {
        if (a === w) continue;
        const da = docs.get(a)!;
        // equal sets: keep the alphabetically first token so exactly one survives
        if (within(dw, da) && (dw.size < da.size || a < w)) { drop.push(w); break; }
      }
    }
    for (const w of drop) { t.weights.delete(w); t.anchors.delete(w); }
  }
}

/** Rarity of each token among a set of asks: ln(1 + asks / asks containing it). */
export function rarity(all: AskTokens[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const t of all) for (const w of t.weights.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const n = Math.max(all.length, 1);
  return new Map([...df].map(([w, d]) => [w, Math.log(1 + n / d)]));
}

/** Same thing named on both sides, or nothing named on either. */
export function anchorsCompatible(a: Set<string>, b: Set<string>): boolean {
  if (!a.size && !b.size) return true;
  if (!a.size || !b.size) return false;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (!big.has(x)) return false;
  return true;
}

/** Similarity of two asks (0 when a hard rule says they differ). */
export function similarity(a: AskTokens, b: AskTokens, idf?: Map<string, number>): number {
  if (!a.weights.size || !b.weights.size) return 0;
  if (!anchorsCompatible(a.anchors, b.anchors)) return 0;
  if (![...a.channels].every((c) => b.allChannels.has(c)) || ![...b.channels].every((c) => a.allChannels.has(c))) return 0;
  if (a.head.size && b.head.size && ![...a.head].some((w) => b.head.has(w))) return 0;
  const r = (w: string) => idf?.get(w) ?? 1;
  let min = 0, max = 0;
  for (const [t, wa] of a.weights) { const wb = b.weights.get(t) ?? 0; min += Math.min(wa, wb) * r(t); max += Math.max(wa, wb) * r(t); }
  for (const [t, wb] of b.weights) if (!a.weights.has(t)) max += wb * r(t);
  return max ? min / max : 0;
}

/**
 * True when two asks would be grouped together. `corpus` is the client's other asks: token
 * rarity comes from it (defaults to just the two asks).
 */
export function sameFact(a: string, b: string, opts: GroupOptions & { corpus?: string[] } = {}): boolean {
  const na = normaliseAsk(a), nb = normaliseAsk(b);
  if (na === nb) return true;
  const corpus = [...new Set([a, b, ...(opts.corpus ?? [])])];
  const ctx = makeContext(corpus, opts);
  const toks = new Map(corpus.map((x) => [normaliseAsk(x), null as AskTokens | null]));
  for (const k of toks.keys()) toks.set(k, askTokens(k, ctx));
  dropImplied([...toks.values()] as AskTokens[]);
  const idf = rarity([...toks.values()] as AskTokens[]);
  return similarity(toks.get(na)!, toks.get(nb)!, idf) >= THRESHOLD;
}

/* ------------------------------------------------------------------ grouping */

const INSTRUCTION = /^(confirm|confirmation|whether|if|lead with|use|add|any|at least|link to|links to|what|which|how|when|who|where)\b/;
const NO_DESCRIPTION = "(placeholder with no description)";

interface Wording { norm: string; display: string; count: number; reviewer: number; tokens: AskTokens | null; asks: Ask[] }

function displayOf(raw: string): string {
  let s = straight(raw).trim().replace(/^\[\s*ADD\s*:?\s*/i, "").replace(/\]$/, "").replace(/\s+/g, " ").trim();
  s = s.replace(/[\s.,;:]+$/, "");
  if (!s || /^(\.\.\.|…)$/.test(s)) return NO_DESCRIPTION;
  return clip(s.charAt(0).toUpperCase() + s.slice(1));
}

/** Groups asks into facts (all groups, sorted; the caller caps). */
export function groupAsks(asks: Ask[], opts: GroupOptions = {}): GapGroup[] {
  // 1. identical normalised wordings
  const byNorm = new Map<string, Wording>();
  for (const a of asks) {
    const norm = normaliseAsk(a.text);
    let w = byNorm.get(norm);
    const display = norm ? displayOf(a.text) : NO_DESCRIPTION;
    if (!w) { w = { norm, display, count: 0, reviewer: 0, tokens: null, asks: [] }; byNorm.set(norm, w); }
    else if (display < w.display) w.display = display; // the same wording in another case or spacing: pick one regardless of input order
    w.count++; if (a.source === "reviewer") w.reviewer++;
    w.asks.push(a);
  }
  // input order must not change the result
  const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  for (const w of byNorm.values()) w.asks.sort((x, y) => cmp(x.asset.id, y.asset.id) || cmp(x.source, y.source) || cmp(x.text, y.text) || cmp(x.context ?? "", y.context ?? ""));
  const assetsOf = (w: Wording) => new Set(w.asks.map((a) => a.asset.id)).size;
  const wordings = [...byNorm.values()].sort((x, y) => assetsOf(y) - assetsOf(x) || y.count - x.count || cmp(x.norm, y.norm));

  // 2. similar wordings, complete linkage, most-asked first
  const fuzzy = wordings.slice(0, MAX_FUZZY).filter((w) => w.norm);
  const ctx = makeContext(fuzzy.map((w) => w.asks[0].text), opts);
  for (const w of fuzzy) w.tokens = askTokens(w.norm, ctx);
  dropImplied(fuzzy.map((w) => w.tokens!));
  const idf = rarity(fuzzy.map((w) => w.tokens!));
  const clusters: Wording[][] = [];
  const byToken = new Map<string, Set<number>>();
  for (const w of wordings) {
    if (!w.tokens || !w.tokens.weights.size) { clusters.push([w]); continue; }
    const candidates = new Set<number>();
    for (const t of w.tokens.weights.keys()) for (const c of byToken.get(t) ?? []) candidates.add(c);
    let best = -1, bestScore = 0;
    for (const ci of [...candidates].sort((p, q) => p - q)) {
      let sum = 0, ok = true;
      for (const m of clusters[ci]) { const s = similarity(w.tokens, m.tokens!, idf); if (s < THRESHOLD) { ok = false; break; } sum += s; }
      if (!ok) continue;
      const mean = sum / clusters[ci].length;
      if (mean > bestScore) { best = ci; bestScore = mean; }
    }
    const ci = best >= 0 ? best : clusters.push([]) - 1;
    clusters[ci].push(w);
    for (const t of w.tokens.weights.keys()) { let set = byToken.get(t); if (!set) byToken.set(t, (set = new Set())); set.add(ci); }
  }

  // 3. one group per cluster
  const groups = clusters.map((members): GapGroup => {
    const all = members.flatMap((m) => m.asks);
    const seen = new Map<string, GapAsset>();
    for (const a of all) if (!seen.has(a.asset.id)) seen.set(a.asset.id, a.asset);
    const assets = [...seen.values()].sort((x, y) => cmp(x.keyword, y.keyword) || cmp(x.id, y.id));
    const ranked = members.slice().sort((x, y) =>
      y.count - x.count
      || Number(y.reviewer > 0) - Number(x.reviewer > 0)
      || Number(INSTRUCTION.test(x.norm)) - Number(INSTRUCTION.test(y.norm))
      || Number(x.display.length > 90) - Number(y.display.length > 90)
      || x.display.length - y.display.length
      || cmp(x.norm, y.norm));
    const examples: string[] = [];
    for (const m of ranked) if (examples.length < MAX_EXAMPLES && !examples.includes(m.display)) examples.push(m.display);
    // context from the ask whose wording is the group's ask when it has one, else from the first wording that has one
    const ctxAsk = ranked.flatMap((m) => m.asks).find((a) => a.source === "placeholder" && a.context);
    const g: GapGroup = {
      ask: ranked[0].display,
      count: all.length,
      assets: assets.slice(0, MAX_GROUP_ASSETS),
      assetCount: seen.size,
      sources: { placeholder: all.filter((a) => a.source === "placeholder").length, reviewer: all.filter((a) => a.source === "reviewer").length },
      examples,
    };
    if (ctxAsk?.context) g.context = ctxAsk.context;
    return g;
  });
  return groups.sort((x, y) => y.assetCount - x.assetCount || y.count - x.count || cmp(x.ask, y.ask));
}

/** The report for a list of asset rows (pure; profileGaps runs it on the database rows). */
export function buildProfileGaps(rows: AssetRow[], opts: GroupOptions = {}): ProfileGaps {
  const asks: Ask[] = []; let placeholders = 0, withPh = 0, reviewerFacts = 0, scanned = 0;
  for (const row of Array.isArray(rows) ? rows.slice(0, MAX_ASSETS) : []) {
    scanned++;
    let r: { asks: Ask[]; placeholders: number };
    try { r = extractAsks(row); } catch { continue; } // malformed beyond what extractAsks guards: skip the asset
    placeholders += r.placeholders; if (r.placeholders) withPh++;
    reviewerFacts += r.asks.length - r.placeholders;
    asks.push(...r.asks);
  }
  const groups = groupAsks(asks, opts);
  return { assets: withPh, placeholders, scanned, reviewerFacts, totalGroups: groups.length, truncated: groups.length > MAX_GROUPS, groups: groups.slice(0, MAX_GROUPS) };
}

/** What the profile says about the founders and the client's name (for the grouping). */
export function profileOptions(name: unknown, profile: any): GroupOptions {
  const p = profile && typeof profile === "object" ? profile : {};
  const founders = Array.isArray(p.founders) ? p.founders.map(str) : typeof p.founders === "string" ? [p.founders] : [];
  const namesFrom = [p.description, ...(Array.isArray(p.proofPoints) ? p.proofPoints : []), ...(Array.isArray(p.serviceAreas) ? p.serviceAreas : []), ...founders].map(str).filter(Boolean).slice(0, 200);
  return { founders, brand: [str(name), str(p.name)], namesFrom };
}

/** Minimal query interface: a pg.Pool, a ScopedPool or a PoolClient. Pass req.db on a request. */
export interface Queryable { query(text: string, params?: any[]): Promise<{ rows: any[] }> }

/**
 * The "Facts to add" report for one client. Reads through `q`, so with req.db a client the user
 * can't see simply has no rows (callers 404 first with the route's visible() check).
 */
export async function profileGaps(q: Queryable, clientId: string): Promise<ProfileGaps> {
  const c = (await q.query("SELECT name, data->'founders' AS founders, data->'name' AS pname, data->'description' AS description, data->'proofPoints' AS proof, data->'serviceAreas' AS areas FROM clients WHERE id = $1", [clientId])).rows[0];
  // Only the parts needed: the kept content, the bestRound index and each round's missingFacts (in order, nulls kept).
  const rows = (await q.query(
    `SELECT id, keyword, status, data->'final' AS final, data->'bestRound' AS best_round,
       CASE WHEN jsonb_typeof(data->'history') = 'array'
         THEN (SELECT coalesce(jsonb_agg(h->'missingFacts' ORDER BY i), '[]'::jsonb) FROM jsonb_array_elements(data->'history') WITH ORDINALITY AS t(h, i))
       END AS history
     FROM assets WHERE client_id = $1 ORDER BY updated_at DESC, id LIMIT ${MAX_ASSETS}`, [clientId])).rows;
  const opts = c ? profileOptions(c.name, { founders: c.founders, name: c.pname, description: c.description, proofPoints: c.proof, serviceAreas: c.areas }) : {};
  return buildProfileGaps(rows.map((r) => ({ id: r.id, keyword: r.keyword, status: r.status, final: r.final, history: r.history, bestRound: r.best_round })), opts);
}
