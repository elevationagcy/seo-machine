/**
 * A small Markdown reader for approved asset text (docs/PHASE-4-SPEC.md, Part R). It covers what the
 * assets use: headings, paragraphs, bold, italic, inline code, links, lists (one level of nesting),
 * tables, block quotes and rules. The text is untrusted: raw HTML is never passed through (every
 * piece of text goes through esc()), and what can't be shown properly is reported as a problem
 * instead of being printed half-broken.
 */

export type Inline =
  | { t: "text"; v: string } | { t: "code"; v: string } | { t: "br" }
  | { t: "strong" | "em"; c: Inline[] } | { t: "link"; href: string; c: Inline[] };
export interface ListItem { c: Inline[]; sub: ListBlock[] }
export interface ListBlock { t: "list"; ordered: boolean; start: number; items: ListItem[] }
export type Align = "left" | "right" | "center" | null;
export type Block =
  | { t: "heading"; level: number; c: Inline[] } | { t: "paragraph"; c: Inline[] } | ListBlock
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] } | { t: "quote"; blocks: Block[] } | { t: "hr" };
export interface ParsedMarkdown { blocks: Block[]; /** things that must stop a preview */ problems: string[]; /** things worth telling the owner */ notes: string[] }

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const snippet = (s: string) => { const x = oneLine(s); return x.length > 80 ? x.slice(0, 77) + "..." : x; };

const MAX_CHARS = 200_000;
const MAX_DEPTH = 8;
/** Longest link label or address: keeps text full of unclosed brackets fast. */
const MAX_LINK = 2000;
const PUNCT = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": "\u00a0" };
const decode = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => ENTITIES[m]);

/* ------------------------------------------------------------------ inline text */

/** The end of a code span that opens at i, or -1. */
function codeEnd(s: string, i: number): { from: number; to: number; end: number } | null {
  let n = 0; while (s[i + n] === "`") n++;
  const re = /`+/g; re.lastIndex = i + n;
  for (let m = re.exec(s); m; m = re.exec(s)) if (m[0].length === n) return { from: i + n, to: m.index, end: m.index + n };
  return null;
}

/** The "]" that closes the "[" at i, or -1. */
function bracketEnd(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < Math.min(s.length, i + MAX_LINK); j++) {
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === "`") { const c = codeEnd(s, j); if (c) { j = c.end - 1; continue; } }
    if (s[j] === "[") depth++;
    else if (s[j] === "]" && --depth === 0) return j;
  }
  return -1;
}

