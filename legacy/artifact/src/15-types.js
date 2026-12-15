/* ===== types: asset types as data, house settings, per-client overrides, URL helpers ===== */
const BUILTIN_TYPES = Object.freeze([
  {
    "id": "landing",
    "name": "Landing page",
    "short": "Landing",
    "fields": [
      "titleTag",
      "metaDescription",
      "slug",
      "h1",
      "internalLinks",
      "images",
      "schema"
    ],
    "schemaTypes": [
      "LocalBusiness",
      "Service",
      "BreadcrumbList"
    ],
    "wordRange": [
      350,
      650
    ],
    "wordsNote": "about 400-500 words of body before the FAQ",
    "lintProfile": "landing",
    "kbTemplate": "landing",
    "description": "bottom-of-funnel SEO landing page for one keyword",
    "instructions": "Purpose: a searcher who already knows they need this service is choosing a provider. The page shows them that {brand} provides exactly this, for their situation, and asks them to get in touch.\nPage order: H1, then an intro of 2-3 short sentences, then a CTA line, then H2 sections, then the FAQ, then the same CTA line again as the very last line.\nH1: the exact keyword in Title Case. If the raw keyword is ungrammatical, wrap it in a few natural words but keep the phrase intact.\nIntro: sentence one opens with, or very near, the exact keyword and says what is offered, to whom and where; it names {brand} and the city or area. Sentences two and three give the key condition or benefit (process, area served, how work starts). The intro answers the search on its own if lifted out.\nCTA line: a single Markdown link on its own line, pointing to the contact or booking page listed in the existing pages (for example [Book a call](https://example.com/contact) using the real URL). If no such page is listed, write [ADD: contact page URL] instead of a link. Use the same CTA text and URL at the end.\nH2 sections: at least four, sentence case, phrased as the questions customers really ask where that is natural (\"How does ... work for ...?\"). Open each section with a 1-2 sentence direct answer, then detail. Cover: the service for this exact audience or place, a narrower sub-case, logistics (what is included, how it starts, area served, timeline if known), and proof drawn from the profile (named results with their period).\nFAQ: a final H2 \"Frequently asked questions\" with 4-6 H3 questions, each answered in 2-3 sentences that make sense on their own.\nLength: about 400-500 words of body before the FAQ (guidance, not a hard limit; 300-600 is fine if every sentence earns its place). Short sentences. Paragraphs of one or two sentences. Bullet lists for features, use cases and steps; a table only for prices, timelines or comparisons the profile supports.\nTone: neutral and factual. No superlatives about the business (best, #1, leading, top, greatest, most, premier). If the keyword itself contains \"best\" or \"top\", that word appears only inside the six keyword slots and the copy proves the claim with profile facts instead of repeating it.\nKeyword placement (exactly these six places): slug, start of the title tag, start of the meta description, H1, first sentence, alt text of the first image. Everywhere else use variants: plurals, synonyms, verbs, the service alone, the city alone.\nTitle tag: \"Keyword | short benefit or CTA | {brand}\", at most 60 characters. If the keyword plus \" | {brand}\" leaves no room for a benefit, drop the benefit. If even that exceeds 60, keep \"Keyword | {brand}\" (the brand may truncate in results, the keyword may not).\nMeta description: 120-155 characters, sentence case, starts with the exact keyword, states the outcome in plain words, ends with a short CTA.\nSlug: under a hub folder such as /services/ (match the folder style the client's existing pages use if they have one), lowercase, hyphenated, the exact keyword, at most 6 words in the last segment.\nImages: 2-4 suggestions. The first is the hero image directly under the CTA: a real photo of the work or team; its alt text is the exact keyword (lightly extended if needed). Every other image gets unique, descriptive alt text without the exact keyword. Never suggest stock or AI-generated imagery.\nInternal links: 2-5, anchors that match the target page's H1 or topic, pointing to the client's existing pages or to the other assets listed in the brief; include the services hub if one exists.\nSchema: one JSON-LD array containing (1) LocalBusiness with the most specific schema.org subtype that fits the industry (ProfessionalService for agencies, GeneralContractor, Electrician, Dentist and so on), with name, address as PostalAddress if the profile gives one, telephone, email, url, areaServed from the service areas, founder as Person only if named; (2) Service with serviceType, provider referencing the business, areaServed; (3) BreadcrumbList Home > hub > this page."
  },
  {
    "id": "article",
    "name": "Article",
    "short": "Article",
    "fields": [
      "titleTag",
      "metaDescription",
      "slug",
      "h1",
      "internalLinks",
      "images",
      "schema"
    ],
    "schemaTypes": [
      "Article",
      "BreadcrumbList"
    ],
    "wordRange": [
      700,
      1600
    ],
    "wordsNote": "900-1,500 words unless the question needs less",
    "lintProfile": "article",
    "kbTemplate": "article",
    "description": "middle-of-funnel SEO/AEO article answering one commercial question a buyer asks right before hiring: cost, timeline, how to choose, X vs Y, what to expect, permits or rules",
    "instructions": "The course advises against informational pages, so this article stays commercial: it answers the buyer's real question with the business's own first-hand knowledge and leads to the relevant service page. It is not a generic explainer.\nShape: H1 that states the question or topic and contains the exact keyword. {byline}Then answer the question in the first 2-3 sentences, naming {brand} and the place where natural. Then a short \"Key takeaways\" bulleted list (3-5 items). Then depth: H2s that are the real follow-up questions, each opening with a 1-2 sentence direct answer. Use first-hand detail drawn only from the profile's proof points, differentiators, process and site text. Include one comparison table or checklist where it genuinely helps. Then an H2 \"Frequently asked questions\" with 3-5 H3 questions. End with a CTA paragraph linking to the most relevant landing page or service page from the existing pages or other assets.\nLength: 900-1,500 words unless the question needs less. Never pad.\nKeyword: exact keyword in the title tag (near the start), the H1, the first 100 words and the slug. Use variants everywhere else.\nTitle tag at most 60 characters, ending with \" | {brand}\". Meta description 120-155 characters with the keyword near the start. Slug under the blog folder the client uses (for example /insights/ or /blog/), lowercase, hyphenated, at most 6 words in the last segment.\nImages: 1-3 suggestions with descriptive alt text; only the first may contain the keyword.\nSchema: one JSON-LD array containing (1) Article with headline equal to the H1, {author}publisher as Organization with the business name, datePublished set to today's date given in the brief; (2) BreadcrumbList Home > blog folder > this article."
  },
  {
    "id": "faq",
    "name": "FAQ answer pack",
    "short": "FAQ pack",
    "fields": [
      "titleTag",
      "metaDescription",
      "slug",
      "h1",
      "internalLinks",
      "images",
      "schema"
    ],
    "schemaTypes": [
      "Organization"
    ],
    "wordRange": [
      550,
      1300
    ],
    "wordsNote": "10-12 answers of 40-70 words plus a 120-word entity paragraph",
    "lintProfile": "faq",
    "kbTemplate": "faq",
    "description": "AEO answer pack for the keyword's topic, published as a FAQ page and reusable on service pages",
    "instructions": "Shape: H1 naming the topic and containing the exact keyword. A 1-2 sentence opening that answers the main question. Then 10-12 questions real customers ask before hiring for this, grouped under 3-4 H2s by theme (for example cost and timing, process, fit, results). Each question is an H3 phrased the way a customer would type or say it. Skip \"what is\" trivia.\nAnswers: 40-70 words each, self-contained (restate the subject instead of writing \"it\" or \"this\", so the answer still makes sense when an AI answer engine lifts it alone), first sentence is the direct answer, names {brand} where natural, uses only profile facts. Where an answer needs a fact the profile lacks (a price, a timeline), write [ADD: ...] instead of guessing.\nFinish with an H2 \"About {brand}\" holding one entity paragraph of about 120 words: who (the business and any named people), what it does, where (service areas), for whom, and since when (only if the profile says). This paragraph will be reused on the About and Home pages.\nFields: title tag at most 60 characters with the keyword first and \" | {brand}\" last; meta description 120-155 characters; slug lowercase and hyphenated (for example /faq/keyword-slug); 0-2 image suggestions.\nSchema: exactly one JSON-LD block: Organization with name, url, address as PostalAddress if given, email and telephone if given, founder as Person if named. Do not include sameAs inside the JSON. Instead write this line in the schemaNotes field: [ADD: profile URLs for sameAs: Google Business Profile, social profiles, directory listings]. No FAQPage markup: FAQ rich results were retired in 2026 and the visible questions and answers are what matter."
  },
  {
    "id": "local",
    "name": "Local presence pack",
    "short": "Local pack",
    "fields": [],
    "schemaTypes": [],
    "wordRange": [
      600,
      1500
    ],
    "wordsNote": "GBP description, service description, 4 posts, 3 directory descriptions, 5 review requests",
    "lintProfile": "local",
    "kbTemplate": "local",
    "description": "local presence pack for the keyword's service: copy for Google Business Profile and directories, used off the website",
    "instructions": "The Markdown must contain exactly these sections in this order:\n# Local presence pack: {keyword}\n## Google Business Profile description  (at most 750 characters; plain text, no URLs, no keyword stuffing; open with what the business does and where; only profile facts)\n## GBP service description  (at most 300 characters, for the service that matches the keyword)\n## GBP posts  (four H3s: ### Post 1 ... ### Post 4; each 80-150 words on a different angle tied to a real proof point, differentiator or process step from the profile; each ends with a line \"CTA button: Label\" using one of Google's labels: Book, Order online, Buy, Learn more, Sign up, Call now)\n## Directory listing descriptions  (three H3s: ### Short (about 150 characters), ### Medium (about 350 characters), ### Long (about 750 characters); follow the directory template: identical business name, the main services and sub-services, audiences, service area and niche terms; exact keywords used sparingly)\n## Review request prompts  (a numbered list of five short messages the team can send to real customers after a job. Each asks for an honest review and suggests, without scripting the review, that they mention the service they received and their city if they want to. Never offer anything in return, never ask only happy customers (no gating), never write the review for them, never suggest a star rating.)\nGoogle Business Profile rules: the business name is the real-world name exactly as in the profile, with no keywords, cities or slogans added. Address, phone and website must match the profile exactly (NAP consistency); if the profile lacks one, write [ADD: ...] rather than inventing it. Service-area businesses do not publish a home address.\nFields: leave titleTag, metaDescription, slug and h1 empty, no images, schema is an empty array []."
  }
]);

