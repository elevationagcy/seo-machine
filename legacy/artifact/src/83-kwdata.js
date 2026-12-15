/* ===== keyword data in: CSV/TSV import with column mapping, SERP check notes ===== */
(() => {
  const SOURCES = ["Google Ads Keyword Planner", "Search Console", "Ahrefs", "Semrush", "Ubersuggest", "other"];

  /** Read a File as text, decoding UTF-16 Keyword Planner exports; rejects zip files with a plain message. */
  function readTable(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => { try { if (CSV.isZip(r.result)) { rej(new Error("That is a zip file. Search Console's Export > Download CSV gives a zip: unzip it first and upload the CSV inside (Queries.csv or Pages.csv). Zip files are not supported.")); return; } res(CSV.decode(r.result)); } catch (e) { rej(e); } };
      r.onerror = () => rej(r.error);
      r.readAsArrayBuffer(file);
    });
  }

  /** Shared mapping UI: returns {el, read(text) -> bool, records(), header} */
  function mapper(fieldsWanted) {
    const st = { rows: [], headerIdx: 0, map: {}, header: [] };
    const box = h("div", { id: "csvMap", style: "margin-top:10px" });
    function draw() {
      const opts = (sel) => [h("option", { value: "-1" }, "(none)"), ...st.header.map((hd, i) => h("option", { value: String(i), selected: sel === i }, hd || "column " + (i + 1)))];
      const selects = fieldsWanted.map(([key, label]) => {
        const s = h("select", { id: "map_" + key, "aria-label": "Column for " + label }, opts(st.map[key]));
        s.addEventListener("change", () => { const v = parseInt(s.value, 10); if (v >= 0) st.map[key] = v; else delete st.map[key]; drawPreview(); });
        return h("label", { class: "small", style: "display:flex;flex-direction:column;gap:2px;min-width:140px" }, label, s);
      });
      const hdrSel = h("select", { id: "map_header", "aria-label": "Header row" }, st.rows.slice(0, 20).map((r, i) => h("option", { value: String(i), selected: i === st.headerIdx }, "Row " + (i + 1) + ": " + r.slice(0, 4).join(" | ").slice(0, 70))));
      hdrSel.addEventListener("change", () => { st.headerIdx = parseInt(hdrSel.value, 10); st.header = st.rows[st.headerIdx] || []; st.map = CSV.autoMap(st.header); draw(); });
      box.replaceChildren(h("h3", {}, "Columns"), h("p", { class: "small muted" }, "Detected from the header names. Change any column the detection got wrong."),
        h("label", { class: "small", style: "display:flex;flex-direction:column;gap:2px;margin-bottom:8px" }, "Header row", hdrSel),
        h("div", { class: "row top" }, selects), h("div", { id: "csvPreview", style: "margin-top:10px" }));
      drawPreview();
    }
    function drawPreview() {
      const recs = CSV.records(st.rows, st.headerIdx, st.map);
      const pv = $("#csvPreview", box); if (!pv) return;
      const cols = fieldsWanted.filter(([k]) => st.map[k] != null);
      pv.replaceChildren(h("p", { class: "small" }, recs.length + " data rows found."),
        recs.length ? h("div", { class: "table-wrap" }, h("table", { class: "data" }, h("thead", {}, h("tr", {}, cols.map(([, l]) => h("th", {}, l)))),
          h("tbody", {}, recs.slice(0, 5).map((r) => h("tr", {}, cols.map(([k]) => h("td", { class: "small" }, r[k] == null ? "-" : String(r[k])))))))) : null);
    }
    return {
      el: box, st,
      read(text) {
        st.rows = CSV.parse(text);
        if (!st.rows.length) { box.replaceChildren(h("p", { class: "callout warn" }, "No rows found in that data.")); return false; }
        st.headerIdx = CSV.findHeader(st.rows); st.header = st.rows[st.headerIdx] || []; st.map = CSV.autoMap(st.header);
        draw(); return true;
      },
      records: () => CSV.records(st.rows, st.headerIdx, st.map),
    };
  }

  function openKeywordImport(clientId) {
    const { field } = UI;
    const ta = h("textarea", { class: "code big", id: "kwCsv", placeholder: "Paste CSV or TSV here (with its header row), or choose the exported file below." });
    const file = h("input", { type: "file", id: "kwCsvFile", accept: ".csv,.tsv,.txt,text/csv,text/tab-separated-values" });
    const src = h("select", { id: "kwSource" }, SOURCES.map((s) => h("option", { value: s }, s)));
    const addNew = h("input", { type: "checkbox", id: "kwAddNew", checked: true });
    const M = mapper(CSV.FIELDS.filter(([k]) => k !== "ctr").map(([k, l]) => [k, l]));
    let ok = false;
    const read = (text) => { ok = M.read(text); if (ok) src.value = CSV.guessSource(M.st.header); setBtn(); };
    file.addEventListener("change", async () => { const f = file.files && file.files[0]; if (!f) return; try { const t = await readTable(f); ta.value = t.length > 200000 ? "" : t; read(t); } catch (e) { M.el.replaceChildren(h("p", { class: "callout warn" }, String(e.message || e))); ok = false; setBtn(); } });
    let dlg;
    const setBtn = () => { if (dlg) { dlg.actions[2].disabled = !ok; dlg.actions[2].title = ok ? "" : "Read the data first"; } };
    dlg = openDialog({
      title: "Import keyword data", wide: true,
      body: h("div", {},
        h("p", { class: "small muted" }, "Paste or upload an export from Google Ads Keyword Planner (UTF-16 tab files with title rows are fine), Search Console (Queries), Ahrefs, Semrush or Ubersuggest. Rows are merged onto existing keywords by their normalised text; new ones are added with source \"import\". Nothing is estimated."),
        ta, h("div", { class: "row", style: "margin-top:8px" }, file),
        h("div", { class: "row", style: "margin-top:8px" }, field("Data source", src, null, { id: "kwSource" }), h("label", { class: "check small", for: "kwAddNew" }, addNew, "Add keywords that are not in the plan yet (up to 300, highest impressions and volume first)")),
        M.el),
      actions: [{ label: "Cancel" }, { label: "Read data", onClick: () => { read(ta.value); return false; } }, { label: "Import", primary: true, disabled: true, title: "Read the data first", onClick: () => {
        const recs = M.records();
        if (M.st.map.keyword == null) { toast("Choose which column holds the keyword or query", "err"); return false; }
        const c = store.getClient(clientId); if (!c) return;
        const r = KwData.merge(c.keywords, recs, { source: src.value, addNew: addNew.checked, maxNew: 300, assetType: Types.get(House.overrides(c).preferredType || "landing").id });
        UI.saveKeywords(c, r.keywords);
        toast(r.updated + " updated, " + r.added + " added" + (r.skipped ? ", " + r.skipped + " skipped" : "") + (r.overlaps ? "; " + r.overlaps + " overlap" + (r.overlaps > 1 ? "s" : "") + " set from ranking URLs" : ""));
        App.render();
      } }],
    });
    ta.addEventListener("input", () => { ok = false; setBtn(); });
  }

  function openSerpDialog(clientId, kwId) {
    const { field } = UI;
    const c = store.getClient(clientId); if (!c) return;
    const k = asArray(c.keywords).find((x) => x.id === kwId); if (!k) return;
    const s = k.serp || {};
    const top3 = h("textarea", { id: "serpTop3", rows: 3, value: asArray(s.top3).join("\n"), placeholder: "One per line: site or business in positions 1-3" });
    const targeting = h("select", { id: "serpTargeting" }, [["", "not noted"], ["yes", "yes, the phrase is in their titles/URLs"], ["mixed", "some of them"], ["no", "no, nobody targets it exactly"]].map(([v, l]) => h("option", { value: v, selected: (s.targeting || "") === v }, l)));
    const yn = (id, label, val) => { const i = h("input", { type: "checkbox", id, checked: !!val }); return h("label", { class: "check small", for: id }, i, label); };
    const types = h("div", { class: "row" }, yn("serpLocal", "Local pack", s.localPack), yn("serpLists", "List articles", s.lists), yn("serpForums", "Forums (Reddit, Quora...)", s.forums), yn("serpAio", "AI Overview present", s.aiOverview));
    const verdict = h("select", { id: "serpVerdict" }, [["", "no verdict yet"], ["go", "go"], ["later", "later"], ["skip", "skip"]].map(([v, l]) => h("option", { value: v, selected: (s.verdict || "") === v }, l)));
    const notes = h("textarea", { id: "serpNotes", rows: 2, value: s.notes || "" });
    const link = h("a", { href: "https://www.google.com/search?q=" + encodeURIComponent(k.keyword), target: "_blank", rel: "noopener noreferrer", id: "serpOpen" }, "Open Google for \"" + k.keyword + "\"");
    openDialog({
      title: "SERP check: " + k.keyword, wide: true,
      body: h("div", {}, h("p", { class: "small muted" }, "Look at the results page yourself (ideally logged out, in the client's city), then note what you saw. This tool does not read Google. "), h("p", {}, link),
        field("Who ranks in the top 3", top3, null, { id: "serpTop3" }), field("Are they targeting the exact phrase in title or URL?", targeting, null, { id: "serpTargeting" }),
        h("fieldset", { style: "border:none;padding:0;margin:0 0 12px" }, h("legend", { class: "small", style: "font-weight:600;margin-bottom:6px" }, "Result types on the page"), types),
        field("Verdict", verdict, null, { id: "serpVerdict" }), field("Notes", notes, null, { id: "serpNotes" })),
      actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: () => {
        const cc = store.getClient(clientId); const cur = clone(asArray(cc.keywords)); const x = cur.find((y) => y.id === kwId); if (!x) return;
        x.serp = { top3: top3.value.split("\n").map((t) => t.trim()).filter(Boolean).slice(0, 5), targeting: targeting.value, localPack: $("#serpLocal").checked, lists: $("#serpLists").checked, forums: $("#serpForums").checked, aiOverview: $("#serpAio").checked, verdict: verdict.value, notes: notes.value.trim().slice(0, 1000), checkedAt: nowIso() };
        UI.saveKeywords(cc, cur); App.render();
      } }],
    });
  }

  Object.assign(UI, { openKeywordImport, openSerpDialog, readTable, csvMapper: mapper });
})();
