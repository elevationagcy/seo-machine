/* ===== data: HTML extraction, page audit, CSV import, word diff, opportunity rules, results joins, link map ===== */

/* ---- HTML snapshot extractor. The parsed document is inert (DOMParser): it is never inserted into the live
 *      DOM and nothing from it is ever assigned to innerHTML. Only plain strings leave this function. ---- */
const Extract = (() => {
  const clean = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  const TEXT_MAX = 20000;
  const BLOCK = new Set("ADDRESS ARTICLE ASIDE BLOCKQUOTE DD DIV DL DT FIELDSET FIGCAPTION FIGURE FOOTER FORM HEADER HR LI MAIN NAV OL P PRE SECTION TABLE TBODY THEAD TFOOT TR TD TH UL CAPTION DETAILS SUMMARY".split(" "));
  const DROP_ALWAYS = "script,style,noscript,template,svg,iframe,object,embed,canvas,select,[hidden],[aria-hidden=\"true\"]";
  const DROP_BODY = "nav,header,footer,aside,form";

  function nodeText(root) {
    const out = [];
    let buf = "";
    const flush = () => { const t = clean(buf); if (t) out.push(t); buf = ""; };
    (function walk(n) {
      for (const ch of Array.from(n.childNodes)) {
        if (ch.nodeType === 3) { buf += ch.nodeValue; continue; }
        if (ch.nodeType !== 1) continue;
        const tag = ch.tagName.toUpperCase();
        if (/^H[1-6]$/.test(tag)) { flush(); const t = clean(ch.textContent); if (t) out.push("#".repeat(Math.min(3, +tag[1])) + " " + t); continue; }
        if (tag === "BR") { buf += " "; continue; }
        if (tag === "LI") { flush(); const before = out.length; walk(ch); flush(); if (out.length > before && !/^(#|- )/.test(out[before])) out[before] = "- " + out[before]; continue; }
        if (BLOCK.has(tag)) { flush(); walk(ch); flush(); continue; }
        walk(ch);
      }
    })(root);
    flush();
    let s = "";
    out.forEach((line, i) => { s += i === 0 ? line : ((line.startsWith("- ") && out[i - 1].startsWith("- ")) ? "\n" : "\n\n") + line; });
    if (s.length > TEXT_MAX) { const cut = s.slice(0, TEXT_MAX); const p = cut.lastIndexOf("\n\n"); s = (p > TEXT_MAX * 0.6 ? cut.slice(0, p) : cut) + "\n\n[text cut at 20,000 characters]"; }
    return s;
  }
  function bodyWords(text) { return wordCount(String(text || "").replace(/^#{1,6}\s+/gm, "").replace(/^- /gm, "").replace(/\[text cut at 20,000 characters\]/, "")); }

  function topTypes(v, acc) {
    if (!v || typeof v !== "object") return acc;
    if (Array.isArray(v)) { v.forEach((x) => topTypes(x, acc)); return acc; }
    if (v["@type"]) [].concat(v["@type"]).forEach((t) => acc.push(String(t)));
    if (Array.isArray(v["@graph"])) v["@graph"].forEach((x) => topTypes(x, acc));
    return acc;
  }

  /** Parse pasted or uploaded HTML. url: the page URL (used for internal-link host and relative links). */
  function fromHtml(html, url) {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    const metas = Array.from(doc.querySelectorAll("meta"));
    const metaBy = (attr, name) => { const m = metas.find((x) => String(x.getAttribute(attr) || "").toLowerCase() === name); return m ? clean(m.getAttribute("content")) : ""; };
    const canonEl = Array.from(doc.querySelectorAll("link[rel]")).find((l) => String(l.getAttribute("rel")).toLowerCase().split(/\s+/).includes("canonical"));
    const canonical = canonEl ? clean(canonEl.getAttribute("href")) : "";
    const ogUrl = metaBy("property", "og:url");
    const robots = [metaBy("name", "robots"), metaBy("name", "googlebot")].join(",").toLowerCase();
    const base = Url.abs(url) || Url.abs(canonical) || Url.abs(ogUrl) || "";
    const titleEl = doc.querySelector("title");
    const h1s = Array.from(doc.querySelectorAll("h1"));

    // main content root: <main>/<article>, else body minus chrome
    let rootSrc = doc.querySelector("main, [role=main]");
    let fromBody = false;
    if (!rootSrc) { const arts = doc.querySelectorAll("article"); if (arts.length === 1) rootSrc = arts[0]; }
    if (!rootSrc) { rootSrc = doc.body || doc.documentElement; fromBody = true; }
    const root = rootSrc.cloneNode(true);
    root.querySelectorAll(DROP_ALWAYS + ",nav" + (fromBody ? "," + DROP_BODY : "")).forEach((e) => e.remove());
    const headings = Array.from(root.querySelectorAll("h2, h3")).map((e) => ({ level: e.tagName.toUpperCase() === "H2" ? 2 : 3, text: clean(e.textContent) })).filter((x) => x.text).slice(0, 200);
    const text = nodeText(root);

    const schemaTypes = []; let schemaInvalid = 0;
    for (const sc of Array.from(doc.querySelectorAll("script"))) {
      if (!/ld\+json/i.test(String(sc.getAttribute("type") || ""))) continue;
      try { topTypes(JSON.parse(sc.textContent || ""), schemaTypes); } catch (e) { schemaInvalid++; }
    }
    const host = Url.host(base);
    const seen = new Set(); const internalLinks = [];
    for (const a of Array.from(doc.querySelectorAll("a[href]"))) {
      const raw = String(a.getAttribute("href") || "").trim();
      if (!raw || raw.startsWith("#")) continue;
      let href = "";
      const p = Url.parse(raw, base || undefined);
      if (p) { if (!/^https?:$/.test(p.protocol)) continue; if (host && Url.host(p.href) !== host) continue; p.hash = ""; href = p.href; }
      else if (raw.startsWith("/") && !raw.startsWith("//")) href = raw; else continue;
      const img = a.querySelector("img");
      const anchor = clean(a.textContent) || (img ? clean(img.getAttribute("alt")) : "") || clean(a.getAttribute("aria-label"));
      const k = href + "|" + anchor;
      if (seen.has(k)) continue; seen.add(k);
      internalLinks.push({ anchor: anchor.slice(0, 160), href: href.slice(0, 500) });
      if (internalLinks.length >= 300) break;
    }
    const images = Array.from(root.querySelectorAll("img")).slice(0, 200).map((im) => ({ alt: im.hasAttribute("alt") ? clean(im.getAttribute("alt")).slice(0, 300) : null }));
    return {
      url: base || String(url || ""), title: clean(titleEl && titleEl.textContent).slice(0, 300), metaDescription: metaBy("name", "description").slice(0, 500),
      h1: clean(h1s[0] && h1s[0].textContent).slice(0, 300), h1Count: h1s.length, headings, text, wordCount: bodyWords(text),
      schemaTypes: Array.from(new Set(schemaTypes)), schemaInvalid, internalLinks, images,
      canonical, ogUrl, noindex: /noindex/.test(robots),
    };
  }

  /** Visible copy pasted by hand: headings are lines starting with #. */
  function fromText(text, f = {}) {
    let t = String(text || "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (t.length > TEXT_MAX) t = t.slice(0, TEXT_MAX) + "\n\n[text cut at 20,000 characters]";
    const lines = t.split("\n");
    const headings = [];
    let h1 = clean(f.h1);
    for (const l of lines) {
      const m = /^(#{1,6})\s+(.*)$/.exec(l.trim()); if (!m) continue;
      if (m[1].length === 1) { if (!h1) h1 = clean(m[2]); continue; }
      headings.push({ level: m[1].length === 2 ? 2 : 3, text: clean(m[2]) });
    }
    return { url: String(f.url || ""), title: clean(f.title), metaDescription: clean(f.metaDescription), h1, h1Count: h1 ? 1 : 0, headings, text: t, wordCount: bodyWords(t), schemaTypes: [], internalLinks: [], images: [], canonical: "", ogUrl: "", noindex: false };
  }

  /** The snapshot rendered as an asset-shaped object, for the reviewer and the diff. */
  function asAsset(snap) {
    const s = snap || {};
    let md = String(s.text || "");
    if (s.h1 && !/^#\s/m.test(md)) md = "# " + s.h1 + "\n\n" + md;
    return {
      titleTag: s.title || "", metaDescription: s.metaDescription || "", slug: Url.path(s.url) || "", h1: s.h1 || "",
      primaryKeyword: "", secondaryKeywords: [], internalLinks: (s.internalLinks || []).slice(0, 40).map((l) => ({ anchor: l.anchor, targetUrlOrPageIdea: l.href })),
      images: (s.images || []).slice(0, 20).map((im, i) => ({ placement: "image " + (i + 1), description: "", altText: im.alt == null ? "(no alt attribute)" : im.alt })),
      schema: [], schemaNotes: (s.schemaTypes || []).length ? "JSON-LD types on the live page: " + s.schemaTypes.join(", ") : "The live page has no JSON-LD.",
      markdown: md,
    };
  }
  return { fromHtml, fromText, asAsset, nodeText, bodyWords };
})();

/* ---- instant on-page audit of a snapshot (pure JS, no AI call) ---- */
const PageAudit = (() => {
  const RETIRED = /^(FAQPage|HowTo)$/;
  const REVIEW = /^(Review|AggregateRating)$/;
  function topicWords(c) {
    const src = [...asArray(c.services), ...asArray(c.serviceAreas), c.industry || ""].join(" ");
    return new Set(Lint.contentWords(src).filter((w) => w.length > 2).map(Lint.stem));
  }
  function h2sig(s) { const hs = (s.headings || []).filter((x) => x.level === 2).map((x) => Lint.norm(x.text)).filter(Boolean); return hs.length >= 2 ? hs.join("|") : ""; }

  /** snap: a pages doc. ctx: {client, banned, snapshots (all of the client's), } -> [{rule, severity, message, fix, quote}] */
  function run(snap, ctx = {}) {
    const s = snap || {}, c = ctx.client || {};
    const out = [];
    const add = (rule, severity, message, fix, quote) => out.push({ rule, severity, message, fix, quote: quote || "" });
    const title = String(s.title || "").trim(), meta = String(s.metaDescription || "").trim();
    const isHome = /^\/?$/.test(Url.path(s.url));
    const fromHtml = s.source !== "paste-text";
    if (!title) add("title-missing", "high", "No title tag", "Write a title: \"Keyword | benefit | Brand\", at most 60 characters.");
    else if (title.length > 60) add("title-length", "medium", "Title tag is " + title.length + " characters (max 60)", "Shorten it so the keyword and brand show in results.", title);
    else if (title.length < 25) add("title-short", "low", "Title tag is only " + title.length + " characters", "Add the service, the place or a benefit.", title);
    if (!meta) add("meta-missing", "high", "No meta description", "Write 120-155 characters that start with the keyword and end with a CTA.");
    else if (meta.length > 158) add("meta-length", "medium", "Meta description is " + meta.length + " characters (max 155-158)", "Cut it to 155 characters.", meta);
    else if (meta.length < 110) add("meta-short", "low", "Meta description is " + meta.length + " characters (aim for 120-155)", "Say what the page offers, where, and end with a CTA.", meta);
    if (!s.h1) { if (!isHome) add("h1-missing", "high", "No H1", "Add one H1 that contains the page's main keyword."); }
    else if (s.h1Count > 1) add("h1-count", "medium", s.h1Count + " H1 headings", "Keep exactly one H1; turn the others into H2s.");
    const hs = s.headings || [];
    const f2 = hs.findIndex((x) => x.level === 2), f3 = hs.findIndex((x) => x.level === 3);
    if (f3 >= 0 && (f2 < 0 || f3 < f2)) add("heading-order", "medium", "An H3 appears before any H2", "Use H2 for main sections and H3 only inside them.", hs[f3].text);
    if (!hs.some((x) => x.level === 2) && (s.wordCount || 0) > 150) add("no-h2", "medium", "No H2 sections", "Break the page into H2 sections phrased as the questions customers ask.");
    if ((s.wordCount || 0) < 250) add("thin", "high", "Thin content: " + (s.wordCount || 0) + " words", "Add specific, useful copy (process, area served, proof, FAQs) until the page answers the search on its own.");
    if (s.noindex) add("noindex", "high", "Robots meta says noindex", "Remove noindex if this page should rank; otherwise confirm it is meant to be excluded.");
    const types = s.schemaTypes || [];
    if (fromHtml) {
      if (!types.length) add("schema-none", "medium", "No JSON-LD structured data", "Add LocalBusiness (most specific subtype), Service and BreadcrumbList JSON-LD built from real facts.");
      else if (!types.some((t) => t === "Organization" || Lint.LOCALBIZ.test(t))) add("schema-org", "medium", "No LocalBusiness or Organization type in the JSON-LD", "Add a LocalBusiness subtype (or Organization) with the business's real name, address and phone.", types.join(", "));
      const retired = types.filter((t) => RETIRED.test(t));
      if (retired.length) add("schema-retired", "medium", "Retired rich-result markup: " + Array.from(new Set(retired)).join(", "), "Remove FAQPage/HowTo markup (retired in 2026); keep the visible FAQ.");
      const rev = types.filter((t) => REVIEW.test(t));
      if (rev.length) add("schema-review", "high", "Self-serving review markup: " + Array.from(new Set(rev)).join(", "), "Remove Review/AggregateRating markup about the business itself; Google does not allow it.");
      if (s.schemaInvalid) add("schema-invalid", "high", s.schemaInvalid + " JSON-LD block" + (s.schemaInvalid > 1 ? "s do" : " does") + " not parse", "Fix the JSON syntax (validate with the Rich Results Test).");
      const imgs = s.images || [];
      const noAlt = imgs.filter((im) => im.alt == null || !String(im.alt).trim()).length;
      if (noAlt) add("img-alt", "medium", noAlt + " of " + imgs.length + " images without alt text", "Give every content image a short descriptive alt text; the first one can carry the keyword.");
      const links = s.internalLinks || [];
      if (links.length < 2) add("internal-links", "medium", "Only " + links.length + " internal link" + (links.length === 1 ? "" : "s"), "Link to the services hub, related service pages and the contact page.");
    }
    // slogan-style headings: none of the client's service, area or industry words
    const tw = topicWords(c);
    if (tw.size) {
      const slogan = [s.h1 ? { level: 1, text: s.h1 } : null, ...hs.filter((x) => x.level === 2)].filter(Boolean)
        .filter((x) => !Lint.norm(x.text).split(" ").map(Lint.stem).some((w) => tw.has(w)));
      if (slogan.length) add("slogan-headings", slogan.some((x) => x.level === 1) ? "medium" : "low", slogan.length + " slogan-style heading" + (slogan.length > 1 ? "s" : "") + " (no service, area or industry words)", "Rewrite headings so they say what the section is about: the service, the place, the question.", slogan.slice(0, 4).map((x) => x.text).join(" / "));
    }
    // templated headings and near-duplicate bodies across the client's snapshots
    const others = (ctx.snapshots || []).filter((o) => o.id !== s.id);
    const sig = h2sig(s);
    if (sig) { const same = others.filter((o) => h2sig(o) === sig); if (same.length >= 2) add("templated-headings", "high", "Templated headings: the same H2 list appears on " + (same.length + 1) + " pages", "Give each page headings built around its own service, place and questions.", same.slice(0, 3).map((o) => o.url).join(", ")); }
    if ((s.wordCount || 0) >= 80) {
      const sim = Lint.distinctness(s.text || "", "", others.filter((o) => (o.wordCount || 0) >= 80).map((o) => ({ id: o.id, keyword: o.url, markdown: o.text || "" })), c.name || "");
      if (sim.score >= 0.5) add("near-duplicate", "high", "Near-duplicate of " + sim.keyword + " (similarity " + sim.score.toFixed(2) + ")", "Rewrite around what is specific to this page, or merge the two pages and 301 one to the other.");
      else if (sim.score >= 0.35) add("near-duplicate", "medium", "Reads like a variant of " + sim.keyword + " (similarity " + sim.score.toFixed(2) + ")", "Replace shared boilerplate with page-specific detail.");
    }
    // banned phrases, em dashes, contrast constructions (grouped per rule)
    const tc = Lint.textChecks(String(s.text || "") + "\n" + title + "\n" + meta, ctx.banned || DEFAULT_BANNED, "");
    const groups = {};
    tc.forEach((i) => { (groups[i.rule] = groups[i.rule] || []).push(i); });
    const label = { dash: ["Em/en dashes used as punctuation", "Rewrite as two sentences, a comma or a colon."], banned: ["Banned AI-sounding phrases", "Replace with plain, specific wording."], contrast: ["Contrast constructions (\"not X, it's Y\")", "State the positive claim directly."] };
    for (const [rule, arr] of Object.entries(groups)) add("copy-" + rule, "medium", label[rule][0] + ": " + arr.length, label[rule][1], arr.slice(0, 2).map((i) => i.quote).join("  "));
    const order = { high: 0, medium: 1, low: 2 };
    return out.sort((a, b) => order[a.severity] - order[b.severity]);
  }
  return { run, topicWords };
})();

/* ---- tolerant CSV/TSV parser + column mapping for keyword tools and Search Console ---- */
const CSV = (() => {
  function decode(buf) {
    const b = new Uint8Array(buf);
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
    let odd = 0, even = 0; const n = Math.min(b.length, 400);
    for (let i = 0; i < n; i++) if (b[i] === 0) { if (i % 2) odd++; else even++; }
    if (n > 8 && odd > n / 4) return new TextDecoder("utf-16le").decode(b);
    if (n > 8 && even > n / 4) return new TextDecoder("utf-16be").decode(b);
    return new TextDecoder("utf-8").decode(b).replace(/^﻿/, "");
  }
  const isZip = (buf) => { const b = new Uint8Array(buf); return b.length > 3 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04; };
  function sniff(text) {
    const lines = text.split(/\r\n|\n|\r/).filter((l) => l.trim()).slice(0, 30);
    const count = (l, ch) => { let n = 0, q = false; for (const c of l) { if (c === '"') q = !q; else if (c === ch && !q) n++; } return n; };
    const score = (ch) => { const cs = lines.map((l) => count(l, ch)); return { max: Math.max(0, ...cs), rows: cs.filter((x) => x > 0).length }; };
    const t = score("\t"), c = score(","), s = score(";");
    if (t.max >= 1 && t.rows >= Math.max(1, lines.length / 3)) return "\t";
    if (s.max > c.max && s.rows >= c.rows) return ";";
    return ",";
  }
  /** Parse delimited text into rows of strings. Handles quotes, doubled quotes, newlines inside quotes, BOM. */
  function parse(text, delim) {
    text = String(text || "").replace(/^﻿/, "");
    const d = delim || sniff(text);
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += ch;
      } else if (ch === '"' && cell.trim() === "") { q = true; cell = ""; }
      else if (ch === d) { row.push(cell); cell = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += ch;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some((x) => x !== ""));
  }
  const FIELDS = [
    ["keyword", "Keyword / query", /^(keywords?|query|queries|top queries|search terms?|search query|term)$/i],
    ["url", "URL / page", /^(url|urls|page|pages|top pages|landing page|current url|ranking url|address|target url)$/i],
    ["volume", "Search volume", /(avg\.? ?monthly searches|search volume|^volume$|monthly volume|^sv$|^global volume$|^vol\.?$)/i],
    ["difficulty", "Difficulty (KD)", /(^kd$|^kd ?%$|keyword difficulty|^difficulty$|seo difficulty|^sd$|competition \(indexed value\))/i],
    ["cpc", "CPC", /(^cpc|top of page bid \(high|top of page bid|cost per click)/i],
    ["clicks", "Clicks", /^(clicks|url clicks|traffic)$/i],
    ["impressions", "Impressions", /^(impressions|impr\.?)$/i],
    ["ctr", "CTR", /^(ctr|url ctr)$/i],
    ["position", "Position", /^(position|avg\.? position|average position|current position|pos\.?|rank)$/i],
  ];
  function autoMap(header) {
    const map = {};
    for (const [key, , re] of FIELDS) {
      let idx = header.findIndex((h) => re.test(String(h).trim()));
      if (key === "cpc") { const hi = header.findIndex((h) => /high range/i.test(h)); if (hi >= 0) idx = hi; }
      if (key === "url" && idx >= 0 && map.keyword === idx) idx = -1;
      if (idx >= 0) map[key] = idx;
    }
    return map;
  }
  /** Index of the header row: Keyword Planner exports start with title rows. */
  function findHeader(rows) {
    let best = 0, bestScore = -1;
    for (let i = 0; i < Math.min(rows.length, 20); i++) {
      const m = autoMap(rows[i]);
      const score = Object.keys(m).length + (m.keyword != null || m.url != null ? 2 : 0);
      if (score > bestScore && (m.keyword != null || m.url != null || Object.keys(m).length >= 2)) { best = i; bestScore = score; }
      if (score >= 4) break;
    }
    return best;
  }
  function num(v) {
    let s = String(v == null ? "" : v).trim();
    if (!s || /^(-|–|n\/?a|null|none)$/i.test(s)) return null;
    s = s.replace(/[$€£\s]/g, "").replace(/^<|^>|^~/, "");
    const range = /^([\d.,]+[kKmM]?)\s*[-–]\s*[\d.,]+[kKmM]?$/.exec(s); if (range) s = range[1];
    let mult = 1;
    if (/[kK]$/.test(s)) { mult = 1000; s = s.slice(0, -1); } else if (/[mM]$/.test(s)) { mult = 1e6; s = s.slice(0, -1); }
    s = s.replace(/%$/, "");
    if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
    else if (/^\d+,\d+$/.test(s)) s = s.replace(",", ".");
    const n = parseFloat(s);
    return isFinite(n) ? Math.round(n * mult * 100) / 100 : null;
  }
  /** rows + header index + map -> [{keyword, url, volume, ...}] */
  function records(rows, headerIdx, map) {
    const out = [];
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      const get = (k) => map[k] != null && map[k] >= 0 ? r[map[k]] : undefined;
      const rec = { keyword: String(get("keyword") || "").trim(), url: String(get("url") || "").trim() };
      for (const k of ["volume", "difficulty", "cpc", "clicks", "impressions", "ctr", "position"]) { const v = get(k); rec[k] = v === undefined ? null : num(v); }
      if (!rec.keyword && !rec.url) continue;
      if (/^(total|totals|grand total)$/i.test(rec.keyword)) continue;
      out.push(rec);
    }
    return out;
  }
  /** Guess the tool from the header row (only a default; the user picks). */
  function guessSource(header) {
    const h = header.join("|").toLowerCase();
    if (/avg\. monthly searches|top of page bid|competition \(indexed/.test(h)) return "Google Ads Keyword Planner";
    if (/top queries|top pages/.test(h)) return "Search Console";
    if (/\bkd\b|parent topic|traffic potential/.test(h)) return "Ahrefs";
    if (/keyword difficulty|intent|serp features/.test(h)) return "Semrush";
    if (/seo difficulty|paid difficulty/.test(h)) return "Ubersuggest";
    return "other";
  }
  return { decode, isZip, sniff, parse, autoMap, findHeader, num, records, FIELDS, guessSource };
})();

/* ---- keyword metrics merge + opportunity hints ---- */
const KwData = (() => {
  const METRIC_KEYS = ["volume", "difficulty", "cpc", "clicks", "impressions", "position"];
  /** Merge imported records onto keywords by normalised text. Pure. */
  function merge(keywords, recs, { source = "other", addNew = true, maxNew = 300, assetType = "landing" } = {}) {
    const kws = clone(asArray(keywords));
    const byNorm = new Map(kws.map((k) => [Lint.norm(k.keyword), k]));
    const importedAt = nowIso();
    let updated = 0, added = 0, skipped = 0, overlaps = 0;
    const fresh = [];
    // aggregate duplicate keywords in the file (e.g. Search Console query+page rows)
    const agg = new Map();
    for (const r of recs) {
      const n = Lint.norm(r.keyword); if (!n) { skipped++; continue; }
      const cur = agg.get(n);
      if (!cur) { agg.set(n, Object.assign({}, r)); continue; }
      for (const k of ["clicks", "impressions"]) if (r[k] != null) cur[k] = (cur[k] || 0) + r[k];
      if (r.position != null && (cur.position == null || (r.impressions || 0) > (cur.__bestImpr || 0))) { cur.position = r.position; cur.url = r.url || cur.url; cur.__bestImpr = r.impressions || 0; }
      for (const k of ["volume", "difficulty", "cpc"]) if (cur[k] == null && r[k] != null) cur[k] = r[k];
    }
    for (const [n, r] of agg) {
      const m = {};
      for (const k of METRIC_KEYS) if (r[k] != null) m[k] = r[k];
      if (r.url) m.rankingUrl = r.url;
      let k = byNorm.get(n);
      if (k) {
        k.metrics = Object.assign({}, k.metrics || {}, m, { source, importedAt });
        updated++;
      } else {
        if (!addNew) { skipped++; continue; }
        k = { id: uid("kw_"), keyword: String(r.keyword).trim().replace(/\s+/g, " "), pattern: "", funnel: "", intent: "", assetType, priority: null, rationale: "", cannibalizes: "", sameIntentAs: "", status: "new", source: "import", addedAt: importedAt, metrics: Object.assign({}, m, { source, importedAt }) };
        fresh.push(k);
        byNorm.set(n, k);
      }
      if (applyRankingOverlap(k)) overlaps++;
    }
    fresh.sort((a, b) => ((b.metrics.impressions || 0) - (a.metrics.impressions || 0)) || ((b.metrics.volume || 0) - (a.metrics.volume || 0)));
    const keep = fresh.slice(0, maxNew);
    skipped += fresh.length - keep.length;
    added = keep.length;
    return { keywords: kws.concat(keep), updated, added, skipped, overlaps };
  }
  /** Impressions > 0; tools without impressions (Ahrefs, Semrush) only list keywords that rank, so a position counts. */
  const seen = (m) => (m.impressions || 0) > 0 || (m.impressions == null && typeof m.position === "number");
  /** Already ranking 5-20 with impressions -> overlap = that URL (only if not set by hand). */
  function applyRankingOverlap(k) {
    const m = k.metrics || {};
    if (m.rankingUrl && m.position >= 5 && m.position <= 20 && seen(m) && !k.cannibalizes) { k.cannibalizes = m.rankingUrl; k.overlapSetBy = "import"; return true; }
    return false;
  }
  const RULES = "Opportunity rules: ranking 5-20 with impressions (or with a position from a tool that has no impressions column) = improve the page that ranks (it gets the overlap set to that URL); ranking 1-4 = protect what already works; no data = unknown, check manually; difficulty at or above 30 for a new site (60 for an established one) = later; otherwise go. Low or missing volume is not a reason to skip a bottom-of-funnel keyword.";
  function opportunity(k, { maturity = "new" } = {}) {
    const m = k.metrics || {};
    const has = (x) => typeof x === "number" && isFinite(x);
    if (has(m.position) && m.position >= 5 && m.position <= 20 && seen(m))
      return { code: "improve", label: "Improve the ranking page", why: "Already at position " + m.position + (m.impressions != null ? " with " + m.impressions + " impressions" : "") + (m.rankingUrl ? " on " + m.rankingUrl : "") + ". Improving the page that ranks usually beats publishing a new one." };
    if (has(m.position) && m.position >= 1 && m.position < 5) return { code: "protect", label: "Ranking top 4: protect it", why: "Position " + m.position + ". Keep that page accurate and fresh; do not create a competing page." };
    if (!METRIC_KEYS.some((x) => has(m[x]))) return { code: "unknown", label: "Unknown, check manually", why: "No imported data for this keyword. Check it in Keyword Planner, Search Console or Ahrefs, and look at the results page by hand." };
    const limit = maturity === "established" ? 60 : 30;
    if (has(m.difficulty) && m.difficulty >= limit) return { code: "later", label: "Later", why: "Difficulty " + m.difficulty + " is high for a" + (maturity === "established" ? "n established" : " new") + " site (threshold " + limit + "). Build easier pages and links first." };
    if (k.funnel === "bottom" && (!has(m.volume) || m.volume < 20)) return { code: "go", label: "Go (bottom of funnel)", why: "Low or missing volume is not a reason to skip a bottom-of-funnel keyword: searchers who type it are ready to hire." };
    return { code: "go", label: "Go", why: "No blocker in the imported data." };
  }
  return { merge, opportunity, applyRankingOverlap, RULES, METRIC_KEYS };
})();

/* ---- Search Console snapshots and the Results joins ---- */
const Results = (() => {
  const HIGH_IMPRESSIONS = 200;
  const DAY = 86400000;
  /** Turn parsed records into a metrics snapshot doc (client's site only, top 2,000 by impressions, < ~190 KB). */
  function snapshotDoc(clientId, kind, date, rangeLabel, recs, website) {
    const host = Url.host(website);
    let rows = recs.map((r) => {
      const key = kind === "pages" ? (r.url || r.keyword) : (r.keyword || "");
      const row = { key: String(key).slice(0, 400), clicks: r.clicks || 0, impressions: r.impressions || 0, ctr: r.ctr != null ? r.ctr : (r.impressions ? Math.round((r.clicks || 0) / r.impressions * 10000) / 100 : 0), position: r.position != null ? r.position : null };
      if (kind === "queries" && r.url) row.page = String(r.url).slice(0, 400);
      return row;
    }).filter((r) => r.key);
    const total = rows.length;
    let otherSite = 0;
    if (kind === "pages" && host) { const before = rows.length; rows = rows.filter((r) => { const h = Url.host(r.key); return !h || h === host; }); otherSite = before - rows.length; }
    if (kind === "queries" && host) rows = rows.filter((r) => !r.page || !Url.host(r.page) || Url.host(r.page) === host);
    rows.sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks);
    const siteRows = rows.length;
    rows = rows.slice(0, 2000);
    const doc = { id: clientId + "--" + date + "--" + kind, clientId, kind, date, rangeLabel: rangeLabel || "", source: "search-console", importedAt: nowIso(), rowCount: total, rows };
    while (JSON.stringify(doc).length > 190000 && doc.rows.length > 100) doc.rows = doc.rows.slice(0, Math.floor(doc.rows.length * 0.9));
    if (doc.rows.length < siteRows) doc.truncatedTo = doc.rows.length;
    return { doc, otherSite };
  }
  function rowIndex(snap, website) { const m = new Map(); for (const r of snap.rows || []) m.set(Url.key(r.key, website || undefined), r); return m; }

  /** Published assets and captured pages joined to the page snapshots by URL. */
  function pages(client, assets, snapshots, metricSnaps, now = Date.now()) {
    const site = client.website || "";
    const snaps = metricSnaps.filter((m) => m.kind === "pages").sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const idx = snaps.map((s) => rowIndex(s, site));
    const items = new Map();
    for (const a of assets) {
      if (!a.published && !a.publishedUrl) continue;
      const url = Url.ofAsset(a, client); if (!url) continue;
      const k = Url.key(url, site || undefined);
      items.set(k, { key: k, url, label: a.keyword, asset: a, page: null, publishedAt: a.publishedAt || "" });
    }
    for (const p of snapshots) {
      const k = Url.key(p.url, site || undefined);
      const it = items.get(k);
      if (it) it.page = p; else items.set(k, { key: k, url: p.url, label: p.title || p.h1 || p.url, asset: null, page: p, publishedAt: "" });
    }
    const out = [];
    for (const it of items.values()) {
      const series = idx.map((m, i) => { const r = m.get(it.key); return r ? Object.assign({ date: snaps[i].date }, r) : { date: snaps[i].date, clicks: 0, impressions: 0, ctr: 0, position: null, missing: true }; });
      const latest = series[series.length - 1] || null, prev = series.length > 1 ? series[series.length - 2] : null;
      const days = it.publishedAt ? Math.floor((now - new Date(it.publishedAt).getTime()) / DAY) : null;
      const row = Object.assign(it, { series, latest, prev, days,
        dClicks: latest && prev ? latest.clicks - prev.clicks : null,
        dPosition: latest && prev && latest.position != null && prev.position != null ? Math.round((latest.position - prev.position) * 10) / 10 : null });
      row.actions = actions(row, snaps);
      out.push(row);
    }
    return out.sort((a, b) => ((b.latest && b.latest.impressions) || 0) - ((a.latest && a.latest.impressions) || 0) || String(a.url).localeCompare(String(b.url)));
  }
  function actions(row, snaps) {
    const out = [];
    const L = row.latest;
    if (row.asset && row.days != null && row.days >= 90 && snaps.length && snaps[snaps.length - 1].date >= String(row.publishedAt).slice(0, 10) && (!L || !L.impressions))
      out.push({ code: "merge", label: "Merge or remove", why: "Published " + row.days + " days ago and has no impressions in the latest snapshot. Merge it into a stronger page (301) or remove it." });
    if (L && L.position != null && L.position >= 5 && L.position <= 20 && L.impressions > 0)
      out.push({ code: "improve", label: "Improve this page", why: "Average position " + L.position + " with " + L.impressions + " impressions: close to page one." });
    if (L && L.impressions >= HIGH_IMPRESSIONS && L.ctr < 1.5 && L.position != null && L.position <= 5)
      out.push({ code: "title", label: "Rewrite title and meta", why: L.impressions + " impressions at position " + L.position + " but CTR " + L.ctr + "%: the snippet is not earning the click." });
    return out;
  }
  /** Tracked keywords joined to the query snapshots. */
  function queries(client, metricSnaps) {
    const snaps = metricSnaps.filter((m) => m.kind === "queries").sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const agg = (s) => {
      const m = new Map();
      for (const r of s.rows || []) {
        const n = Lint.norm(r.key); if (!n) continue;
        const cur = m.get(n) || { clicks: 0, impressions: 0, posW: 0, posN: 0 };
        cur.clicks += r.clicks || 0; cur.impressions += r.impressions || 0;
        if (r.position != null) { const w = r.impressions || 1; cur.posW += r.position * w; cur.posN += w; }
        m.set(n, cur);
      }
      for (const v of m.values()) { v.position = v.posN ? Math.round(v.posW / v.posN * 10) / 10 : null; v.ctr = v.impressions ? Math.round(v.clicks / v.impressions * 10000) / 100 : 0; }
      return m;
    };
    const idx = snaps.map(agg);
    return asArray(client.keywords).map((k) => {
      const n = Lint.norm(k.keyword);
      const series = idx.map((m, i) => Object.assign({ date: snaps[i].date }, m.get(n) || { clicks: 0, impressions: 0, ctr: 0, position: null, missing: true }));
      const latest = series[series.length - 1] || null, prev = series.length > 1 ? series[series.length - 2] : null;
      return { keyword: k, series, latest, prev, dPosition: latest && prev && latest.position != null && prev.position != null ? Math.round((latest.position - prev.position) * 10) / 10 : null };
    });
  }
  /** Two or more of the client's URLs with impressions for the same query (needs rows that carry a page). */
  function cannibalisation(metricSnaps, website) {
    const snaps = metricSnaps.filter((m) => m.kind === "queries").sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const s = snaps[snaps.length - 1]; if (!s) return [];
    const by = new Map();
    for (const r of s.rows || []) {
      if (!r.page || !(r.impressions > 0)) continue;
      const n = Lint.norm(r.key);
      const m = by.get(n) || { query: r.key, pages: new Map() };
      const k = Url.key(r.page, website || undefined);
      const cur = m.pages.get(k) || { url: r.page, impressions: 0, position: r.position };
      cur.impressions += r.impressions; m.pages.set(k, cur); by.set(n, m);
    }
    return Array.from(by.values()).filter((m) => m.pages.size >= 2).map((m) => ({ query: m.query, pages: Array.from(m.pages.values()).sort((a, b) => b.impressions - a.impressions) }));
  }
  function hasPageColumn(metricSnaps) { return metricSnaps.some((m) => m.kind === "queries" && (m.rows || []).some((r) => r.page)); }
  return { snapshotDoc, pages, queries, cannibalisation, hasPageColumn, actions, HIGH_IMPRESSIONS };
})();

/* ---- word diff (LCS, linear-space Hirschberg) ---- */
const Diff = (() => {
  function lcsLast(a, b) {
    let prev = new Int32Array(b.length + 1), cur = new Int32Array(b.length + 1);
    for (let i = 0; i < a.length; i++) {
      const ai = a[i]; cur[0] = 0;
      for (let j = 1; j <= b.length; j++) cur[j] = ai === b[j - 1] ? prev[j - 1] + 1 : (prev[j] > cur[j - 1] ? prev[j] : cur[j - 1]);
      const t = prev; prev = cur; cur = t;
    }
    return prev;
  }
  function hirsch(a, b, out) {
    if (!a.length) { for (const x of b) out.push(["ins", x]); return; }
    if (!b.length) { for (const x of a) out.push(["del", x]); return; }
    if (a.length === 1) {
      const j = b.indexOf(a[0]);
      if (j < 0) { out.push(["del", a[0]]); for (const x of b) out.push(["ins", x]); }
      else { for (let k = 0; k < j; k++) out.push(["ins", b[k]]); out.push(["eq", a[0]]); for (let k = j + 1; k < b.length; k++) out.push(["ins", b[k]]); }
      return;
    }
    const mid = a.length >> 1;
    const l1 = lcsLast(a.slice(0, mid), b);
    const l2 = lcsLast(a.slice(mid).reverse(), b.slice().reverse());
    let best = -1, k = 0;
    for (let j = 0; j <= b.length; j++) { const v = l1[j] + l2[b.length - j]; if (v > best) { best = v; k = j; } }
    hirsch(a.slice(0, mid), b.slice(0, k), out);
    hirsch(a.slice(mid), b.slice(k), out);
  }
  function diffTokens(A, B) {
    const dict = new Map(); const id = (t) => { let v = dict.get(t); if (v == null) { v = dict.size; dict.set(t, v); } return v; };
    const a = A.map(id), b = B.map(id);
    let p = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let s = 0; while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    const ops = [];
    for (let i = 0; i < p; i++) ops.push(["eq", a[i]]);
    hirsch(a.slice(p, a.length - s), b.slice(p, b.length - s), ops);
    for (let i = a.length - s; i < a.length; i++) ops.push(["eq", a[i]]);
    const rev = []; for (const [t, v] of dict) rev[v] = t;
    return ops.map(([t, v]) => [t, rev[v]]);
  }
  function runs(ops, sep) {
    const out = [];
    for (const [t, w] of ops) { const last = out[out.length - 1]; if (last && last.t === t) last.text += sep + w; else out.push({ t, text: w }); }
    return out;
  }
  /** Word-level diff up to `cap` words per side, paragraph-level beyond. */
  function text(before, after, cap = 6000) {
    const tok = (t) => String(t || "").replace(/\n\s*\n/g, " \u00b6 ").split(/\s+/).filter(Boolean);
    const wa = tok(before), wb = tok(after);
    const na = wa.filter((w) => w !== "\u00b6").length, nb = wb.filter((w) => w !== "\u00b6").length;
    if (na <= cap && nb <= cap) return { mode: "word", runs: runs(diffTokens(wa, wb), " ").map((r) => Object.assign(r, { text: r.text.replace(/ ?\u00b6 ?/g, "\n\n") })), words: [na, nb] };
    const pa = String(before || "").split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean), pb = String(after || "").split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
    return { mode: "paragraph", runs: runs(diffTokens(pa, pb), "\n\n"), words: [na, nb] };
  }
  return { text, tokens: diffTokens };
})();

/* ---- changes for improve jobs: page-computed fallback for title / meta / H1 / heading outline ---- */
const Changes = (() => {
  const AREAS = ["title", "meta", "h1", "headings", "body", "schema", "links"];
  const outline = (md) => MD.blocks(md || "").filter((b) => b.type === "h" && b.level >= 2 && b.level <= 3).map((b) => (b.level === 3 ? "  " : "") + b.text).join("\n");
  function h1Of(a) { const b = MD.blocks(a.markdown || "").find((x) => x.type === "h" && x.level === 1); return (b && b.text) || a.h1 || ""; }
  function computed(orig, fin) {
    const out = [];
    const pairs = [["title", orig.titleTag, fin.titleTag], ["meta", orig.metaDescription, fin.metaDescription], ["h1", h1Of(orig), h1Of(fin)], ["headings", outline(orig.markdown), outline(fin.markdown)]];
    for (const [area, b, a] of pairs) if (String(b || "").trim() !== String(a || "").trim()) out.push({ area, before: String(b || ""), after: String(a || ""), why: "", computed: true });
    return out;
  }
  function parseField(raw) {
    return String(raw || "").split("\n").map((l) => l.replace(/^\s*[-*]\s+/, "").trim()).filter(Boolean).map((l) => {
      const p = l.split(/\s+\|\s+/);
      let area = String(p[0] || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (area === "titletag") area = "title"; if (area === "metadescription") area = "meta"; if (area === "heading" || area === "outline") area = "headings"; if (area === "link" || area === "internallinks") area = "links";
      if (!AREAS.includes(area)) area = "body";
      return { area, before: (p[1] || "").slice(0, 600), after: (p[2] || "").slice(0, 600), why: p.slice(3).join(" | ").slice(0, 600) };
    }).slice(0, 40);
  }
  /** Model's list first; add a computed entry for any of title/meta/h1/headings the model did not mention. */
  function merge(modelChanges, orig, fin) {
    const out = (modelChanges || []).slice();
    for (const c of computed(orig, fin)) {
      const m = out.find((x) => x.area === c.area);
      if (!m) out.push(Object.assign(c, { why: "(changed; listed by the page, no reason given)" }));
      else { if (!m.before) m.before = c.before; if (!m.after) m.after = c.after; }
    }
    return out;
  }
  return { AREAS, computed, parseField, merge, outline, h1Of };
})();

/* ---- internal link map ---- */
const LinkMap = (() => {
  const terms = (s) => new Set(Lint.contentWords(s).filter((w) => w.length > 2).map(Lint.stem));
  function build(client, assets, snapshots) {
    const site = client.website || "";
    const nodes = new Map();
    const node = (url, label, kind) => {
      const k = Url.key(url, site || undefined); if (!k) return null;
      let n = nodes.get(k);
      if (!n) { n = { key: k, url, label, kinds: new Set(), out: new Set(), inbound: new Set(), terms: new Set(), hasOutInfo: false }; nodes.set(k, n); }
      n.kinds.add(kind); if (!n.label && label) n.label = label;
      return n;
    };
    for (const p of asArray(client.existingPages)) { const u = typeof p === "string" ? p.split("|")[0].trim() : p.url; if (u) node(u, typeof p === "string" ? "" : p.title, "existing"); }
    for (const s of snapshots) {
      const n = node(s.url, s.title || s.h1, "snapshot"); if (!n) continue;
      n.hasOutInfo = true; n.snapshot = s;
      terms([s.title, s.h1, ...(s.headings || []).map((x) => x.text)].join(" ")).forEach((t) => n.terms.add(t));
      for (const l of s.internalLinks || []) { const k = Url.key(l.href, s.url || site || undefined); if (k && k !== n.key) n.out.add(k); }
    }
    for (const a of assets) {
      const url = Url.ofAsset(a, client); if (!url) continue;
      const n = node(url, a.keyword, "asset"); if (!n) continue;
      n.asset = a;
      terms([a.keyword, a.final && a.final.h1].join(" ")).forEach((t) => n.terms.add(t));
      const links = (a.final && a.final.internalLinks) || [];
      if (links.length) n.hasOutInfo = true;
      for (const l of links) { const t = String(l.targetUrlOrPageIdea || ""); if (/^https?:\/\/|^\//.test(t)) { const k = Url.key(t, site || undefined); if (k && k !== n.key) n.out.add(k); } }
    }
    for (const n of nodes.values()) for (const k of n.out) { const t = nodes.get(k); if (t) t.inbound.add(n.key); }
    const all = Array.from(nodes.values());
    const homeKey = Url.key(site || "", undefined);
    const anyOut = all.some((n) => n.hasOutInfo && n.out.size);
    const orphans = anyOut ? all.filter((n) => n.inbound.size === 0 && n.key !== homeKey) : [];
    const hubs = all.filter((n) => n.out.size >= 5).sort((a, b) => b.out.size - a.out.size).slice(0, 8);
    const sources = all.filter((n) => n.snapshot);
    const suggestions = all.filter((n) => n.asset).map((n) => {
      const scored = sources.filter((s) => s.key !== n.key && !s.out.has(n.key)).map((s) => {
        let inter = 0; for (const t of n.terms) if (s.terms.has(t)) inter++;
        return { from: s, score: inter ? inter / (n.terms.size + s.terms.size - inter) : 0 };
      }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
      let picks = scored.slice(0, 5);
      if (picks.length < 3) for (const hb of hubs.concat(sources)) { if (picks.length >= 3) break; if (hb.key !== n.key && !hb.out.has(n.key) && hb.snapshot && !picks.some((p) => p.from === hb)) picks.push({ from: hb, score: 0, hub: true }); }
      return { asset: n.asset, url: n.url, anchor: (n.asset.final && n.asset.final.h1) || n.asset.keyword, links: picks.map((p) => ({ fromUrl: p.from.url, fromTitle: p.from.label, score: Math.round(p.score * 100) / 100, hub: !!p.hub })) };
    });
    return { nodes: all, orphans, hubs, suggestions, snapshotCount: sources.length };
  }
  return { build };
})();

/* ---- technical checklist from KB.audit ---- */
const Checklist = (() => {
  function items() {
    const out = []; let section = "";
    for (const line of KB.audit.split("\n")) {
      const h = /^##\s+(.*)$/.exec(line); if (h) { section = h[1].trim(); continue; }
      const m = /^\s*-\s+\[[ xX]\]\s+(.*)$/.exec(line); if (!m) continue;
      out.push({ key: slugify(section + " " + m[1]).slice(0, 90), section, text: m[1].trim() });
    }
    out.push({ key: "structured-data-from-snapshots", section: "Structured data", text: "Key pages carry LocalBusiness or Organization JSON-LD, with no FAQPage/HowTo or self-review markup.", virtual: true });
    return out;
  }
  /** Items the tool can answer from snapshots -> {key: {status, note}} */
  function auto(snapshots, linkmap) {
    const res = {};
    const html = snapshots.filter((s) => s.source !== "paste-text");
    if (!snapshots.length) return res;
    const list = (arr) => arr.slice(0, 6).map((s) => Url.path(s.url)).join(", ") + (arr.length > 6 ? " and " + (arr.length - 6) + " more" : "");
    const find = (re) => items().find((i) => re.test(i.text));
    const set = (it, ok, note) => { if (it) res[it.key] = { status: ok ? "pass" : "fail", note, auto: true }; };
    const noidx = html.filter((s) => s.noindex);
    set(find(/^200 \+ noindex/), !noidx.length, noidx.length ? "noindex on: " + list(noidx) : "No captured page has noindex (" + html.length + " checked).");
    const titled = snapshots.filter((s) => !String(s.title || "").trim());
    const dupT = new Map(); snapshots.forEach((s) => { const t = Lint.norm(s.title); if (t) dupT.set(t, (dupT.get(t) || []).concat(s)); });
    const dups = Array.from(dupT.values()).filter((a) => a.length > 1);
    set(find(/^Title: present/), !titled.length && !dups.length, (titled.length ? "Missing title: " + list(titled) + ". " : "") + (dups.length ? "Duplicate titles: " + dups.map((d) => list(d)).join("; ") + "." : "") || "All " + snapshots.length + " captured pages have unique titles.");
    const badMeta = snapshots.filter((s) => { const n = String(s.metaDescription || "").trim().length; return n < 120 || n > 158; });
    set(find(/^Meta description: present/), !badMeta.length, badMeta.length ? "Missing or outside 120-158 characters: " + list(badMeta) : "All captured pages pass.");
    const badH1 = snapshots.filter((s) => !/^\/?$/.test(Url.path(s.url)) && (!s.h1 || s.h1Count > 1));
    set(find(/^H1: present/), !badH1.length, badH1.length ? "No H1 or several H1s: " + list(badH1) : "All captured pages have one H1.");
    const noAlt = html.filter((s) => (s.images || []).some((im) => im.alt == null || !String(im.alt).trim()));
    set(find(/^Alt text on every image/), !noAlt.length, noAlt.length ? "Images without alt on: " + list(noAlt) : "All images on captured pages have alt text.");
    if (linkmap && linkmap.snapshotCount >= 2) set(find(/^No orphan pages/), !linkmap.orphans.length, linkmap.orphans.length ? "No inbound links found to: " + linkmap.orphans.slice(0, 6).map((n) => n.url).join(", ") : "Every known page has at least one inbound link from a captured page.");
    const schemaBad = html.filter((s) => (s.schemaTypes || []).some((t) => /^(FAQPage|HowTo|Review|AggregateRating)$/.test(t)));
    const schemaOk = html.some((s) => (s.schemaTypes || []).some((t) => t === "Organization" || Lint.LOCALBIZ.test(t)));
    if (html.length) res["structured-data-from-snapshots"] = { status: schemaOk && !schemaBad.length ? "pass" : "fail", note: (!schemaOk ? "No captured page has LocalBusiness or Organization JSON-LD. " : "") + (schemaBad.length ? "Retired or review markup on: " + list(schemaBad) : "") || "LocalBusiness/Organization JSON-LD present; no retired or review markup.", auto: true };
    return res;
  }
  return { items, auto };
})();