/* Rules that cannot be edited away. Custom instructions are appended after them. */
const FIXED_RULES = [
  "Use only facts that appear in the client profile (including its site text){pageFacts}. Never invent statistics, prices, years, licences, certifications, awards, reviews, testimonials, client names, team members, guarantees or response times. Where a concrete fact would make the asset stronger and the profile lacks it, insert a visible placeholder in the form [ADD: what is needed] instead of making it up. Copy numbers exactly as the profile states them, with their period and basis (for example \"reporting April-August 2026\").",
  "JSON-LD rules: build every property only from facts in the client profile. Omit any property the profile does not supply (no phone in the profile means no telephone property). Never put placeholder values or [ADD: ...] inside JSON. Never emit FAQPage, HowTo, Review or AggregateRating markup: FAQ rich results were retired in 2026 and a business may not mark up reviews of itself. Build URLs from the profile website plus the slug; if the profile has no website, omit BreadcrumbList and url properties.",
  "Every asset is read and fact-checked by a person before it is published, so flag uncertainty with [ADD: ...] rather than hiding it.",
];
const FIXED_RULES_LABEL = "Fixed rules: no invented facts, the [ADD: ...] placeholder rule, no FAQPage/HowTo/review markup, and the read-and-fact-checked publish gate. These cannot be edited; custom instructions are added after them and the fixed rules win on conflict.";
const DEFAULT_WRITER_RULES = [
  "Use at least three specific facts from the profile (a named client result, a number, a named person, a process step, a place served, a differentiator). Generic claims do not count.",
  "This asset must be useful on its own and clearly different from the client's other pages and assets. Build it around what is specific to THIS keyword: the service, the place, the audience, the question. Include details that would be wrong if the keyword were swapped for another city or service. No find-and-replace city pages, no shared boilerplate paragraphs.",
  "Write the way a knowledgeable owner talks to a customer: specific, plain, varied sentence length, second person where natural. Define any term a customer might not know on first use.",
  "No em dashes and no en dashes used as punctuation (use a full stop, comma, colon or parentheses). This overrides any tone note that mentions dashes. Hyphens inside compound words and en dashes in number ranges are fine.",
  "No contrast constructions of the type \"it's not X, it's Y\", \"this isn't about X, it's about Y\", \"don't just X, do Y\" or \"not only X but also Y\". State the positive claim directly.",
  "No rhetorical-question hooks, no three-item lists by reflex, no sentences that announce what the next sentence will say, no generic openers (\"In today's...\") or closers (\"In conclusion...\").",
  "Keyword placement follows the playbook and the asset type section of the brief. Never stuff: use variants, synonyms and related words outside the required slots.",
  "Never name or disparage competitors. Never promise rankings, AI citations or results.",
  "US spelling. Fix all grammar and spelling, including in the title, meta description and alt text.",
  "Tone notes in the profile describe the client's voice; follow them except where they conflict with these rules, in which case these rules win.",
].join("\n");
const TYPE_FIELDS = [["titleTag", "Title tag"], ["metaDescription", "Meta description"], ["slug", "URL slug"], ["h1", "H1"], ["internalLinks", "Internal links"], ["images", "Image suggestions"], ["schema", "JSON-LD schema"]];
const LINT_PROFILES = { landing: "Landing page checks", article: "Article checks", faq: "FAQ pack checks", local: "Local pack checks", none: "Text checks only" };
const KB_TEMPLATES = { none: "None", landing: "Landing page template", article: "Landing + FAQ templates", faq: "FAQ template", local: "Directory template + GBP rules" };