/** "(url)" or '(url "title")' starting at i. The title is not used. */
function destination(s: string, i: number): { href: string; end: number } | null {
  let j = i + 1; while (/\s/.test(s[j] ?? "")) j++;
  let href = "";
  if (s[j] === "<") {
    const e = s.indexOf(">", j); if (e < 0 || s.slice(j, e).includes("\n")) return null;
    href = s.slice(j + 1, e); j = e + 1;
  } else {
    let depth = 0; const from = j;
    for (; j < Math.min(s.length, from + MAX_LINK) && !/\s/.test(s[j]); j++) {
      if (s[j] === "\\" && PUNCT.test(s[j + 1] ?? "")) { j++; continue; }
      if (s[j] === "(") depth++;
      else if (s[j] === ")" && depth-- === 0) break;
    }
    href = s.slice(from, j);
  }
  const rest = /^\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))?\s*\)/.exec(s.slice(j, j + 1000));
  href = decode(href.replace(/\\([!-/:-@[-`{-~])/g, "$1"));
  if (!rest || !href || /[\s\u0000-\u001f\u007f]/.test(href)) return null;
  return { href, end: j + rest[0].length };
}

class InlineParser {
  constructor(private problems: Set<string>) {}

  parse(s: string, links = true, depth = 0): Inline[] {
    const out: Inline[] = []; let buf = "";
    const flush = () => { if (buf) out.push({ t: "text", v: decode(buf) }); buf = ""; };
    const push = (n: Inline) => { flush(); out.push(n); };
    if (depth > MAX_DEPTH) return [{ t: "text", v: decode(s) }];
    const failed = new Set<string>(); // closers already known not to exist further on, so odd text stays fast
    for (let i = 0; i < s.length;) {
      const ch = s[i];
      if (ch === "\\") {
        if (s[i + 1] === "\n") { push({ t: "br" }); i += 2; continue; }
        if (PUNCT.test(s[i + 1] ?? "")) { push({ t: "text", v: s[i + 1] }); i += 2; continue; } // its own node: never decoded as an entity
        buf += ch; i++; continue;
      }
      if (ch === "\n") {
        if (/ {2,}$/.test(buf)) { buf = buf.trimEnd(); push({ t: "br" }); } else buf = buf.trimEnd() + " ";
        i++; while (s[i] === " ") i++;
        continue;
      }
      if (ch === "`") {
        const n = /^`+/.exec(s.slice(i, i + 200))![0].length;
        const c = failed.has("`" + n) ? null : codeEnd(s, i);
        if (c) { push({ t: "code", v: oneLine(s.slice(c.from, c.to)) }); i = c.end; continue; }
        failed.add("`" + n); buf += "`".repeat(n); i += n; continue;
      }
      if (ch === "[" && s.indexOf("](", i) >= 0) {
        const close = bracketEnd(s, i);
        if (close > 0 && s[close + 1] === "(") {
          const d = destination(s, close + 1); const label = s.slice(i + 1, close);
          if (s[i - 1] === "!" && s[i - 2] !== "\\") this.problems.add(`The text places an image ("${snippet(label)}"). Images can't be put on the page yet; take it out of the text.`);
          else if (d && links && label.trim()) { push({ t: "link", href: d.href, c: this.parse(label, false, depth + 1) }); i = d.end; continue; }
          else this.problems.add(`A link in the text is broken: "${snippet(s.slice(i, close + 60))}". Fix or remove it.`);
        }
      }
      if (ch === "*" || ch === "_") {
        let n = 1; while (s[i + n] === ch) n++;
        const next = s[i + n] ?? " ";
        const opens = !/\s/.test(next) && !(ch === "_" && WORD.test(s[i - 1] ?? " "));
        let done = false;
        if (opens && n <= 3) {
          const ends = (n === 3 ? [3, 2, 1] : [n]).map((k) => {
            const e = failed.has(ch + k) ? -1 : this.close(s, i + n, ch, k);
            if (e < 0) failed.add(ch + k);
            return { k, e };
          }).filter((x) => x.e >= 0);
          // "***a** b*" and "***a* b**": the run that closes last is the outer one
          const best = ends.find((x) => x.k === 3 && ends.every((y) => x.e <= y.e)) ?? ends.filter((x) => n < 3 || x.k < 3).sort((a, b) => b.e - a.e)[0];
          if (best) {
            const { k, e } = best;
            const inner = this.parse(ch.repeat(n - k) + s.slice(i + n, e), links, depth + 1);
            push(k === 3 ? { t: "strong", c: [{ t: "em", c: inner }] } : { t: k === 2 ? "strong" : "em", c: inner });
            i = e + k; done = true;
          }
        }
        if (!done) { buf += ch.repeat(n); i += n; }
        continue;
      }
      buf += ch; i++;
    }
    flush();
    return out;
  }

  /** Where the k-long run that closes an emphasis starts, or -1. */
  private close(s: string, from: number, ch: string, k: number): number {
    for (let j = from; j < s.length; j++) {
      if (s[j] === "\\") { j++; continue; }
      if (s[j] === "`") { const c = codeEnd(s, j); if (c) { j = c.end - 1; continue; } }
      if (s[j] !== ch) continue;
      let n = 1; while (s[j + n] === ch) n++;
      const closes = j > from && !/\s/.test(s[j - 1]) && !(ch === "_" && WORD.test(s[j + n] ?? " "));
      if (closes && (n === k || (n === 3 && k < 3))) return j + (n - k); // "**a *b***": the inner one closes first
      j += n - 1;
    }
    return -1;
  }
}

export const plainText = (c: Inline[]): string => c.map((n) => (n.t === "text" || n.t === "code" ? n.v : n.t === "br" ? " " : plainText(n.c))).join("");

/** Inline text as HTML. `link` decides what a link becomes; it gets the already escaped label. */
export function inlineHtml(c: Inline[], link: (href: string, labelHtml: string, label: string) => string): string {
  return c.map((n) => {
    switch (n.t) {
      case "text": return n.v.split(/(\S{30,})/).map((x, k) => (k % 2 ? `<span style="overflow-wrap:anywhere">${esc(x)}</span>` : esc(x))).join(""); // a long web address must not push a phone sideways
      case "code": return `<code>${esc(n.v)}</code>`;
      case "br": return "<br>";
      case "link": return link(n.href, inlineHtml(n.c, link), oneLine(plainText(n.c)));
      default: return `<${n.t}>${inlineHtml(n.c, link)}</${n.t}>`;
    }
  }).join("").trim();
}

/** Every link in the text, in reading order. */
export function linksIn(blocks: Block[]): string[] {
  const out: string[] = [];
  const inl = (c: Inline[]) => { for (const n of c) { if (n.t === "link") out.push(n.href); if ("c" in n) inl(n.c); } };
  const walk = (b: Block): void => {
    if (b.t === "heading" || b.t === "paragraph") inl(b.c);
    else if (b.t === "list") for (const i of b.items) { inl(i.c); i.sub.forEach(walk); }
    else if (b.t === "table") [b.head, ...b.rows].forEach((r) => r.forEach(inl));
    else if (b.t === "quote") b.blocks.forEach(walk);
  };
  blocks.forEach(walk);
  return out;
}

/* ------------------------------------------------------------------ blocks */

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^(\s*)([-*+]|(\d{1,9})[.)])(?:\s+(.*)|\s*)$/;
const FENCE = /^ {0,3}(```|~~~)/;
const indent = (s: string) => /^\s*/.exec(s)![0].length;

/** Cells of a table line: split on "|" outside code spans, with "\|" kept as a bar. */
function cells(line: string): string[] {
  let s = line.trim(); if (s.startsWith("|")) s = s.slice(1);
  const out: string[] = []; let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (s[i] === "`") { const c = codeEnd(s, i); if (c) { cur += s.slice(i, c.end); i = c.end - 1; continue; } }
    if (s[i] === "|") { out.push(cur.trim()); cur = ""; continue; }
    cur += s[i];
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
const isDelimiter = (line: string | undefined) => !!line && line.includes("-") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line);

