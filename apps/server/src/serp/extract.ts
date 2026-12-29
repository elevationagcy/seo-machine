/**
 * Reads one fetched HTML page: title, H1, H2 outline, main visible text and word count.
 * Nothing is executed and no resource is loaded: linkedom only builds a tree.
 *
 * The page is untrusted, and tree building is not linear in every case (measured on linkedom
 * 0.18: 2 MB of nested "<div>" takes over 100 seconds, which would block the worker). So the
 * HTML first goes through reduceHtml(), one linear pass that drops comments, scripts, styles and
 * every attribute not needed here, and stops after MAX_TAGS tags. The slowest hostile 2 MB pages
 * tried then take one to two seconds.
 */
import { parseHTML } from "linkedom";
import { MAX_COMPETITOR_STRING, countWords, flatten, inert } from "./text.js";

export const MAX_TAGS = 30_000;
/** Character references (&amp; ...) read per page; the parser makes a node of each. */
export const MAX_ENTITIES = 30_000;
export const MAX_H2 = 20;
export const MAX_MAIN_TEXT = 40_000;

export interface PageFacts { title: string; h1: string; h2: string[]; words: number; text: string }

/** Elements whose content is never visible prose; dropped with everything inside them. */
const RAW = new Set(["script", "style", "noscript", "template", "iframe", "textarea", "xmp", "noembed", "noframes"]);
/** Page furniture and controls: not the page's own content. */
const SKIP = new Set([...RAW, "svg", "math", "nav", "footer", "aside", "select", "button", "label", "canvas", "object", "audio", "video", "dialog"]);
/** Elements that don't end a line, so "S<b>E</b>O" stays one word. Everything else separates words. */
const INLINE = new Set(["a", "abbr", "b", "bdi", "bdo", "cite", "code", "data", "del", "dfn", "em", "font", "i", "ins", "kbd", "mark", "q", "s", "samp", "small", "span", "strong", "sub", "sup", "time", "u", "var", "wbr"]);

const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";

/** One linear pass over the HTML; see the note at the top of the file. */
export function reduceHtml(html: string, maxTags = MAX_TAGS): string {
  const out: string[] = [];
  let i = 0, tags = 0, entities = 0;
  const text = (s: string) => out.push(s.replace(/&/g, () => (++entities > MAX_ENTITIES ? " " : "&")));
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { text(html.slice(i)); break; }
    if (lt > i) text(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3; continue;
    }
    const next = html[lt + 1];
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", lt); if (end < 0) break;
      i = end + 1; continue;
    }
    const closing = next === "/";
    let p = lt + (closing ? 2 : 1);
    if (!isLetter(html.charCodeAt(p))) { out.push(" "); i = lt + 1; continue; } // a bare "<" is text; not worth keeping
    const nameStart = p;
    while (p < html.length && !isSpace(html[p]) && html[p] !== "/" && html[p] !== ">") p++;
    const name = html.slice(nameStart, p).toLowerCase();
    // To the end of the tag. A quote only opens a value right after "=", as in the HTML standard.
    const attrStart = p; let quote = "", prev = "";
    while (p < html.length) {
      const c = html[p];
      if (quote) { if (c === quote) { quote = ""; prev = c; } }
      else if (c === ">") break;
      else if ((c === '"' || c === "'") && prev === "=") quote = c;
      else if (!isSpace(c)) prev = c;
      p++;
    }
    if (p >= html.length) break; // unterminated tag: a browser drops it too
    i = p + 1;
    if (++tags > maxTags) break;
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(name)) continue;
    if (closing) { out.push(`</${name}>`); continue; }
    if (RAW.has(name)) {
      const re = new RegExp(`</${name}(?=[\\s/>])`, "gi"); re.lastIndex = i;
      const m = re.exec(html);
      if (!m) break;
      const end = html.indexOf(">", m.index); if (end < 0) break;
      i = end + 1; out.push(" "); continue;
    }
    const attrs = html.slice(attrStart, Math.min(p, attrStart + 4000));
    const bare = attrs.replace(/"[^"]*"|'[^']*'/g, '""'); // so class="x hidden y" isn't read as the hidden attribute
    const style = /\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s"']+)/i.exec(attrs)?.[1] ?? "";
    const hidden = /\shidden(?=[\s=/]|$)/i.test(bare) || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
    const main = /\srole\s*=\s*["']?main(?:["'\s/]|$)/i.test(attrs);
    out.push(`<${name}${hidden ? " hidden" : ""}${main ? ' role="main"' : ""}>`);
  }
  return out.join("");
}

/** The next node in document order that is not inside `node`, staying under `root`. No recursion: pages can nest deeply. */
function after(node: any, root: any): any {
  let n = node;
  while (n && n !== root) { if (n.nextSibling) return n.nextSibling; n = n.parentNode; }
  return null;
}

/** Walks the visible content under root. The visitor sees each element once, on the way in. */
function visibleText(root: any, onElement?: (el: any, tag: string) => void): string {
  const parts: string[] = [];
  let forms = 0;
  // Some site builders (ASP.NET) wrap the whole page in one form; only real forms are left out.
  // The count is a bound: thousands of nested forms would each be searched to the bottom.
  const wrapsPage = (form: any) => ++forms <= 5 && !!form.querySelector("h1, main, article");
  let n: any = root.firstChild;
  while (n) {
    if (n.nodeType === 3) { parts.push(String(n.data ?? "")); n = after(n, root); continue; }
    if (n.nodeType !== 1) { n = after(n, root); continue; }
    const tag = String(n.localName ?? "").toLowerCase();
    if (tag === "head" || tag === "title" || SKIP.has(tag) || n.hasAttribute("hidden") || (tag === "form" && !wrapsPage(n))) { parts.push(" "); n = after(n, root); continue; }
    if (!INLINE.has(tag)) parts.push(" ");
    onElement?.(n, tag);
    if (n.firstChild) { n = n.firstChild; continue; }
    n = after(n, root);
  }
  return parts.join("");
}