/* ---- house settings and per-client overrides, with defaults (old docs lack the new fields) ---- */
const House = {
  get(s) {
    s = s === undefined ? (typeof store !== "undefined" ? store.getSettings() : null) : s;
    s = s || {};
    return {
      reviewPrompt: (typeof s.reviewPrompt === "string" && s.reviewPrompt.trim()) ? s.reviewPrompt : DEFAULT_REVIEW_PROMPT,
      bannedPhrases: Array.isArray(s.bannedPhrases) ? s.bannedPhrases : DEFAULT_BANNED,
      writerRules: (typeof s.writerRules === "string" && s.writerRules.trim()) ? s.writerRules : DEFAULT_WRITER_RULES,
      extraCriteria: (Array.isArray(s.extraCriteria) ? s.extraCriteria : []).filter((x) => x && String(x.name || "").trim()).slice(0, 3)
        .map((x, i) => ({ key: "extra" + (i + 1), name: String(x.name).trim(), description: String(x.description || "").trim() })),
      assetTypes: Array.isArray(s.assetTypes) ? s.assetTypes : [],
    };
  },
  overrides(c) { const o = (c && c.overrides && typeof c.overrides === "object") ? c.overrides : {}; return o; },
  target(c, fallback) { const v = parseFloat(House.overrides(c).targetScore); return v >= 8 && v <= 10 ? v : fallback; },
  maxRounds(c, fallback) { const v = parseInt(House.overrides(c).maxRounds, 10); return v >= 1 && v <= 5 ? v : fallback; },
};

