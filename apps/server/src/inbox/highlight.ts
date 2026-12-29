/**
 * Readable, highlighted view of an asset's text for fact-checking (docs/PHASE-3-SPEC.md C.3).
 *
 * The Markdown goes through the kernel's own renderer, which escapes everything first and emits
 * only its own tags; this module then wraps parts of the text between those tags in <mark>. All
 * text is escaped again on the way out, so nothing in an asset can become markup.
 *
 * Highlighting is a best-effort aid. The review stores facts and claims as short descriptions,
 * not as positions in the text, so they are matched to sentences by the figures and words they
 * share. It can miss a sentence, and it can mark one whose wording has drifted from the fact.
 */
import { esc } from "../web/pages.js";
import { placeholdersIn, pureKernel } from "./sync.js";

export interface HighlightInput { facts: string[]; claims: string[]; /** the client's name: its words say nothing about which fact it is */ brand?: string }
interface Probe { figures: Set<string>; words: Set<string> }
interface FactProbe { parts: Probe[]; figures: Set<string> }
interface ClaimProbe { quotes: string[]; words: Set<string>; figures: Set<string> }
interface Mark { start: number; end: number; cls: "claim" | "fact" | "ph"; refs: string }

const straight = (s: string) => s.replace(/[‘’ʼ`]/g, "'").replace(/[“”]/g, '"');
/** Figures that identify a fact: money, percentages, multiples, and numbers of two digits or more. "$9,708" -> "$9708". */
export function figuresIn(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of s.matchAll(/(?<![\w.])\$?\d[\d,]*(?:\.\d+)?(?:%|[xXkKmM]\b)?/g)) {
    const f = m[0].toLowerCase().replace(/,/g, "");
    if (/[$%xkm]/.test(f) || f.replace(/\D/g, "").length >= 2) out.add(f);
  }
  return out;
}
const isYear = (f: string) => /^(19|20)\d\d$/.test(f);

export class Highlighter {
  private K = pureKernel();
  private brand: Set<string>;
  private facts: FactProbe[]; private claims: ClaimProbe[];
  /** Which facts and claims were found somewhere (1-based numbers, as shown). */
  readonly foundFacts = new Set<number>(); readonly foundClaims = new Set<number>();

  constructor(input: HighlightInput) {
    this.brand = new Set(this.wordsOf(input.brand ?? "", new Set()));
    this.facts = input.facts.map((f) => ({
      figures: figuresIn(straight(f)),
      parts: [f, ...f.split(";")].map((p) => this.probe(p)).filter((p, i, a) => i === 0 || (a.length > 2 && p.words.size + p.figures.size >= 3)),
    }));
    this.claims = input.claims.map((c) => {
      const t = straight(c);
      const quotes = [...t.matchAll(/"([^"]{6,})"/g), ...t.matchAll(/(?:^|[\s(\[])'(.{6,}?)'(?=[\s).,;:!?\]]|$)/g)]
        .flatMap((m) => m[1].split(/\.{3}|…/)).map((q) => this.K.Lint.norm(q) as string).filter((q) => q.split(" ").length >= 2);
      const p = this.probe(t.replace(/\([^)]*\)/g, " "));
      return { quotes, words: p.words, figures: p.figures };
    });
  }

  private wordsOf(s: string, drop = this.brand): string[] {
    return (this.K.Lint.contentWords(s) as string[]).filter((w) => w.length > 2 && !/\d/.test(w)).map((w) => this.K.Lint.stem(w)).filter((w) => !drop.has(w));
  }
  private probe(s: string): Probe { const t = straight(s); return { figures: figuresIn(t), words: new Set(this.wordsOf(t)) }; }

  /** How well a sentence carries a fact: 0 = not. A shared figure needs a shared word or a second figure beside it; a year alone never counts. */
  private factScore(s: Probe, f: FactProbe): number {
    let best = 0;
    for (const p of f.parts) {
      const figs = [...p.figures].filter((x) => s.figures.has(x));
      const strong = figs.filter((x) => !isYear(x)).length;
      const shared = [...p.words].filter((w) => s.words.has(w)).length;
      const cover = p.words.size ? shared / p.words.size : 0;
      if (strong >= 2 || (strong === 1 && shared >= 1)) best = Math.max(best, 1 + strong + cover);
      else if ((shared >= 3 && cover >= 0.5) || (shared >= 2 && cover >= 0.66)) best = Math.max(best, cover);
    }
    return best;
  }

  private sentenceRanges(text: string, ph: Array<[number, number]>): Array<[number, number]> {
    const out: Array<[number, number]> = []; let at = 0;
    for (const m of text.matchAll(/(?<=[.!?])\s+(?=["'“‘(\[]?[A-Z0-9$])/g)) {
      if (ph.some(([a, b]) => m.index > a && m.index < b)) continue; // not inside a placeholder
      out.push([at, m.index]); at = m.index + m[0].length;
    }
    out.push([at, text.length]);
    // end at the last visible character, so the references are printed right after it
    return out.map(([a, b]): [number, number] => [a, a + text.slice(a, b).trimEnd().length]).filter(([a, b]) => b > a);
  }

  /** The marks for one block of text (a paragraph, heading, list item or table row). */
  private marks(text: string, code = false): Mark[] {
    const ph: Array<[number, number]> = [];
    for (const p of placeholdersIn(text)) for (let i = text.indexOf(p); i >= 0; i = text.indexOf(p, i + p.length)) ph.push([i, i + p.length]);
    const out: Mark[] = ph.map(([start, end]) => ({ start, end, cls: "ph", refs: "" }));
    if (code) return out;
    for (const [a, b] of this.sentenceRanges(text, ph)) {
      let s = text.slice(a, b);
      for (const p of placeholdersIn(s)) s = s.split(p).join(" "); // what is missing is not evidence for a fact
      const n = ` ${this.K.Lint.norm(s)} `; const pr = this.probe(s);
      const claims = this.claims.flatMap((c, i) => {
        const quoted = c.quotes.some((q) => n.includes(` ${q} `) || (n.trim().split(" ").length >= 4 && ` ${q} `.includes(n)));
        const shared = [...c.words].filter((w) => pr.words.has(w)).length;
        const loose = !c.quotes.length && c.words.size > 0 && shared >= 3 && shared / c.words.size >= 0.6 && [...c.figures].every((f) => pr.figures.has(f));
        return quoted || loose ? [i + 1] : [];
      });
      const facts = this.facts.map((f, i) => ({ i: i + 1, score: this.factScore(pr, f), f })).filter((x) => x.score > 0).sort((x, y) => y.score - x.score);
      if (!claims.length && !facts.length) continue;
      claims.forEach((i) => this.foundClaims.add(i)); facts.forEach((x) => this.foundFacts.add(x.i));
      const odd = facts.length ? [...pr.figures].filter((x) => !facts.some((y) => y.f.figures.has(x))) : [];
      const refs = [
        ...claims.slice(0, 3).map((i) => `<a class="rc" href="#claim-${i}">C${i}</a>`),
        ...facts.slice(0, 3).map((x) => `<a class="rf" href="#fact-${x.i}">F${x.i}</a>`),
        ...(odd.length ? [`<span class="rn">check ${esc(odd.slice(0, 3).join(", "))}</span>`] : []),
      ].join(" ");
      out.push({ start: a, end: b, cls: claims.length ? "claim" : "fact", refs: `<sup class="refs">${refs}</sup>` });
    }
    return out;
  }

  /** Escaped output of text[from..to) with its marks. A mark's references are printed where the mark ends. */
  private emit(text: string, marks: Mark[], from: number, to: number, refs: (r: string) => string = (r) => r): string {
    const cuts = Array.from(new Set([from, to, ...marks.flatMap((m) => [m.start, m.end]).filter((x) => x > from && x < to)])).sort((x, y) => x - y);
    let html = "";
    for (let i = 0; i + 1 < cuts.length; i++) {
      const [a, b] = [cuts[i], cuts[i + 1]];
      const on = marks.filter((m) => m.start <= a && m.end >= b);
      const m = on.find((x) => x.cls === "ph") ?? on[0];
      const t = esc(text.slice(a, b));
      html += m ? `<mark class="${m.cls}">${t}</mark>` : t;
      html += marks.filter((x) => x.end === b).map((x) => refs(x.refs)).join("");
    }
    return html;
  }

  /** One plain-text field (title tag, meta description, alt text). */
  text(s: unknown): string {
    const t = String(s ?? "");
    return this.emit(t, this.marks(t), 0, t.length);
  }

  /** Code: only the placeholders are marked. */
  code(s: unknown): string {
    const t = String(s ?? "");
    return this.emit(t, this.marks(t, true), 0, t.length);
  }

  /** A Markdown body as readable HTML. */
  markdown(src: unknown): string {
    const html: string = this.K.MD.render(String(src ?? ""));
    const parts = html.split(/(<[^>]*>)/); // the renderer's own tags never contain ">" inside an attribute (SAFE_URL and esc)
    const out: string[] = [];
    let block = ""; let held: Array<{ tag: string } | { from: number; to: number }> = [];
    const flush = () => {
      const marks = block.trim() ? this.marks(block) : [];
      let inLink = false; let late = ""; // a link can't hold another link, so references inside one wait until it closes
      for (const h of held) {
        if ("tag" in h) { out.push(h.tag); if (/^<\/?a\b/.test(h.tag)) { inLink = h.tag[1] !== "/"; if (!inLink) { out.push(late); late = ""; } } }
        else out.push(this.emit(block, marks, h.from, h.to, (r) => { if (!inLink) return r; late += r; return ""; }));
      }
      block = ""; held = [];
    };
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (i % 2 === 0) { if (p) { const t = unesc(p); held.push({ from: block.length, to: block.length + t.length }); block += t; } continue; }
      const name = /^<\/?([a-z0-9]+)/.exec(p)?.[1] ?? "";
      if (name === "a") held.push({ tag: p.startsWith("</") ? p : p.replace(/>$/, ' target="_blank" rel="noopener noreferrer nofollow">') });
      else if (["strong", "em", "code"].includes(name)) held.push({ tag: p });
      else if (name === "td" || name === "th") { held.push({ tag: p }); if (p.startsWith("</")) block += " "; } // a table row reads as one sentence
      else {
        flush();
        out.push(name === "table" ? (p.startsWith("</") ? "</table></div>" : `<div class="scroll"><table>`) : p);
      }
    }
    flush();
    return out.join("");
  }
}

/** Undo exactly what the kernel's esc() does. The result is only ever matched and escaped again. */
const unesc = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e as string]!);