export function parseMarkdown(md: string): ParsedMarkdown {
  if (md.length > MAX_CHARS) return { blocks: [], problems: [`The text is too long for one page (over ${MAX_CHARS.toLocaleString("en-US")} characters).`], notes: [] };
  const problems = new Set<string>(); const notes = new Set<string>();
  const inl = new InlineParser(problems);
  // control characters have no place on a page
  const src = md.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\t/g, "    ");
  return { blocks: blocksOf(src.split("\n"), 0), problems: [...problems], notes: [...notes] };

  function blocksOf(lines: string[], depth: number): Block[] {
    const out: Block[] = []; let i = 0;
    const startsBlock = (k: number) => {
      const l = lines[k];
      const it = ITEM.exec(l);
      return HEADING.test(l) || HR.test(l) || FENCE.test(l) || /^ {0,3}>/.test(l) || (!!it && !!it[4] && (!it[3] || it[3] === "1")) || (l.includes("|") && isDelimiter(lines[k + 1]) && cells(l).length === cells(lines[k + 1]).length);
    };
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) { i++; continue; }
      const h = HEADING.exec(l);
      if (h) {
        const text = (h[2] ?? "").replace(/(^|\s)#+\s*$/, "").trim();
        if (text) out.push({ t: "heading", level: Math.min(h[1].length, 4), c: inl.parse(text) });
        i++; continue;
      }
      if (HR.test(l)) { out.push({ t: "hr" }); i++; continue; }
      if (FENCE.test(l)) problems.add("The text contains a code block (```), which the page can't show. Take it out of the text.");
      if (/^ {0,3}>/.test(l)) {
        const q: string[] = [];
        while (i < lines.length && /^ {0,3}>/.test(lines[i])) q.push(lines[i++].replace(/^ {0,3}> ?/, ""));
        out.push({ t: "quote", blocks: depth < 3 ? blocksOf(q, depth + 1) : [{ t: "paragraph", c: inl.parse(q.join("\n")) }] });
        continue;
      }
      if (l.includes("|") && isDelimiter(lines[i + 1])) {
        const head = cells(l); const delim = cells(lines[i + 1]);
        if (head.length === delim.length) {
          const align = delim.map((d): Align => (/^:-+:$/.test(d) ? "center" : /:$/.test(d) ? "right" : /^:/.test(d) ? "left" : null));
          const rows: Inline[][][] = []; i += 2;
          for (; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) {
            let r = cells(lines[i]);
            if (r.length > head.length) { notes.add("A table row has more cells than the table has columns; the extra text was joined to its last cell."); r = [...r.slice(0, head.length - 1), r.slice(head.length - 1).join(" | ")]; }
            rows.push(head.map((_, k) => inl.parse(r[k] ?? "")));
          }
          out.push({ t: "table", align, head: head.map((c) => inl.parse(c)), rows });
          continue;
        }
      }
      if (ITEM.test(l)) { const [list, next] = listAt(lines, i, 0); out.push(list); i = next; continue; }
      const p = [l.trimStart()]; i++;
      while (i < lines.length && lines[i].trim() && !startsBlock(i)) p.push(lines[i++].trimStart());
      if (p.length > 1 && p[0].startsWith("|")) notes.add(`Something in the text looks like a table but isn't a valid one, so it is shown as plain text: "${snippet(p[0])}".`);
      out.push({ t: "paragraph", c: inl.parse(p.join("\n").trimEnd()) });
    }
    return out;
  }

  function listAt(lines: string[], from: number, level: number): [ListBlock, number] {
    const first = ITEM.exec(lines[from])!; const base = indent(lines[from]); const ordered = !!first[3];
    const items: ListItem[] = []; let i = from; let text: string[] = []; let cur: ListItem | null = null;
    const finish = () => { if (cur) { cur.c = inl.parse(text.join("\n").trim()); if (cur.c.length || cur.sub.length) items.push(cur); } cur = null; };
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) {
        // a blank line ends the list unless it goes on below: another item, or indented text that belongs to this one
        let k = i; while (k < lines.length && !lines[k].trim()) k++;
        if (k >= lines.length) { i = k; break; }
        const it = HR.test(lines[k]) ? null : ITEM.exec(lines[k]); const ind = indent(lines[k]);
        if (it ? ind < base || (ind < base + 2 && !!it[3] !== ordered) : ind < base + 2 || HEADING.test(lines[k]) || HR.test(lines[k])) break;
        if (!it) text.push("\\", "\\"); // a second paragraph in an item: a line break and some air
        i = k; continue;
      }
      const m = HR.test(l) ? null : ITEM.exec(l);
      if (m) {
        const ind = indent(l);
        if (ind >= base + 2 && cur) {
          if (level > 0) { notes.add("A list is nested more than two levels deep; the deepest level was moved up one."); }
          else { const [sub, next] = listAt(lines, i, level + 1); (cur as ListItem).sub.push(sub); i = next; continue; }
        } else if (ind < base || !!m[3] !== ordered) break;
        finish(); cur = { c: [], sub: [] }; text = [m[4] ?? ""]; i++; continue;
      }
      if (HEADING.test(l) || HR.test(l) || FENCE.test(l) || /^ {0,3}>/.test(l) || (l.includes("|") && isDelimiter(lines[i + 1]))) break;
      if (cur && (cur as ListItem).sub.length) break; // text after a nested list: its own paragraph
      text.push(l.trim()); i++;
    }
    finish();
    return [{ t: "list", ordered, start: ordered ? Number(first[3]) : 1, items }, Math.max(i, from + 1)];
  }
}