/* ---- asset types are data ---- */
const Types = {
  builtinIds: BUILTIN_TYPES.map((t) => t.id),
  isBuiltin: (id) => BUILTIN_TYPES.some((t) => t.id === id),
  normalize(r) {
    const d = BUILTIN_TYPES.find((t) => t.id === r.id) || {};
    const fields = Array.isArray(r.fields) ? r.fields.filter((f) => TYPE_FIELDS.some((x) => x[0] === f)) : (d.fields || []);
    let wr = Array.isArray(r.wordRange) ? r.wordRange.map((n) => parseInt(n, 10)) : (d.wordRange || [0, 0]);
    if (!(wr[0] >= 0)) wr[0] = 0; if (!(wr[1] >= 0)) wr[1] = 0;
    return {
      id: String(r.id), name: String(r.name || d.name || r.id), short: String(r.short || r.name || d.short || r.id),
      description: String(r.description != null ? r.description : d.description || ""), instructions: String(r.instructions != null ? r.instructions : d.instructions || ""),
      fields, schemaTypes: Array.isArray(r.schemaTypes) ? r.schemaTypes.map(String).filter(Boolean) : (d.schemaTypes || []),
      wordRange: wr, wordsNote: String(r.wordsNote || d.wordsNote || (wr[1] ? wr[0] + "-" + wr[1] + " words" : "")),
      lintProfile: LINT_PROFILES[r.lintProfile] ? r.lintProfile : (d.lintProfile || "none"),
      kbTemplate: KB_TEMPLATES[r.kbTemplate] ? r.kbTemplate : (d.kbTemplate || "none"),
      builtin: !!d.id, edited: !!d.id && !!r.__stored,
    };
  },
  all(settings) {
    const stored = House.get(settings).assetTypes.filter((r) => r && r.id);
    const out = BUILTIN_TYPES.map((b) => { const s = stored.find((r) => r.id === b.id); return Types.normalize(s ? Object.assign({}, b, s, { __stored: true }) : b); });
    for (const r of stored) if (!Types.isBuiltin(r.id)) out.push(Types.normalize(r));
    return out;
  },
  get(id, settings) {
    const t = Types.all(settings).find((x) => x.id === id);
    if (t) return t;
    return Types.normalize({ id: String(id || "landing"), name: String(id || "Unknown type") + " (type deleted)", lintProfile: "none", fields: ["titleTag", "metaDescription", "slug", "h1"] });
  },
  label: (id, settings) => Types.get(id, settings).name,
  short: (id, settings) => Types.get(id, settings).short,
  has: (t, field) => t.fields.includes(field),
  /** The type-specific part of the writer prompt with tokens expanded. */
  expand(t, c, keyword) {
    const hasPerson = asArray(c && c.founders).length > 0;
    return String(t.instructions || "")
      .replace(/\{brand\}/g, (c && c.name) || "the business")
      .replace(/\{keyword\}/g, keyword || "")
      .replace(/\{byline\}/g, hasPerson ? "A byline line directly under the H1 in the form \"By Name, Role\" using a person named in the profile. " : "")
      .replace(/\{author\}/g, hasPerson ? "author as Person using the named person from the profile, " : "no author property (the profile names no person), ");
  },
};

