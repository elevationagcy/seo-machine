/* ===== workflow and output: Changes tab, export tab, batch export, link map, exact-prompt viewer, revise with instructions ===== */
(() => {
  /* ---- Changes tab (improve assets) ---- */
  function changesTab(a) {
    const o = a.original;
    if (!o) return h("p", { class: "muted" }, "This asset was not made from an existing page.");
    const f = a.final || {};
    const origA = Extract.asAsset(o);
    const rows = [["Title tag", origA.titleTag, f.titleTag], ["Meta description", origA.metaDescription, f.metaDescription], ["H1", Changes.h1Of(origA), Changes.h1Of(f)], ["Heading outline", Changes.outline(origA.markdown), Changes.outline(f.markdown)]];
    const t0 = performance.now();
    const d = Diff.text(origA.markdown, f.markdown || "");
    const ms = Math.round(performance.now() - t0);
    const diffEl = h("div", { class: "diff", id: "bodyDiff" }, d.runs.map((r) => { const t = /\n$/.test(r.text) ? r.text : r.text + " "; return r.t === "eq" ? h("span", {}, t) : h(r.t === "del" ? "del" : "ins", {}, t); }));
    const changes = a.changes || [];
    return h("div", { id: "changesTab" },
      h("p", { class: "small muted" }, "Existing page " + o.url + " (captured " + fmtDate(o.capturedAt) + ") compared with the improved version. Before score " + fmtScore(a.before) + ", after " + fmtScore(a.after) + "."),
      a.slugRecommendation ? h("p", { class: "callout warn", id: "slugRec" }, "URL kept as " + a.slugRecommendation.from + ". Recommended slug: " + a.slugRecommendation.to + " (" + (a.slugRecommendation.note || "needs a 301 redirect") + "). Not applied: changing a URL loses rankings unless the old URL redirects.") : null,
      h("div", { class: "table-wrap" }, h("table", { class: "data", id: "changesTable" }, h("thead", {}, h("tr", {}, h("th", {}, "Field"), h("th", {}, "Before"), h("th", {}, "After"))),
        h("tbody", {}, rows.map(([l, b, af]) => h("tr", { class: String(b || "").trim() === String(af || "").trim() ? "" : "changed" }, h("td", { class: "nowrap" }, l), h("td", { class: "small pre" }, b || h("span", { class: "muted" }, "(none)")), h("td", { class: "small pre" }, af || h("span", { class: "muted" }, "(none)"))))))),
      h("h3", { style: "margin-top:16px" }, "Why (" + changes.length + ")"),
      changes.length ? h("ul", { class: "issue-list", id: "whyList" }, changes.map((ch) => h("li", {}, h("span", { class: "chip neutral" }, ch.area), " ", ch.why || h("span", { class: "muted" }, "(no reason given)"),
        ch.before || ch.after ? h("div", { class: "small" }, h("span", { class: "diff-old" }, ch.before || ""), ch.before && ch.after ? " → " : "", h("span", { class: "diff-new" }, ch.after || "")) : null))) : h("p", { class: "muted small" }, "No change list."),
      h("h3", { style: "margin-top:16px" }, "Body: " + (d.mode === "word" ? "word-level" : "paragraph-level") + " diff"),
      h("p", { class: "tiny muted" }, d.words[0] + " words before, " + d.words[1] + " after" + (d.mode === "paragraph" ? "; over 6,000 words, so paragraphs are compared instead of words" : "") + " · " + ms + " ms. Struck-through text was removed; highlighted text was added."),
      diffEl);
  }

  /* ---- export tab ---- */
  function fragment(a) { return MD.render((a.final || {}).markdown || ""); }
  function checklistText(a, c) {
    const f = a.final || {};
    const url = Url.ofAsset(a, c);
    const blocks = Lint.parseSchemaBlocks(f.schema || []);
    const lm = LinkMap.build(c, store.listAssets(c.id), store.listPages(c.id));
    const sug = lm.suggestions.find((s) => s.asset.id === a.id);
    const ph = Lint.placeholders(UI.fullText(f));
    const L = [];
    L.push("PUBLISHING CHECKLIST: " + a.keyword + " (" + Types.label(a.assetType) + ")", "Client: " + (c.name || ""), "");
    if (f.titleTag) L.push("Title tag (" + f.titleTag.length + " chars): " + f.titleTag);
    if (f.metaDescription) L.push("Meta description (" + f.metaDescription.length + " chars): " + f.metaDescription);
    if (f.slug) L.push("URL slug: " + f.slug + (url ? "  (" + url + ")" : ""));
    if (f.h1) L.push("H1: " + f.h1);
    L.push("", "Schema (paste each block in a <script type=\"application/ld+json\"> tag; copy from the Schema tab):");
    if (!blocks.length) L.push("- none");
    blocks.forEach((b, i) => L.push("- Block " + (i + 1) + ": " + (b.ok ? Lint.schemaTypes(b.obj).slice(0, 4).join(", ") : "DOES NOT PARSE, fix before publishing")));
    if (f.schemaNotes) L.push("- Note: " + f.schemaNotes);
    L.push("", "Images to make (real photos, no stock or AI imagery):");
    if (!(f.images || []).length) L.push("- none suggested");
    (f.images || []).forEach((im) => L.push("- " + (im.placement || "") + ": " + (im.description || "") + " | alt: " + (im.altText || "")));
    L.push("", "Internal links on this page:");
    if (!(f.internalLinks || []).length) L.push("- none");
    (f.internalLinks || []).forEach((l) => L.push("- \"" + l.anchor + "\" -> " + l.targetUrlOrPageIdea));
    L.push("", "Add these links on existing pages (pointing to this page):");
    if (!sug || !sug.links.length) L.push("- capture the client's pages in Site pages to get suggestions");
    else sug.links.forEach((l) => L.push("- On " + l.fromUrl + " link \"" + sug.anchor + "\" to " + (url || f.slug || "this page")));
    L.push("", "Redirects needed:");
    L.push(a.slugRecommendation ? "- Only if you adopt the recommended slug: 301 " + a.slugRecommendation.from + " -> " + a.slugRecommendation.to : "- none");
    L.push("", "Before publishing:");
    L.push("- [" + (a.factChecked ? "x" : " ") + "] A person has read and fact-checked this");
    L.push("- [" + (ph.length ? " " : "x") + "] No [ADD: ...] placeholders left" + (ph.length ? " (" + ph.length + " remaining: " + ph.join("; ") + ")" : ""));
    L.push("- [ ] Validate schema with Google's Rich Results Test", "- [ ] Request indexing in Search Console after publishing");
    return L.join("\n");
  }
  function exportTab(a) {
    const { btn } = UI;
    const c = store.getClient(a.clientId) || {};
    const base = slugify(a.keyword, 8) + "-" + a.assetType;
    const html = fragment(a);
    const cl = checklistText(a, c);
    return h("div", { id: "exportTab" },
      h("p", { class: "small muted" }, "The HTML fragment is the page body (headings, paragraphs, lists, tables, links) with no classes or styles, ready to paste into a WordPress Custom HTML block or code editor, a GoHighLevel or Webflow page. Add the schema blocks from the Schema tab separately."),
      h("div", { class: "row", style: "margin-bottom:12px" }, copyBtn(() => html, "Copy for WordPress"), copyBtn(() => html, "Copy for GoHighLevel/Webflow"), downloadBtn(base + ".html", () => html, "Download .html")),
      h("h3", {}, "Publishing checklist"),
      h("pre", { class: "out", id: "pubChecklist" }, cl),
      h("div", { class: "row", style: "margin-top:8px" }, copyBtn(() => cl, "Copy checklist"), downloadBtn(base + "-checklist.txt", () => cl, "Download .txt")));
  }

  /* ---- batch export ---- */
  function csvCell(v) { const s = String(v == null ? "" : v); return /[",\n\r]/.test(s) ? "\"" + s.replace(/"/g, "\"\"") + "\"" : s; }
  function manifest(list, c) {
    const head = ["keyword", "type", "url slug", "url", "title", "meta", "before", "after", "status", "stage", "assignee", "due"];
    const rows = list.map((a) => { const f = a.final || {}; return [a.keyword, Types.label(a.assetType), f.slug || "", Url.ofAsset(a, c), f.titleTag || "", f.metaDescription || "", a.before, a.after, a.status, UI.stageOf(a), a.assignee || "", a.dueDate || ""]; });
    return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
  }
  function combinedMarkdown(list, c) {
    return list.map((a) => { const f = a.final || {}; return ["<" + "!-- " + a.keyword.replace(/--/g, "- -") + " | " + Types.label(a.assetType) + " | " + (f.slug || "") + " -->", f.titleTag ? "Title: " + f.titleTag : "", f.metaDescription ? "Meta: " + f.metaDescription : "", "", f.markdown || ""].filter((x, i) => x !== "" || i === 3).join("\n"); }).join("\n\n---\n\n");
  }
  function exportAssets(list, c) {
    const { btn } = UI;
    if (!list.length) return;
    const stamp = todayStr();
    const name = slugify(c.name || "client");
    const json = () => JSON.stringify({ client: c.id, exportedAt: nowIso(), assets: list }, null, 2);
    const items = [["JSON (full asset documents)", name + "-assets-" + stamp + ".json", json], ["Markdown (all pages in one file)", name + "-assets-" + stamp + ".md", () => combinedMarkdown(list, c)], ["CSV manifest (keyword, type, slug, title, meta, scores, status)", name + "-manifest-" + stamp + ".csv", () => manifest(list, c)]];
    openDialog({
      title: "Export " + list.length + " asset" + (list.length > 1 ? "s" : ""), wide: true,
      body: h("div", { id: "exportDlg" }, !caps.downloads ? h("p", { class: "callout warn" }, "Downloads are not available in this view, so use Copy.") : null,
        items.map(([label, fn, get]) => h("div", { class: "seo-field row" }, h("span", { style: "flex:1;min-width:200px" }, h("strong", {}, label), h("div", { class: "tiny muted" }, fn)), copyBtn(get, "Copy"), downloadBtn(fn, get, "Download")))),
      actions: [{ label: "Close", primary: true }],
    });
  }

  /* ---- internal link map (#library, tab Links) ---- */
  function linksTab(c) {
    const lm = LinkMap.build(c, store.listAssets(c.id), store.listPages(c.id));
    const lines = [];
    lm.suggestions.forEach((s) => s.links.forEach((l) => lines.push("On " + l.fromUrl + " add a link \"" + s.anchor + "\" -> " + (s.url || ""))));
    return h("div", { id: "linksTab" },
      h("p", { class: "small muted" }, "Built from the internal links in captured snapshots and in every asset, plus the profile's existing pages. Capture more pages in Site pages for a fuller map. Suggestions use keyword-term overlap between each asset and the existing pages (no AI call)."),
      !lm.snapshotCount ? h("p", { class: "callout warn" }, "No page snapshots yet, so inbound links cannot be counted. Capture the client's pages first.") : null,
      h("h3", {}, "Orphan pages (" + lm.orphans.length + ")"),
      lm.orphans.length ? h("ul", { id: "orphanList", class: "small" }, lm.orphans.map((n) => h("li", {}, n.url + (n.label ? " (" + n.label + ")" : "") + " · " + Array.from(n.kinds).join(", ")))) : h("p", { class: "small muted" }, lm.snapshotCount ? "None found." : "Not enough data."),
      h("h3", {}, "Hub pages"),
      lm.hubs.length ? h("ul", { id: "hubList", class: "small" }, lm.hubs.map((n) => h("li", {}, n.url + " links to " + n.out.size + " pages, receives " + n.inbound.size))) : h("p", { class: "small muted" }, "No page links to five or more known pages yet."),
      h("h3", {}, "Links to add for new assets"),
      lm.suggestions.length ? h("div", { class: "table-wrap" }, h("table", { class: "data", id: "linkSuggest" }, h("thead", {}, h("tr", {}, h("th", {}, "Asset"), h("th", {}, "Its URL"), h("th", {}, "Add a link to it on these existing pages"))),
        h("tbody", {}, lm.suggestions.map((s) => h("tr", {}, h("td", { class: "kw" }, s.asset.keyword), h("td", { class: "small url" }, s.url),
          h("td", { class: "small" }, s.links.length ? h("ul", { style: "margin:0;padding-left:1.1em" }, s.links.map((l) => h("li", {}, l.fromUrl + (l.fromTitle ? " (" + l.fromTitle + ")" : "") + (l.hub ? " · hub page" : " · overlap " + l.score)))) : h("span", { class: "muted" }, "no captured page matches")))))))
        : h("p", { class: "small muted" }, "Assets need a slug (or published URL) and the client needs a website to be placed on the map."),
      lines.length ? h("div", { class: "row", style: "margin-top:10px" }, copyBtn(() => lines.join("\n"), "Copy link to-do list")) : null);
  }

  /* ---- view the exact prompt ---- */
  function promptsFor(spec) {
    const settings = store.getSettings();
    let job = spec.job;
    const a = spec.asset;
    if (a) job = a.kind === "improve" ? { clientId: a.clientId, keyword: a.keyword, assetType: a.assetType, mode: "improve", pageId: a.sourcePageId, assetId: a.id, keywordId: a.keywordId, instructions: a.instructions || "" } : { clientId: a.clientId, keyword: a.keyword, assetType: a.assetType, mode: "new", keywordId: a.keywordId, assetId: a.id, instructions: a.instructions || "" };
    const c = store.getClient(job.clientId);
    if (!c) return null;
    const existing = job.assetId ? store.getAsset(job.assetId) : null;
    const typeRec = Types.get(job.assetType, settings);
    let sourcePage = null;
    if (job.mode === "improve") { const pg = store.getPage(job.pageId); sourcePage = pg || (existing && existing.original) || null; }
    else if (existing && existing.kind === "improve") sourcePage = existing.original;
    const others = store.listAssets(c.id).filter((x) => x.id !== job.assetId && x.final);
    const ctx = { client: c, keyword: job.keyword || "(inferred by the reviewer)", type: job.assetType, typeRec, kwMeta: asArray(c.keywords).find((k) => k.id === job.keywordId) || null, others, instructions: job.mode === "instruct" ? (existing && existing.instructions) || "" : job.instructions || "", sourcePage };
    const draftText = existing && existing.final ? Prompts.serialize(existing.final) : "(the draft goes here)";
    const out = [];
    if (job.mode === "improve" && sourcePage) {
      const pageText = Prompts.serialize(Extract.asAsset(sourcePage));
      out.push(["Review of the existing page", Prompts.reviewer(Object.assign({}, ctx, { keyword: job.keyword || "(not chosen: infer it from the page)" }), pageText, settings, { existingPage: true, inferKeyword: !job.keyword, auditFindings: "(the instant audit findings go here)" })]);
      out.push(["Rewrite", Prompts.improver(ctx, pageText, "(the review of the existing page and the audit go here)", settings)]);
    } else if (job.mode === "instruct") {
      out.push(["Revise with instructions", Prompts.reviser(ctx, draftText, job.instructions || "(the team's instructions go here)", settings, { instructed: true, limitFields: job.limitFields })]);
    } else out.push(["Writer", Prompts.writer(ctx, settings)]);
    out.push(["Reviewer", Prompts.reviewer(ctx, draftText, settings)]);
    if (job.mode !== "instruct") out.push(["Reviser", Prompts.reviser(ctx, draftText, "(the reviewer's issues and the automatic findings go here)", settings, { withChanges: !!sourcePage })]);
    return out;
  }
  function viewPrompt(spec) {
    const list = promptsFor(spec);
    if (!list) { toast("Client not found", "err"); return; }
    let cur = 0;
    const ta = h("textarea", { class: "code big", id: "promptText", readOnly: true, style: "min-height:420px", "aria-label": "Assembled prompt" });
    const tabs = h("div", { class: "tabs", role: "tablist" });
    const draw = () => {
      tabs.replaceChildren(...list.map(([l], i) => h("button", { type: "button", role: "tab", "aria-selected": i === cur ? "true" : "false", onclick: () => { cur = i; draw(); } }, l)));
      ta.value = list[cur][1];
      $("#promptLen", dlg.el).textContent = list[cur][1].length.toLocaleString() + " characters";
    };
    const dlg = openDialog({ title: "The exact prompt", wide: true, body: h("div", {}, h("p", { class: "small muted" }, "Read-only. This is the text sent to Claude for this job with the current settings: fixed rules first, then house rules, then client and job instructions. Placeholders in brackets are filled in during the run."), tabs, h("p", { class: "tiny muted", id: "promptLen" }, ""), ta, h("div", { class: "row", style: "margin-top:8px" }, copyBtn(() => ta.value, "Copy prompt"))), actions: [{ label: "Close", primary: true }] });
    draw();
  }

  /* ---- free-form revise ---- */
  function openReviseDialog(a) {
    const { field } = UI;
    const ta = h("textarea", { id: "reviseInstr", rows: 5, placeholder: "What should change? For example: make the intro mention Glendale, shorten the FAQ answers, use the CTA 'Book a free strategy call'." });
    const lim = h("input", { type: "checkbox", id: "reviseLimit" });
    const c = store.getClient(a.clientId) || {};
    openDialog({
      title: "Revise with instructions", wide: true,
      body: h("div", {}, h("p", { class: "small muted" }, "One revision call with your instructions, then one review. The score history continues and the revised text becomes the final version. The fixed rules still apply."),
        field("Instructions", ta, null, { id: "reviseInstr" }), h("label", { class: "check small", for: "reviseLimit" }, lim, "Only change the title tag and meta description")),
      actions: [{ label: "Cancel" }, { label: "Queue revision", primary: true, onClick: () => {
        const t = ta.value.trim(); if (!t) { toast("Write what should change", "err"); return false; }
        Runner.enqueue({ clientId: a.clientId, clientName: c.name, keywordId: a.keywordId, keyword: a.keyword, assetType: a.assetType, mode: "instruct", assetId: a.id, instructions: t, limitFields: lim.checked ? ["titleTag", "metaDescription"] : null });
        toast("Revision queued. Press Start in Run."); UI.go("#run");
      } }],
    });
  }

  Object.assign(UI, { changesTab, exportTab, exportAssets, linksTab, viewPrompt, openReviseDialog, checklistText, manifest, combinedMarkdown, promptsFor });
})();
