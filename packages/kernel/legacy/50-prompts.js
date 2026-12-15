/* ===== prompts: brief, writer, reviewer, reviser, keyword suggester, profile extraction ===== */
const Prompts = (() => {
  const PROFILE_KEYS = [
    ["name", "Business name"], ["website", "Website"], ["industry", "Industry"], ["description", "Description"],
    ["services", "Services"], ["serviceAreas", "Service areas"], ["audience", "Audience"], ["address", "Address"],
    ["phone", "Phone"], ["email", "Email"], ["founders", "Founders and people"], ["yearsInBusiness", "Years in business"],
    ["differentiators", "Differentiators"], ["proofPoints", "Proof points (real results, numbers, awards, named clients)"],
    ["tone", "Tone and voice notes"], ["competitors", "Competitors (for differentiation only; never name them in copy)"],
  ];
  const SITE_TEXT_MAX = 16000;

  function fmtItem(v) {
    if (v == null) return "";
    if (typeof v === "object") return Object.values(v).filter((x) => x != null && x !== "").map(String).join(" | ");
    return String(v);
  }
  function profileBlock(c) {
    const out = [];
    for (const [k, label] of PROFILE_KEYS) {
      const v = c[k];
      if (Array.isArray(v)) {
        const items = v.map(fmtItem).filter(Boolean);
        out.push(k + " (" + label + "):" + (items.length ? "\n" + items.map((x) => "- " + x).join("\n") : " [not provided]"));
      } else {
        const s = fmtItem(v).trim();
        out.push(k + " (" + label + "): " + (s || "[not provided]"));
      }
    }
    const site = String(c.siteText || "").trim();
    out.push("siteText (pasted copy from the client's own website; facts in it count as profile facts):\n" +
      (site ? (site.length > SITE_TEXT_MAX ? site.slice(0, SITE_TEXT_MAX) + "\n[site text cut at " + SITE_TEXT_MAX + " characters]" : site) : "[not provided]"));
    return out.join("\n");
  }
  function pagesBlock(c) {
    const pages = asArray(c.existingPages).map((p) => typeof p === "string" ? p : [p.url, p.title, p.h1 ? "H1: " + p.h1 : "", p.purpose ? "purpose: " + p.purpose : ""].filter(Boolean).join(" | "));
    return pages.length ? pages.map((p) => "- " + p).join("\n") : "[no existing pages listed]";
  }
  function othersBlock(c, others) {
    if (!others.length) return "[no other assets have been produced for this client yet]";
    const site = String(c.website || "").replace(/\/+$/, "");
    return others.map((a) => {
      const f = a.final || {};
      const url = f.slug ? (site ? site + (f.slug.startsWith("/") ? "" : "/") + f.slug : f.slug) : "";
      return "- " + a.keyword + " | " + Types.label(a.assetType) + (f.titleTag ? " | title: " + f.titleTag : "") + (url ? " | url: " + url : "") + (a.published ? " | published" : " | not yet published");
    }).join("\n");
  }
  function keywordNotes(k) {
    if (!k) return "";
    const parts = [];
    if (k.pattern) parts.push("pattern: " + k.pattern);
    if (k.funnel) parts.push("funnel stage: " + k.funnel);
    if (k.intent) parts.push("searcher intent: " + k.intent);
    if (k.rationale) parts.push("why it was chosen: " + k.rationale);
    if (k.sameIntentAs) parts.push("same intent as (cover both phrasings on this one page): " + k.sameIntentAs);
    if (k.cannibalizes) parts.push("existing page with overlapping intent (link to it, do not duplicate it): " + k.cannibalizes);
    return parts.join("\n");
  }

  /* ---- type specs: built from the asset-type record (editable in Settings) ---- */
  const FIELD_WORDS = { titleTag: "title tag", metaDescription: "meta description", slug: "URL slug", h1: "H1", internalLinks: "internal link suggestions", images: "image suggestions", schema: "JSON-LD schema" };
  function typeSpec(t, c, keyword) {
    if (typeof t === "string") t = Types.get(t);
    const lines = ["Asset type: " + t.id + " (" + (t.description || t.name) + ")."];
    if (!t.builtin) lines.push("Name of this asset type: " + t.name + ".");
    const body = Types.expand(t, c, keyword).trim();
    if (body) lines.push(body);
    if (!t.builtin) {
      lines.push(t.fields.length ? "This asset type outputs these fields besides the Markdown body: " + t.fields.map((f) => FIELD_WORDS[f]).join(", ") + ". Leave every other field empty." : "This asset type outputs only the Markdown body: leave titleTag, metaDescription, slug, h1, internalLinks and images empty and set schema to [].");
      if (t.wordRange && t.wordRange[1] > 0) lines.push("Length guide: " + t.wordRange[0] + "-" + t.wordRange[1] + " words (guidance, not a hard limit).");
      if (t.fields.includes("schema") && t.schemaTypes.length) lines.push("Schema: one JSON-LD array with these types: " + t.schemaTypes.join(", ") + ".");
    }
    return lines.join("\n");
  }

  function ctaLine(c) {
    const o = House.overrides(c);
    const t = String(o.ctaText || "").trim(), u = String(o.ctaUrl || "").trim();
    if (!t && !u) return "";
    return "Use this call to action wherever the asset needs one: " + (t ? "text \"" + t + "\"" : "") + (t && u ? ", " : "") + (u ? "linking to " + u : "") + ".";
  }
  function pageFactsBlock(sp) {
    if (!sp) return "";
    const outline = (sp.headings || []).map((h) => (h.level === 3 ? "  - " : "- ") + h.text).join("\n");
    return "<existing_page>\nThe client's live page that this asset improves. Facts, numbers, names and claims stated on this page count as allowed facts alongside the client profile.\nURL: " + (sp.url || "") +
      "\nTitle tag: " + (sp.title || "[none]") + "\nMeta description: " + (sp.metaDescription || "[none]") + "\nH1: " + (sp.h1 || "[none]") +
      "\nHeading outline:\n" + (outline || "[no H2/H3 headings]") + "\nJSON-LD types on the page: " + ((sp.schemaTypes || []).join(", ") || "[none]") +
      "\nInternal links on the page: " + ((sp.internalLinks || []).slice(0, 30).map((l) => l.anchor + " -> " + l.href).join("; ") || "[none]") +
      "\nPage text (captured " + (sp.capturedAt ? sp.capturedAt.slice(0, 10) : "") + "):\n" + String(sp.text || "").slice(0, 14000) + "\n</existing_page>";
  }
  function brief(ctx) {
    const { client: c, keyword, kwMeta, others } = ctx;
    const t = ctx.typeRec || Types.get(ctx.type);
    return [
      "<keyword>" + keyword + "</keyword>",
      "<asset_type>\n" + typeSpec(t, c, keyword) + "\n</asset_type>",
      ctaLine(c) ? "<cta>\n" + ctaLine(c) + "\n</cta>" : "",
      ctx.instructions ? "<team_instructions>\nExtra instructions from the team for this job (the fixed rules win if anything here conflicts with them):\n" + ctx.instructions + "\n</team_instructions>" : "",
      pageFactsBlock(ctx.sourcePage),
      kwMeta && keywordNotes(kwMeta) ? "<keyword_notes>\n" + keywordNotes(kwMeta) + "\n</keyword_notes>" : "",
      "<today>" + todayStr() + "</today>",
      "<client_profile>\n" + profileBlock(c) + "\n</client_profile>",
      "<existing_pages>\nThe client's live pages. Do not duplicate any of them; link to them where relevant.\n" + pagesBlock(c) + "\n</existing_pages>",
      "<other_assets>\nOther keywords already produced for this client. This asset must be clearly different from them, and may link to them.\n" + othersBlock(c, others) + "\n</other_assets>",
    ].filter(Boolean).join("\n\n");
  }

  function banList(c, settings) {
    const house = House.get(settings || null).bannedPhrases;
    return Array.from(new Set([...house, ...asArray(c.bannedPhrases)].map((s) => String(s).trim()).filter(Boolean)));
  }

  function templateFor(t) {
    const type = typeof t === "string" ? Types.get(t).kbTemplate : t.kbTemplate;
    if (type === "landing") return KBX.tplLanding;
    if (type === "article") return KBX.tplLanding + "\n\n" + KBX.tplFaq;
    if (type === "faq") return KBX.tplFaq;
    if (type === "local") return KBX.tplDirectory + "\n\nGoogle Business Profile and local rules from the 2026 guidance:\n" + KBX.aeoLocal;
    return "";
  }

  const FMT = {
    titleTag: "(one line)", metaDescription: "(one line)", slug: "(one line, for example /services/keyword-slug)", h1: "(one line, identical to the H1 in the markdown)",
    primaryKeyword: "(one line: the exact target keyword)", secondaryKeywords: "(0-2 close variants, one per line)",
    internalLinks: "(one per line: anchor text | target URL from the existing pages or other assets, or \"idea: short description\" for a page that does not exist yet)",
    images: "(one per line: placement | what the photo shows | alt text)",
    schema: "(a JSON array of JSON-LD objects, each with \"@context\": \"https://schema.org\"; [] if none. Valid JSON only: double quotes, no comments, no trailing commas.)",
    schemaNotes: "(notes about schema that must stay outside the JSON, or empty)",
    markdown: "(the complete body in Markdown, starting with the single # H1. Use ## and ### headings, paragraphs, - lists, 1. lists, pipe tables and [text](https://...) links only. No images, no HTML, no code blocks.)",
    changes: "(one per line: area | before | after | why. area is one of title, meta, h1, headings, body, schema, links. before and after are short quotes or summaries of the existing page and your version; why is the reason in a few words. List every meaningful change against the EXISTING page.)",
  };
  function outputFormat(t, withChanges) {
    t = t || Types.get("landing");
    const off = (f) => (t.lintProfile === "none" || !t.builtin) && ["titleTag", "metaDescription", "slug", "h1", "internalLinks", "images", "schema"].includes(f) && !t.fields.includes(f);
    const order = withChanges ? FIELD_ORDER.concat(["changes"]) : FIELD_ORDER;
    return [
      "Return the asset in this exact plain-text format and nothing else. No preamble, no code fence around the whole answer, no commentary after it.",
      "Each field starts with a marker line of the form ===FIELD:name=== and runs until the next marker line. Write all fields in this order, even when one is empty, and finish with a line containing only ===END===.",
      "",
      ...order.flatMap((f) => ["===FIELD:" + f + "===", off(f) ? (f === "schema" ? "[]" : "(leave empty: this asset type has no " + FIELD_WORDS[f] + ")") : FMT[f]]),
      "===END===",
    ].join("\n");
  }
  /** Fixed guardrails first, then the editable house rules, the banned list, then custom instructions. */
  function rules(c, settings, ctx) {
    const H = House.get(settings || null);
    const bans = banList(c, settings);
    const o = House.overrides(c);
    const pageFacts = ctx && ctx.sourcePage ? " and on the client's existing page shown in <existing_page>" : "";
    const fixed = FIXED_RULES.map((r) => r.replace("{pageFacts}", pageFacts));
    const house = String(H.writerRules).split("\n").map((x) => x.replace(/^\s*\d+[.)]\s*/, "").trim()).filter(Boolean);
    const lines = [...fixed, PRECEDENCE, ...house, "None of these banned words or phrases (case-insensitive; * stands for any words): " + bans.join(", ") + "."];
    const out = ["Fixed rules (always apply):"];
    lines.forEach((r, i) => { if (i === fixed.length + 1) out.push("House rules:"); out.push((i + 1) + ". " + r); });
    const custom = [];
    if (String(o.writerInstructions || "").trim()) custom.push("For this client: " + String(o.writerInstructions).trim());
    if (ctx && ctx.instructions) custom.push("For this job: follow <team_instructions> in the brief.");
    if (custom.length) out.push("Custom instructions (the fixed rules above win if anything here conflicts with them):", ...custom.map((x) => "- " + x));
    return out.join("\n");
  }

  function writer(ctx, settings) {
    const c = ctx.client, t = ctx.typeRec || Types.get(ctx.type), label = t.name.toLowerCase();
    return [
      "You are a senior SEO copywriter at a local-marketing agency. You are writing one " + label + " for " + (c.name || "a client") + ", a real business, in that business's own voice: the way its owner would explain things to a customer who is about to hire someone. You work only from the facts supplied below. A strict editor and automatic checks will score your draft out of 10, and a person will fact-check it before it is published.",
      PRECEDENCE,
      "Read the brief first: it holds the target keyword, exactly what this asset type must contain, today's date, the client profile (your only source of facts), the client's existing pages and the other assets already written for this client. Then read the agency playbook, the template for this asset type and the 2026 SEO/AEO rules. Then write the complete asset in the output format, obeying the rules at the end.",
      "<brief>\n" + brief(ctx) + "\n</brief>",
      "<playbook>\n" + KB.playbook + "\n</playbook>",
      templateFor(t) ? "<template>\n" + templateFor(t) + "\n</template>" : "",
      "<aeo_rules>\n" + KBX.aeoRules + "\n</aeo_rules>",
      "<output_format>\n" + outputFormat(t, false) + "\n</output_format>",
      "<rules>\n" + rules(c, settings, ctx) + "\n</rules>",
      "Write the complete " + label + " for the keyword \"" + ctx.keyword + "\" now, in the output format, starting with the line ===FIELD:titleTag===.",
    ].filter(Boolean).join("\n\n");
  }

  function reviewSchema(extra, inferKeyword) {
    return [
      "{",
      "  \"scores\": {\"grammar\": number, \"accuracy\": number, \"human\": number, \"seo\": number, \"aeo\": number" + extra.map((x) => ", \"" + x.key + "\": number").join("") + "},",
      "  \"overall\": number,",
      "  \"issues\": [{\"criterion\": \"grammar\"|\"accuracy\"|\"human\"|\"seo\"|\"aeo\"" + extra.map((x) => "|\"" + x.key + "\"").join("") + ", \"severity\": \"high\"|\"medium\"|\"low\", \"quote\": string, \"fix\": string}],",
      "  \"inventedClaims\": [string],",
      "  \"missingFacts\": [string],",
      "  \"clientFactsUsed\": [string],",
      inferKeyword ? "  \"inferredKeyword\": string," : null,
      "  \"verdict\": string",
      "}",
    ].filter((x) => x != null).join("\n");
  }
  const REVIEW_SCHEMA = reviewSchema([], false);
  const SCORING = "How to score:\n- Each criterion is a number from 0 to 10 with at most one decimal. A typical competent first draft is a 6; 9 or more means a senior editor would publish it with no changes. Do not round up.\n- accuracy: any fact, number, name, credential, price, year or claim that cannot be traced to the client profile{pageFacts} is an invented claim. List each one in inventedClaims and as a high-severity accuracy issue. Any material invention means accuracy is 5 or lower.\n- Placeholders in the form [ADD: ...] are the writer correctly flagging a missing fact. Do not count them as invented claims or as accuracy errors. List the fact each one needs in missingFacts.\n- human: penalise every AI tell you find, including em dashes, contrast constructions (\"it's not X, it's Y\", \"don't X, do Y\"), banned words, stacked triplets, generic openers and closers, uniform rhythm, and paragraphs that could sit on any competitor's site unchanged.\n- seo: check the asset against the asset type's requirements in the brief (keyword placement, title, meta, slug, headings, internal links, alt text, schema validity and allowed types). Check that it is specific to this keyword: if the city or service were swapped, would it read as a doorway page?\n- aeo: would Google AI Overviews, ChatGPT or Perplexity lift an answer from it, and would they name this business? Look for answer-first openings, question headings customers really ask, self-contained answers, explicit entities.\n- clientFactsUsed: list every specific fact from the client profile that appears in the text (a named client result, a number, a named person, a process step, a place served, a differentiator). Generic statements do not count. If there are fewer than three, add a high-severity accuracy issue saying the asset needs more client-specific facts.\n- issues: list every problem, most serious first. quote is the exact offending text copied from the asset (at most 200 characters; empty only for something missing). fix is the concrete replacement text or a precise instruction. high = blocks publishing; medium = clearly weakens the asset; low = polish.\n- missingFacts: facts the team should add to the client profile to make this asset stronger.\n- verdict: at most 40 words.";

  /** opts: {auditFindings: string, inferKeyword: bool, existingPage: bool} */
  function reviewer(ctx, assetText, settings, opts = {}) {
    const H = House.get(settings || null);
    const o = House.overrides(ctx.client);
    const extra = H.extraCriteria;
    const pageFacts = ctx.sourcePage ? " or to the client's existing page in <existing_page>" : "";
    return [
      H.reviewPrompt,
      PRECEDENCE,
      extra.length ? "Also score these extra criteria from the agency, each out of 10 like the five above; they count in the overall mean:\n" + extra.map((x) => "- " + x.key + " (" + x.name + "): " + (x.description || x.name)).join("\n") : "",
      String(o.reviewerInstructions || "").trim() ? "Extra review instructions for this client (the scoring rules below still apply):\n" + String(o.reviewerInstructions).trim() : "",
      opts.existingPage ? "This is the client's EXISTING live page as it stands today, captured before any rewrite. Review it exactly like a draft, with the same rubric and the same strictness; this score is the page's \"Before\" score. The automatic audit findings for the page are listed in <audit_findings>." : "You are seeing this asset cold. The brief below says what the asset was supposed to be: the target keyword, the asset type with its required shape, length and schema, and the client profile. The client profile (including its site text) is the only source of truth for facts. The rubric below shows what separates a 9 from a 6 on each criterion.",
      opts.inferKeyword ? "The team did not choose a target keyword. First infer the one search query this page is currently built to rank for (from its title, H1, headings and copy), return it as inferredKeyword in the searcher's words, and review the page against that query." : "",
      SCORING.replace("{pageFacts}", pageFacts),
      "Return only one JSON object, with no prose before or after it, matching this schema:\n" + reviewSchema(extra, !!opts.inferKeyword),
      "<brief>\n" + brief(ctx) + "\n</brief>",
      "<rubric>\n" + KBX.rubric + "\n</rubric>",
      opts.auditFindings ? "<audit_findings>\n" + opts.auditFindings + "\n</audit_findings>" : "",
      "<draft>\n" + assetText + "\n</draft>",
      "Review the draft now and return the JSON object.",
    ].filter(Boolean).join("\n\n");
  }

  /** opts: {instructed: bool (team instructions instead of a review), limitFields: [..], withChanges: bool} */
  function reviser(ctx, assetText, issuesText, settings, opts = {}) {
    const c = ctx.client, t = ctx.typeRec || Types.get(ctx.type), label = t.name.toLowerCase();
    const how = opts.instructed
      ? "How to revise:\n- The team wrote the changes they want in <review>. Make exactly those changes.\n- Keep everything else as it is, word for word, unless a change requires a small knock-on edit.\n" + (opts.limitFields && opts.limitFields.length ? "- Change ONLY these fields: " + opts.limitFields.join(", ") + ". Copy every other field unchanged.\n" : "") + "- Do not introduce any new claim, number, name or fact. Only facts in the client profile" + (ctx.sourcePage ? " and the existing page" : "") + " may appear. Where the team asks for a fact the profile lacks, insert [ADD: what is needed].\n- The fixed rules below still apply; if an instruction conflicts with them, follow the rules.\n- Return the complete asset in the output format, every field, including fields you did not change."
      : "How to revise:\n- Fix every issue listed in <review>. Each issue quotes the exact text and says how to fix it.\n- Keep everything that was not flagged. Do not rewrite good sentences for the sake of it.\n- Do not introduce any new claim, number, name or fact. Only facts in the client profile" + (ctx.sourcePage ? " and the existing page" : "") + " may appear.\n- Replace every invented claim with an [ADD: what is needed] placeholder, or cut it.\n- Where the editor asks for a fact that the profile does not contain, insert [ADD: what is needed]. Never make the fact up.\n- Where a fix would break a rule below or contradict the client profile, follow the rules and the profile instead and fix the underlying problem another way.\n- Where an issue says the asset reads like a variant of another asset, rewrite the flagged sections around what is specific to this keyword (its service, place, audience and the profile facts that fit it), so that little of the wording could be shared with the other asset.\n" + (ctx.sourcePage ? "- This asset improves an existing live page: keep its URL slug exactly as it is, and in the changes field list every meaningful change against the existing page (not against the previous draft).\n" : "") + "- Return the complete asset in the output format, every field, including fields you did not change.";
    return [
      "You are a senior SEO copywriter at a local-marketing agency revising one " + label + " for " + (c.name || "a client") + ", a real business, in that business's own voice. " + (opts.instructed ? "The team has asked for specific changes to the current version." : "A strict editor and automatic checks reviewed the current draft. Your job is to return a corrected, complete asset that fixes every issue they found."),
      PRECEDENCE,
      how,
      "<brief>\n" + brief(ctx) + "\n</brief>",
      "<playbook>\n" + KB.playbook + "\n</playbook>",
      templateFor(t) ? "<template>\n" + templateFor(t) + "\n</template>" : "",
      "<aeo_rules>\n" + KBX.aeoRules + "\n</aeo_rules>",
      "<draft>\n" + assetText + "\n</draft>",
      "<review>\n" + (opts.instructed ? "Changes the team wants:\n" : "") + issuesText + "\n</review>",
      "<output_format>\n" + outputFormat(t, !!opts.withChanges) + "\n</output_format>",
      "<rules>\n" + rules(c, settings, ctx) + "\n</rules>",
      "Return the complete revised " + label + " now, in the output format, starting with the line ===FIELD:titleTag===.",
    ].filter(Boolean).join("\n\n");
  }

  /** Rewrite an existing live page (improve job, step 2). */
  function improver(ctx, pageText, reviewText, settings) {
    const c = ctx.client, t = ctx.typeRec || Types.get(ctx.type), label = t.name.toLowerCase();
    const sp = ctx.sourcePage || {};
    return [
      "You are a senior SEO at a local-marketing agency improving one EXISTING live page for " + (c.name || "a client") + ", a real business, in that business's own voice. You are not writing a new page: you are making the page that already exists rank and convert better, the way a careful senior SEO would. The result is a complete " + label + " for the target keyword.",
      PRECEDENCE,
      "<improve_task>\nHow to improve the page:\n- Preserve every true fact, number, name and claim on the existing page. Facts on the existing page count as allowed facts alongside the client profile. Do not mark anything new as fact: where the page needs a fact that neither source has, write [ADD: what is needed].\n- Keep what already works: sections, sentences and headings that are accurate, specific and on-topic stay, lightly edited at most.\n- Fix everything the review and the automatic audit found (listed in <existing_page_review>).\n- Restructure the page into the asset type in the brief (" + t.name + "), keeping the existing material wherever it fits that structure.\n- Keep the URL slug exactly as it is (" + (Url.path(sp.url) || "/") + "). Changing a URL loses rankings. If the slug is genuinely broken, keep it anyway in the slug field and list the better slug in the changes field as area links with the note \"recommended new slug, needs a 301 redirect\".\n- In the changes field, list every meaningful change against the existing page: title, meta, H1, headings, body sections, schema and links, each with a short reason.\n</improve_task>",
      "<brief>\n" + brief(ctx) + "\n</brief>",
      "<playbook>\n" + KB.playbook + "\n</playbook>",
      templateFor(t) ? "<template>\n" + templateFor(t) + "\n</template>" : "",
      "<aeo_rules>\n" + KBX.aeoRules + "\n</aeo_rules>",
      "<existing_page_as_asset>\n" + pageText + "\n</existing_page_as_asset>",
      "<existing_page_review>\n" + reviewText + "\n</existing_page_review>",
      "<output_format>\n" + outputFormat(t, true) + "\n</output_format>",
      "<rules>\n" + rules(c, settings, ctx) + "\n</rules>",
      "Return the complete improved page for the keyword \"" + ctx.keyword + "\" now, in the output format, starting with the line ===FIELD:titleTag===.",
    ].filter(Boolean).join("\n\n");
  }

  function continuation() {
    return "Your previous answer was cut off before it finished. Continue writing from exactly where it stopped, starting right after the last complete sentence. Do not repeat anything already written, do not restart the field markers that are already complete, and do not add commentary. Keep the same format and finish with the line ===END===.";
  }

  const FOCUS = {
    services: "services: [service] company / services / contractor, [service] for [audience], narrow sub-services",
    locations: "locations: [service] + each real service area (only where the profile gives something specific to say about that place)",
    audiences: "audiences: [service] for [plural group or decision maker] taken from the profile's audience list",
    comparisons: "comparisons and cost: middle-of-funnel commercial questions a buyer asks right before hiring (cost, timeline, how to choose, X vs Y, what to expect, permits), for article or faq assets",
    questions: "questions: the questions customers ask before hiring, for faq answer packs (never standalone how-to or definition pages)",
  };
  function keywordSuggest(c, opts) {
    const existing = asArray(c.keywords).map((k) => "- " + k.keyword + (k.assetType ? " (" + k.assetType + ")" : "")).join("\n") || "[none yet]";
    const focus = (opts.focus && opts.focus.length ? opts.focus : Object.keys(FOCUS)).map((f) => "- " + FOCUS[f]).join("\n");
    return [
      "You are the SEO strategist at a local-marketing agency, building a keyword plan for one client with the agency's compact-keywords method. You have no search-volume or difficulty data, so you work only from the client profile and the method below; the team will check volume and difficulty in their own tools before building pages.",
      PRECEDENCE,
      "What to do:\n- Follow the keyword method below: inventory what the business can be the answer to, expand with the course patterns, collapse duplicates, label the funnel stage honestly, and set priority.\n- Return 25-40 keywords as the searcher would type them (lowercase, no punctuation except where searchers use it).\n- Bottom of funnel comes first: the searcher names the solution plus a qualifier and wants a provider now. Middle of funnel means comparing options (cost, timeline, how to choose, X vs Y, what to expect, permits or rules, best/top/reviews). Top of funnel means learning (what is, how to, why, tips, benefits, definitions). Never include top-of-funnel keywords: the agency does not build website pages for them.\n- Only suggest services, audiences and places the profile actually supports. Location keywords only for places listed in the service areas, and only where a page could say something specific about that place; a city-swap list is a doorway risk.\n- One search intent per keyword. If two phrasings would show the same results, prefer returning one. If you return both, set sameIntentAs on the second to the first keyword's exact text. Also set sameIntentAs when a suggestion has the same intent as one of the client's existing keywords.\n- cannibalizes: if one of the client's existing pages already targets this intent, put that page's URL; otherwise an empty string.\n- Do not repeat any keyword in the existing keyword list.\n- assetType: \"landing\" for bottom-of-funnel service, service + place, service + audience and \"best X in Y\" keywords. \"article\" only for a middle-of-funnel commercial question a buyer asks right before hiring, and only when the profile holds first-hand facts to answer it (name those facts in the rationale); otherwise do not suggest it. \"faq\" for a service topic whose pre-hire questions deserve an answer pack (at most one per main service). \"local\" for a service + area that warrants Google Business Profile and directory copy (one to three at most).\n- priority: 1 = do first (exactly what the business sells, unambiguous bottom-of-funnel intent, high-leverage group or decision-maker audience, true local fit) to 5 = later (looser fit, mixed intent, likely dominated by directories or high-authority sites).\n- rationale: at most 20 words, specific to this client.\n- pattern: the course pattern used, for example \"service + city\", \"service + audience\", \"service + business noun\", \"condition\", \"alternative\", \"niche sub-case\", \"commercial question\".",
      "Focus on these areas:\n" + focus,
      opts.seeds ? "Seed ideas from the team (use them as starting points, apply the same rules):\n" + opts.seeds : "",
      "Return only a JSON array, no prose before or after it. Each item:\n{\"keyword\": string, \"pattern\": string, \"funnel\": \"bottom\"|\"middle\", \"intent\": string, \"assetType\": \"landing\"|\"article\"|\"faq\"|\"local\", \"priority\": 1-5, \"rationale\": string, \"cannibalizes\": string, \"sameIntentAs\": string}",
      "<client_profile>\n" + profileBlock(c) + "\n</client_profile>",
      "<existing_pages>\n" + pagesBlock(c) + "\n</existing_pages>",
      "<existing_keywords>\n" + existing + "\n</existing_keywords>",
      "<keyword_method>\n" + KB.keywords + "\n</keyword_method>",
      "<playbook>\n" + KBX.playbookKeywords + "\n</playbook>",
      "<aeo_rules>\n" + KBX.aeoScaled + "\n</aeo_rules>",
      "Return the JSON array now.",
    ].filter(Boolean).join("\n\n");
  }

  const EXTRACT_FIELDS = {
    name: "string", website: "string", industry: "string", description: "string (2-3 sentences built only from the text)",
    services: "array of strings", serviceAreas: "array of strings", audience: "array of strings", address: "string", phone: "string", email: "string",
    founders: "array of strings, each 'Name (Role, credentials)'", yearsInBusiness: "string", differentiators: "array of strings",
    proofPoints: "array of strings: real results, numbers, awards, named clients, each with its period or source if the text gives one", tone: "string: how the copy sounds",
  };
  function extract(siteText) {
    return [
      "You are filling in a client profile for an SEO agency from copy pasted from the client's own website. The profile is the only source of facts the agency's writers may use, so accuracy matters more than completeness.",
      "Rules:\n- Extract only facts that are explicitly stated in the pasted text. Do not infer, generalise, embellish or use outside knowledge.\n- Copy numbers, names, prices, dates and periods exactly as written.\n- If the text does not state something, return an empty string or an empty array for that field. An empty field is correct; a guessed field is a serious error.\n- Keep list items short (one fact each).",
      "Return only one JSON object, no prose before or after it, with exactly these keys:\n" + JSON.stringify(EXTRACT_FIELDS, null, 2),
      "<site_text>\n" + String(siteText || "").slice(0, 40000) + "\n</site_text>",
      "Return the JSON object now.",
    ].join("\n\n");
  }

  /* ---- delimiter format: serialize and parse ---- */
  const FIELD_ORDER = ["titleTag", "metaDescription", "slug", "h1", "primaryKeyword", "secondaryKeywords", "internalLinks", "images", "schema", "schemaNotes", "markdown"];
  function serialize(a) {
    const f = a || {};
    const lines = (arr, fn) => (arr || []).map(fn).join("\n");
    const parts = {
      titleTag: f.titleTag || "", metaDescription: f.metaDescription || "", slug: f.slug || "", h1: f.h1 || "",
      primaryKeyword: f.primaryKeyword || "", secondaryKeywords: lines(f.secondaryKeywords, String),
      internalLinks: lines(f.internalLinks, (l) => (l.anchor || "") + " | " + (l.targetUrlOrPageIdea || "")),
      images: lines(f.images, (i) => [i.placement || "", i.description || "", i.altText || ""].join(" | ")),
      schema: (() => { const objs = Lint.parseSchemaBlocks(f.schema); if (objs.every((o) => o.ok)) return JSON.stringify(objs.map((o) => o.obj), null, 2); return (f.schema || []).join("\n---\n"); })(),
      schemaNotes: f.schemaNotes || "", markdown: f.markdown || "",
    };
    return FIELD_ORDER.map((k) => "===FIELD:" + k + "===\n" + parts[k]).join("\n") + "\n===END===";
  }
  function parse(text) {
    const src = String(text || "").replace(/\r\n?/g, "\n").replace(/^\s*```[a-z]*\n/, "").replace(/\n```\s*$/, "");
    const re = /^\s*===\s*FIELD\s*:\s*([A-Za-z0-9_]+)\s*===\s*$/gm;
    const marks = [];
    let m;
    while ((m = re.exec(src))) marks.push({ name: m[1], start: m.index, end: m.index + m[0].length });
    const endM = /^\s*===\s*END\s*===\s*$/m.exec(src);
    const hasEnd = !!endM;
    const raw = {};
    marks.forEach((mk, i) => {
      let stop = i + 1 < marks.length ? marks[i + 1].start : (hasEnd && endM.index > mk.end ? endM.index : src.length);
      raw[mk.name] = src.slice(mk.end, stop).replace(/^\n/, "").replace(/\s+$/, "");
    });
    const one = (s) => String(s || "").split("\n").map((x) => x.trim()).filter(Boolean).join(" ");
    const list = (s) => String(s || "").split("\n").map((x) => x.replace(/^\s*[-*]\s+/, "").trim()).filter(Boolean);
    const out = {
      titleTag: one(raw.titleTag), metaDescription: one(raw.metaDescription), slug: one(raw.slug).replace(/^`|`$/g, ""), h1: one(raw.h1).replace(/^#\s*/, ""),
      primaryKeyword: one(raw.primaryKeyword), secondaryKeywords: list(raw.secondaryKeywords),
      internalLinks: list(raw.internalLinks).map((l) => { const i = l.indexOf("|"); return i < 0 ? { anchor: l, targetUrlOrPageIdea: "" } : { anchor: l.slice(0, i).trim(), targetUrlOrPageIdea: l.slice(i + 1).trim() }; }),
      images: list(raw.images).map((l) => { const p = l.split("|").map((x) => x.trim()); return p.length >= 3 ? { placement: p[0], description: p.slice(1, -1).join(" | "), altText: p[p.length - 1] } : { placement: p[0] || "", description: p[1] || "", altText: p[1] || "" }; }),
      schema: parseSchemaField(raw.schema),
      schemaNotes: String(raw.schemaNotes || "").trim(),
      markdown: String(raw.markdown || "").replace(/^\s*```(?:markdown|md)?\n/, "").replace(/\n```\s*$/, "").trim(),
    };
    if (raw.changes != null) Object.defineProperty(out, "changes", { value: Changes.parseField(raw.changes), enumerable: false, writable: true });
    return { asset: out, complete: hasEnd && marks.some((x) => x.name === "markdown"), fieldsFound: marks.map((x) => x.name) };
  }
  function parseSchemaField(s) {
    let t = String(s || "").trim();
    if (!t) return [];
    t = t.replace(/^```(?:json|ld\+json)?\s*/i, "").replace(/```\s*$/, "").trim();
    try {
      const v = JSON.parse(t);
      const arr = Array.isArray(v) ? v : [v];
      return arr.map((o) => JSON.stringify(o, null, 2));
    } catch (e) {
      return t.split(/\n-{3,}\n|```(?:json)?/).map((x) => x.trim()).filter(Boolean).map((x) => { try { return JSON.stringify(JSON.parse(x), null, 2); } catch (e2) { return x; } });
    }
  }

  return { brief, writer, reviewer, reviser, improver, continuation, keywordSuggest, extract, serialize, parse, profileBlock, banList, typeSpec, rules, outputFormat, reviewSchema, FOCUS, EXTRACT_FIELDS, REVIEW_SCHEMA, get OUTPUT_FORMAT() { return outputFormat(null, false); } };
})();
