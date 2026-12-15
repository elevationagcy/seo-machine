/* ===== sampler: wrapper around the sample capability, plus the mock ===== */
const AI = (() => {
  let impl = null; // {text(input, opts), json(input, opts)}
  function setSample(s) {
    if (!s) { impl = null; return; }
    const textFn = typeof s === "function" ? s : (typeof s.text === "function" ? s.text.bind(s) : typeof s.sample === "function" ? s.sample.bind(s) : null);
    const jsonFn = typeof s.json === "function" ? s.json.bind(s) : null;
    if (!textFn && !jsonFn) { impl = null; return; }
    impl = {
      text: textFn || (async (input, opts) => { const v = await jsonFn(input, opts); return { text: typeof v === "string" ? v : JSON.stringify(v), truncated: false }; }),
      json: jsonFn || (async (input, opts) => { const r = await textFn(input, opts); return parseJsonLoose(typeof r === "string" ? r : r && r.text); }),
    };
  }
  function normError(e, signal) {
    if (signal && signal.aborted) return { code: "aborted", message: "Stopped" };
    if (e && (e.name === "AbortError" || e.code === "aborted" || e.code === "abort")) return { code: "aborted", message: "Stopped" };
    if (e && typeof e === "object") return { code: e.code || "error", message: e.message || String(e.code || "Unknown error"), text: e.text };
    return { code: "error", message: String(e) };
  }
  function parseJsonLoose(t) {
    if (t && typeof t === "object") return t;
    const s = String(t || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    try { return JSON.parse(s); } catch (e) {}
    const a = s.search(/[[{]/);
    const b = Math.max(s.lastIndexOf("}"), s.lastIndexOf("]"));
    if (a >= 0 && b > a) return JSON.parse(s.slice(a, b + 1));
    throw Object.assign(new Error("Could not parse JSON from the model"), { code: "json_parse" });
  }
  const isParseErr = (e) => /parse|json|syntax|invalid/i.test(String((e && (e.code || "")) + " " + (e && e.message || "")));

  async function text(input, opts = {}) {
    if (!impl) throw { code: "unavailable", message: "AI is unavailable in this view" };
    try {
      const r = await impl.text(input, opts);
      if (typeof r === "string") return { text: r, truncated: false };
      return { text: String((r && r.text) || ""), truncated: !!(r && r.truncated) };
    } catch (e) { throw normError(e, opts.signal); }
  }
  /** JSON call with at most one retry when the answer cannot be parsed or fails validation. */
  async function json(input, opts = {}, validate) {
    if (!impl) throw { code: "unavailable", message: "AI is unavailable in this view" };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        let v = await impl.json(input, opts);
        if (typeof v === "string") v = parseJsonLoose(v);
        if (validate) { const err = validate(v); if (err) throw Object.assign(new Error("Invalid JSON shape: " + err), { code: "json_invalid" }); }
        return v;
      } catch (e) {
        const n = normError(e, opts.signal);
        if (attempt === 0 && n.code !== "aborted" && n.code !== "not_granted" && n.code !== "rate_limited" && isParseErr(e)) { console.warn("[ai] JSON problem, retrying once:", n.message); continue; }
        throw n;
      }
    }
  }
  return { setSample, text, json, get available() { return !!impl; }, parseJsonLoose };
})();

/* ---- mock sampler: canned outputs after 200 ms, review scores rising 6.2 -> 8.1 -> 9.2 ---- */
function makeMockSample() {
  const state = { reviews: {}, truncDone: false };
  const SCORES = [
    { grammar: 6.8, accuracy: 6.0, human: 5.8, seo: 6.4, aeo: 6.0 }, // 6.2
    { grammar: 8.4, accuracy: 8.2, human: 7.9, seo: 8.0, aeo: 8.0 }, // 8.1
    { grammar: 9.4, accuracy: 9.2, human: 9.0, seo: 9.3, aeo: 9.1 }, // 9.2
    { grammar: 9.5, accuracy: 9.4, human: 9.2, seo: 9.4, aeo: 9.5 }, // 9.4
  ];
  const wait = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); rej({ code: "aborted", message: "Stopped" }); }, { once: true });
  });
  const pick = (p, re) => { const m = re.exec(p); return m ? m[1].trim() : ""; };
  const listAfter = (p, key) => { const m = new RegExp("^" + key + " \\(.*\\):\\n((?:- .*\\n?)+)", "m").exec(p); return m ? m[1].trim().split("\n").map((x) => x.replace(/^- /, "")) : []; };
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const titleCase = (s) => s.replace(/\b([a-z])([a-z]*)/g, (m, a, b) => (["and", "for", "in", "of", "the", "to", "a"].includes(m) ? m : a.toUpperCase() + b)).replace(/^./, (c) => c.toUpperCase());
  function info(p) {
    return {
      kw: pick(p, /<keyword>([\s\S]*?)<\/keyword>/),
      type: pick(p, /Asset type: ([\w-]+)/) || "landing",
      improve: p.includes("<existing_page>"), pageUrl: pick(p, /<existing_page>[\s\S]*?^URL: (.*)$/m), pageH1: pick(p, /<existing_page>[\s\S]*?^H1: (.*)$/m),
      name: pick(p, /^name \(Business name\): (.*)$/m) || "The business",
      site: (pick(p, /^website \(Website\): (.*)$/m) || "https://example.com").replace(/\[not provided\]/, "https://example.com"),
      areas: listAfter(p, "serviceAreas"), services: listAfter(p, "services"), proofs: listAfter(p, "proofPoints"), diffs: listAfter(p, "differentiators"),
      founders: listAfter(p, "founders"),
    };
  }
  function meta(kw, name, area) {
    let m = cap(kw) + " from " + name + ", one in-house team serving " + area + ". See real client numbers, then book a free call.";
    if (m.length > 155) m = cap(kw) + " from " + name + ". See real client numbers and book a free call.";
    while (m.length < 112) m = m.replace(" then book", " then book a short, no-pitch");
    return m.slice(0, 155);
  }
  function asset(i, version) {
    const { kw, type, name, site } = i;
    const area = i.areas[0] || "your area", area2 = i.areas[1] || area;
    const proof1 = i.proofs[2] || i.proofs[0] || "[ADD: a client result]", proof2 = i.proofs[4] || i.proofs[1] || "[ADD: a second result]";
    const diff1 = i.diffs[0] || "[ADD: differentiator]", diff2 = i.diffs[2] || "[ADD: second differentiator]";
    const founder = (i.founders[0] || "").split(" (")[0];
    const slugBase = slugify(kw, 8);
    const contact = site.replace(/\/+$/, "") + "/contact";
    const flaw = version === 0;
    let title = titleCase(kw) + " | Free Strategy Call | " + name;
    if (title.length > 60) title = titleCase(kw) + " | " + name;
    const schemaLocal = [
      { "@context": "https://schema.org", "@type": "ProfessionalService", name, url: site, areaServed: i.areas },
      { "@context": "https://schema.org", "@type": "Service", serviceType: kw, provider: { "@type": "ProfessionalService", name }, areaServed: i.areas },
      { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [{ "@type": "ListItem", position: 1, name: "Home", item: site }, { "@type": "ListItem", position: 2, name: titleCase(kw), item: site.replace(/\/+$/, "") + "/services/" + slugBase }] },
    ];
    let f;
    if (type === "landing") {
      f = {
        titleTag: title, metaDescription: meta(kw, name, area), slug: "/services/" + slugify(kw, 6), h1: titleCase(kw),
        images: [{ placement: "hero, below the CTA", description: "The team reviewing a client's lead report at the Glendale office", altText: kw + " team reviewing a lead report" },
          { placement: "section 2", description: "Whiteboard of the four-step process", altText: "Four-step marketing process on a whiteboard" }],
        schema: schemaLocal.map((o) => JSON.stringify(o, null, 2)),
        markdown: [
          "# " + titleCase(kw), "",
          cap(kw) + " is what " + name + " provides for owner-led service companies in " + area + ".",
          "One small in-house team runs the ads, search, content and follow-up against a single revenue target" + (flaw ? " — so nothing falls between vendors." : "."),
          "Work starts with a free 30-minute call about your numbers.", "",
          "[Book a free strategy call](" + contact + ")", "",
          "## Who is this service for?", "",
          "Owners with a strong reputation and no repeatable way to bring in new customers.",
          "Most clients sell a high-ticket service, with a ticket above $1,000 or a lifetime value above $3,000.", "",
          "- Home service companies such as ADU builders and remodelers",
          "- Multi-location brands that need one view of every lead",
          "- Referral-dependent firms ready to add a paid channel", "",
          "## How does the work start?", "",
          "It starts with an audit of the whole customer journey.",
          "Then the team builds what is missing, deploys the channels together and refines them every week.",
          (flaw ? "It's not just ads, it's a seamless system." : "Clients rarely need every service at once."),
          "Most engagements begin with the two or three areas losing the most money.", "",
          "## What results have clients seen?", "",
          proof1 + ".", "",
          proof2 + ".", "",
          "Figures come from the client accounts and cover the periods shown.", "",
          "## What makes this team different?", "",
          diff1 + ".",
          diff2 + ".",
          "You keep ownership of the ad accounts, creative, funnels and CRM.", "",
          "## Where does the team work?", "",
          "The office is in Glendale, and most clients sit between " + area + " and " + area2 + ".",
          "Phone: [ADD: business phone number]", "",
          "## Frequently asked questions", "",
          "### How long before leads come in?", "", "Paid channels can produce leads in the first weeks. Search work compounds over several months.", "",
          "### Do I keep my accounts if we stop?", "", "Yes. Every account, asset and audience stays in your name.", "",
          "### Is the first call really free?", "", "Yes. It is a 30-minute review of your numbers with a straight answer on fit.", "",
          "### Who will I speak to first?", "", (founder ? founder + " takes every first strategy call." : "[ADD: who takes the first call]"), "",
          "[Book a free strategy call](" + contact + ")",
        ].join("\n"),
      };
    } else if (type === "article") {
      const para = (n) => Array.from({ length: n }, (_, j) => "Point " + (j + 1) + " about " + kw.split(" ").slice(-2).join(" ") + " for local owners is covered with figures from real accounts in reporting period " + (j + 1) + ".").join(" ");
      f = {
        titleTag: (titleCase(kw) + " | " + name).slice(0, 60), metaDescription: meta(kw, name, area), slug: "/insights/" + slugify(kw, 6), h1: titleCase(kw),
        images: [{ placement: "after the takeaways", description: "Spend and lead table from a client report", altText: kw + " example report" }],
        schema: [JSON.stringify({ "@context": "https://schema.org", "@type": "Article", headline: titleCase(kw), author: founder ? { "@type": "Person", name: founder } : undefined, publisher: { "@type": "Organization", name }, datePublished: todayStr() }, null, 2), schemaLocal[2] && JSON.stringify(schemaLocal[2], null, 2)],
        markdown: [
          "# " + titleCase(kw), "", founder ? "By " + founder + ", Founder" : "", "",
          "The short answer on " + kw + ": it depends on the ticket size and the channels, and " + name + " shares real account numbers below.",
          (flaw ? "Moreover, results vary — a lot." : "Results vary by offer and market."), "",
          "## Key takeaways", "", "- " + proof1, "- " + proof2, "- Costs are reported with their period and basis", "",
          "## What drives the numbers?", "", para(4), "", para(3), "",
          "## How do the options compare?", "", "| Option | What you get | Typical first step |", "|---|---|---|", "| Single channel | One platform | Audit |", "| Full system | Ads, search, CRM | Strategy call |", "",
          "## What should you ask before hiring?", "", para(4), "", para(4), "",
          "## Frequently asked questions", "", "### How soon will I see results?", "", para(2), "", "### What does it cost?", "", "[ADD: price range the agency is willing to publish]", "", "### Who runs the account?", "", para(2), "",
          "See the [services page](" + site.replace(/\/+$/, "") + "/services) or book a call.",
        ].join("\n"),
      };
      f.schema = f.schema.filter(Boolean);
    } else if (type === "faq") {
      const qa = (q, n) => ["### " + q, "", name + " answers this from its own accounts. " + Array.from({ length: n }, (_, j) => "Detail " + (j + 1) + " on " + kw + " in " + area + " comes from client work and its reporting period.").join(" ")];
      f = {
        titleTag: (titleCase(kw) + " FAQ | " + name).slice(0, 60), metaDescription: meta(kw, name, area), slug: "/faq/" + slugify(kw, 6), h1: titleCase(kw) + ": Questions Answered",
        images: [], schemaNotes: "[ADD: profile URLs for sameAs: Google Business Profile, social profiles, directory listings]",
        schema: [JSON.stringify({ "@context": "https://schema.org", "@type": "Organization", name, url: site }, null, 2)],
        markdown: ["# " + titleCase(kw) + ": Questions Answered", "", cap(kw) + " questions come up on every first call, so " + name + " answers them here.", "",
          "## Cost and timing", "", ...qa("How much does it cost?", 3), "", ...qa("How long does it take?", 3), "", ...qa("Is there a contract?", 3), "",
          "## Process", "", ...qa("What happens on the first call?", 3), "", ...qa("Who does the work?", 3), "", ...qa("Do I keep my accounts?", 3), "",
          "## Fit", "", ...qa("Which businesses are a good fit?", 3), "", ...qa("Which are not?", 3), "", ...qa("Do you work outside " + area + "?", 3), "",
          "## Results", "", ...qa("What results have clients seen?", 3), "", "## About " + name, "", name + " is a marketing team based in Glendale serving " + i.areas.join(", ") + ". " + diff1 + "."].join("\n"),
      };
    } else if (type !== "local") {
      f = {
        titleTag: (titleCase(kw) + " | " + name).slice(0, 60), metaDescription: meta(kw, name, area), slug: "/" + slugify(type) + "/" + slugify(kw, 6), h1: titleCase(kw),
        images: [], schema: [],
        markdown: ["# " + titleCase(kw), "", cap(kw) + " is covered here by " + name + " for owners in " + area + ".", "", "## What the client asked for", "", proof1 + ".", "", "## How the work went", "", diff1 + ". " + diff2 + ".", "", "## Next step", "", "Book a free 30-minute call to review your numbers."].join("\n"),
      };
    } else {
      const words = (n, topic) => Array.from({ length: n }, (_, j) => topic + " detail " + (j + 1) + ".").join(" ");
      f = {
        titleTag: "", metaDescription: "", slug: "", h1: "", images: [], schema: [],
        markdown: ["# Local presence pack: " + kw, "",
          "## Google Business Profile description", "", name + " is a marketing team in Glendale serving " + area + ". " + diff1 + ". " + (flaw ? "We deliver seamless results." : "Call for a free 30-minute review."), "",
          "## GBP service description", "", cap(kw) + " from " + name + ": one in-house team for ads, search and CRM.", "",
          "## GBP posts", "",
          ...[1, 2, 3, 4].flatMap((n) => ["### Post " + n, "", words(40, "Post " + n + " covers " + kw), "", "CTA button: Learn more", ""]),
          "## Directory listing descriptions", "",
          "### Short (about 150 characters)", "", (name + " runs ads, SEO and content for service businesses in " + area + ". Free 30-minute strategy call.").slice(0, 150), "",
          "### Medium (about 350 characters)", "", (name + " is a Glendale marketing team for service businesses across " + i.areas.join(", ") + ". It runs Meta and Google ads, local SEO, content and CRM as one in-house team and tracks results to closed revenue. Clients own their ad accounts and data. Book a free 30-minute strategy call to review your numbers."), "",
          "### Long (about 750 characters)", "", (name + " is a Glendale marketing team for service businesses across " + i.areas.join(", ") + ". " + i.services.slice(0, 5).join(". ") + ". " + diff1 + ". " + diff2 + ". Clients own their accounts. Book a free call to review your numbers.").slice(0, 760), "",
          "## Review request prompts", "",
          "1. Thanks for working with us. If you have a minute, an honest Google review helps other owners decide. Mentioning the service and your city is welcome if you like.",
          "2. Would you share your honest experience on Google? A sentence about what we worked on is plenty.",
          "3. Your feedback helps us improve. Please leave an honest review on our Google profile.",
          "4. If you are comfortable, tell other owners in your city what working with us was like.",
          "5. Here is our Google review link. Any honest feedback, positive or critical, is welcome.",
        ].join("\n"),
      };
    }
    if (i.improve && i.pageUrl) { try { f.slug = window.__MOCK_IMPROVE_SLUG__ || new URL(i.pageUrl).pathname; } catch (e) {} }
    return Object.assign({ primaryKeyword: kw, secondaryKeywords: [], internalLinks: [{ anchor: "Services", targetUrlOrPageIdea: site.replace(/\/+$/, "") + "/services" }], schemaNotes: "" }, f);
  }
  function changesField(i) {
    return "===FIELD:changes===\n" + [
      "title | " + (i.pageH1 || "old title") + " | " + titleCase(i.kw) + " | put the keyword first",
      "h1 | " + (i.pageH1 || "old H1") + " | " + titleCase(i.kw) + " | slogan H1 replaced with the keyword",
      "body | thin intro | answer-first intro naming the business and area | intro now answers the search",
      "links | " + (i.pageUrl || "/") + " | /services/" + slugify(i.kw, 6) + " | recommended new slug, needs a 301 redirect",
    ].join("\n") + "\n";
  }
  function suggest(p) {
    const svcs = listAfter(p, "services").map((s) => s.split(" (")[0].toLowerCase()).slice(0, 8);
    const areas = listAfter(p, "serviceAreas").map((s) => s.toLowerCase()).slice(0, 3);
    const out = [];
    const add = (keyword, extra) => out.push(Object.assign({ keyword, pattern: "service + city", funnel: "bottom", intent: "Find a provider for " + keyword, assetType: "landing", priority: 2, rationale: "Matches a listed service and a listed service area.", cannibalizes: "", sameIntentAs: "" }, extra));
    svcs.forEach((s, i) => {
      add(s + " agency " + (areas[0] || "near me"), { priority: i < 3 ? 1 : 2 });
      if (areas[1]) add(s + " agency " + areas[1], { priority: 3 });
      add(s + " for home service businesses", { pattern: "service + audience", priority: 1 });
    });
    if (svcs[0]) add("best " + svcs[0] + " agency in " + (areas[0] || "town"), { sameIntentAs: svcs[0] + " agency " + (areas[0] || "near me"), priority: 2 });
    if (svcs[1]) add("how much does " + svcs[1] + " management cost", { funnel: "middle", assetType: "article", pattern: "commercial question", priority: 3, rationale: "Buyers ask this before hiring; profile has spend and cost-per-lead figures." });
    if (svcs[2]) add(svcs[2] + " questions", { funnel: "middle", assetType: "faq", pattern: "commercial question", priority: 3 });
    if (svcs[0]) add(svcs[0] + " services " + (areas[2] || areas[0] || ""), { assetType: "local", priority: 4 });
    add("what is marketing", { funnel: "top", assetType: "article", priority: 5, rationale: "Top of funnel, should be dropped." });
    return out;
  }
  async function stream(text, opts) {
    const n = 4;
    for (let k = 1; k <= n; k++) {
      await wait(50, opts.signal);
      if (opts.onText) { const cut = Math.round((text.length * k) / n); try { opts.onText({ text: text.slice(0, cut), delta: text.slice(Math.round((text.length * (k - 1)) / n), cut) }); } catch (e) {} }
    }
  }
  function checkRateLimit() { if (window.__MOCK_RATE_LIMIT_ONCE__) { window.__MOCK_RATE_LIMIT_ONCE__ = false; throw { code: "rate_limited", message: "Rate limited (mock)" }; } }

  async function sample(input, opts = {}) {
    checkRateLimit();
    const msgs = Array.isArray(input) ? input : [{ role: "user", content: String(input) }];
    const p = String(msgs[0].content || "");
    if (msgs.length > 1 && msgs.some((m) => m.role === "assistant")) { // continuation after truncation
      const full = state.truncFull || "";
      const partial = String(msgs.find((m) => m.role === "assistant").content || "");
      const rest = full.slice(partial.length);
      await stream(rest, opts);
      return { text: rest, truncated: false };
    }
    const i = info(p);
    const key = i.kw + "|" + i.type;
    const isRevise = p.includes("<review>");
    if (!isRevise) state.reviews[key] = 0;
    const version = isRevise ? 1 : 0;
    let text = Prompts.serialize(asset(i, version));
    if (p.includes("===FIELD:changes===")) text = text.replace("===END===", changesField(i) + "===END===");
    if (!isRevise && window.__MOCK_TRUNCATE__ && !state.truncDone) {
      state.truncDone = true; state.truncFull = text;
      const cut = text.slice(0, Math.floor(text.length * 0.6));
      await stream(cut, opts);
      return { text: cut, truncated: true };
    }
    await stream(text, opts);
    return { text, truncated: false };
  }
  sample.json = async function (input, opts = {}) {
    checkRateLimit();
    const p = Array.isArray(input) ? String(input[input.length - 1].content) : String(input);
    await wait(200, opts.signal);
    if (p.includes("<site_text>")) {
      const st = pick(p, /<site_text>([\s\S]*?)<\/site_text>/);
      const email = (st.match(/[\w.+-]+@[\w-]+\.[\w.]+/) || [""])[0];
      const phone = (st.match(/\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}/) || [""])[0];
      return { name: "", website: "", industry: "", description: st.split(/(?<=\.)\s/)[0] || "", services: [], serviceAreas: [], audience: [], address: "", phone, email, founders: [], yearsInBusiness: "", differentiators: ["Extracted differentiator (mock)"], proofPoints: [], tone: "" };
    }
    if (p.includes("<keyword_method>")) return suggest(p);
    if (p.includes("<rubric>") && p.includes("EXISTING live page as it stands today")) {
      const i = info(p);
      const sc = { grammar: 6.0, accuracy: 6.5, human: 4.8, seo: 4.4, aeo: 4.3 };
      const extra = Array.from(p.matchAll(/^- (extra\d) \(/gm)).map((m) => m[1]);
      extra.forEach((k) => { sc[k] = 5.0; });
      return { scores: sc, overall: 5.2, issues: [{ criterion: "seo", severity: "high", quote: i.pageH1 || "", fix: "Put the target keyword in the H1." }, { criterion: "aeo", severity: "medium", quote: "", fix: "Open with a direct answer naming the business and city." }],
        inventedClaims: [], missingFacts: ["Business phone number"], clientFactsUsed: ["Four-step process", "Clients own their accounts", "Free 30-minute strategy call"],
        inferredKeyword: p.includes("inferredKeyword") ? "meta ads agency los angeles" : undefined, verdict: "Slogan headings and a thin intro; the facts are real." };
    }
    if (p.includes("<rubric>")) {
      const i = info(p);
      const key = i.kw + "|" + i.type;
      const n = state.reviews[key] || 0;
      state.reviews[key] = n + 1;
      const scores = Object.assign({}, SCORES[Math.min(n, SCORES.length - 1)]);
      for (const m of p.matchAll(/^- (extra\d) \(/gm)) scores[m[1]] = scores.grammar;
      const mean = round1((scores.grammar + scores.accuracy + scores.human + scores.seo + scores.aeo) / 5);
      const draft = pick(p, /<draft>([\s\S]*?)<\/draft>/);
      const issues = [];
      if (/—/.test(draft)) issues.push({ criterion: "human", severity: "high", quote: "— so nothing falls between vendors.", fix: "Use a full stop: 'One team runs everything. Nothing falls between vendors.'" });
      if (n === 0) issues.push({ criterion: "accuracy", severity: "high", quote: "", fix: "Add the period for each result." });
      if (n <= 1) issues.push({ criterion: "aeo", severity: "medium", quote: "## Who is this service for?", fix: "Open the section with a one-sentence direct answer." });
      issues.push({ criterion: "seo", severity: "low", quote: "", fix: "Consider one more internal link to a case study." });
      return {
        scores, overall: mean, issues,
        inventedClaims: n === 0 ? ["Mock invented claim for testing"] : [],
        missingFacts: ["Business phone number"],
        clientFactsUsed: ["Four-step process", "Free 30-minute strategy call", "Clients own their accounts", "OLYMP Fight Club cost per lead"],
        verdict: n >= 2 ? "Specific, accurate and ready for a human fact-check." : "Competent draft with AI tells and thin proof.",
      };
    }
    return {};
  };
  return sample;
}
