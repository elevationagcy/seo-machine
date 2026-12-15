/* ===== lint: deterministic checks (pure functions) ===== */
const Lint = (() => {
  const STOP = new Set("a an and are as at be by for from in into is it of on or our the to with your you we us vs versus do does what how near me best top".split(" "));
  const straight = (s) => String(s || "").replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"');
  const norm = (s) => straight(s).toLowerCase().replace(/'/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const containsPhrase = (text, kw) => { const k = norm(kw); return !!k && (" " + norm(text) + " ").includes(" " + k + " "); };
  const startsWithPhrase = (text, kw) => { const k = norm(kw); return !!k && (norm(text) + " ").startsWith(k + " "); };
  const contentWords = (s) => norm(s).split(" ").filter((w) => w && !STOP.has(w));
  const hasAllWords = (text, kw) => { const t = new Set(norm(text).split(" ").map(stem)); const ws = contentWords(kw).map(stem); return ws.length > 0 && ws.every((w) => t.has(w)); };
  const stem = (w) => w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
  const countPhrase = (text, kw) => { const k = norm(kw); if (!k) return 0; const t = " " + norm(text) + " "; let n = 0, i = 0; while ((i = t.indexOf(" " + k + " ", i)) >= 0) { n++; i += k.length + 1; } return n; };
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const CONTRAST = [
    /\b(it'?s|this is|that'?s|we'?re|they'?re) not (just |only |about )?[^.?!]{1,60}[,;.] ?(it'?s|this is|that'?s|we'?re|they'?re)\b/gi,
    /\bdon'?t (just )?[^.?!]{1,50}[.,;] ?(do|instead)\b/gi,
    /\bnot (just|only) [^.?!]{1,60}\bbut\b/gi,
    /\bisn'?t (just |only )?about [^.?!]{1,60}[.,;] ?it'?s\b/gi,
  ];
  const SUPERLATIVE = /(?<![\w-])(best|#1|number one|no\. ?1|greatest|leading|top-rated|top rated|finest|unbeatable|unmatched|premier|most trusted|world-class)(?![\w-])/gi;
  const INCENTIVE = /(discount|gift card|coupon|free (?:service|month|item)|in exchange|reward|% off|raffle|giveaway|only if you (?:loved|enjoyed)|5[- ]star)/i;

  function bannedRegex(phrase) {
    const p = straight(phrase).trim();
    if (!p) return null;
    const body = p.split("*").map((x) => escRe(x.trim())).join("\\s*[^.?!\\n]{1,40}?\\s*");
    return new RegExp("(?<![A-Za-z])" + body + "(?![A-Za-z])", "gi");
  }
  function ctx(text, idx, len) {
    const a = Math.max(0, idx - 40), b = Math.min(text.length, idx + len + 40);
    return (a > 0 ? "..." : "") + text.slice(a, b).replace(/\s+/g, " ").trim() + (b < text.length ? "..." : "");
  }
  function sentences(text) {
    return String(text || "").split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9$])/).map((s) => s.trim()).filter(Boolean);
  }

  /** Text-only checks (dash, banned phrases, contrast). Exposed for unit tests. */
  function textChecks(text, banned, where) {
    const out = [];
    const t = straight(text);
    // em dash anywhere between words; en dash used as punctuation (spaced, or between letters)
    const dashRe = /\S[ \t]*—[ \t]*\S?|[A-Za-z][ \t]*–[ \t]*[A-Za-z]|\s–\s/g;
    let m;
    const seenDash = new Set();
    while ((m = dashRe.exec(t))) {
      const q = ctx(t, m.index, m[0].length);
      if (seenDash.has(q)) continue; seenDash.add(q);
      out.push({ rule: "dash", severity: "high", criterion: "human", message: "Em/en dash used as punctuation" + (where ? " (" + where + ")" : "") + ". Rewrite as two sentences, a comma or a colon.", quote: q });
    }
    for (const ph of banned || []) {
      const re = bannedRegex(ph); if (!re) continue;
      while ((m = re.exec(t))) out.push({ rule: "banned", severity: "high", criterion: "human", message: "Banned phrase \"" + ph + "\"" + (where ? " (" + where + ")" : ""), quote: ctx(t, m.index, m[0].length) });
    }
    for (const re of CONTRAST) {
      re.lastIndex = 0;
      while ((m = re.exec(t))) out.push({ rule: "contrast", severity: "high", criterion: "human", message: "Contrast construction (\"not X, it's Y\" / \"don't X, do Y\")" + (where ? " (" + where + ")" : ""), quote: ctx(t, m.index, m[0].length) });
    }
    return out;
  }

  function placeholders(text) { return Array.from(new Set((String(text || "").match(/\[ADD:[^\]\n]*\]/g) || []).map((s) => s.trim()))); }

  function parseSchemaBlocks(blocks) {
    return (blocks || []).map((raw) => {
      const s = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
      try { return { raw: s, obj: JSON.parse(s), ok: true }; } catch (e) { return { raw: s, obj: null, ok: false, err: e.message }; }
    });
  }
  function schemaTypes(obj, acc = []) {
    if (!obj || typeof obj !== "object") return acc;
    if (Array.isArray(obj)) { obj.forEach((o) => schemaTypes(o, acc)); return acc; }
    if (obj["@type"]) acc.push(...[].concat(obj["@type"]).map(String));
    for (const [k, v] of Object.entries(obj)) if (k !== "@type" && typeof v === "object") schemaTypes(v, acc);
    return acc;
  }
  const LOCALBIZ = /^(LocalBusiness|ProfessionalService|HomeAndConstructionBusiness|GeneralContractor|Electrician|Plumber|HVACBusiness|RoofingContractor|HousePainter|Locksmith|MovingCompany|LegalService|Attorney|Dentist|MedicalBusiness|Physician|HealthAndBeautyBusiness|DaySpa|BeautySalon|HairSalon|SportsActivityLocation|ExerciseGym|SportsClub|EducationalOrganization|School|FinancialService|InsuranceAgency|AccountingService|Store|FoodEstablishment|Restaurant|Bakery|AutomotiveBusiness|AutoRepair|EmergencyService|EntertainmentBusiness|LodgingBusiness|RealEstateAgent|ChildCare|DryCleaningOrLaundry|EmploymentAgency|TravelAgency|AnimalShelter|[A-Z][A-Za-z]+(Business|Service|Contractor|Store|Agency|Clinic))$/;

  /**
   * Run every check. asset: {titleTag, metaDescription, slug, h1, markdown, images, schema, internalLinks}
   * opts: {keyword, type, banned, brand}
   */
  function run(asset, opts) {
    const a = asset || {};
    const kw = String(opts.keyword || "").trim();
    const trec = opts.typeRec || Types.get(opts.type || "landing");
    const type = trec.lintProfile; // landing | article | faq | local | none
    const fieldOn = (f) => type !== "none" ? type !== "local" : trec.fields.includes(f);
    const brand = String(opts.brand || "").trim();
    const banned = opts.banned || [];
    const md = String(a.markdown || "");
    const issues = [];
    const add = (rule, severity, criterion, message, quote) => {
      if (opts.keepSlug && /^(slug|slug-format|slug-words|kw-slug)$/.test(rule)) { issues.push({ rule, severity: "info", criterion: "info", message: message + " (URL kept: changing an existing URL needs a 301 redirect; listed as a recommendation only)", quote: quote || "" }); return; }
      issues.push({ rule, severity, criterion, message, quote: quote || "" });
    };
    const isPage = type !== "local" && type !== "none";

    // text checks on every text field
    const fields = [["body", md], ["title tag", a.titleTag], ["meta description", a.metaDescription], ["H1 field", a.h1]];
    (a.images || []).forEach((im, i) => fields.push(["image " + (i + 1), [im.description, im.altText].filter(Boolean).join(". ")]));
    (a.internalLinks || []).forEach((l, i) => fields.push(["link " + (i + 1), l.anchor]));
    for (const [where, txt] of fields) if (txt) issues.push(...textChecks(txt, banned, where === "body" ? "" : where));

    const blocks = MD.blocks(md);
    const heads = blocks.filter((b) => b.type === "h");
    const h1s = heads.filter((b) => b.level === 1);
    const bodyText = blocks.filter((b) => b.type !== "h").map((b) => b.text).join("\n");
    const allText = blocks.map((b) => b.text).join("\n");
    const words = wordCount(allText);

    // structure
    const structOn = type !== "none" || trec.fields.includes("h1");
    if (structOn && h1s.length > 1) add("h1-count", "medium", "seo", "More than one H1 (" + h1s.length + ")", h1s.map((x) => x.text).join(" / "));
    if (structOn && h1s.length === 0) add("h1-count", "medium", "seo", "No H1 in the body");
    if (structOn && !heads.some((b) => b.level === 2)) add("no-h2", "medium", "seo", "No H2 sections");
    { const firstH2 = heads.findIndex((b) => b.level === 2), firstH3 = heads.findIndex((b) => b.level === 3);
      if (firstH3 >= 0 && (firstH2 < 0 || firstH3 < firstH2)) add("h3-before-h2", "medium", "seo", "An H3 appears before any H2", heads[firstH3].text); }

    // paragraphs and sentences
    const prose = blocks.filter((b) => b.type === "p");
    for (const p of prose) {
      const wc = wordCount(p.text);
      if (wc > 120) add("long-paragraph", "low", "grammar", "Paragraph of " + wc + " words (over 120)", p.text.slice(0, 120) + "...");
    }
    const sents = [];
    for (const b of blocks) if (b.type === "p") sentences(b.text).forEach((s) => sents.push(s));
    for (const s of sents) { const wc = wordCount(s); if (wc > 40) add("long-sentence", "low", "grammar", "Sentence of " + wc + " words (over 40)", s.slice(0, 160) + (s.length > 160 ? "..." : "")); }
    { let run = 1, prev = null;
      for (let i = 0; i < sents.length; i++) {
        const w = (norm(sents[i]).split(" ")[0] || "");
        if (w && w === prev) { run++; if (run === 3) add("repeated-start", "low", "human", "Three or more consecutive sentences start with \"" + w + "\"", sents[i - 2].slice(0, 60) + " / " + sents[i - 1].slice(0, 60) + " / " + sents[i].slice(0, 60)); }
        else run = 1;
        prev = w;
      } }

    // placeholders
    const ph = placeholders([md, a.titleTag, a.metaDescription, a.h1, a.schemaNotes].join("\n") + "\n" + (a.images || []).map((i) => i.altText + " " + i.description).join("\n"));
    if (ph.length) add("placeholders", "info", "info", ph.length + " [ADD: ...] placeholder" + (ph.length > 1 ? "s" : "") + " to fill with real facts before publishing", ph.join("  "));

    // title / meta / slug for custom types without a keyword profile: only the fields the type outputs
    if (type === "none") {
      const title = String(a.titleTag || "").trim(), meta = String(a.metaDescription || "").trim(), slug = String(a.slug || "").trim();
      if (fieldOn("titleTag")) { if (!title) add("title", "high", "seo", "Title tag missing"); else if (title.length > 60) add("title-length", "high", "seo", "Title tag is " + title.length + " characters (max 60)", title); }
      if (fieldOn("metaDescription")) { if (!meta) add("meta", "high", "seo", "Meta description missing"); else if (meta.length > 155) add("meta-length", "high", "seo", "Meta description is " + meta.length + " characters (max 155)", meta); else if (meta.length < 110) add("meta-length", "medium", "seo", "Meta description is " + meta.length + " characters (min 110)", meta); }
      if (fieldOn("slug")) { if (!slug) add("slug", "high", "seo", "URL slug missing"); else { const segs = slug.replace(/^https?:\/\/[^/]+/, "").split("/").filter(Boolean); if (!segs.length || segs.some((x) => !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(x))) add("slug-format", "high", "seo", "Slug is not lowercase and hyphenated", slug); } }
    }
    // title / meta / slug
    if (isPage) {
      const title = String(a.titleTag || "").trim(), meta = String(a.metaDescription || "").trim(), slug = String(a.slug || "").trim();
      if (!title) add("title", "high", "seo", "Title tag missing");
      else {
        const minNeeded = kw.length + 3 + brand.length;
        if (title.length > 60) {
          if (brand && minNeeded > 60 && startsWithPhrase(title, kw)) add("title-length", "medium", "seo", "Title tag is " + title.length + " characters; keyword plus brand alone exceed 60, so the brand will truncate (the playbook allows this; keyword must stay visible)", title);
          else add("title-length", "high", "seo", "Title tag is " + title.length + " characters (max 60)", title);
        }
        if (brand && !norm(title).endsWith(norm(brand))) add("title-brand", "medium", "seo", "Title tag should end with \" | " + brand + "\"", title);
      }
      if (!meta) add("meta", "high", "seo", "Meta description missing");
      else if (meta.length > 155) add("meta-length", "high", "seo", "Meta description is " + meta.length + " characters (max 155)", meta);
      else if (meta.length < 110) add("meta-length", "medium", "seo", "Meta description is " + meta.length + " characters (min 110)", meta);
      if (!slug) add("slug", "high", "seo", "URL slug missing");
      else {
        const segs = slug.replace(/^https?:\/\/[^/]+/, "").split("/").filter(Boolean);
        const bad = segs.filter((s) => !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s));
        if (!segs.length || bad.length) add("slug-format", "high", "seo", "Slug is not lowercase and hyphenated", slug);
        const last = segs[segs.length - 1] || "";
        if (last.split("-").length > 6) add("slug-words", "medium", "seo", "Slug has " + last.split("-").length + " words (max 6)", slug);
      }

      // keyword placement
      if (kw) {
        const h1text = (h1s[0] && h1s[0].text) || a.h1 || "";
        const place = (label, ok, loose, sevMissing, sevLoose) => {
          if (ok) return;
          if (loose) add("kw-" + slugify(label), sevLoose, "seo", "Exact keyword not in " + label + " (keyword words present but reworded)", "");
          else add("kw-" + slugify(label), sevMissing, "seo", "Exact keyword missing from " + label, "");
        };
        if (type === "landing") {
          place("title tag start", startsWithPhrase(a.titleTag, kw), containsPhrase(a.titleTag, kw) || hasAllWords(a.titleTag, kw), "high", "medium");
          place("meta description start", startsWithPhrase(a.metaDescription, kw), containsPhrase(a.metaDescription, kw) || hasAllWords(a.metaDescription, kw), "high", "medium");
        } else {
          place("title tag", containsPhrase(a.titleTag, kw), hasAllWords(a.titleTag, kw), "high", "medium");
        }
        place("H1", containsPhrase(h1text, kw), hasAllWords(h1text, kw), "high", "medium");
        const slugText = String(a.slug || "").replace(/-/g, " ");
        place("slug", containsPhrase(slugText, kw), hasAllWords(slugText, kw), "high", "medium");
        const firstPara = prose[0] ? prose[0].text : "";
        if (type === "landing") {
          const first = sentences(firstPara)[0] || "";
          place("first sentence", containsPhrase(first, kw), hasAllWords(first, kw), "high", "medium");
          const img = (a.images || [])[0];
          if (!img) add("images", "medium", "seo", "No image suggestions");
          else if (!containsPhrase(img.altText, kw)) add("kw-first-alt", "medium", "seo", "Exact keyword missing from the first image's alt text", img.altText || "");
          const extra = Math.max(0, countPhrase(bodyText, kw) - (containsPhrase(first, kw) ? 1 : 0));
          if (extra > 2) add("kw-repeat", "medium", "seo", "Exact keyword repeated " + extra + " more times in the body; keep it to the six slots and use variants elsewhere", "");
          const sup = bodyText.replace(new RegExp(escRe(kw), "gi"), " ");
          let m; const seen = new Set();
          SUPERLATIVE.lastIndex = 0;
          while ((m = SUPERLATIVE.exec(sup))) { const w = m[0].toLowerCase(); if (seen.has(w)) continue; seen.add(w); add("superlative", "medium", "human", "Superlative \"" + m[0] + "\" outside the keyword slots; prove it with facts instead", ctx(sup, m.index, m[0].length)); }
        } else {
          const first100 = bodyText.split(/\s+/).slice(0, 100).join(" ");
          place("first 100 words", containsPhrase(first100, kw), hasAllWords(first100, kw), "high", "medium");
        }
        const kwWords = norm(kw).split(" ").length;
        const density = words ? (countPhrase(allText, kw) * kwWords) / words : 0;
        if (density > 0.025) add("kw-density", "medium", "seo", "Keyword density " + (density * 100).toFixed(1) + "% (over 2.5%)", "");
      }
    }

    // schema
    const sch = parseSchemaBlocks(a.schema);
    const types = [];
    sch.forEach((b, i) => {
      if (!b.ok) { add("schema-json", "high", "seo", "JSON-LD block " + (i + 1) + " does not parse: " + b.err, b.raw.slice(0, 120)); return; }
      const t = schemaTypes(b.obj);
      if (!t.length) add("schema-type", "high", "seo", "JSON-LD block " + (i + 1) + " has no @type");
      types.push(...t);
      if (/\[ADD/i.test(b.raw)) add("schema-placeholder", "high", "seo", "JSON-LD block " + (i + 1) + " contains a placeholder value; omit properties the profile lacks", "");
    });
    const banTypes = types.filter((t) => /^(FAQPage|Review|AggregateRating|HowTo)$/.test(t));
    if (banTypes.length) add("schema-banned", "high", "seo", "Remove " + Array.from(new Set(banTypes)).join(", ") + " markup (FAQ/HowTo rich results are retired; self-serving review markup is not allowed)");
    const want = (trec.fields.includes("schema") || type !== "none" ? trec.schemaTypes : []).map((w) =>
      w === "LocalBusiness" ? ["a LocalBusiness subtype", (t) => LOCALBIZ.test(t)]
        : w === "Article" ? ["Article", (t) => /^(Article|BlogPosting|NewsArticle)$/.test(t)]
          : w === "Organization" ? ["Organization", (t) => t === "Organization" || LOCALBIZ.test(t)]
            : [w, (t) => t === w]);
    for (const [label, test] of want) if (!types.some(test)) add("schema-missing", "medium", "seo", "Expected " + label + " JSON-LD");

    // word count vs target (guidance only)
    const range = trec.wordRange && trec.wordRange[1] > 0 ? trec.wordRange : null;
    let counted = words, countLabel = "Word count";
    if (type === "landing") {
      const faqIdx = blocks.findIndex((b) => b.type === "h" && /faq|frequently asked|questions/i.test(b.text));
      counted = wordCount(blocks.slice(0, faqIdx < 0 ? blocks.length : faqIdx).map((b) => b.text).join(" "));
      countLabel = "Body words before the FAQ";
    }
    if (range && (counted < range[0] || counted > range[1])) add("word-count", "low", "seo", countLabel + " " + counted + " (guide " + (trec.wordsNote || range.join("-") + " words") + ")", "");

    // local pack section checks
    if (type === "local") localChecks(md, add);

    return { issues, placeholders: ph, words, counted };
  }

  function sectionText(md, re, level = 2) {
    const lines = String(md || "").split("\n");
    let on = false; const buf = [];
    for (const l of lines) {
      const m = /^(#{1,6})\s+(.*)$/.exec(l);
      if (m && m[1].length <= level) { if (on) break; if (re.test(m[2])) { on = true; continue; } }
      if (on) buf.push(l);
    }
    return on ? buf.join("\n").trim() : null;
  }
  function subSections(text) {
    const out = []; let cur = null;
    for (const l of String(text || "").split("\n")) {
      const m = /^###\s+(.*)$/.exec(l);
      if (m) { cur = { title: m[1], body: [] }; out.push(cur); } else if (cur) cur.body.push(l);
    }
    return out.map((s) => ({ title: s.title, text: MD.plain(s.body.join("\n")).trim() }));
  }
  function localChecks(md, add) {
    const plainLen = (t) => MD.plain(t || "").replace(/\s+/g, " ").trim().length;
    const gbp = sectionText(md, /business profile description/i);
    if (gbp == null) add("local-gbp", "medium", "seo", "Missing section \"Google Business Profile description\"");
    else if (plainLen(gbp) > 750) add("local-gbp", "medium", "seo", "GBP description is " + plainLen(gbp) + " characters (max 750)");
    const svc = sectionText(md, /service description/i);
    if (svc == null) add("local-svc", "medium", "seo", "Missing section \"GBP service description\"");
    else if (plainLen(svc) > 300) add("local-svc", "medium", "seo", "GBP service description is " + plainLen(svc) + " characters (max 300)");
    const posts = sectionText(md, /posts/i);
    if (posts == null) add("local-posts", "medium", "seo", "Missing section \"GBP posts\"");
    else {
      const ps = subSections(posts);
      if (ps.length !== 4) add("local-posts", "medium", "seo", "Expected 4 GBP posts, found " + ps.length);
      ps.forEach((p) => { const wc = wordCount(p.text.replace(/CTA( button)?:.*$/im, "")); if (wc < 80 || wc > 150) add("local-post-length", "low", "seo", p.title + ": " + wc + " words (80-150)"); if (!/CTA/i.test(p.text)) add("local-post-cta", "medium", "seo", p.title + ": no CTA label"); });
    }
    const dir = sectionText(md, /directory/i);
    if (dir == null) add("local-dir", "medium", "seo", "Missing section \"Directory listing descriptions\"");
    else {
      const ds = subSections(dir);
      const targets = [["short", 150], ["medium", 350], ["long", 750]];
      for (const [name, n] of targets) {
        const d = ds.find((x) => x.title.toLowerCase().includes(name));
        if (!d) { add("local-dir", "medium", "seo", "Missing " + name + " directory description"); continue; }
        const len = d.text.replace(/\s+/g, " ").length;
        if (len > n * 1.25 || len < n * 0.6) add("local-dir-length", "low", "seo", "Directory " + name + " description is " + len + " characters (about " + n + ")");
      }
    }
    const rev = sectionText(md, /review request/i);
    if (rev == null) add("local-reviews", "medium", "seo", "Missing section \"Review request prompts\"");
    else {
      const items = MD.blocks(rev).filter((b) => b.type === "li" || b.type === "p" || (b.type === "h" && b.level === 3));
      const n = MD.blocks(rev).filter((b) => b.type === "li").length || subSections(rev).length;
      if (n && n !== 5) add("local-reviews", "low", "seo", "Expected 5 review-request prompts, found " + n);
      const inc = items.find((b) => INCENTIVE.test(b.text));
      if (inc) add("local-incentive", "high", "seo", "Review request looks incentivised or gated (not allowed)", inc.text.slice(0, 140));
    }
  }

  /* ---- distinctness: 5-word shingle Jaccard ---- */
  function shingleSet(text, strip, n = 5) {
    const stripSet = new Set(strip);
    const ws = norm(MD.plain(text)).split(" ").filter((w) => w && !stripSet.has(w));
    const set = new Set();
    for (let i = 0; i + n <= ws.length; i++) set.add(ws.slice(i, i + n).join(" "));
    return set;
  }
  function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0; for (const x of a) if (b.has(x)) inter++;
    return inter / (a.size + b.size - inter);
  }
  /** Highest similarity between `md` and others: [{id, keyword, markdown}] */
  function distinctness(md, keyword, others, clientName) {
    let best = { score: 0, id: null, keyword: null };
    const nameWords = norm(clientName).split(" ").filter(Boolean);
    for (const o of others) {
      const strip = [...norm(keyword).split(" "), ...norm(o.keyword).split(" "), ...nameWords].filter(Boolean);
      const s = jaccard(shingleSet(md, strip), shingleSet(o.markdown, strip));
      if (s > best.score) best = { score: round2(s), id: o.id, keyword: o.keyword };
    }
    return best;
  }
  const round2 = (n) => Math.round(n * 100) / 100;

  /* ---- same-intent signature for the keyword view ---- */
  function intentSignature(keyword, serviceAreas) {
    let t = " " + norm(keyword) + " ";
    const areas = (serviceAreas || []).map(norm).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const a of areas) t = t.split(" " + a + " ").join(" ");
    const areaWords = new Set(areas.join(" ").split(" ").filter((w) => w && !STOP.has(w) && w.length > 2));
    t = t.replace(/ near me /g, " ");
    const words = t.split(" ").filter((w) => w && !STOP.has(w) && !areaWords.has(w)).map(stem);
    return Array.from(new Set(words)).sort().join(" ");
  }

  return { schemaTypes, LOCALBIZ, stem, contentWords, shingleSet, jaccard, run, textChecks, placeholders, sentences, norm, containsPhrase, distinctness, intentSignature, parseSchemaBlocks, bannedRegex, CONTRAST };
})();
