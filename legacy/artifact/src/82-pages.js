/* ===== site pages (#pages): snapshots, capture from pasted/uploaded HTML or text, instant audit, improve, technical checklist ===== */
(() => {
  const CAPTURE_NOTE = "This tool cannot open websites. Capture a page by pasting its HTML or text, or uploading the saved .html file. In a Claude chat you can also ask Claude to fetch a client's pages and load them here.";
  const SOURCE_LABEL = { "paste-html": "pasted HTML", "paste-text": "pasted text", upload: "uploaded file", "claude-chat": "loaded by Claude in chat" };
  const SITE_TEXT_CAP = 40000, APPEND_CAP = 6000;

  /* ---- audits for all of a client's snapshots, memoised on the snapshot set ---- */
  let memo = { key: "", map: new Map() };
  function audits(c) {
    const pages = store.listPages(c.id);
    const key = c.id + "|" + (c.updatedAt || "") + "|" + pages.map((p) => p.id + "@" + (p.capturedAt || "") + "@" + (p.updatedAt || "")).join(",");
    if (memo.key === key) return memo.map;
    const banned = Prompts.banList(c, store.getSettings());
    const map = new Map();
    for (const p of pages) { try { map.set(p.id, PageAudit.run(p, { client: c, banned, snapshots: pages })); } catch (e) { console.warn("[audit]", p.id, e); map.set(p.id, []); } }
    memo = { key, map };
    return map;
  }
  function pageFor(c, url) { const k = Url.key(url, c.website || undefined); return store.listPages(c.id).find((p) => Url.key(p.url, c.website || undefined) === k) || null; }
  function mappedKeywords(c, url) {
    const k = Url.key(url, c.website || undefined);
    const out = new Set();
    for (const kw of asArray(c.keywords)) {
      if (kw.cannibalizes && Url.key(kw.cannibalizes, c.website || undefined) === k) out.add(kw.keyword);
      else if (kw.metrics && kw.metrics.rankingUrl && Url.key(kw.metrics.rankingUrl, c.website || undefined) === k) out.add(kw.keyword);
    }
    for (const a of store.listAssets(c.id)) if (a.kind === "improve" && a.original && Url.key(a.original.url, c.website || undefined) === k) out.add(a.keyword);
    return Array.from(out);
  }
  function absUrl(c, raw) {
    const s = String(raw || "").trim(); if (!s) return "";
    return Url.abs(s, c.website || undefined) || Url.abs("https://" + s.replace(/^\/+/, "")) || "";
  }

  /* =========================== view =========================== */
  VIEW_FNS.pages = function viewPages() {
    const { btn, needClient, emptyMsg, go } = UI;
    const c = UI.currentClient();
    if (!c) return needClient("Site pages need a client");
    const ui = App.ui.pages;
    ui.tab = App.param === "technical" ? "technical" : "pages";
    const tabs = h("div", { class: "tabs", role: "tablist" }, [["pages", "Pages"], ["technical", "Technical"]].map(([id, label]) => h("button", { type: "button", role: "tab", id: "pgtab_" + id, "aria-selected": ui.tab === id ? "true" : "false", onclick: () => { ui.tab = id; go(id === "technical" ? "#pages/technical" : "#pages"); } }, label)));
    const body = ui.tab === "technical" ? technical(c) : pagesTable(c);
    return h("div", {}, h("div", { class: "panel" }, h("h2", {}, "Site pages: " + (c.name || "")), h("p", { class: "callout", id: "captureNote" }, CAPTURE_NOTE), tabs, body));
  };

  function pagesTable(c) {
    const { btn, emptyMsg } = UI;
    const pages = store.listPages(c.id);
    const au = audits(c);
    const rows = new Map();
    for (const p of asArray(c.existingPages)) {
      const url = typeof p === "string" ? p.split("|")[0].trim() : p.url; if (!url) continue;
      rows.set(Url.key(url, c.website || undefined), { url, title: typeof p === "string" ? (p.split("|")[1] || "").trim() : p.title || "", h1: typeof p === "string" ? "" : p.h1 || "", snap: null, listed: true });
    }
    for (const s of pages) {
      const k = Url.key(s.url, c.website || undefined);
      const r = rows.get(k) || { url: s.url, title: "", h1: "", listed: false };
      r.snap = s; rows.set(k, r);
    }
    const drop = h("div", { class: "dropzone", id: "dropZone", tabindex: "0" }, "Drop saved .html files here to capture them, or ", h("label", { class: "linkbtn", for: "bulkFile" }, "choose files"), ".",
      h("input", { type: "file", id: "bulkFile", accept: ".html,.htm,text/html", multiple: true, class: "sr-only", onchange: (e) => { const fl = Array.from(e.target.files || []); e.target.value = ""; if (fl.length) bulkCapture(c, fl); } }));
    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); const fl = Array.from((e.dataTransfer && e.dataTransfer.files) || []).filter((f) => /\.html?$/i.test(f.name) || f.type === "text/html"); if (fl.length) bulkCapture(c, fl); else toast("Drop .html files saved from the browser (File > Save page as)", "err"); });
    const list = Array.from(rows.values()).sort((a, b) => String(a.url).localeCompare(String(b.url)));
    const table = list.length ? h("div", { class: "table-wrap" }, h("table", { class: "data", id: "pagesTable" },
      h("thead", {}, h("tr", {}, ["URL", "Title", "H1", "Words", "Snapshot", "Keywords mapped", "High findings", "Actions"].map((t) => h("th", {}, t)))),
      h("tbody", {}, list.map((r) => {
        const s = r.snap;
        const f = s ? (au.get(s.id) || []) : [];
        const highs = f.filter((x) => x.severity === "high").length;
        const kws = mappedKeywords(c, r.url);
        return h("tr", { dataset: { url: r.url } },
          h("td", { class: "url" }, r.url, !r.listed ? h("div", { class: "tiny muted" }, "not in the profile's existing pages") : null),
          h("td", { class: "small" }, (s && s.title) || r.title || h("span", { class: "muted" }, "-")),
          h("td", { class: "small" }, (s && s.h1) || r.h1 || h("span", { class: "muted" }, "-")),
          h("td", { class: "num" }, s ? String(s.wordCount || 0) : h("span", { class: "muted" }, "-")),
          h("td", { class: "small nowrap" }, s ? [fmtDate(s.capturedAt), h("div", { class: "tiny muted" }, SOURCE_LABEL[s.source] || s.source || "")] : h("span", { class: "muted" }, "no snapshot")),
          h("td", { class: "small" }, kws.length ? kws.join(", ") : h("span", { class: "muted" }, "-")),
          h("td", {}, s ? h("span", { class: "chip " + (highs ? "sev-high" : "score-good"), title: f.length + " findings in total" }, String(highs)) : h("span", { class: "muted" }, "-")),
          h("td", { class: "nowrap" },
            btn(s ? "Update" : "Capture", () => openCapture({ clientId: c.id, url: r.url }), { small: true }),
            s ? btn("View", () => viewSnapshot(c, s), { small: true }) : null,
            btn("Improve", () => s ? openImproveDialog(c, s) : openCapture({ clientId: c.id, url: r.url, intro: "Capture this page first. The Improve dialog opens after you save.", onSaved: (doc) => openImproveDialog(store.getClient(c.id) || c, doc) }), { small: true, disabledReason: aiDisabledReason() }),
            s ? btn("Remove snapshot", async () => { if (await confirmDialog("Remove the snapshot of " + s.url + "? Assets already improved from it keep their copy of the original.", { okLabel: "Remove", danger: true })) { store.deletePage(s.id); toast("Snapshot removed"); } }, { small: true, danger: true }) : null));
      }))))
      : emptyMsg("No pages yet. Add the client's existing pages to the profile, or capture a page.");
    return h("div", {},
      h("div", { class: "row", style: "margin-bottom:10px" }, btn("Capture a page", () => openCapture({ clientId: c.id, url: "" }), { primary: true, id: "captureBtn" }),
        h("span", { class: "small muted" }, pages.length + " snapshot" + (pages.length === 1 ? "" : "s") + " · " + list.length + " known URL" + (list.length === 1 ? "" : "s"))),
      drop, table,
      h("p", { class: "note" }, "High findings come from the instant audit (no AI call): titles, meta, headings, thin content, noindex, schema, alt text, internal links, slogan headings, templated headings, near-duplicates and AI-sounding phrasing. View a page for the full list with fixes."));
  }

  /* =========================== capture =========================== */
  function readFile(file) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result || "")); r.onerror = () => rej(r.error); r.readAsText(file); }); }
  function headingsToText(hs) { return (hs || []).map((x) => (x.level === 3 ? "### " : "## ") + x.text).join("\n"); }
  function textToHeadings(t) { return String(t || "").split("\n").map((l) => /^\s*(#{2,6})\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ level: m[1].length === 2 ? 2 : 3, text: m[2].trim() })).filter((x) => x.text); }

  /** opts: {clientId, url, onSaved(doc), intro, file} */
  function openCapture(opts) {
    const { field } = UI;
    const c0 = store.getClient(opts.clientId); if (!c0) return;
    const existing = opts.url ? pageFor(c0, opts.url) : null;
    const st = { tab: opts.file ? "upload" : "html", extracted: null, source: "" };
    const urlIn = h("input", { type: "text", id: "capUrl", value: opts.url || "", placeholder: "https://example.com/services/... or /services/..." });
    const htmlIn = h("textarea", { class: "code big", id: "capHtml", placeholder: "In the browser: View Source (Ctrl+U / Cmd+Option+U), select all, copy, paste here." });
    const fileIn = h("input", { type: "file", id: "capFile", accept: ".html,.htm,text/html" });
    const textIn = h("textarea", { class: "big", id: "capText", placeholder: "Paste the page's visible copy. Start heading lines with ## or ### to keep the outline." });
    const tTitle = h("input", { type: "text", id: "capTextTitle" }), tMeta = h("input", { type: "text", id: "capTextMeta" }), tH1 = h("input", { type: "text", id: "capTextH1" });
    const panes = {
      html: h("div", {}, field("Page HTML", htmlIn, "The HTML is parsed as inert data. Nothing in it runs, loads or is shown as HTML.", { id: "capHtml" })),
      upload: h("div", {}, field("Saved .html file", fileIn, "Save the page in the browser (File > Save page as, HTML only) and choose it here.", { id: "capFile" }), h("div", { class: "small muted", id: "capFileName" }, "")),
      text: h("div", {}, field("Visible text", textIn, null, { id: "capText" }), h("div", { class: "form-grid" }, field("Title tag (optional)", tTitle, null, { id: "capTextTitle" }), field("H1 (optional)", tH1, null, { id: "capTextH1" }), field("Meta description (optional)", tMeta, null, { id: "capTextMeta", full: true }))),
    };
    let fileText = "", fileName = "";
    fileIn.addEventListener("change", async () => { const f = fileIn.files && fileIn.files[0]; if (!f) return; fileText = await readFile(f); fileName = f.name; $("#capFileName", dlg.el).textContent = "Loaded " + f.name + " (" + Math.round(fileText.length / 1024) + " KB)"; });
    if (opts.file) { readFile(opts.file).then((t) => { fileText = t; fileName = opts.file.name; const el = $("#capFileName", dlg.el); if (el) el.textContent = "Loaded " + fileName; doExtract(); }); }
    const tabBar = h("div", { class: "tabs", role: "tablist" });
    const paneBox = h("div", {});
    const renderTabs = () => {
      tabBar.replaceChildren(...[["html", "Paste HTML"], ["upload", "Upload .html"], ["text", "Paste text"]].map(([id, l]) => h("button", { type: "button", role: "tab", id: "capTab_" + id, "aria-selected": st.tab === id ? "true" : "false", onclick: () => { st.tab = id; renderTabs(); } }, l)));
      paneBox.replaceChildren(panes[st.tab]);
    };
    renderTabs();
    const out = h("div", { id: "capExtract", style: "margin-top:12px" });
    const append = h("input", { type: "checkbox", id: "capAppend" });
    const doExtract = () => {
      const c = store.getClient(opts.clientId) || c0;
      const url = absUrl(c, urlIn.value);
      let ex;
      if (st.tab === "text") {
        if (!textIn.value.trim()) { toast("Paste the page text first", "err"); return; }
        ex = Extract.fromText(textIn.value, { url, title: tTitle.value, metaDescription: tMeta.value, h1: tH1.value }); st.source = "paste-text";
      } else {
        const html = st.tab === "upload" ? fileText : htmlIn.value;
        if (!String(html).trim()) { toast(st.tab === "upload" ? "Choose a saved .html file first" : "Paste the page HTML first", "err"); return; }
        ex = Extract.fromHtml(html, url); st.source = st.tab === "upload" ? "upload" : "paste-html";
        if (!url && (ex.canonical || ex.ogUrl)) { urlIn.value = Url.abs(ex.canonical) || Url.abs(ex.ogUrl) || ""; }
      }
      st.extracted = ex;
      showExtraction(ex);
    };
    const showExtraction = (ex) => {
      const eTitle = h("input", { type: "text", id: "exTitle", value: ex.title }); const eMeta = h("textarea", { id: "exMeta", rows: 2, value: ex.metaDescription }); const eH1 = h("input", { type: "text", id: "exH1", value: ex.h1 });
      const eHead = h("textarea", { class: "code", id: "exHeadings", rows: 6, value: headingsToText(ex.headings) }); const eText = h("textarea", { class: "big", id: "exText", value: ex.text });
      const eSchema = h("input", { type: "text", id: "exSchema", value: (ex.schemaTypes || []).join(", ") }); const eNoidx = h("input", { type: "checkbox", id: "exNoindex", checked: !!ex.noindex });
      const noAlt = (ex.images || []).filter((im) => im.alt == null || !String(im.alt).trim()).length;
      st.fields = { eTitle, eMeta, eH1, eHead, eText, eSchema, eNoidx };
      out.replaceChildren(h("h3", {}, "Check the extraction"),
        h("p", { class: "small muted" }, "Correct anything the parser got wrong before saving. " + (st.source === "paste-text" ? "Pasted text has no links, images or schema to read." : ex.wordCount + " words · " + (ex.internalLinks || []).length + " internal links · " + (ex.images || []).length + " images (" + noAlt + " without alt)" + (ex.canonical ? " · canonical " + ex.canonical : "") + (ex.schemaInvalid ? " · " + ex.schemaInvalid + " JSON-LD block(s) did not parse" : ""))),
        h("div", { class: "form-grid" }, field("Title tag", eTitle, null, { id: "exTitle" }), field("H1", eH1, ex.h1Count > 1 ? ex.h1Count + " H1s on the page; the first is shown" : null, { id: "exH1" }), field("Meta description", eMeta, null, { id: "exMeta", full: true }),
          field("Heading outline (## H2, ### H3)", eHead, null, { id: "exHeadings", full: true }), field("Main body text", eText, "Prefers <main>/<article>; otherwise the body minus navigation, header, footer, sidebars, scripts and forms. Max 20,000 characters.", { id: "exText", full: true }),
          field("JSON-LD types", eSchema, "Comma separated", { id: "exSchema" }), h("label", { class: "check small", for: "exNoindex", style: "align-self:center" }, eNoidx, "Robots meta says noindex")),
        h("label", { class: "check small", for: "capAppend" }, append, "Add this page's facts to the client profile's site text (appends up to " + APPEND_CAP.toLocaleString() + " characters; site text is capped at " + SITE_TEXT_CAP.toLocaleString() + ")"));
      if (dlg) { dlg.actions[1].disabled = false; dlg.actions[1].title = ""; }
    };
    const extractBtn = h("button", { type: "button", class: "btn", id: "capExtractBtn", onclick: doExtract }, "Extract");
    const dlg = openDialog({
      title: existing ? "Update snapshot" : "Capture a page", wide: true,
      body: h("div", {}, opts.intro ? h("p", { class: "callout" }, opts.intro) : null, h("p", { class: "small muted" }, CAPTURE_NOTE),
        field("Page URL", urlIn, "Full URL, or a path such as /services/meta-ads (joined to the client's website).", { id: "capUrl" }), tabBar, paneBox, h("div", { class: "row", style: "margin-top:8px" }, extractBtn), out),
      actions: [{ label: "Cancel" }, { label: "Save snapshot", primary: true, disabled: true, title: "Extract the page first", onClick: () => save() }],
    });
    function save() {
      const c = store.getClient(opts.clientId); if (!c) return false;
      const ex = st.extracted; if (!ex) return false;
      const url = absUrl(c, urlIn.value) || Url.abs(ex.canonical) || "";
      if (!url) { toast("Enter the page URL (full URL or a path on the client's website)", "err"); urlIn.focus(); return false; }
      const F = st.fields;
      const text = F.eText.value.slice(0, 20000);
      const doc = {
        id: Url.pageId(c.id, url), clientId: c.id, url, title: F.eTitle.value.trim(), metaDescription: F.eMeta.value.trim(), h1: F.eH1.value.trim(),
        headings: textToHeadings(F.eHead.value), text, wordCount: Extract.bodyWords(text),
        schemaTypes: F.eSchema.value.split(",").map((x) => x.trim()).filter(Boolean), internalLinks: ex.internalLinks || [], images: ex.images || [],
        capturedAt: nowIso(), source: st.source, note: fileName ? "file: " + fileName : "",
        canonical: ex.canonical || "", noindex: !!F.eNoidx.checked, h1Count: F.eH1.value.trim() ? Math.max(1, ex.h1Count || 1) : 0,
      };
      if (ex.schemaInvalid) doc.schemaInvalid = ex.schemaInvalid;
      store.savePage(doc);
      if (append.checked) appendSiteText(c, doc);
      toast("Snapshot saved: " + url);
      if (opts.onSaved) setTimeout(() => opts.onSaved(store.getPage(doc.id) || doc), 0);
    }
    return dlg;
  }
  function appendSiteText(c, doc) {
    const cur = String(c.siteText || "");
    const room = SITE_TEXT_CAP - cur.length - 100;
    if (room < 500) { toast("Site text is full (" + SITE_TEXT_CAP.toLocaleString() + " characters); not appended", "err"); return; }
    const chunk = String(doc.text || "").slice(0, Math.min(APPEND_CAP, room));
    const add = "\n\n--- Page: " + doc.url + " (captured " + todayStr() + ") ---\n" + (doc.title ? "Title: " + doc.title + "\n" : "") + chunk;
    store.saveClient(Object.assign({}, c, { siteText: (cur.trim() ? cur.replace(/\s+$/, "") : "") + add }));
    toast("Added " + chunk.length.toLocaleString() + " characters to the client's site text");
  }

  /* ---- bulk capture: several .html files at once, URL guessed from canonical / og:url ---- */
  async function bulkCapture(c, files) {
    const { field } = UI;
    if (files.length === 1) { openCapture({ clientId: c.id, url: "", file: files[0] }); return; }
    const items = [];
    for (const f of files.slice(0, 50)) {
      try { const t = await readFile(f); const ex = Extract.fromHtml(t, ""); items.push({ name: f.name, ex, guess: Url.abs(ex.canonical) || Url.abs(ex.ogUrl) || "" }); }
      catch (e) { items.push({ name: f.name, err: String(e && e.message || e) }); }
    }
    const inputs = items.map((it, i) => h("input", { type: "text", id: "bulkUrl" + i, value: it.guess, placeholder: "URL for " + it.name, disabled: !!it.err }));
    const append = h("input", { type: "checkbox", id: "bulkAppend" });
    openDialog({
      title: "Capture " + items.length + " pages", wide: true,
      body: h("div", {}, h("p", { class: "small muted" }, "Each file needs its page URL. Guesses come from the canonical or og:url tag; correct them before saving. Snapshots are saved as parsed (open one later to correct it)."),
        h("div", { class: "table-wrap" }, h("table", { class: "data" }, h("thead", {}, h("tr", {}, h("th", {}, "File"), h("th", {}, "Title"), h("th", {}, "Words"), h("th", {}, "URL"))),
          h("tbody", {}, items.map((it, i) => h("tr", {}, h("td", { class: "small" }, it.name), h("td", { class: "small" }, it.err ? "Could not read: " + it.err : it.ex.title || "-"), h("td", { class: "num" }, it.err ? "-" : String(it.ex.wordCount)), h("td", { style: "min-width:260px" }, h("label", { class: "sr-only", for: inputs[i].id }, "URL for " + it.name), inputs[i])))))),
        h("label", { class: "check small", for: "bulkAppend", style: "margin-top:10px" }, append, "Also add each page's facts to the client profile's site text")),
      actions: [{ label: "Cancel" }, { label: "Save all", primary: true, onClick: () => {
        let n = 0, missing = 0;
        items.forEach((it, i) => {
          if (it.err) return;
          const cc = store.getClient(c.id) || c;
          const url = absUrl(cc, inputs[i].value); if (!url) { missing++; return; }
          const ex = it.ex;
          const doc = { id: Url.pageId(cc.id, url), clientId: cc.id, url, title: ex.title, metaDescription: ex.metaDescription, h1: ex.h1, headings: ex.headings, text: ex.text, wordCount: ex.wordCount, schemaTypes: ex.schemaTypes, internalLinks: ex.internalLinks, images: ex.images, capturedAt: nowIso(), source: "upload", note: "file: " + it.name, canonical: ex.canonical || "", noindex: !!ex.noindex, h1Count: ex.h1Count };
          if (ex.schemaInvalid) doc.schemaInvalid = ex.schemaInvalid;
          store.savePage(doc); n++;
          if (append.checked) appendSiteText(store.getClient(cc.id) || cc, doc);
        });
        if (missing) toast(missing + " file" + (missing > 1 ? "s" : "") + " skipped: no URL", "err");
        toast(n + " snapshot" + (n === 1 ? "" : "s") + " saved");
      } }],
    });
  }

  /* ---- view one snapshot with its audit ---- */
  function viewSnapshot(c, s) {
    const f = audits(c).get(s.id) || PageAudit.run(s, { client: c, banned: Prompts.banList(c, store.getSettings()), snapshots: store.listPages(c.id) });
    const kv = (k, v) => h("div", { class: "small" }, h("strong", {}, k + ": "), v || h("span", { class: "muted" }, "(none)"));
    openDialog({
      title: "Snapshot: " + s.url, wide: true,
      body: h("div", { id: "snapView" },
        h("p", { class: "small muted" }, "Captured " + fmtDate(s.capturedAt) + " from " + (SOURCE_LABEL[s.source] || s.source || "unknown") + (s.note ? " · " + s.note : "")),
        kv("Title", s.title), kv("Meta description", s.metaDescription), kv("H1", s.h1), kv("Words", String(s.wordCount || 0)), kv("JSON-LD types", (s.schemaTypes || []).join(", ")),
        kv("Robots", s.noindex ? "noindex" : "indexable (no noindex found)"), kv("Internal links", String((s.internalLinks || []).length)), kv("Images", String((s.images || []).length)),
        h("h3", { style: "margin-top:14px" }, "Instant audit (" + f.length + ")"),
        f.length ? h("ul", { class: "issue-list", id: "auditList" }, f.map((x) => h("li", {}, h("span", { class: "chip sev-" + x.severity }, x.severity), " ", x.message, x.quote ? h("div", {}, h("q", {}, x.quote)) : null, h("div", { class: "small" }, "Fix: " + x.fix)))) : h("p", { class: "muted small" }, "No findings."),
        h("h3", {}, "Heading outline"), (s.headings || []).length ? h("ul", {}, s.headings.map((x) => h("li", { style: x.level === 3 ? "margin-left:1.2em" : null }, (x.level === 3 ? "H3 " : "H2 ") + x.text))) : h("p", { class: "muted small" }, "No H2/H3."),
        h("h3", {}, "Body text"), h("pre", { class: "out" }, s.text || ""),
        (s.internalLinks || []).length ? h("details", {}, h("summary", {}, "Internal links (" + s.internalLinks.length + ")"), h("ul", { class: "small" }, s.internalLinks.map((l) => h("li", {}, (l.anchor || "(no anchor text)") + " -> " + l.href)))) : null),
      actions: [{ label: "Close" }, { label: "Update snapshot", onClick: () => { setTimeout(() => openCapture({ clientId: c.id, url: s.url }), 0); } }, { label: "Improve this page", primary: true, disabled: !!aiDisabledReason(), title: aiDisabledReason(), onClick: () => { setTimeout(() => openImproveDialog(c, s), 0); } }],
    });
  }

  /* ---- improve ---- */
  function enqueueImprove(c, snap, { keyword = "", keywordId = "", assetType = "landing", instructions = "" } = {}) {
    Runner.enqueue({ clientId: c.id, clientName: c.name, mode: "improve", pageId: snap.id, pageUrl: snap.url, keyword, keywordId, assetType, instructions });
    if (keywordId) Runner.setKeywordStatus(c.id, keywordId, (k) => { if (k.status !== "done") k.status = "queued"; });
    toast("Improve job queued for " + snap.url + ". Press Start in Run.");
    App.render();
  }
  function openImproveDialog(c, snap) {
    const { field } = UI;
    const mapped = new Set(mappedKeywords(c, snap.url).map((x) => Lint.norm(x)));
    const kws = asArray(c.keywords).slice().sort((a, b) => (mapped.has(Lint.norm(b.keyword)) ? 1 : 0) - (mapped.has(Lint.norm(a.keyword)) ? 1 : 0) || String(a.keyword).localeCompare(String(b.keyword)));
    const kwSel = h("select", { id: "impKeyword" }, h("option", { value: "__keep" }, "Keep current focus (the reviewer infers the page's target query)"),
      ...kws.map((k) => h("option", { value: k.id }, k.keyword + (mapped.has(Lint.norm(k.keyword)) ? " (mapped to this page)" : ""))), h("option", { value: "__other" }, "Another keyword..."));
    const other = h("input", { type: "text", id: "impOther", placeholder: "Type the target keyword", disabled: true });
    kwSel.addEventListener("change", () => { other.disabled = kwSel.value !== "__other"; if (!other.disabled) other.focus(); });
    const typeSel = h("select", { id: "impType" }, Types.all().map((t) => h("option", { value: t.id, selected: t.id === "landing" }, t.name)));
    const instr = h("textarea", { id: "impInstr", rows: 3, placeholder: "Optional: what the team wants changed or kept" });
    openDialog({
      title: "Improve " + snap.url, wide: true,
      body: h("div", {},
        h("p", { class: "small muted" }, "The machine reviews the page as it is (Before score), rewrites it keeping every true fact and the URL, then runs the normal review and revise loop to the target (After score). Any slug change is listed as a recommendation that needs a 301 redirect, never applied."),
        field("Target keyword", kwSel, null, { id: "impKeyword" }), field("Other keyword", other, null, { id: "impOther" }),
        field("Restructure as", typeSel, "Landing page by default.", { id: "impType" }), field("Extra instructions for this job", instr, null, { id: "impInstr" })),
      actions: [{ label: "Cancel" }, { label: "Queue improve job", primary: true, disabled: !!aiDisabledReason(), title: aiDisabledReason(), onClick: () => {
        let keyword = "", keywordId = "";
        if (kwSel.value === "__other") { keyword = other.value.trim().replace(/\s+/g, " "); if (!keyword) { toast("Type the keyword, or choose Keep current focus", "err"); return false; } }
        else if (kwSel.value !== "__keep") { const k = kws.find((x) => x.id === kwSel.value); keyword = k.keyword; keywordId = k.id; }
        enqueueImprove(store.getClient(c.id) || c, snap, { keyword, keywordId, assetType: typeSel.value, instructions: instr.value.trim() });
      } }],
    });
  }
  /** From an overlap decision or a Results action: snapshot first if needed, then queue. */
  function startImprove({ clientId, url, keyword = "", keywordId = "", assetType = "landing", instructions = "" }) {
    const c = store.getClient(clientId); if (!c) return;
    const snap = pageFor(c, url);
    if (snap) { enqueueImprove(c, snap, { keyword, keywordId, assetType, instructions }); return; }
    openCapture({ clientId, url, intro: "There is no snapshot of " + url + " yet. Capture it first; the improve job is queued as soon as you save.", onSaved: (doc) => enqueueImprove(store.getClient(clientId) || c, doc, { keyword, keywordId, assetType, instructions }) });
  }

  /* =========================== technical checklist =========================== */
  function technical(c) {
    const pages = store.listPages(c.id);
    const lm = LinkMap.build(c, store.listAssets(c.id), pages);
    const auto = Checklist.auto(pages, lm);
    const doc = store.getAudit(c.id) || { id: c.id, clientId: c.id, checklist: {} };
    const stored = doc.checklist || {};
    const items = Checklist.items();
    const save = (key, patch) => {
      const cur = clone(store.getAudit(c.id) || { id: c.id, clientId: c.id, checklist: {} });
      cur.checklist = cur.checklist || {};
      cur.checklist[key] = Object.assign({}, cur.checklist[key] || {}, patch, { date: todayStr() });
      store.saveAudit(cur, { debounce: patch.note != null ? 800 : 0 });
    };
    const counts = { pass: 0, fail: 0, "not checked": 0 };
    const sections = [];
    let curSec = null;
    for (const it of items) {
      if (!curSec || curSec.name !== it.section) { curSec = { name: it.section, rows: [] }; sections.push(curSec); }
      const s = stored[it.key] || {};
      const a = auto[it.key];
      const status = s.status || (a ? a.status : "not checked");
      counts[status] = (counts[status] || 0) + 1;
      const sel = h("select", { "aria-label": "Status: " + it.text.slice(0, 60), dataset: { key: it.key } }, ["not checked", "pass", "fail"].map((v) => h("option", { value: v, selected: status === v }, v)));
      sel.addEventListener("change", () => save(it.key, { status: sel.value }));
      const note = h("input", { type: "text", value: s.note || "", placeholder: a && !s.status ? a.note : "Note", "aria-label": "Note: " + it.text.slice(0, 60) });
      note.addEventListener("input", () => save(it.key, { note: note.value }));
      curSec.rows.push(h("tr", { dataset: { item: it.key } },
        h("td", { class: "small" }, it.text, a && !s.status ? h("div", { class: "tiny", style: "color:var(--accent)" }, "from snapshots: " + a.note) : null),
        h("td", {}, h("span", { class: "chip st-" + (status === "pass" ? "passed" : status === "fail" ? "failed" : "none") + (status === "not checked" ? " neutral" : "") }, status), a && !s.status ? h("div", { class: "tiny muted" }, "from snapshots") : null),
        h("td", {}, sel), h("td", { style: "min-width:180px" }, note), h("td", { class: "small nowrap" }, s.date || (a ? "auto" : ""))));
    }
    return h("div", { id: "techList" },
      h("p", { class: "small muted" }, "The site audit checklist from the playbook. Items the tool can answer from captured snapshots (noindex, titles, meta, H1s, alt text, orphan pages, structured data) are pre-filled and marked \"from snapshots\" until someone sets a status by hand. Stored per client."),
      h("div", { class: "row small", style: "margin-bottom:10px" }, h("span", { class: "counter" }, h("b", {}, String(counts.pass)), " pass"), h("span", { class: "counter" }, h("b", {}, String(counts.fail)), " fail"), h("span", { class: "counter" }, h("b", {}, String(counts["not checked"])), " not checked"), h("span", { class: "small muted" }, pages.length + " snapshot" + (pages.length === 1 ? "" : "s") + " used")),
      sections.map((sec) => h("div", { style: "margin-bottom:14px" }, h("h3", {}, sec.name), h("div", { class: "table-wrap" }, h("table", { class: "data" }, h("thead", {}, h("tr", {}, h("th", {}, "Item"), h("th", {}, "Status"), h("th", {}, "Set"), h("th", {}, "Note"), h("th", {}, "Date"))), h("tbody", {}, sec.rows))))));
  }

  Object.assign(UI, { openCapture, startImprove, openImproveDialog, viewSnapshot, pageFor, audits, mappedKeywords });
})();
