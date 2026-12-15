/* ===== results (#results): Search Console imports, joins, data-triggered actions, AI answer checks log ===== */
(() => {
  const BANNER = "Live tracking needs a data connection (Search Console, Ahrefs or Semrush through a Claude connector). Until one is connected, this view shows what you import.";
  const EXPORT_HOWTO = "In Search Console open Performance > Search results, choose the date range, then Export > Download CSV. Google gives you a zip file: unzip it and upload Pages.csv here for the Pages tab, or Queries.csv for the Queries tab.";
  const ENGINES = ["ChatGPT", "Google AI Overview", "AI Mode", "Perplexity", "Gemini", "Claude", "Copilot"];
  const SVGNS = "http://www.w3.org/2000/svg";

  function sparkline(values, { invert = false, label = "" } = {}) {
    const pts = values.map((v, i) => [i, v]).filter(([, v]) => typeof v === "number" && isFinite(v));
    const svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("width", "84"); svg.setAttribute("height", "22"); svg.setAttribute("viewBox", "0 0 84 22"); svg.setAttribute("class", "spark");
    svg.setAttribute("role", "img"); svg.setAttribute("aria-label", label + (pts.length ? ": " + pts.map(([, v]) => v).join(", ") : ": no data"));
    if (pts.length < 2) { const t = document.createElementNS(SVGNS, "line"); t.setAttribute("x1", "2"); t.setAttribute("x2", "82"); t.setAttribute("y1", "11"); t.setAttribute("y2", "11"); t.setAttribute("class", "spark-empty"); svg.appendChild(t); return svg; }
    const vs = pts.map(([, v]) => v); const min = Math.min(...vs), max = Math.max(...vs); const span = max - min || 1;
    const n = values.length - 1 || 1;
    const xy = pts.map(([i, v]) => { const x = 2 + (80 * i) / n; let y = 2 + 18 * (1 - (v - min) / span); if (invert) y = 22 - y; return x.toFixed(1) + "," + y.toFixed(1); });
    const pl = document.createElementNS(SVGNS, "polyline"); pl.setAttribute("points", xy.join(" ")); pl.setAttribute("fill", "none"); pl.setAttribute("class", "spark-line");
    svg.appendChild(pl);
    return svg;
  }
  const fmtN = (v) => v == null ? "-" : String(v);
  const delta = (v, invert) => { if (v == null || v === 0) return h("span", { class: "muted" }, v === 0 ? "0" : "-"); const good = invert ? v < 0 : v > 0; return h("span", { class: good ? "up" : "down" }, (v > 0 ? "+" : "") + v); };

  VIEW_FNS.results = function viewResults() {
    const { btn, needClient } = UI;
    const c = UI.currentClient();
    if (!c) return needClient("Results need a client");
    const ui = App.ui.results;
    if (["pages", "queries", "ai", "imports"].includes(App.param)) ui.tab = App.param;
    const tabs = h("div", { class: "tabs", role: "tablist" }, [["pages", "Pages"], ["queries", "Queries"], ["ai", "AI answer checks"], ["imports", "Imports"]].map(([id, l]) => h("button", { type: "button", role: "tab", id: "restab_" + id, "aria-selected": ui.tab === id ? "true" : "false", onclick: () => { ui.tab = id; UI.go("#results/" + id); } }, l)));
    const metrics = store.listMetrics(c.id);
    const body = ui.tab === "queries" ? queriesTab(c, metrics) : ui.tab === "ai" ? aiTab(c) : ui.tab === "imports" ? importsTab(c, metrics) : pagesTab(c, metrics);
    return h("div", { class: "panel" }, h("h2", {}, "Results: " + (c.name || "")),
      h("p", { class: "callout warn", id: "resultsBanner" }, BANNER),
      h("div", { class: "row", style: "margin-bottom:10px" }, btn("Import Search Console CSV", () => openGscImport(c.id), { primary: true, id: "gscImportBtn" }),
        h("span", { class: "small muted" }, metrics.length ? metrics.length + " snapshot" + (metrics.length === 1 ? "" : "s") + " imported, latest " + metrics[metrics.length - 1].date : "Nothing imported yet")),
      tabs, body);
  };

  function pagesTab(c, metrics) {
    const { btn, emptyMsg } = UI;
    const rows = Results.pages(c, store.listAssets(c.id), store.listPages(c.id), metrics);
    const snaps = metrics.filter((m) => m.kind === "pages");
    const pub = store.listAssets(c.id).filter((a) => a.published || a.publishedUrl);
    if (!snaps.length) return h("div", { class: "empty", id: "resultsEmpty" }, h("h3", {}, "No Search Console page data yet"), h("p", {}, EXPORT_HOWTO), h("p", { class: "small" }, pub.length + " published asset" + (pub.length === 1 ? "" : "s") + " and " + store.listPages(c.id).length + " captured page" + (store.listPages(c.id).length === 1 ? "" : "s") + " are waiting to be matched by URL."));
    const cannib = Results.cannibalisation(metrics, c.website);
    const actionBtn = (r, a) => {
      if (a.code === "merge") return h("span", { class: "chip sev-high", title: a.why }, a.label);
      if (a.code === "improve") return btn(a.label, () => UI.startImprove({ clientId: c.id, url: r.url, keyword: r.asset ? r.asset.keyword : "", keywordId: r.asset ? r.asset.keywordId || "" : "", assetType: r.asset ? r.asset.assetType : "landing", instructions: a.why }), { small: true, title: a.why, disabledReason: aiDisabledReason() });
      if (a.code === "title") return btn(a.label, () => {
        const instr = "Rewrite only the title tag and meta description to earn more clicks. Search Console: " + a.why + " Keep the exact keyword at the start of both, keep every fact true, stay within 60 and 155 characters.";
        if (r.asset) { Runner.enqueue({ clientId: c.id, clientName: c.name, keywordId: r.asset.keywordId, keyword: r.asset.keyword, assetType: r.asset.assetType, mode: "instruct", assetId: r.asset.id, instructions: instr, limitFields: ["titleTag", "metaDescription"] }); toast("Title and meta rewrite queued. Press Start in Run."); App.render(); }
        else UI.startImprove({ clientId: c.id, url: r.url, assetType: "landing", instructions: instr });
      }, { small: true, title: a.why, disabledReason: aiDisabledReason() });
      return null;
    };
    const table = h("div", { class: "table-wrap" }, h("table", { class: "data", id: "resultsTable" },
      h("thead", {}, h("tr", {}, ["URL", "Page", "Clicks", "Impr.", "CTR", "Pos.", "Change", "Trend", "Days live", "Actions"].map((t) => h("th", {}, t)))),
      h("tbody", {}, rows.map((r) => {
        const L = r.latest || {};
        return h("tr", { dataset: { url: r.url } },
          h("td", { class: "url" }, r.url),
          h("td", { class: "small" }, r.asset ? h("button", { type: "button", class: "linkbtn", onclick: () => UI.go("#library/" + r.asset.id) }, r.label) : r.label, r.asset ? h("div", { class: "tiny muted" }, "published asset") : h("div", { class: "tiny muted" }, "captured page")),
          h("td", { class: "num" }, fmtN(L.clicks)), h("td", { class: "num" }, fmtN(L.impressions)), h("td", { class: "num" }, L.ctr != null ? L.ctr + "%" : "-"), h("td", { class: "num" }, fmtN(L.position)),
          h("td", { class: "small nowrap" }, r.prev ? [h("span", {}, "clicks "), delta(r.dClicks), h("span", {}, " · pos "), delta(r.dPosition, true)] : h("span", { class: "muted" }, "one snapshot")),
          h("td", {}, sparkline(r.series.map((x) => x.impressions), { label: "Impressions per snapshot" })),
          h("td", { class: "num" }, r.days != null ? String(r.days) : h("span", { class: "muted" }, "-")),
          h("td", { class: "actions" }, r.actions.length ? r.actions.map((a) => actionBtn(r, a)) : h("span", { class: "muted small" }, "none")));
      }))));
    return h("div", {},
      h("p", { class: "small muted" }, "Published assets and captured pages joined by URL to the latest Search Console Pages snapshot (" + snaps[snaps.length - 1].date + (snaps[snaps.length - 1].rangeLabel ? ", " + snaps[snaps.length - 1].rangeLabel : "") + "). Change compares with the snapshot before it. Actions: 90+ days live with no impressions = merge or remove; position 5-20 with impressions = improve; " + Results.HIGH_IMPRESSIONS + "+ impressions, CTR under 1.5% at position 5 or better = rewrite title and meta."),
      table,
      cannib.length ? h("div", { style: "margin-top:14px" }, h("h3", {}, "Possible cannibalisation"), cannibList(cannib)) : null);
  }
  function cannibList(list) {
    return h("ul", { class: "issue-list", id: "cannibList" }, list.slice(0, 30).map((m) => h("li", {}, h("span", { class: "chip sev-medium" }, "possible cannibalisation"), " ", h("strong", {}, m.query), h("ul", { class: "small" }, m.pages.map((p) => h("li", {}, p.url + " (" + p.impressions + " impressions" + (p.position != null ? ", position " + p.position : "") + ")"))))));
  }

  function queriesTab(c, metrics) {
    const snaps = metrics.filter((m) => m.kind === "queries");
    if (!snaps.length) return h("div", { class: "empty" }, h("h3", {}, "No Search Console query data yet"), h("p", {}, EXPORT_HOWTO.replace("Pages.csv here for the Pages tab, or Queries.csv for the Queries tab", "Queries.csv here")));
    const rows = Results.queries(c, metrics);
    const cannib = Results.cannibalisation(metrics, c.website);
    const hasPage = Results.hasPageColumn(metrics);
    return h("div", {},
      h("p", { class: "small muted" }, "Tracked keywords joined by normalised text to the latest Queries snapshot (" + snaps[snaps.length - 1].date + ")."),
      rows.length ? h("div", { class: "table-wrap" }, h("table", { class: "data", id: "queriesTable" },
        h("thead", {}, h("tr", {}, ["Keyword", "Clicks", "Impr.", "CTR", "Pos.", "Change in position", "Trend (position)"].map((t) => h("th", {}, t)))),
        h("tbody", {}, rows.map((r) => { const L = r.latest || {}; return h("tr", { dataset: { kw: r.keyword.keyword } }, h("td", { class: "kw" }, r.keyword.keyword), h("td", { class: "num" }, L.missing ? "-" : fmtN(L.clicks)), h("td", { class: "num" }, L.missing ? "-" : fmtN(L.impressions)), h("td", { class: "num" }, L.missing ? "-" : L.ctr + "%"), h("td", { class: "num" }, fmtN(L.position)), h("td", {}, delta(r.dPosition, true)), h("td", {}, sparkline(r.series.map((x) => x.position), { invert: true, label: "Average position per snapshot" }))); }))))
        : UI.emptyMsg("No tracked keywords yet."),
      h("h3", { style: "margin-top:14px" }, "Possible cannibalisation"),
      cannib.length ? cannibList(cannib) : h("p", { class: "small muted" }, hasPage ? "No query sends impressions to two of the client's URLs in the latest snapshot." : "Search Console's standard Queries.csv has no page column, so this check needs an export that lists query and page together (for example the Search Console API, Looker Studio, or an Ahrefs/Semrush organic keywords export). Import one as a Queries snapshot and map its URL column."));
  }

  function importsTab(c, metrics) {
    const { btn } = UI;
    return metrics.length ? h("div", { class: "table-wrap" }, h("table", { class: "data", id: "importsTable" }, h("thead", {}, h("tr", {}, ["Date", "Kind", "Range", "Rows kept", "Rows in file", "Imported", ""].map((t) => h("th", {}, t)))),
      h("tbody", {}, metrics.slice().reverse().map((m) => h("tr", {}, h("td", {}, m.date), h("td", {}, m.kind), h("td", { class: "small" }, m.rangeLabel || ""), h("td", { class: "num" }, String((m.rows || []).length)), h("td", { class: "num" }, String(m.rowCount || "")), h("td", { class: "small" }, fmtDate(m.importedAt)),
        h("td", {}, btn("Delete", async () => { if (await confirmDialog("Delete the " + m.kind + " snapshot of " + m.date + "?", { okLabel: "Delete", danger: true })) store.deleteMetric(m.id); }, { small: true, danger: true })))))))
      : h("div", { class: "empty" }, h("p", {}, EXPORT_HOWTO));
  }

  function openGscImport(clientId) {
    const { field } = UI;
    const ta = h("textarea", { class: "code big", id: "gscCsv", placeholder: "Paste Pages.csv or Queries.csv here, or choose the file below." });
    const file = h("input", { type: "file", id: "gscFile", accept: ".csv,.tsv,.txt,.zip,text/csv" });
    const kind = h("select", { id: "gscKind" }, [["pages", "Pages (Pages.csv)"], ["queries", "Queries (Queries.csv)"]].map(([v, l]) => h("option", { value: v }, l)));
    const date = h("input", { type: "date", id: "gscDate", value: todayStr() });
    const range = h("input", { type: "text", id: "gscRange", placeholder: "e.g. Last 3 months to " + todayStr() });
    const M = UI.csvMapper([["keyword", "Query"], ["url", "Page URL"], ["clicks", "Clicks"], ["impressions", "Impressions"], ["ctr", "CTR"], ["position", "Position"]]);
    let ok = false, dlg;
    const setBtn = () => { if (dlg) { dlg.actions[2].disabled = !ok; dlg.actions[2].title = ok ? "" : "Read the data first"; } };
    const read = (text) => { ok = M.read(text); if (ok) kind.value = M.st.map.keyword == null && M.st.map.url != null ? "pages" : "queries"; setBtn(); };
    file.addEventListener("change", async () => { const f = file.files && file.files[0]; if (!f) return; try { const t = await UI.readTable(f); ta.value = t.length > 200000 ? "" : t; read(t); } catch (e) { M.el.replaceChildren(h("p", { class: "callout warn", id: "gscError" }, String(e.message || e))); ok = false; setBtn(); } });
    dlg = openDialog({
      title: "Import Search Console data", wide: true,
      body: h("div", {}, h("p", { class: "small muted" }, EXPORT_HOWTO + " Zip files are not supported."), ta, h("div", { class: "row", style: "margin-top:8px" }, file),
        h("div", { class: "row top", style: "margin-top:8px" }, field("Kind", kind, null, { id: "gscKind" }), field("Snapshot date", date, "Usually the end of the date range", { id: "gscDate" }), field("Date range (confirm)", range, "Required: the range you exported", { id: "gscRange" })), M.el),
      actions: [{ label: "Cancel" }, { label: "Read data", onClick: () => { read(ta.value); return false; } }, { label: "Save snapshot", primary: true, disabled: true, title: "Read the data first", onClick: () => {
        const c = store.getClient(clientId); if (!c) return;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date.value)) { toast("Pick the snapshot date", "err"); return false; }
        if (!range.value.trim()) { toast("Confirm the date range you exported", "err"); range.focus(); return false; }
        const k = kind.value;
        if (k === "pages" && M.st.map.url == null) { toast("Choose the column with the page URL", "err"); return false; }
        if (k === "queries" && M.st.map.keyword == null) { toast("Choose the column with the query", "err"); return false; }
        const recs = M.records();
        const { doc, otherSite } = Results.snapshotDoc(c.id, k, date.value, range.value.trim(), recs, c.website);
        const existed = !!store.getMetric(doc.id);
        store.saveMetric(doc);
        toast((existed ? "Replaced" : "Saved") + " " + k + " snapshot for " + date.value + ": " + doc.rows.length + " rows" + (otherSite ? " (" + otherSite + " rows for other sites left out)" : "") + (doc.truncatedTo ? " (kept the top " + doc.truncatedTo + " by impressions)" : ""));
        App.render();
      } }],
    });
    ta.addEventListener("input", () => { ok = false; setBtn(); });
  }

  /* ---- AI answer checks: manual spot checks, stored on audits/{clientId} ---- */
  function aiTab(c) {
    const { btn, field } = UI;
    const doc = store.getAudit(c.id) || { id: c.id, clientId: c.id };
    const seeded = asArray(c.keywords).slice().sort((a, b) => (a.priority || 9) - (b.priority || 9)).slice(0, 8).map((k) => "Who should I hire for " + k.keyword + "?");
    const prompts = Array.isArray(doc.aiPrompts) ? doc.aiPrompts : seeded;
    const log = Array.isArray(doc.aiLog) ? doc.aiLog : [];
    const saveDoc = (patch, d = 0) => { const cur = clone(store.getAudit(c.id) || { id: c.id, clientId: c.id }); store.saveAudit(Object.assign(cur, patch), { debounce: d }); };
    const pt = h("textarea", { id: "aiPrompts", rows: 5, value: prompts.join("\n") });
    pt.addEventListener("input", () => saveDoc({ aiPrompts: pt.value.split("\n").map((x) => x.trim()).filter(Boolean) }, 800));
    const fDate = h("input", { type: "date", id: "aiDate", value: todayStr() });
    const fEngine = h("select", { id: "aiEngine" }, ENGINES.map((e) => h("option", { value: e }, e)));
    const fPrompt = h("select", { id: "aiPrompt" }, prompts.map((p) => h("option", { value: p }, p)));
    const yn = (id) => h("select", { id }, [["no", "no"], ["yes", "yes"]].map(([v, l]) => h("option", { value: v }, l)));
    const fMent = yn("aiMentioned"), fCited = yn("aiCited");
    const fInstead = h("input", { type: "text", id: "aiInstead", placeholder: "Who was recommended instead" });
    const fNotes = h("input", { type: "text", id: "aiNotes", placeholder: "Notes" });
    const summary = () => {
      if (!log.length) return h("p", { class: "small muted" }, "No checks logged yet.");
      const months = Array.from(new Set(log.map((e) => String(e.date).slice(0, 7)))).sort();
      const engines = ENGINES.filter((e) => log.some((x) => x.engine === e));
      return h("div", { class: "table-wrap" }, h("table", { class: "data", id: "aiSummary" }, h("thead", {}, h("tr", {}, h("th", {}, "Engine"), ...months.map((m) => h("th", {}, m)), h("th", {}, "All time"))),
        h("tbody", {}, engines.map((e) => {
          const cell = (arr) => { if (!arr.length) return h("td", { class: "muted" }, "-"); const n = arr.filter((x) => x.mentioned).length; const ci = arr.filter((x) => x.cited).length; return h("td", { class: "small nowrap" }, Math.round((n / arr.length) * 100) + "% mentioned (" + n + "/" + arr.length + ")", h("div", { class: "tiny muted" }, ci + " cited")); };
          return h("tr", {}, h("td", {}, e), ...months.map((m) => cell(log.filter((x) => x.engine === e && String(x.date).startsWith(m)))), cell(log.filter((x) => x.engine === e)));
        }))));
    };
    return h("div", {},
      h("p", { class: "callout" }, "These are manual spot checks: someone asks an AI assistant the prompt and records what it said. Answers vary between runs, accounts and locations, so treat the rates as a rough signal, not a measurement."),
      field("Test prompts (one per line; seeded from tracked keywords)", pt, null, { id: "aiPrompts" }),
      h("h3", {}, "Log a check"),
      h("div", { class: "row top" }, field("Date", fDate, null, { id: "aiDate" }), field("Engine", fEngine, null, { id: "aiEngine" }), field("Prompt", fPrompt, null, { id: "aiPrompt" }), field("Brand mentioned?", fMent, null, { id: "aiMentioned" }), field("Site cited?", fCited, null, { id: "aiCited" })),
      h("div", { class: "row top" }, field("Recommended instead", fInstead, null, { id: "aiInstead" }), field("Notes", fNotes, null, { id: "aiNotes" })),
      btn("Add to log", () => {
        if (!fPrompt.value) { toast("Add a test prompt first", "err"); return; }
        const e = { id: uid("ai_"), date: fDate.value || todayStr(), engine: fEngine.value, prompt: fPrompt.value, mentioned: fMent.value === "yes", cited: fCited.value === "yes", recommendedInstead: fInstead.value.trim(), notes: fNotes.value.trim() };
        saveDoc({ aiLog: log.concat([e]).slice(-500), aiPrompts: Array.isArray(doc.aiPrompts) ? doc.aiPrompts : prompts });
        toast("Check logged"); App.render();
      }, { primary: true, id: "aiAdd" }),
      h("h3", { style: "margin-top:16px" }, "Mention rate per engine"), summary(),
      log.length ? h("details", { style: "margin-top:12px" }, h("summary", {}, "Log (" + log.length + ")"), h("div", { class: "table-wrap" }, h("table", { class: "data", id: "aiLogTable" }, h("thead", {}, h("tr", {}, ["Date", "Engine", "Prompt", "Mentioned", "Cited", "Instead", "Notes", ""].map((t) => h("th", {}, t)))),
        h("tbody", {}, log.slice().reverse().map((e) => h("tr", {}, h("td", { class: "nowrap" }, e.date), h("td", {}, e.engine), h("td", { class: "small" }, e.prompt), h("td", {}, e.mentioned ? "yes" : "no"), h("td", {}, e.cited ? "yes" : "no"), h("td", { class: "small" }, e.recommendedInstead || ""), h("td", { class: "small" }, e.notes || ""),
          h("td", {}, btn("Delete", () => { saveDoc({ aiLog: log.filter((x) => x.id !== e.id) }); App.render(); }, { small: true, danger: true })))))))) : null);
  }

  Object.assign(UI, { sparkline, openGscImport });
})();
