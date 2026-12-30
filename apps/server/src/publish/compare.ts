/**
 * What the live page must show, and whether it does (build prompt 9.5; docs/PHASE-4-SPEC.md Part R).
 * Pure: the caller fetches the page. The HTML is parsed, never run; found values are untrusted and
 * must be escaped by whoever shows them.
 */
import { parseHTML } from "linkedom";
import type { ExpectedLive, LiveMismatch } from "./types.js";

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const cut = (s: string, n = 600) => (s.length > n ? s.slice(0, n) + "..." : s);

/** JSON with sorted keys, so two blocks that mean the same compare equal. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

export function expectedFrom(html: string, url: string): ExpectedLive {
  const { document } = parseHTML(html);
  const all = (sel: string): any[] => Array.from(document.querySelectorAll(sel) as Iterable<any>);
  const metas = all("meta").map((m) => ({ name: clean(m.getAttribute("name")).toLowerCase(), content: clean(m.getAttribute("content")) }));
  const robots = metas.filter((m) => m.name === "robots" || m.name === "googlebot").map((m) => m.content);
  return {
    url,
    title: clean(document.querySelector("head title")?.textContent),
    metaDescription: metas.filter((m) => m.name === "description").map((m) => m.content).join(" | "),
    h1: all("h1").map((h) => clean(h.textContent)).join(" | "),
    canonical: all("link").filter((l) => clean(l.getAttribute("rel")).toLowerCase().split(" ").includes("canonical")).map((l) => clean(l.getAttribute("href"))).join(" | "),
    robots: robots.length ? robots.join(", ") : null,
    jsonLd: all("script").filter((s) => /^application\/ld\+json\b/i.test(clean(s.getAttribute("type")))).map((s) => {
      try { return canonicalJson(JSON.parse(s.textContent ?? "")); } catch { return "invalid JSON: " + clean(s.textContent); }
    }).sort(),
    links: all("main a").filter((a) => a.hasAttribute("href")).map((a) => String(a.getAttribute("href"))),
    imageAlts: all("main img").map((i) => clean(i.getAttribute("alt"))),
  };
}

/** noindex (or none, which includes it) in a robots value, with or without a crawler name in front. */
const hidden = (v: string | null | undefined) => (v ?? "").toLowerCase().split(",").some((d) => /^\s*(?:(?!max-)[a-z0-9_-]+\s*:\s*)?(?:noindex|none)\s*$/.test(d));

export function compareLive(expected: ExpectedLive, liveHtml: string, o: { xRobotsTag?: string | null } = {}): LiveMismatch[] {
  const live = expectedFrom(liveHtml, expected.url); const out: LiveMismatch[] = [];
  const miss = (field: string, e: string, f: string) => out.push({ field, expected: cut(e), found: cut(f) });
  for (const f of ["title", "metaDescription", "h1", "canonical"] as const) if (clean(expected[f]) !== live[f]) miss(f, expected[f], live[f]);

  const want = hidden(expected.robots); const metaHidden = hidden(live.robots); const headerHidden = hidden(o.xRobotsTag);
  if (want !== (metaHidden || headerHidden)) {
    const found = [metaHidden ? `robots meta: ${live.robots}` : "", headerHidden ? `X-Robots-Tag: ${o.xRobotsTag}` : ""].filter(Boolean).join("; ");
    miss("robots", want ? `hidden from search (${expected.robots})` : "can be indexed (no noindex)", found || "can be indexed (no noindex)");
  }

  const wantLd = [...expected.jsonLd].sort();
  if (wantLd.length !== live.jsonLd.length || wantLd.some((x, i) => x !== live.jsonLd[i])) {
    const lost = without(wantLd, live.jsonLd); const extra = without(live.jsonLd, wantLd);
    miss("jsonLd", lost.length ? lost.join("\n") : `${wantLd.length} block(s)`, extra.length ? extra.join("\n") : `${live.jsonLd.length} block(s)`);
  }
  for (const f of ["links", "imageAlts"] as const) {
    const e = expected[f], l = live[f]; const i = Array.from({ length: Math.max(e.length, l.length) }, (_, k) => k).find((k) => e[k] !== l[k]);
    if (i !== undefined) miss(f, `${e.length} in total; number ${i + 1}: ${e[i] ?? "(none)"}`, `${l.length} in total; number ${i + 1}: ${l[i] ?? "(none)"}`);
  }
  return out;
}

/** a minus b, counting repeats. */
function without(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; });
}
