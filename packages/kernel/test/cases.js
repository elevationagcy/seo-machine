// Golden-master cases. This file is plain JavaScript evaluated in BOTH runtimes:
//   - the browser, against the v2 artifact (legacy/artifact/index.html) as the oracle
//   - Node, against @seo/kernel
// The same function receives the core namespaces (K) and the inputs (D), so both
// runtimes are called in exactly the same way. Output must be byte-identical JSON.
//
// D = { client, assets, pages, fx } where fx are the v2 test fixtures.
// eslint-disable-next-line no-unused-vars
function goldenCases(K, D) {
  const out = {};
  const put = (name, fn) => { try { out[name] = fn(); } catch (e) { out[name] = { __threw: String(e && e.message || e) }; } };
  const { client, assets, pages, fx } = D;
  const banned = K.Prompts.banList(client, null);
  const brand = client.name || "";
  const typeRec = (t) => K.Types.get(t, null);

  // ---- lint (A-C) ----
  for (const a of assets) {
    const others = assets.filter((x) => x.id !== a.id && x.assetType === a.assetType).map((x) => ({ id: x.id, keyword: x.keyword, markdown: x.final.markdown }));
    put("lint.final." + a.id, () => K.Lint.run(a.final, { keyword: a.keyword, type: a.assetType, typeRec: typeRec(a.assetType), banned, brand }));
    put("lint.first." + a.id, () => K.Lint.run(a.firstDraft, { keyword: a.keyword, type: a.assetType, typeRec: typeRec(a.assetType), banned, brand }));
    put("lint.keepSlug." + a.id, () => K.Lint.run(a.final, { keyword: a.keyword, type: a.assetType, typeRec: typeRec(a.assetType), banned, brand, keepSlug: true }));
    put("distinct." + a.id, () => K.Lint.distinctness(a.final.markdown, a.keyword, others, brand));
    put("placeholders." + a.id, () => K.Lint.placeholders(a.final.markdown));
    put("schemaBlocks." + a.id, () => K.Lint.parseSchemaBlocks(a.final.schema || []).map((b) => ({ ok: b.ok, types: b.ok ? K.Lint.schemaTypes(b.obj) : [] })));
  }
  put("intentSignature", () => (client.keywords || []).map((k) => K.Lint.intentSignature(k.keyword, client.serviceAreas || [])));
  put("norm", () => (client.keywords || []).map((k) => K.Lint.norm(k.keyword)));

  // ---- Markdown renderer (D) ----
  const xss = ["<img src=x onerror=1>", "[x](javascript:alert(1))", "[ok](https://a.com/?q=\"><script>)", "**bold** _em_ `code` <b>tag</b>", "| a | b |\n|---|---|\n| <i>1</i> | 2 |", "[ADD: the founder's surname]"];
  for (const a of assets) {
    put("md." + a.id, () => K.MD.render(a.final.markdown));
    put("mdAdd." + a.id, () => K.MD.render(a.final.markdown, { highlightAdd: true }));
  }
  put("md.xss", () => xss.map((s) => [K.MD.render(s), K.MD.render(s, { highlightAdd: true })]));

  // ---- extraction (E): browser DOMParser vs linkedom ----
  put("extract.realistic", () => K.Extract.fromHtml(fx.REALISTIC_HTML, "https://example-plumbing.com/services/water-heater-repair"));
  put("extract.hostile", () => K.Extract.fromHtml(fx.HOSTILE_HTML, "https://hostile.example/"));
  put("extract.hostile.nourl", () => K.Extract.fromHtml(fx.HOSTILE_HTML, ""));
  put("extract.text", () => K.Extract.fromText("## Heading two\n\nSome body text here.\n\n### Small\n\nMore.", { url: "https://a.com/p", title: "T", metaDescription: "M", h1: "H" }));
  for (const p of pages) {
    put("asAsset." + p.id, () => K.Extract.asAsset(p));
    put("bodyWords." + p.id, () => K.Extract.bodyWords(p.text));
  }

  // ---- page audit (F) ----
  for (const p of pages) put("audit." + p.id, () => K.PageAudit.run(p, { client, banned, snapshots: pages }));

  // ---- CSV (G) ----
  for (const name of ["KP_TSV", "GSC_PAGES", "GSC_PAGES_OLD", "GSC_QUERIES", "QUERY_PAGE_CSV", "AHREFS_CSV"]) {
    put("csv." + name, () => {
      const rows = K.CSV.parse(fx[name]);
      const hi = K.CSV.findHeader(rows);
      const map = K.CSV.autoMap(rows[hi] || []);
      return { rows, hi, map, records: K.CSV.records(rows, hi, map), source: K.CSV.guessSource(rows[hi] || []) };
    });
  }
  put("csv.decodeUtf16", () => K.CSV.decode(new Uint8Array(fx.KP_UTF16_BYTES).buffer));
  put("csv.isZip", () => [K.CSV.isZip(new Uint8Array([80, 75, 3, 4, 1]).buffer), K.CSV.isZip(new Uint8Array([65, 66]).buffer)]);

  // ---- keyword data (H) ----
  put("kw.merge.ahrefs", () => {
    const rows = K.CSV.parse(fx.AHREFS_CSV); const hi = K.CSV.findHeader(rows);
    const recs = K.CSV.records(rows, hi, K.CSV.autoMap(rows[hi]));
    const r = K.KwData.merge(client.keywords, recs, { source: "Ahrefs", addNew: true, maxNew: 300, assetType: "landing" });
    // ids and timestamps of newly added keywords are random/time-based; compare the rest
    return Object.assign({}, r, { keywords: r.keywords.map((k) => Object.assign({}, k, k.source === "import" ? { id: "(new)", addedAt: "(t)" } : {}, k.metrics ? { metrics: Object.assign({}, k.metrics, { importedAt: "(t)" }) } : {})) });
  });
  put("kw.opportunity", () => (client.keywords || []).map((k) => [K.KwData.opportunity(k, { maturity: "new" }), K.KwData.opportunity(k, { maturity: "established" })]));
  put("kw.opportunity.synthetic", () => [
    { keyword: "a", funnel: "bottom", metrics: { position: 7, impressions: 300 } },
    { keyword: "b", funnel: "bottom", metrics: { position: 2, impressions: 50 } },
    { keyword: "c", funnel: "middle", metrics: { difficulty: 45, volume: 900 } },
    { keyword: "d", funnel: "bottom", metrics: { volume: 10 } },
    { keyword: "e", funnel: "bottom" },
  ].map((k) => [K.KwData.opportunity(k, { maturity: "new" }), K.KwData.opportunity(k, { maturity: "established" })]));

  // ---- results (I) ----
  put("results", () => {
    const recsOf = (csv) => { const rows = K.CSV.parse(csv); const hi = K.CSV.findHeader(rows); return K.CSV.records(rows, hi, K.CSV.autoMap(rows[hi])); };
    const m1 = K.Results.snapshotDoc(client.id, "pages", "2026-11-01", "Oct 2026", recsOf(fx.GSC_PAGES_OLD), client.website).doc;
    const m2 = K.Results.snapshotDoc(client.id, "pages", "2026-12-01", "Nov 2026", recsOf(fx.GSC_PAGES), client.website).doc;
    const q1 = K.Results.snapshotDoc(client.id, "queries", "2026-12-01", "Nov 2026", recsOf(fx.QUERY_PAGE_CSV), client.website).doc;
    const strip = (d) => Object.assign({}, d, { importedAt: "(t)" });
    const metrics = [m1, m2, q1];
    const pub = assets.slice(0, 2).map((a) => Object.assign({}, a, { published: true, publishedUrl: "https://monetizebrands.com/service-meta-ads", publishedAt: "2026-08-01T00:00:00.000Z" }));
    return {
      docs: metrics.map(strip),
      pages: K.Results.pages(client, pub, pages, metrics).map((r) => Object.assign({}, r, { days: r.days == null ? null : "(n)" })),
      queries: K.Results.queries(client, metrics),
      cannib: K.Results.cannibalisation(metrics, client.website),
      hasPage: K.Results.hasPageColumn(metrics),
    };
  });

  // ---- diff, changes, link map, checklist (J-L) ----
  for (const a of assets) put("diff." + a.id, () => { const d = K.Diff.text(a.firstDraft.markdown || "", a.final.markdown || ""); return { mode: d.mode, words: d.words, runs: d.runs }; });
  put("changes.merge", () => K.Changes.merge([{ area: "title", before: "x", after: "y", why: "z" }], K.Extract.asAsset(pages[0]), assets[0].final));
  put("linkmap", () => { const lm = K.LinkMap.build(client, assets, pages); return { orphans: lm.orphans.map((n) => [n.url, Array.from(n.kinds)]), hubs: lm.hubs.map((n) => [n.url, n.out.size, n.inbound.size]), suggestions: lm.suggestions.map((s) => ({ asset: s.asset.id, url: s.url, anchor: s.anchor, links: s.links })), snapshotCount: lm.snapshotCount }; });
  put("checklist.items", () => K.Checklist.items());
  put("checklist.auto", () => K.Checklist.auto(pages, K.LinkMap.build(client, assets, pages)));

  // ---- prompts (M): byte-identical text ----
  const others = assets.filter((x) => x.final);
  for (const t of ["landing", "article", "faq", "local"]) {
    const kw = (client.keywords || []).find((k) => k.assetType === t) || (client.keywords || [])[0];
    const ctx = { client, keyword: kw.keyword, type: t, typeRec: typeRec(t), kwMeta: kw, others, instructions: "", sourcePage: null };
    put("prompt.writer." + t, () => K.Prompts.writer(ctx, null));
    put("prompt.reviewer." + t, () => K.Prompts.reviewer(ctx, K.Prompts.serialize(assets[0].final), null));
    put("prompt.reviser." + t, () => K.Prompts.reviser(ctx, K.Prompts.serialize(assets[0].final), "1. [high][human] Fix: example issue", null, {}));
  }
  put("prompt.improver", () => {
    const sp = Object.assign({}, pages[0]);
    const ctx = { client, keyword: "meta ads agency", type: "landing", typeRec: typeRec("landing"), kwMeta: null, others, instructions: "Keep the case study.", sourcePage: sp };
    return [K.Prompts.improver(ctx, K.Prompts.serialize(K.Extract.asAsset(sp)), "review text", null),
      K.Prompts.reviewer(Object.assign({}, ctx, { keyword: "(not chosen: infer it from the page)" }), K.Prompts.serialize(K.Extract.asAsset(sp)), null, { existingPage: true, inferKeyword: true, auditFindings: "- [high] example" })];
  });
  put("prompt.instructed", () => {
    const ctx = { client, keyword: assets[0].keyword, type: "landing", typeRec: typeRec("landing"), kwMeta: null, others, instructions: "", sourcePage: null };
    return K.Prompts.reviser(ctx, K.Prompts.serialize(assets[0].final), "Shorten the FAQ.", null, { instructed: true, limitFields: ["titleTag", "metaDescription"] });
  });
  put("prompt.keywords", () => K.Prompts.keywordSuggest(client, { focus: ["services", "locations"], seeds: "adu marketing" }));
  put("prompt.extract", () => K.Prompts.extract(client.siteText || ""));
  put("prompt.continuation", () => K.Prompts.continuation());
  put("prompt.banList", () => banned);
  for (const a of assets) put("serialize.parse." + a.id, () => { const s = K.Prompts.serialize(a.final); return { s, p: K.Prompts.parse(s) }; });

  // ---- scoring (N): recompute each asset's kept version from its stored review ----
  for (const a of assets) {
    put("score." + a.id, () => {
      const h = a.history[a.bestRound];
      const v = { asset: a.final, review: { scores: h.rawScores, modelOverall: h.modelOverall, issues: h.issues || [], inventedClaims: h.inventedClaims || [], missingFacts: h.missingFacts || [], clientFactsUsed: h.clientFactsUsed || [], verdict: h.verdict || "" }, truncated: !!a.possiblyTruncated };
      const env = { keyword: a.keyword, type: a.assetType, typeRec: typeRec(a.assetType), target: a.target, banned, brand, criteria: K.Runner.CRIT, keepSlug: false, sameType: [], criteriaNames: [] };
      v.scored = K.Runner._scoreVersion(v, env);
      return { scored: v.scored, status: K.Runner._statusFor(v, env, !!a.possiblyTruncated) };
    });
  }
  put("cut.join", () => [K.Runner._cutAtSentence("One. Two words? Three and"), K.Runner._joinCont("Para one.\n", "## Next"), K.Runner._joinCont("A sentence", "continues here")]);
  return out;
}
if (typeof module !== "undefined") module.exports = { goldenCases };