/* ---- URLs: matching snapshots, existing pages, published assets and Search Console rows ---- */
const Url = {
  parse(u, base) {
    const s = String(u || "").trim(); if (!s) return null;
    try { return new URL(s, base || undefined); } catch (e) {}
    try { if (!/^[a-z]+:/i.test(s) && /^[\w-]+(\.[\w-]+)+(\/|$)/.test(s)) return new URL("https://" + s); } catch (e) {}
    return null;
  },
  host(u) { const p = Url.parse(u); return p ? p.hostname.toLowerCase().replace(/^www\./, "") : ""; },
  /** Comparable key: host (no www) + path (no trailing slash), lowercase, no query or hash. */
  key(u, base) {
    const p = Url.parse(u, base); if (!p || !/^https?:$/.test(p.protocol)) return String(u || "").trim().toLowerCase();
    let path = p.pathname.replace(/\/+$/, "");
    try { path = decodeURI(path); } catch (e) {}
    return (p.hostname.toLowerCase().replace(/^www\./, "") + path).toLowerCase();
  },
  path(u, base) { const p = Url.parse(u, base); return p ? (p.pathname || "/") : String(u || ""); },
  abs(u, base) { const p = Url.parse(u, base); return p && /^https?:$/.test(p.protocol) ? p.href : ""; },
  pageId(clientId, u) {
    const path = Url.path(u);
    const slug = slugify(path) || "home";
    return (clientId + "--" + slug).slice(0, 150);
  },
  /** URL of an asset: its publishedUrl, else website + slug. */
  ofAsset(a, c) {
    if (a.publishedUrl) return a.publishedUrl;
    const slug = a.final && a.final.slug;
    if (!slug) return "";
    if (/^https?:\/\//i.test(slug)) return slug;
    const site = String((c && c.website) || "").replace(/\/+$/, "");
    return site ? site + (slug.startsWith("/") ? "" : "/") + slug : "";
  },
};
