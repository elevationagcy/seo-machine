# Site Audit Checklist (defensive SEO before new pages)

## Search engine setup
- [ ] Google Search Console: domain property plus each URL-prefix variant (https/http, www/non-www, subdomains such as app.).
- [ ] Site served on HTTPS.
- [ ] XML sitemap(s) exist, are submitted in Search Console and are listed in robots.txt.
- [ ] robots.txt doesn't block hub pages or landing pages.
- [ ] Bing Webmaster Tools connected with sitemaps.
- [ ] Homepage and every new or changed page submitted via URL inspection → request indexing.

## Crawl (Screaming Frog; free up to 500 URLs)
- [ ] Filter to HTML. Known pages missing from the crawl → likely client-side rendering; use server-side rendering.
- [ ] 404s found and fixed.
- [ ] 301s reviewed and intentional; deleted or renamed URLs redirect to their new home.
- [ ] 200 + noindex pages: confirm each should be excluded.
- [ ] Junk, thin or user-only pages noindexed or removed.
- [ ] Money pages index,follow; self-canonical.
- [ ] No duplicate copy of the site or staging site indexed.
- [ ] No placeholder text live (search site:domain "lorem ipsum").

## Audit template pass (status 200, indexable pages only)
Record title, meta, H1s, H2s, crawl depth, word count, inlinks per URL. Then check:
- [ ] Purpose: one line per page; 301 pages without one.
- [ ] Slug: descriptive, readable, organized under hubs. Rewrite random strings and 301 the old URL.
- [ ] Title: present and sensible. Format "Page Title | Brand" on every page except the homepage.
- [ ] Meta description: present, 120–158 characters, no typos.
- [ ] H1: present on every page (homepage optional). Never two.
- [ ] Inlinks: important pages receive the most internal links.
- [ ] After fixes go live: resubmit in Search Console, mark done.

## Architecture
- [ ] Hub pages exist and are linked from the footer (or nav).
- [ ] Money pages within 2 clicks of home (3 maximum).
- [ ] No orphan pages; nothing reachable only through the sitemap.
- [ ] Hubs styled for users, category H2s.

## Speed (judge by real people, not scores)
- [ ] CDN in use.
- [ ] Images compressed, WebP, responsive sizes.
- [ ] Lazy loading only if verified crawlable.
- [ ] People in several locations confirm pages feel fast (cache cleared). Course rule: a poor PageSpeed score alone isn't a problem.

## Page-level QA
- [ ] Keyword in URL, title, meta, H1, first sentence, first image alt; grade 96–98.
- [ ] Alt text on every image; share preview correct; affiliate links nofollow.

## Trust
- [ ] Terms and privacy linked in footer; contact page; social links.
- [ ] NAP identical on site, Google Business Profile and directories.

## Re-audit
- [ ] After each batch of pages, re-crawl and compare titles, metas and H1s to the plan; fix and resubmit.