/**
 * Closing block tags also separate words: visibleText() adds a space when a block opens, which
 * leaves "<div>a</div>b" joined, so block ends get one here, before parsing.
 */
function spaceBlockEnds(html: string): string {
  return html.replace(/<\/([a-z][a-z0-9-]*)>/g, (m, t) => (INLINE.has(t) ? m : m + " "));
}

export function extractPage(html: string): PageFacts {
  const { document } = parseHTML(spaceBlockEnds(reduceHtml(html))) as any;
  // <title> of the page, not of an inline SVG
  const titles: any[] = Array.from(document.querySelectorAll("title"));
  const title = inert(titles.find((t) => !t.closest("svg"))?.textContent ?? "");
  let h1 = ""; const h2: string[] = [];
  let read = 0; // headings read, so a page of nested empty headings can't make this quadratic
  const bodyText = visibleText(document, (el, tag) => {
    if ((tag !== "h1" && tag !== "h2") || ++read > 200) return;
    if (tag === "h1" && !h1) h1 = inert(visibleText(el));
    else if (tag === "h2" && h2.length < MAX_H2) { const t = inert(visibleText(el)); if (t) h2.push(t); }
  });
  let text = flatten(bodyText);
  // Prefer <main> when it really holds the content (some themes leave it nearly empty).
  const main = document.querySelector('main:not([hidden]), [role="main"]:not([hidden])');
  if (main) { const m = flatten(visibleText(main)); if (countWords(m) >= 100) text = m; }
  return { title, h1, h2, words: countWords(text), text: safeSlice(text, MAX_MAIN_TEXT) };
}

function safeSlice(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/** Decodes a page body by its declared charset (HTTP header, then a <meta> in the first 2 KB), else UTF-8. */
export function decodeHtml(body: Buffer, contentType: string): string {
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  const fromMeta = fromHeader ? null : /<meta[^>]{0,200}?charset\s*=\s*["']?([\w.:-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  try { return new TextDecoder((fromHeader ?? fromMeta ?? "utf-8").toLowerCase()).decode(body); }
  catch { return body.toString("utf8"); }
}

/* ------------------------------------------------------------------ page type */
export type PageType = "home page" | "service page" | "location page" | "article" | "directory or listing" | "other";

/** Well-known directories, marketplaces and review sites. A guess helper, not an exhaustive list. */
const DIRECTORY_HOSTS = ["yelp.com", "angi.com", "angieslist.com", "homeadvisor.com", "houzz.com", "thumbtack.com", "yellowpages.com", "bbb.org", "clutch.co", "upcity.com", "designrush.com", "expertise.com", "g2.com", "capterra.com", "tripadvisor.com", "zocdoc.com", "healthgrades.com", "avvo.com", "justia.com", "mapquest.com", "goodfirms.co", "sortlist.com", "indeed.com", "glassdoor.com", "porch.com", "bark.com", "manta.com", "nextdoor.com"];

/** A best guess from the URL's shape and the headings. The order matters: the surest signs come first. */
export function guessPageType(url: string, h: { title?: string; h1?: string; h2?: string[] }): PageType {
  let u: URL; try { u = new URL(url); } catch { return "other"; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.toLowerCase();
  const head = `${h.h1 ?? ""} | ${h.title ?? ""}`;
  if (DIRECTORY_HOSTS.some((d) => host === d || host.endsWith("." + d))) return "directory or listing";
  if (/^\/(?:index\.\w+|home\/?|(?:en|es|fr|de)(?:-[a-z]{2})?\/?)?$/.test(path)) return "home page";
  if (/\b(?:top|best)\s+\d+\b|\b\d+\s+(?:\w+\s+)?(?:best|top)\b/i.test(head) || /\/(?:directory|listings?|categor(?:y|ies)|search|find|companies|browse)(?:\/|$)/.test(path)) return "directory or listing";
  if (/\/(?:blogs?|news|articles?|guides?|resources|learn|insights|posts?|tips|faqs?)(?:\/|$)/.test(path) || /\/(?:19|20)\d\d\/\d{1,2}\//.test(path)) return "article";
  if (/\/(?:locations?|areas?|areas-we-serve|service-areas?|cities|neighborhoods?)(?:\/|$)/.test(path)) return "location page";
  if (/^(?:how|what|why|when|where|who|which|should|can|does|do|is|are)\b/i.test(h.h1 ?? "") || /\bguide\b/i.test(h.h1 ?? "")) return "article";
  if (/\b(?:in|near|serving)\s+[A-Z][a-z]/.test(h.h1 ?? "")) return "location page";
  if (/\/(?:services?|solutions?|what-we-do|products?)(?:\/|$)/.test(path)) return "service page";
  if ((h.h2 ?? []).some((x) => /\b(?:our services|our process|get (?:a|your) (?:free )?(?:quote|estimate)|why choose us|schedule|request a)\b/i.test(x)) || /\b(?:services?|agency|company|contractors?|installation|repair)\b/i.test(h.h1 ?? "")) return "service page";
  return "other";
}
