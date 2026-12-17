/**
 * Sitemap discovery and parsing (sitemaps.org protocol: urlset/url/loc/lastmod and
 * sitemapindex/sitemap/loc; https://www.sitemaps.org/protocol.html). Finds the sitemap from
 * robots.txt "Sitemap:" lines, else /sitemap.xml, else /sitemap_index.xml. Follows an index
 * one level deep. Only URLs on the client's own domain are kept.
 */
import { XMLParser } from "fast-xml-parser";
import type { SafeFetcher } from "./fetcher.js";

export interface SitemapUrl { loc: string; lastmod: string | null }
export interface SitemapResult { sitemaps: string[]; urls: SitemapUrl[]; problems: string[] }

const parser = new XMLParser({ ignoreAttributes: true, removeNSPrefix: true, processEntities: true, isArray: (name) => name === "url" || name === "sitemap" });
const MAX_URLS = 20_000, MAX_CHILD_SITEMAPS = 50;

export function parseSitemapXml(xml: string): { urls: SitemapUrl[]; children: string[] } {
  const doc = parser.parse(xml);
  const urls = (doc?.urlset?.url ?? []).map((u: any) => ({ loc: String(u?.loc ?? "").trim(), lastmod: u?.lastmod ? String(u.lastmod).trim() : null })).filter((u: SitemapUrl) => u.loc);
  const children = (doc?.sitemapindex?.sitemap ?? []).map((s: any) => String(s?.loc ?? "").trim()).filter(Boolean);
  return { urls, children };
}

const sameSite = (url: string, domain: string) => {
  try { const h = new URL(url).hostname.toLowerCase(); const d = domain.toLowerCase().replace(/^www\./, ""); return h === d || h === "www." + d || h.endsWith("." + d); } catch { return false; }
};

export async function readSitemaps(fetcher: SafeFetcher, domain: string, configured?: string | null): Promise<SitemapResult> {
  const problems: string[] = []; const sitemaps: string[] = []; const urls = new Map<string, SitemapUrl>();
  // domain is normally a bare host ("example.com"); a full origin ("https://example.com",
  // "http://127.0.0.1:8080") is also accepted and its scheme kept. sameSite compares host names.
  const explicit = /^https?:\/\//i.test(domain.trim());
  let origin: string; let host: string;
  try {
    const u = new URL(explicit ? domain.trim() : `https://${domain.trim().replace(/\/.*$/, "")}`);
    origin = u.origin; host = u.hostname;
  } catch { return { sitemaps, urls: [], problems: [`not a valid domain: ${domain}`] }; }
  let starts: string[] = configured ? [configured] : [];
  let fallback = false;
  if (!starts.length) {
    try { starts = (await fetcher.robotsFor(new URL(origin))).sitemaps.filter((s) => sameSite(s, host)); } catch (e: any) { problems.push("robots.txt: " + e.message); }
    if (!starts.length) { starts = [origin + "/sitemap.xml", origin + "/sitemap_index.xml"]; fallback = true; }
  }
  const queue = [...starts]; const seen = new Set<string>(); let found = false;
  const isStart = new Set(starts);
  while (queue.length && seen.size < MAX_CHILD_SITEMAPS + starts.length) {
    const sm = queue.shift()!; if (seen.has(sm)) continue; seen.add(sm);
    try {
      const r = await fetcher.get(sm, { accept: "application/xml,text/xml,*/*" });
      if (r.status !== 200) { if (!fallback) problems.push(`${sm}: HTTP ${r.status}`); continue; }
      const p = parseSitemapXml(r.text());
      if (!p.urls.length && !p.children.length) { problems.push(`${sm}: no URLs found`); continue; }
      found = true; sitemaps.push(sm);
      // an index is followed one level deep: children of a child index are not fetched
      if (isStart.has(sm)) for (const c of p.children) if (sameSite(c, host)) queue.push(c);
      for (const u of p.urls) { if (urls.size >= MAX_URLS) break; if (sameSite(u.loc, host)) urls.set(u.loc, u); }
      // fallback guesses: the first one that works is enough (drop the other guess)
      if (fallback) for (let i = queue.length - 1; i >= 0; i--) if (isStart.has(queue[i])) queue.splice(i, 1);
    } catch (e: any) { problems.push(`${sm}: ${e.message}`); }
  }
  if (!found) problems.push("no working sitemap found (checked robots.txt, /sitemap.xml, /sitemap_index.xml)");
  if (urls.size >= MAX_URLS) problems.push(`stopped at ${MAX_URLS} URLs`);
  const all = [...urls.values()];
  const noLastmod = all.filter((u) => !u.lastmod).length;
  if (all.length && noLastmod) problems.push(`${noLastmod} of ${all.length} URLs have no lastmod (the build prompt asks for accurate lastmod)`);
  return { sitemaps, urls: all, problems };
}
