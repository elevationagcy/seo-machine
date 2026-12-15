/* ===== views: app shell, routing, and the five views ===== */
const VIEWS = ["clients", "pages", "keywords", "run", "library", "results", "playbook", "settings"];
/** Shared UI helpers and extra views (filled in by the view files that follow this one). */
const UI = {};
const VIEW_FNS = {};
const MODE_LABEL = { round: "another round", regenerate: "regenerate", improve: "improve existing page", instruct: "revise with instructions" };

const CLIENT_FIELDS = [
  { key: "name", label: "Business name", kind: "text", req: true, group: "Basics" },
  { key: "website", label: "Website", kind: "text", fact: true, group: "Basics", hint: "https://..." },
  { key: "industry", label: "Industry", kind: "text", req: true, fact: true, group: "Basics" },
  { key: "yearsInBusiness", label: "Years in business", kind: "text", fact: true, group: "Basics" },
  { key: "description", label: "Description", kind: "area", fact: true, group: "Basics", full: true },
  { key: "services", label: "Services", kind: "lines", fact: true, group: "Offer", hint: "One per line" },
  { key: "serviceAreas", label: "Service areas", kind: "lines", fact: true, group: "Offer", hint: "One per line" },
  { key: "audience", label: "Audience", kind: "lines", fact: true, group: "Offer", hint: "One per line" },
  { key: "differentiators", label: "Differentiators", kind: "lines", fact: true, group: "Offer", hint: "One per line" },
  { key: "address", label: "Address", kind: "text", fact: true, group: "Contact" },
  { key: "phone", label: "Phone", kind: "text", fact: true, group: "Contact" },
  { key: "email", label: "Email", kind: "text", fact: true, group: "Contact", full: true },
  { key: "founders", label: "Founders and people", kind: "lines", fact: true, group: "People and proof", hint: "Name, role and credentials, one per line", full: true },
  { key: "proofPoints", label: "Proof points", kind: "lines", fact: true, group: "People and proof", full: true, rows: 6,
    hint: "One per line: real results, numbers, awards, named clients. Only real, verifiable facts. The writer is forbidden to invent anything not listed here." },
  { key: "tone", label: "Tone and voice notes", kind: "area", group: "Voice" },
  { key: "bannedPhrases", label: "Banned phrases for this client", kind: "lines", group: "Voice", hint: "One per line; added to the house list" },
  { key: "siteText", label: "Site text", kind: "area", fact: true, group: "Website", full: true, big: true,
    hint: "Paste the homepage, About and Services copy here. The machine cannot open websites itself." },
  { key: "existingPages", label: "Existing pages", kind: "pages", fact: true, group: "Website", full: true, rows: 6,
    hint: "url | title, one per line. Used for internal link suggestions and to avoid duplicating a page. Extra details on imported pages (H1, purpose) are kept." },
  { key: "competitors", label: "Competitors", kind: "competitors", fact: true, group: "Website", full: true, rows: 4,
    hint: "name | url | note, one per line. Used only to keep pages different; never named in copy." },
];

/* ---- client form <-> doc (lossless for untouched fields) ---- */
const ClientForm = {
  format(f, v) {
    if (v == null) return "";
    if (f.kind === "pages") return asArray(v).map((p) => typeof p === "string" ? p : [p.url || "", p.title || ""].filter((x, i) => i === 0 || x).join(" | ")).join("\n");
    if (f.kind === "competitors") return asArray(v).map((c) => { if (typeof c === "string") return c; const parts = [c.name || "", c.url || "", c.note || ""]; while (parts.length > 1 && !parts[parts.length - 1]) parts.pop(); return parts.join(" | "); }).join("\n");
    if (Array.isArray(v)) return v.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join("\n");
    return typeof v === "object" ? JSON.stringify(v) : String(v);
  },
  parse(f, text, base) {
    const lines = String(text || "").split("\n").map((s) => s.trim()).filter(Boolean);
    const baseArr = asArray(base);
    if (f.kind === "text") return String(text || "").trim();
    if (f.kind === "area") return String(text || "");
    if (f.kind === "lines") return lines;
    if (f.kind === "pages") return lines.map((line) => {
      const strOrig = baseArr.find((o) => typeof o === "string" && o === line); if (strOrig) return strOrig;
      const i = line.indexOf(" | ");
      const url = (i < 0 ? line : line.slice(0, i)).trim(), title = i < 0 ? "" : line.slice(i + 3).trim();
      const orig = baseArr.find((o) => o && typeof o === "object" && o.url === url);
      return orig ? Object.assign({}, orig, { url, title }) : { url, title };
    });
    if (f.kind === "competitors") return lines.map((line) => {
      const strOrig = baseArr.find((o) => typeof o === "string" && o === line); if (strOrig) return strOrig;
      const p = line.split(" | ");
      const name = p[0].trim(), url = (p[1] || "").trim(), note = p.slice(2).join(" | ").trim();
      const orig = baseArr.find((o) => o && typeof o === "object" && (o.name === name || (url && o.url === url))) || {};
      const obj = Object.assign({}, orig, { name });
      if (url || "url" in orig) obj.url = url;
      if (note || "note" in orig) obj.note = note;
      return obj;
    });
    return text;
  },
  filled(v) { return Array.isArray(v) ? v.length > 0 : v != null && String(v).trim() !== ""; },
  completeness(doc) {
    const facts = CLIENT_FIELDS.filter((f) => f.fact);
    const n = facts.filter((f) => ClientForm.filled(doc[f.key])).length;
    return { n, total: facts.length, missing: facts.filter((f) => !ClientForm.filled(doc[f.key])).map((f) => f.label) };
  },
};

const App = (() => {
  const A = {
    view: "clients", param: "", currentClientId: "", pendingRender: false, rafId: 0,
    ui: {
      form: null, kw: { selected: new Set(), funnel: "all", status: "all", focus: new Set(Object.keys(Prompts.FOCUS)), seeds: "", manual: "", running: false, controller: null },
      lib: { type: "all", status: "all", tab: "preview", stage: "all", assignee: "", due: "all", list: "assets", selected: new Set() }, playbookTab: "playbook", extracting: false,
      pages: { tab: "pages" }, settings: { tab: "types", typeId: "landing" }, results: { tab: "pages" },
    },
  };
  const main = () => $("#main");

  /* ---- routing ---- */
  function parseHash() {
    const raw = decodeURIComponent(location.hash.replace(/^#/, ""));
    const path = raw.split(/[?&]/)[0];
    const [v, ...rest] = path.split("/");
    A.view = VIEWS.includes(v) ? v : "clients";
    A.param = rest.join("/");
  }
  function go(hash) { if (location.hash !== hash) location.hash = hash; else render(); }

  /* ---- render scheduling: never re-render under the user's cursor ---- */
  function typingInMain() {
    const el = document.activeElement;
    if (!el || !main().contains(el)) return false;
    if (el.tagName === "TEXTAREA") return true;
    if (el.tagName === "INPUT") return !["checkbox", "radio", "button", "submit", "file"].includes(el.type);
    return false;
  }
  function requestRender() {
    if (A.rafId) return;
    A.rafId = requestAnimationFrame(() => {
      A.rafId = 0;
      if (typingInMain()) { A.pendingRender = true; renderChrome(); return; }
      render();
    });
  }
  document.addEventListener("focusout", () => { setTimeout(() => { if (A.pendingRender && !typingInMain()) { A.pendingRender = false; render(); } }, 0); });

  function currentClient() { return A.currentClientId ? store.getClient(A.currentClientId) : null; }
  function setCurrentClient(id) {
    A.currentClientId = id || "";
    try { localStorage.setItem("seoam:current", A.currentClientId); } catch (e) {}
    A.ui.kw.selected = new Set();
    A.ui.form = null;
    render();
  }

  function renderChrome() {
    for (const a of $$(".nav a")) { if (a.dataset.view === A.view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
    const mb = $("#menuBtn"); if (mb) { const cur = $(".nav a[aria-current]"); mb.textContent = "Menu: " + (cur ? cur.textContent : "Clients"); }
    // client switcher
    const sel = $("#clientSwitch");
    const clients = store.listClients();
    if (store.ready && A.currentClientId && !store.getClient(A.currentClientId) && !(A.ui.form && A.ui.form.creating)) A.currentClientId = clients[0] ? clients[0].id : "";
    if (store.ready && !A.currentClientId && clients[0]) A.currentClientId = clients[0].id;
    const opts = !store.ready ? [h("option", { value: "" }, "Loading clients")] : clients.length ? clients.map((c) => h("option", { value: c.id, selected: c.id === A.currentClientId }, c.name || c.id)) : [h("option", { value: "" }, "No clients yet")];
    sel.replaceChildren(...opts);
    sel.disabled = !store.ready || !clients.length;
    // store status
    const st = $("#storeStatus");
    const label = { loading: "Connecting to the shared workspace", db: "Saved to shared workspace", local: "Saved in this browser only", memory: "Not saved (storage unavailable; data is lost on reload)" }[store.mode];
    st.replaceChildren(h("span", { class: "store-dot " + store.mode }), label + (store.isSaving() ? " (saving)" : ""));
    updateAiStatus();
  }
  function updateAiStatus() {
    const el = $("#aiStatus");
    const txt = caps.mock ? "AI: mock mode (canned outputs)" : { checking: "Checking AI access", ready: "AI ready", unavailable: "AI is unavailable in this view", denied: "AI access not granted" }[caps.aiState] || "";
    el.textContent = txt;
    const b = $("#banner");
    const msgs = [];
    if (caps.mock) msgs.push(h("div", { class: "warn" }, "Mock mode: every AI call returns canned text after 200 ms so the pipeline can be tested. Nothing here was written by Claude."));
    else if (caps.aiState === "unavailable") msgs.push(h("div", { class: "warn" }, "AI is unavailable in this view. You can still manage clients, keywords and the library; drafting, reviewing and suggestions are disabled."));
    else if (caps.aiState === "denied") msgs.push(h("div", { class: "err" }, "Claude access was not granted for this page, so the machine cannot run. Reopen the page and allow access to use it."));
    if (store.mode === "memory") msgs.push(h("div", { class: "err" }, "Storage is unavailable here, so nothing you enter will be kept after this page closes. Use Export client JSON to keep a copy."));
    b.replaceChildren(...msgs);
  }

  function render() {
    parseHash();
    renderChrome();
    const m = main();
    const scrollY = window.scrollY;
    let node;
    try {
      if (!store.ready) node = h("div", { class: "panel empty" }, h("h2", {}, "Loading the workspace"), h("p", {}, "Connecting to shared storage. If it does not answer within 10 seconds the page will keep your work in this browser instead."));
      else node = (Object.assign({ clients: viewClients, keywords: viewKeywords, run: viewRun, library: viewLibrary, playbook: viewPlaybook }, VIEW_FNS)[A.view] || viewClients)();
    } catch (e) {
      console.error(e);
      node = h("div", { class: "panel" }, h("h2", {}, "Something went wrong drawing this view"), h("p", { class: "mono" }, String(e && e.message || e)));
    }
    m.replaceChildren(node);
    window.scrollTo(0, scrollY);
  }

  /* ---- small builders ---- */
  function btn(label, onclick, { primary = false, danger = false, small = false, disabledReason = "", id, hidden = false, title } = {}) {
    if (hidden) return null;
    return h("button", { type: "button", id, class: "btn" + (primary ? " primary" : "") + (danger ? " danger" : "") + (small ? " small" : ""), disabled: !!disabledReason, title: disabledReason || title || null, onclick }, label);
  }
  function field(label, control, hint, { full = false, req = false, id } = {}) {
    const fid = id || control.id || uid("f");
    control.id = fid;
    return h("div", { class: "field" + (full ? " full" : "") }, h("label", { for: fid }, label, req ? h("span", { class: "req", "aria-hidden": "true" }, " *") : null), control, hint ? h("span", { class: "hint" }, hint) : null);
  }
  function needClient(title) {
    const clients = store.listClients();
    return h("div", { class: "panel empty" }, h("h2", {}, title || "Pick a client first"),
      clients.length ? h("p", {}, "Choose a client in the switcher at the top.") : h("p", {}, "There are no clients yet. Create one or import a client JSON file in the Clients view."),
      btn("Go to Clients", () => go("#clients"), { primary: true }));
  }
  function emptyMsg(text) { return h("div", { class: "empty" }, text); }

  /* =========================== CLIENTS =========================== */
  function loadForm(client) {
    const values = {}, initial = {};
    for (const f of CLIENT_FIELDS) { const v = ClientForm.format(f, client ? client[f.key] : ""); values[f.key] = v; initial[f.key] = v; }
    A.ui.form = { clientId: client ? client.id : null, creating: !client, values, initial, loadedUpdatedAt: client ? client.updatedAt : null };
  }
  function formPending() { const f = A.ui.form; return !!f && CLIENT_FIELDS.some((x) => f.values[x.key] !== f.initial[x.key]); }
  function buildClientFromForm(base) {
    const f = A.ui.form;
    const out = Object.assign({}, base || {});
    for (const x of CLIENT_FIELDS) {
      if (f.values[x.key] === f.initial[x.key] && base) continue; // untouched: keep stored value exactly
      const parsed = ClientForm.parse(x, f.values[x.key], base ? base[x.key] : undefined);
      if (!base && !ClientForm.filled(parsed)) continue;
      out[x.key] = parsed;
    }
    return out;
  }
  const autosave = debounce(() => {
    const f = A.ui.form; if (!f || f.creating || !f.clientId) return;
    const base = store.getClient(f.clientId); if (!base) return;
    if (!formPending()) return;
    const next = buildClientFromForm(base);
    if (!String(next.name || "").trim()) { toast("Business name is required; not saved", "err"); return; }
    store.saveClient(next);
    f.initial = Object.assign({}, f.values);
    f.loadedUpdatedAt = store.getClient(f.clientId).updatedAt;
    const s = $("#formSaveState"); if (s) s.textContent = "Saved";
    renderChrome();
  }, 800);

  function uniqueClientId(name) {
    let base = slugify(name) || uid("client-");
    let id = base, n = 2;
    while (store.getClient(id)) id = base + "-" + n++;
    return id;
  }

  function viewClients() {
    const clients = store.listClients();
    if (!A.ui.form || (A.ui.form.clientId && A.ui.form.clientId !== A.currentClientId && !A.ui.form.creating)) { if (currentClient()) loadForm(currentClient()); else A.ui.form = null; }
    else if (A.ui.form && A.ui.form.clientId && !formPending()) { const c = store.getClient(A.ui.form.clientId); if (c && c.updatedAt !== A.ui.form.loadedUpdatedAt) loadForm(c); }
    if (A.ui.form && !A.ui.form.creating && !A.ui.form.clientId && currentClient()) loadForm(currentClient());

    const list = clients.length ? h("ul", { class: "client-list" }, clients.map((c) => {
      const comp = ClientForm.completeness(c);
      return h("li", {}, h("button", { type: "button", "aria-current": c.id === A.currentClientId && !(A.ui.form && A.ui.form.creating) ? "true" : "false", onclick: () => { autosave.flush(); setCurrentClient(c.id); } },
        h("span", { class: "cname" }, c.name || c.id), h("span", { class: "small muted" }, (c.industry || "No industry") + " · profile " + comp.n + "/" + comp.total + " · " + asArray(c.keywords).length + " keywords")));
    })) : emptyMsg("No clients yet.");

    const left = h("div", { class: "panel" },
      h("div", { class: "row" }, h("h2", { style: "margin:0" }, "Clients"), h("span", { class: "spacer" })),
      h("div", { class: "row", style: "margin:10px 0" },
        btn("New client", () => { autosave.flush(); loadForm(null); render(); }, { small: true, primary: true }),
        btn("Import client JSON", openImport, { small: true })),
      list);

    let right;
    if (!clients.length && !(A.ui.form && A.ui.form.creating)) {
      right = h("div", { class: "panel empty" }, h("h2", {}, "Start with a client"),
        h("p", {}, "Each client holds the facts the machine is allowed to use. Create one by hand, or import a profile exported from another workspace."),
        h("div", { class: "row", style: "justify-content:center" }, btn("New client", () => { loadForm(null); render(); }, { primary: true }), btn("Import client JSON", openImport)));
    } else if (!A.ui.form) right = h("div", { class: "panel empty" }, h("h2", {}, "Pick a client"), h("p", {}, "Choose a client from the list, or create a new one."));
    else right = clientEditor();
    return h("div", { class: "grid2" }, left, right);
  }

  function clientEditor() {
    const f = A.ui.form;
    const doc = f.creating ? buildClientFromForm(null) : (store.getClient(f.clientId) || {});
    const live = Object.assign({}, doc, f.creating ? {} : buildClientFromForm(doc));
    const comp = ClientForm.completeness(live);
    const meter = h("div", { id: "completeness" },
      h("div", { class: "row small" }, h("strong", {}, "Profile completeness: " + comp.n + " of " + comp.total + " fact fields"), h("span", { class: "spacer" })),
      h("div", { class: "meter", role: "meter", "aria-valuemin": "0", "aria-valuemax": String(comp.total), "aria-valuenow": String(comp.n), "aria-label": "Profile completeness" }, h("span", { style: "width:" + Math.round((comp.n / comp.total) * 100) + "%" })),
      h("p", { class: "note" }, "Thin profiles produce generic pages that score low. The writer may only use facts listed here." + (comp.missing.length ? " Missing: " + comp.missing.join(", ") + "." : "")));
    const updateMeter = () => {
      const base = f.creating ? null : store.getClient(f.clientId);
      const d = Object.assign({}, base || {}, buildClientFromForm(base));
      const c = ClientForm.completeness(d);
      const el = $("#completeness"); if (!el) return;
      el.querySelector("strong").textContent = "Profile completeness: " + c.n + " of " + c.total + " fact fields";
      el.querySelector(".meter").setAttribute("aria-valuenow", String(c.n));
      el.querySelector(".meter span").style.width = Math.round((c.n / c.total) * 100) + "%";
      el.querySelector(".note").textContent = "Thin profiles produce generic pages that score low. The writer may only use facts listed here." + (c.missing.length ? " Missing: " + c.missing.join(", ") + "." : "");
    };

    const groups = {};
    for (const x of CLIENT_FIELDS) {
      const ctl = x.kind === "text" ? h("input", { type: "text", value: f.values[x.key], autocomplete: "off" })
        : h("textarea", { class: (x.big ? "big " : "") + (x.kind === "pages" || x.kind === "competitors" ? "code" : ""), rows: x.rows || (x.kind === "area" ? 3 : 4), value: f.values[x.key] });
      ctl.dataset.key = x.key;
      ctl.addEventListener("input", () => { f.values[x.key] = ctl.value; const s = $("#formSaveState"); if (s && !f.creating) s.textContent = "Unsaved changes"; updateMeter(); if (x.key === "siteText") { const b = $("#fillBtn"); if (b) { const r = fillReason(); b.disabled = !!r; b.title = r; } } if (!f.creating) autosave(); });
      ctl.addEventListener("blur", () => autosave.flush());
      (groups[x.group] = groups[x.group] || []).push(field(x.label, ctl, x.hint, { full: x.full || x.kind !== "text", req: x.req, id: "cf_" + x.key }));
    }
    const fillReason = () => aiDisabledReason() || (A.ui.extracting ? "Extraction is running" : !String(f.values.siteText || "").trim() ? "Paste the client's site text first" : "");
    const header = h("div", { class: "row" },
      h("h2", { style: "margin:0" }, f.creating ? "New client" : (doc.name || "Client")),
      h("span", { class: "spacer" }),
      f.creating ? null : h("span", { id: "formSaveState", class: "small muted", "aria-live": "polite" }, "Saved"),
      f.creating ? null : btn("Export client JSON", () => openExport(store.getClient(f.clientId)), { small: true }),
      f.creating ? null : btn("Delete client", () => deleteClient(f.clientId), { small: true, danger: true }));
    const sections = Object.entries(groups).map(([g, els]) => h("fieldset", { style: "border:none;padding:0;margin:0 0 8px" }, h("legend", { class: "small muted", style: "font-weight:600;text-transform:uppercase;letter-spacing:.04em;margin-bottom:8px" }, g), h("div", { class: "form-grid" }, els)));
    const fill = h("div", { class: "row", style: "margin:-4px 0 14px" },
      btn("Fill profile from pasted site text", openFill, { disabledReason: fillReason(), id: "fillBtn" }),
      h("span", { class: "note", style: "margin:0" }, "Extracts only facts present in the pasted text. You review every field before it is applied."));
    // put the fill button right after the Website group
    const out = h("form", { class: "panel", onsubmit: (e) => e.preventDefault(), "aria-label": "Client profile" }, header, h("div", { style: "margin:12px 0 16px" }, meter));
    sections.forEach((s, i) => { out.appendChild(s); if (Object.keys(groups)[i] === "Website") out.appendChild(fill); });
    if (f.creating) out.appendChild(h("div", { class: "row" },
      btn("Create client", () => {
        const d = buildClientFromForm(null);
        if (!String(d.name || "").trim() || !String(d.industry || "").trim()) { toast("Business name and industry are required", "err"); return; }
        const id = uniqueClientId(d.name);
        const created = Object.assign(d, { keywords: [] });
        store.saveClient(Object.assign(created, { id }));
        A.ui.form = null; setCurrentClient(id); toast("Client created");
      }, { primary: true }),
      btn("Cancel", () => { A.ui.form = null; render(); })));
    return out;
  }

  async function deleteClient(id) {
    const c = store.getClient(id); if (!c) return;
    const assets = store.listAssets(id);
    const ok = await confirmDialog("Delete " + (c.name || id) + (assets.length ? " and its " + assets.length + " asset" + (assets.length > 1 ? "s" : "") : "") + "? This cannot be undone.", { okLabel: "Delete", danger: true, title: "Delete client" });
    if (!ok) return;
    assets.forEach((a) => store.deleteAsset(a.id));
    store.deleteClient(id);
    A.ui.form = null;
    setCurrentClient("");
    toast("Client deleted");
  }

  function openExport(c) {
    if (!c) return;
    const { id, createdAt, updatedAt, ...rest } = c;
    const json = JSON.stringify(rest, null, 2);
    const ta = h("textarea", { class: "code big", readOnly: true, "aria-label": "Client JSON" }); ta.value = json;
    openDialog({
      title: "Export client JSON", body: h("div", {}, h("p", { class: "small muted" }, "Same shape as an import file. Copy it, or download it to move this profile to another workspace."), ta,
        h("div", { class: "row", style: "margin-top:10px" }, copyBtn(() => json, "Copy JSON"), downloadBtn(slugify(c.name || "client") + ".json", () => json, "Download .json"))),
      actions: [{ label: "Close", primary: true }],
    });
  }

  function openImport() {
    const ta = h("textarea", { class: "code big", id: "importText", "aria-label": "Client JSON", placeholder: "{\n  \"name\": \"...\",\n  \"industry\": \"...\",\n  \"services\": [\"...\"]\n}" });
    const file = h("input", { type: "file", accept: "application/json,.json", "aria-label": "Choose a JSON file" });
    const preview = h("div", { id: "importPreview", style: "margin-top:12px" });
    let parsed = null;
    file.addEventListener("change", () => {
      const fl = file.files && file.files[0]; if (!fl) return;
      const r = new FileReader(); r.onload = () => { ta.value = String(r.result || ""); doPreview(); }; r.readAsText(fl);
    });
    const doPreview = () => {
      parsed = null; preview.replaceChildren();
      let v;
      try { v = JSON.parse(ta.value); } catch (e) { preview.appendChild(h("p", { class: "callout warn" }, "That is not valid JSON: " + e.message)); setSave(); return; }
      if (!v || typeof v !== "object" || Array.isArray(v)) { preview.appendChild(h("p", { class: "callout warn" }, "Expected one JSON object describing a client.")); setSave(); return; }
      if (!String(v.name || "").trim()) { preview.appendChild(h("p", { class: "callout warn" }, "The JSON needs a \"name\".")); setSave(); return; }
      parsed = v;
      const id = slugify(v.name);
      const exists = store.getClient(id);
      const known = new Set(CLIENT_FIELDS.map((x) => x.key).concat(["keywords", "id", "createdAt", "updatedAt"]));
      const rows = Object.entries(v).map(([k, val]) => h("tr", {}, h("td", { class: "mono" }, k), h("td", {}, Array.isArray(val) ? val.length + " item" + (val.length === 1 ? "" : "s") : typeof val === "object" && val ? "object" : String(val).length > 90 ? String(val).slice(0, 90) + "..." : String(val)), h("td", { class: "small muted" }, known.has(k) ? "" : "kept as extra data")));
      const warn = [];
      if (!String(v.industry || "").trim()) warn.push("No industry: add one after importing.");
      if (exists) warn.push("A client with the id \"" + id + "\" already exists. Saving updates its profile; its keywords are kept unless this file has its own.");
      preview.append(...warn.map((w) => h("p", { class: "callout warn" }, w)),
        h("div", { class: "table-wrap" }, h("table", { class: "data" }, h("thead", {}, h("tr", {}, h("th", {}, "Field"), h("th", {}, "Value"), h("th", {}, ""))), h("tbody", {}, rows))));
      setSave();
    };
    let dlg;
    const setSave = () => { if (dlg) { dlg.actions[2].disabled = !parsed; dlg.actions[2].title = parsed ? "" : "Preview a valid client JSON first"; } };
    dlg = openDialog({
      title: "Import client JSON", wide: true,
      body: h("div", {}, h("p", { class: "small muted" }, "Paste a client profile in the same shape as an exported file, or choose a .json file. Preview it, then save."), ta, h("div", { class: "row", style: "margin-top:8px" }, file), preview),
      actions: [
        { label: "Cancel" },
        { label: "Preview", onClick: () => { doPreview(); return false; } },
        { label: "Save client", primary: true, disabled: true, title: "Preview a valid client JSON first", onClick: () => {
          if (!parsed) return false;
          const id = slugify(parsed.name) || uid("client-");
          const existing = store.getClient(id);
          const { id: _i, createdAt: _c, updatedAt: _u, ...data } = parsed;
          const doc = Object.assign({}, existing || {}, data, { id });
          if (!Array.isArray(doc.keywords)) doc.keywords = existing && Array.isArray(existing.keywords) ? existing.keywords : [];
          store.saveClient(doc);
          A.ui.form = null;
          setCurrentClient(id);
          toast((existing ? "Updated " : "Imported ") + (parsed.name || id));
        } },
      ],
    });
    ta.addEventListener("input", () => { parsed = null; setSave(); });
  }

  async function openFill() {
    const f = A.ui.form; if (!f) return;
    if (aiDisabledReason()) { toast(aiDisabledReason(), "err"); return; }
    const text = String(f.values.siteText || "").trim(); if (!text) return;
    A.ui.extracting = true;
    const b = $("#fillBtn"); if (b) { b.disabled = true; b.textContent = "Reading the site text..."; }
    let v;
    try {
      v = await AI.json(Prompts.extract(text), { modelTier: "default" }, (x) => (!x || typeof x !== "object" || Array.isArray(x)) ? "not an object" : "");
    } catch (e) { aiErrorToast(e); A.ui.extracting = false; render(); return; }
    A.ui.extracting = false;
    if (b) { b.textContent = "Fill profile from pasted site text"; b.disabled = false; }
    const base = f.creating ? null : store.getClient(f.clientId);
    const cur = Object.assign({}, base || {}, buildClientFromForm(base));
    const rows = [];
    for (const key of Object.keys(Prompts.EXTRACT_FIELDS)) {
      const fd = CLIENT_FIELDS.find((x) => x.key === key); if (!fd) continue;
      const prop = v[key];
      if (Array.isArray(prop) || fd.kind === "lines") {
        const have = new Set(asArray(cur[key]).map((x) => String(typeof x === "string" ? x : JSON.stringify(x)).toLowerCase().trim()));
        const add = asArray(prop).map((x) => String(x).trim()).filter((x) => x && !have.has(x.toLowerCase()));
        if (add.length) rows.push({ key, fd, kind: "list", add });
      } else {
        const p = String(prop == null ? "" : prop).trim();
        const c = String(cur[key] == null ? "" : cur[key]).trim();
        if (p && p !== c) rows.push({ key, fd, kind: "scalar", from: c, to: p });
      }
    }
    if (!rows.length) { toast("Nothing new found in the site text"); return; }
    const checks = rows.map(() => h("input", { type: "checkbox" }));
    const table = h("div", { class: "table-wrap" }, h("table", { class: "data" },
      h("thead", {}, h("tr", {}, h("th", {}, "Use"), h("th", {}, "Field"), h("th", {}, "Change"))),
      h("tbody", {}, rows.map((r, i) => h("tr", {}, h("td", {}, h("label", { class: "sr-only", for: "fx" + i }, "Use " + r.fd.label), Object.assign(checks[i], { id: "fx" + i })), h("td", {}, r.fd.label),
        h("td", {}, r.kind === "list" ? h("ul", { style: "margin:0;padding-left:1.1em" }, r.add.map((x) => h("li", { class: "diff-new" }, "+ " + x)))
          : h("div", {}, r.from ? h("div", { class: "diff-old" }, r.from) : h("div", { class: "muted small" }, "(empty)"), h("div", { class: "diff-new" }, r.to))))))));
    const apply = (all) => {
      rows.forEach((r, i) => {
        if (!all && !checks[i].checked) return;
        if (r.kind === "list") { const cur2 = String(f.values[r.key] || "").trim(); f.values[r.key] = (cur2 ? cur2 + "\n" : "") + r.add.join("\n"); }
        else f.values[r.key] = r.to;
      });
      if (!f.creating) autosave();
      render();
      toast("Profile fields updated. Check them before running anything.");
    };
    openDialog({
      title: "Facts found in the site text", wide: true,
      body: h("div", {}, h("p", { class: "small muted" }, "Only facts stated in the pasted text are proposed. Lists are added to, not replaced. Tick the fields to apply."), table),
      actions: [{ label: "Cancel" }, { label: "Accept selected", onClick: () => apply(false) }, { label: "Accept all", primary: true, onClick: () => apply(true) }],
    });
  }

  function aiErrorToast(e) {
    const code = e && e.code;
    if (code === "aborted") toast("Stopped");
    else if (code === "not_granted") { caps.aiState = "denied"; caps.aiReason = "Claude access was not granted for this page"; updateAiStatus(); toast("Claude access was not granted for this page.", "err"); }
    else if (code === "rate_limited") toast("Rate limited. Wait a minute, then try again.", "err");
    else toast("AI call failed: " + ((e && e.message) || "unknown error"), "err");
  }

  /* =========================== KEYWORDS =========================== */
  function saveKeywords(client, kws, opts) { store.saveClient(Object.assign({}, store.getClient(client.id) || client, { keywords: kws }), opts); }
  function updateKeyword(clientId, kwId, fn, opts) {
    const c = store.getClient(clientId); if (!c) return;
    const cur = clone(asArray(c.keywords)); const x = cur.find((y) => y.id === kwId); if (!x) return;
    fn(x); saveKeywords(c, cur, opts);
  }
  const SORTABLE = { keyword: (k) => String(k.keyword || "").toLowerCase(), priority: (k) => k.priority, volume: (k) => (k.metrics || {}).volume, difficulty: (k) => (k.metrics || {}).difficulty, cpc: (k) => (k.metrics || {}).cpc, clicks: (k) => (k.metrics || {}).clicks, impressions: (k) => (k.metrics || {}).impressions, position: (k) => (k.metrics || {}).position };
  function viewKeywords() {
    const c = currentClient();
    if (!c) return needClient("Keywords need a client");
    const ui = A.ui.kw;
    if (!ui.sort) ui.sort = { key: "priority", dir: 1 };
    const kws = asArray(c.keywords);
    const ov = House.overrides(c);
    const pref = Types.get(ov.preferredType || "landing").id;
    const maturity = ov.siteMaturity === "established" ? "established" : "new";
    const types = Types.all();
    const jobsByKw = new Map(Runner.jobs.filter((j) => j.keywordId && j.status !== "done").map((j) => [j.keywordId, j]));

    // suggest panel
    const focusBoxes = Object.keys(Prompts.FOCUS).map((k) => h("label", { class: "check small" },
      h("input", { type: "checkbox", checked: ui.focus.has(k), onchange: (e) => { e.target.checked ? ui.focus.add(k) : ui.focus.delete(k); } }),
      { services: "Services", locations: "Locations", audiences: "Audiences", comparisons: "Comparisons and cost", questions: "Questions" }[k]));
    const seeds = h("textarea", { rows: 2, value: ui.seeds, placeholder: "Optional: ideas, services or phrases the team wants considered" });
    seeds.addEventListener("input", () => { ui.seeds = seeds.value; });
    const suggestReason = aiDisabledReason() || (ui.running ? "Suggestions are running" : "");
    const suggest = h("div", { class: "panel" },
      h("h2", {}, "Suggest keywords for " + (c.name || "this client")),
      h("fieldset", { style: "border:none;padding:0;margin:0 0 10px" }, h("legend", { class: "small", style: "font-weight:600;margin-bottom:6px" }, "Focus"), h("div", { class: "row" }, focusBoxes)),
      field("Seed ideas", seeds, null, { id: "kwSeeds" }),
      h("div", { class: "row" },
        btn(ui.running ? "Suggesting..." : "Suggest keywords", suggestKeywords, { primary: true, disabledReason: suggestReason, id: "suggestBtn" }),
        ui.running ? btn("Stop", () => { if (ui.controller) ui.controller.abort(); }, { small: true }) : null,
        h("span", { class: "note", style: "margin:0" }, "Asks for 25-40 bottom- and middle-of-funnel keywords from the profile and the playbook. Top-of-funnel topics are left out.")));

    const manual = h("textarea", { rows: 3, value: ui.manual, placeholder: "One keyword per line" });
    manual.addEventListener("input", () => { ui.manual = manual.value; });
    const own = h("div", { class: "panel" }, h("h2", {}, "Add my own keywords"), field("Keywords", manual, "Added as " + Types.label(pref).toLowerCase() + "s with funnel and priority blank; edit the type in the table.", { id: "kwManual" }),
      h("div", { class: "row" }, btn("Add keywords", () => {
        const lines = String(ui.manual || "").split("\n").map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
        const cur = asArray(store.getClient(c.id).keywords);
        const have = new Set(cur.map((k) => Lint.norm(k.keyword)));
        const add = [];
        for (const l of lines) { const n = Lint.norm(l); if (!n || have.has(n)) continue; have.add(n); add.push({ id: uid("kw_"), keyword: l, pattern: "", funnel: "", intent: "", assetType: pref, priority: null, rationale: "", cannibalizes: "", sameIntentAs: "", status: "new", source: "manual", addedAt: nowIso() }); }
        if (!add.length) { toast("No new keywords to add"); return; }
        saveKeywords(c, cur.concat(add)); ui.manual = ""; toast(add.length + " keyword" + (add.length > 1 ? "s" : "") + " added"); render();
      }, { disabledReason: "" }),
        btn("Import keyword data (CSV)", () => UI.openKeywordImport(c.id), { id: "kwImportBtn" }),
        h("span", { class: "note", style: "margin:0" }, "Keyword Planner, Search Console, Ahrefs, Semrush or Ubersuggest exports.")));

    // rows
    let rows = kws.slice();
    if (ui.funnel !== "all") rows = rows.filter((k) => (k.funnel || "unset") === ui.funnel);
    if (ui.status !== "all") rows = rows.filter((k) => ui.status === "skipped" ? k.decision === "skip" : (k.status || "new") === ui.status);
    const getter = SORTABLE[ui.sort.key] || SORTABLE.priority;
    rows.sort((a, b) => {
      const va = getter(a), vb = getter(b);
      const ma = va == null || va === "", mb = vb == null || vb === "";
      if (ma !== mb) return ma ? 1 : -1;
      if (!ma && va !== vb) return (va < vb ? -1 : 1) * ui.sort.dir;
      return (a.priority == null ? 99 : a.priority) - (b.priority == null ? 99 : b.priority) || String(a.keyword).localeCompare(String(b.keyword));
    });
    for (const id of Array.from(ui.selected)) if (!kws.some((k) => k.id === id)) ui.selected.delete(id);
    const visibleIds = rows.map((k) => k.id);
    const allSel = visibleIds.length > 0 && visibleIds.every((id) => ui.selected.has(id));
    const selCount = ui.selected.size;
    const typeSelect = (k) => {
      const cur = k.assetType || "landing";
      const opts = types.map((t) => h("option", { value: t.id, selected: cur === t.id }, t.name));
      if (!types.some((t) => t.id === cur)) opts.push(h("option", { value: cur, selected: true }, cur + " (deleted type)"));
      const s = h("select", { "aria-label": "Asset type for " + k.keyword }, opts);
      s.addEventListener("change", () => updateKeyword(c.id, k.id, (x) => { x.assetType = s.value; }, { debounce: 800 }));
      return s;
    };
    const statusCell = (k) => {
      const j = jobsByKw.get(k.id);
      const st = j ? (j.status === "running" ? "running" : "queued") : k.decision === "skip" ? "skipped" : (k.status || "new");
      const parts = [h("span", { class: "chip st-" + st + (st === "new" || st === "skipped" ? " neutral" : "") }, st)];
      if (k.status === "done" && typeof k.bestScore === "number") parts.push(" ", scoreChip(k.bestScore));
      if (k.assetId && store.getAsset(k.assetId)) parts.push(" ", h("button", { type: "button", class: "linkbtn small", onclick: () => go("#library/" + k.assetId) }, "open"));
      return h("td", { class: "nowrap" }, parts);
    };
    const m = (k, key, fmt) => { const v = (k.metrics || {})[key]; return h("td", { class: "num" }, v == null ? h("span", { class: "muted" }, "-") : fmt ? fmt(v) : String(v)); };
    const overlapBlock = (k) => {
      const out = [];
      if (k.sameIntentAs) out.push(h("div", { class: "tiny", style: "color:var(--mid)" }, "Same intent as: " + k.sameIntentAs));
      if (k.cannibalizes) out.push(h("div", { class: "tiny", style: "color:var(--mid)" }, "Overlaps existing page: " + k.cannibalizes + (k.overlapSetBy === "import" ? " (from imported ranking data)" : k.overlapSetBy === "manual" ? " (set by hand)" : "")));
      if (k.cannibalizes || k.sameIntentAs) {
        const sel = h("select", { class: "decision", "aria-label": "Decision for " + k.keyword }, [["", "Decide..."], ["improve", "Improve the existing page for this keyword"], ["new", "Create a new page anyway"], ["skip", "Skip this keyword"]].map(([v, l]) => h("option", { value: v, selected: (k.decision || "") === v }, l)));
        sel.addEventListener("change", () => decide(c, k, sel.value, sel));
        out.push(h("div", { class: "row", style: "gap:6px;margin-top:4px" }, sel));
        if (k.decision === "new" && k.decisionReason) out.push(h("div", { class: "tiny muted" }, "Reason: " + k.decisionReason));
      }
      out.push(h("button", { type: "button", class: "linkbtn tiny", onclick: () => openOverlapDialog(c, k) }, k.cannibalizes ? "change overlap" : "set overlap"));
      return out;
    };
    const sortTh = (key, label, cls) => h("th", { class: cls || null, "aria-sort": ui.sort.key === key ? (ui.sort.dir > 0 ? "ascending" : "descending") : null },
      h("button", { type: "button", class: "sortbtn", onclick: () => { ui.sort = { key, dir: ui.sort.key === key ? -ui.sort.dir : (key === "keyword" || key === "priority" || key === "position" || key === "difficulty" ? 1 : -1) }; render(); } }, label, ui.sort.key === key ? (ui.sort.dir > 0 ? " ↑" : " ↓") : ""));
    const table = kws.length ? h("div", { class: "table-wrap" }, h("table", { class: "data", id: "kwTable" },
      h("thead", {}, h("tr", {},
        h("th", {}, h("input", { type: "checkbox", checked: allSel, "aria-label": "Select all shown", onchange: (e) => { visibleIds.forEach((id) => e.target.checked ? ui.selected.add(id) : ui.selected.delete(id)); render(); } })),
        sortTh("keyword", "Keyword"), h("th", {}, "Funnel"), sortTh("priority", "Priority"),
        sortTh("volume", "Volume", "num"), sortTh("difficulty", "KD", "num"), sortTh("cpc", "CPC", "num"), sortTh("clicks", "Clicks", "num"), sortTh("impressions", "Impr.", "num"), sortTh("position", "Pos.", "num"),
        h("th", { title: KwData.RULES }, "Opportunity"), h("th", {}, "SERP check"), h("th", {}, "Asset type"), h("th", {}, "Status"), h("th", {}, "Rationale"))),
      h("tbody", {}, rows.map((k) => {
        const opp = KwData.opportunity(k, { maturity });
        const serp = k.serp || {};
        return h("tr", { dataset: { kw: k.keyword } },
          h("td", {}, h("input", { type: "checkbox", checked: ui.selected.has(k.id), "aria-label": "Select " + k.keyword, onchange: (e) => { e.target.checked ? ui.selected.add(k.id) : ui.selected.delete(k.id); render(); } })),
          h("td", { class: "kw" }, k.keyword,
            k.pattern || k.intent ? h("div", { class: "tiny muted" }, [k.pattern, k.intent].filter(Boolean).join(" · ")) : null,
            k.source === "import" ? h("div", { class: "tiny muted" }, "added from " + ((k.metrics || {}).source || "an import")) : null,
            overlapBlock(k)),
          h("td", {}, k.funnel || h("span", { class: "muted" }, "-")),
          h("td", {}, k.priority != null ? String(k.priority) : h("span", { class: "muted" }, "-")),
          m(k, "volume"), m(k, "difficulty"), m(k, "cpc", (v) => "$" + v.toFixed(2)), m(k, "clicks"), m(k, "impressions"), m(k, "position"),
          h("td", { class: "opp" }, h("span", { class: "chip opp-" + opp.code, title: opp.why + "\n\n" + KwData.RULES, tabindex: "0" }, opp.label)),
          h("td", { class: "nowrap" }, serp.verdict ? h("span", { class: "chip serp-" + serp.verdict, title: "Checked " + fmtDate(serp.checkedAt) }, serp.verdict) : h("span", { class: "muted" }, "-"), " ",
            h("button", { type: "button", class: "linkbtn small", onclick: () => UI.openSerpDialog(c.id, k.id) }, serp.verdict ? "edit" : "check")),
          h("td", {}, typeSelect(k)),
          statusCell(k),
          h("td", { class: "rat" }, k.rationale || ""));
      }))))
      : emptyMsg("No keywords yet. Suggest some from the profile, add your own, or import keyword data.");

    const instr = h("textarea", { rows: 2, id: "jobInstr", value: ui.instr || "", placeholder: "Optional: extra instructions for the jobs you queue now (stored on each asset)" });
    instr.addEventListener("input", () => { ui.instr = instr.value; });
    const filters = h("div", { class: "row", style: "margin:0 0 10px" },
      h("label", { class: "row small", style: "gap:6px" }, "Funnel", h("select", { onchange: (e) => { ui.funnel = e.target.value; render(); } }, ["all", "bottom", "middle", "unset"].map((v) => h("option", { value: v, selected: ui.funnel === v }, v)))),
      h("label", { class: "row small", style: "gap:6px" }, "Status", h("select", { onchange: (e) => { ui.status = e.target.value; render(); } }, ["all", "new", "queued", "done", "skipped"].map((v) => h("option", { value: v, selected: ui.status === v }, v)))),
      h("label", { class: "row small", style: "gap:6px", title: "Sets the difficulty threshold for the Later hint" }, "Site", h("select", { onchange: (e) => { const cc = store.getClient(c.id); store.saveClient(Object.assign({}, cc, { overrides: Object.assign({}, House.overrides(cc), { siteMaturity: e.target.value }) })); } }, [["new", "new site"], ["established", "established site"]].map(([v, l]) => h("option", { value: v, selected: maturity === v }, l)))),
      h("span", { class: "spacer" }),
      h("span", { class: "small muted" }, selCount + " selected"),
      btn("Queue selected", queueSelected, { primary: true, disabledReason: selCount ? "" : "Select keywords first", id: "queueBtn" }),
      btn("Delete selected", async () => {
        if (!(await confirmDialog("Delete " + selCount + " keyword" + (selCount > 1 ? "s" : "") + "? Assets already produced stay in the library.", { okLabel: "Delete", danger: true }))) return;
        const cur = asArray(store.getClient(c.id).keywords).filter((k) => !ui.selected.has(k.id));
        ui.selected = new Set(); saveKeywords(c, cur); render();
      }, { danger: true, disabledReason: selCount ? "" : "Select keywords first" }));

    return h("div", {},
      h("div", { class: "grid-even" }, suggest, own),
      h("div", { class: "panel" },
        h("h2", {}, "Keyword plan (" + kws.length + ")"),
        h("p", { class: "callout", id: "kwDisclaimer" }, "Volume and difficulty appear here only after you import them. Nothing in this table is estimated by AI."),
        h("p", { class: "note", style: "margin:-6px 0 10px" }, "Course rule: low or missing volume is not a reason to skip a bottom-of-funnel keyword. Hover an Opportunity hint for the rule behind it."),
        filters, field("Extra instructions for this job", instr, null, { id: "jobInstr" }), table));
  }

  function decide(c, k, value, sel) {
    if (value === "improve") {
      if (!k.cannibalizes) { toast("Set the existing page this keyword overlaps first", "err"); sel.value = k.decision || ""; openOverlapDialog(c, k); return; }
      updateKeyword(c.id, k.id, (x) => { x.decision = "improve"; delete x.decisionReason; });
      UI.startImprove({ clientId: c.id, url: k.cannibalizes, keyword: k.keyword, keywordId: k.id, assetType: k.assetType || "landing", instructions: A.ui.kw.instr || "" });
      return;
    }
    if (value === "new") {
      const inp = h("input", { type: "text", id: "decisionReason", placeholder: "Why this keyword needs its own page", maxlength: "200" });
      openDialog({ title: "Create a new page anyway", body: h("div", {}, h("p", { class: "small" }, "\"" + k.keyword + "\" overlaps " + (k.cannibalizes || "\"" + k.sameIntentAs + "\"") + ". Give a one-line reason; it is stored on the keyword and shown in the Library."), field("Reason", inp, null, { id: "decisionReason" })),
        actions: [{ label: "Cancel", onClick: () => { sel.value = k.decision || ""; } }, { label: "Save decision", primary: true, onClick: () => {
          const r = inp.value.trim(); if (!r) { toast("A reason is required", "err"); return false; }
          updateKeyword(c.id, k.id, (x) => { x.decision = "new"; x.decisionReason = r; }); render();
        } }], onClose: () => render() });
      return;
    }
    updateKeyword(c.id, k.id, (x) => { if (value) x.decision = value; else delete x.decision; delete x.decisionReason; });
    render();
  }
  function knownUrls(c) {
    const set = new Map();
    for (const p of asArray(c.existingPages)) { const u = typeof p === "string" ? p.split("|")[0].trim() : p.url; if (u) set.set(Url.key(u), u); }
    for (const p of store.listPages(c.id)) set.set(Url.key(p.url), p.url);
    return Array.from(set.values());
  }
  function openOverlapDialog(c, k) {
    const urls = knownUrls(c);
    const sel = h("select", { id: "overlapSel" }, [h("option", { value: "" }, "No overlap"), ...urls.map((u) => h("option", { value: u, selected: u === k.cannibalizes }, u))]);
    if (k.cannibalizes && !urls.includes(k.cannibalizes)) sel.appendChild(h("option", { value: k.cannibalizes, selected: true }, k.cannibalizes));
    openDialog({ title: "Overlap for \"" + k.keyword + "\"", body: h("div", {}, h("p", { class: "small muted" }, "The suggester can be wrong in both directions. Pick the existing page that already serves this search, or clear the overlap. Pages come from the profile's existing pages and captured snapshots."), field("Existing page", sel, null, { id: "overlapSel" })),
      actions: [{ label: "Cancel" }, { label: "Save", primary: true, onClick: () => {
        updateKeyword(c.id, k.id, (x) => { x.cannibalizes = sel.value; x.overlapSetBy = "manual"; if (!sel.value && !x.sameIntentAs) { delete x.decision; delete x.decisionReason; } });
        render();
      } }] });
  }

  async function suggestKeywords() {
    const c = currentClient(); if (!c) return;
    const ui = A.ui.kw;
    if (aiDisabledReason()) { toast(aiDisabledReason(), "err"); return; }
    ui.running = true; ui.controller = new AbortController(); render();
    try {
      const v = await AI.json(Prompts.keywordSuggest(c, { focus: Array.from(ui.focus), seeds: ui.seeds.trim() }), { modelTier: "default", signal: ui.controller.signal },
        (x) => { const arr = Array.isArray(x) ? x : x && typeof x === "object" ? (x.keywords || x.items || Object.values(x).find(Array.isArray)) : null; return Array.isArray(arr) && arr.length ? "" : "expected a JSON array of keywords"; });
      const arr = Array.isArray(v) ? v : (v.keywords || v.items || Object.values(v).find(Array.isArray));
      const cur = asArray(store.getClient(c.id).keywords);
      const have = new Set(cur.map((k) => Lint.norm(k.keyword)));
      let dropped = 0, dup = 0;
      const add = [];
      for (const raw of arr) {
        if (!raw || typeof raw !== "object") continue;
        const kw = String(raw.keyword || "").trim().replace(/\s+/g, " ");
        const n = Lint.norm(kw);
        if (!n) continue;
        if (have.has(n)) { dup++; continue; }
        const funnel = String(raw.funnel || "").toLowerCase();
        if (funnel === "top") { dropped++; continue; }
        have.add(n);
        const pr = parseInt(raw.priority, 10);
        add.push({
          id: uid("kw_"), keyword: kw, pattern: String(raw.pattern || ""), funnel: ["bottom", "middle"].includes(funnel) ? funnel : "",
          intent: String(raw.intent || ""), assetType: Types.builtinIds.includes(raw.assetType) ? raw.assetType : Types.get(House.overrides(c).preferredType || "landing").id,
          priority: pr >= 1 && pr <= 5 ? pr : null, rationale: String(raw.rationale || "").split(/\s+/).slice(0, 24).join(" "),
          cannibalizes: String(raw.cannibalizes || ""), sameIntentAs: String(raw.sameIntentAs || ""), status: "new", source: "ai", addedAt: nowIso(),
        });
      }
      saveKeywords(c, cur.concat(add));
      toast(add.length + " keywords added" + (dropped ? "; " + dropped + " top-of-funnel left out" : "") + (dup ? "; " + dup + " duplicates skipped" : ""));
    } catch (e) { aiErrorToast(e); }
    finally { ui.running = false; ui.controller = null; render(); }
  }

  async function queueSelected() {
    const c = currentClient(); if (!c) return;
    const ui = A.ui.kw;
    const kws = asArray(c.keywords);
    const queuedIds = new Set(Runner.jobs.filter((j) => j.status !== "done").map((j) => j.keywordId));
    const skipped = kws.filter((k) => ui.selected.has(k.id) && k.decision === "skip");
    const sel = kws.filter((k) => ui.selected.has(k.id) && !queuedIds.has(k.id) && k.decision !== "skip");
    if (skipped.length) toast(skipped.length + " keyword" + (skipped.length > 1 ? "s are" : " is") + " marked Skip and not queued");
    if (!sel.length) { if (!skipped.length) toast("Those keywords are already queued"); return; }
    const instructions = String(ui.instr || "").trim();
    const areas = asArray(c.serviceAreas);
    const warnings = [];
    const sig = new Map();
    for (const k of sel) {
      const s = Lint.intentSignature(k.keyword, areas);
      if (s && sig.has(s)) warnings.push("\"" + sig.get(s).keyword + "\" and \"" + k.keyword + "\" look like the same intent: one page can serve both.");
      else if (s) sig.set(s, k);
      const other = k.sameIntentAs && kws.find((x) => Lint.norm(x.keyword) === Lint.norm(k.sameIntentAs));
      if (other && (ui.selected.has(other.id) || other.status === "done")) { const w = "\"" + k.keyword + "\" has the same intent as \"" + other.keyword + "\": one page can serve both."; if (!warnings.includes(w)) warnings.push(w); }
      for (const d of kws) if (d.status === "done" && d.id !== k.id && Lint.intentSignature(d.keyword, areas) === s && s) warnings.push("\"" + k.keyword + "\" looks like the same intent as \"" + d.keyword + "\", which already has an asset: one page can serve both.");
      if (k.cannibalizes && k.decision !== "new") warnings.push("\"" + k.keyword + "\" overlaps an existing page (" + k.cannibalizes + "). Consider improving that page instead (use the decision control in the table).");
    }
    const doQueue = () => {
      const cur = clone(asArray(store.getClient(c.id).keywords));
      for (const k of sel) {
        Runner.enqueue({ clientId: c.id, clientName: c.name, keywordId: k.id, keyword: k.keyword, assetType: k.assetType || "landing", instructions });
        const x = cur.find((y) => y.id === k.id); if (x && x.status !== "done") x.status = "queued";
      }
      saveKeywords(c, cur);
      ui.selected = new Set(); ui.instr = "";
      toast(sel.length + " job" + (sel.length > 1 ? "s" : "") + " queued. Open Run to start.");
      render();
    };
    if (warnings.length) {
      openDialog({
        title: "Some keywords may share one page",
        body: h("div", {}, h("p", {}, "Google treats near-duplicate pages for similar queries as doorway pages. Check these before queueing:"), h("ul", {}, Array.from(new Set(warnings)).map((w) => h("li", {}, w)))),
        actions: [{ label: "Cancel" }, { label: "Queue anyway", primary: true, onClick: doQueue }],
      });
    } else doQueue();
  }

  /* =========================== RUN =========================== */
  function weekStart() { const d = new Date(); d.setHours(0, 0, 0, 0); const day = (d.getDay() + 6) % 7; d.setDate(d.getDate() - day); return d; }
  function viewRun() {
    const c = currentClient();
    const R = Runner;
    const assets = c ? store.listAssets(c.id) : [];
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const nToday = assets.filter((a) => new Date(a.createdAt) >= today).length;
    const nWeek = assets.filter((a) => new Date(a.createdAt) >= weekStart()).length;

    const target = h("input", { type: "number", min: "8", max: "10", step: "0.1", value: String(R.settings.target), id: "runTarget" });
    target.addEventListener("change", () => { let v = parseFloat(target.value); if (!isFinite(v)) v = 9; v = Math.min(10, Math.max(8, round1(v))); R.settings.target = v; target.value = String(v); R.saveSettings(); render(); });
    const rounds = h("input", { type: "number", min: "1", max: "5", step: "1", value: String(R.settings.maxRounds), id: "runRounds" });
    rounds.addEventListener("change", () => { let v = parseInt(rounds.value, 10); if (!isFinite(v)) v = 3; v = Math.min(5, Math.max(1, v)); R.settings.maxRounds = v; rounds.value = String(v); R.saveSettings(); render(); });
    const waiting = R.jobs.filter((j) => j.status === "waiting").length;
    const denied = caps.aiState === "denied" || R.pauseReason === "not_granted";
    const aiReason = aiDisabledReason();
    const startReason = aiReason || (R.state === "running" ? "Already running" : R.state === "paused" ? "A job is paused; press Resume" : !waiting ? "Queue keywords in the Keywords view first" : "");
    const resumeReason = aiReason || (R.state !== "paused" ? "Nothing is paused" : "");
    const controls = h("div", { class: "panel" },
      h("div", { class: "row top" },
        h("div", { class: "field", style: "margin:0" }, h("label", { for: "runTarget" }, "Target score"), target, h("span", { class: "hint" }, "8 to 10")),
        h("div", { class: "field", style: "margin:0" }, h("label", { for: "runRounds" }, "Max revision rounds"), rounds, h("span", { class: "hint" }, "1 to 5")),
        h("div", { style: "align-self:center" }, h("div", { class: "small" }, "Each job makes up to ", h("strong", {}, String(2 + 2 * R.settings.maxRounds)), " Claude calls (2 + 2 × " + R.settings.maxRounds + ")."), h("div", { class: "tiny muted" }, "One draft and one review, then one revision and one review per round until the target is met. Improve jobs add one review of the existing page. A client's own target score and max rounds (Settings) override these."))),
      h("div", { class: "row", style: "margin-top:14px" },
        btn("Start", () => R.start(), { primary: true, disabledReason: startReason, hidden: denied, id: "startBtn" }),
        btn("Stop", () => R.stop(), { disabledReason: R.state === "running" ? "" : "Nothing is running", id: "stopBtn" }),
        btn("Resume", () => R.start(), { disabledReason: resumeReason, hidden: denied, id: "resumeBtn" }),
        btn("Clear finished", () => R.clearFinished(), { disabledReason: R.jobs.some((j) => j.status === "done" || j.status === "failed") ? "" : "No finished jobs" }),
        h("span", { class: "spacer" }),
        h("span", { class: "small muted", id: "runState" }, "Queue: " + R.state)),
      R.state === "paused" && R.pauseMessage ? h("p", { class: "callout warn", style: "margin:12px 0 0", id: "pauseMsg" }, R.pauseMessage) : null,
      aiReason && !caps.mock ? h("p", { class: "callout warn", style: "margin:12px 0 0" }, aiReason + ". The queue cannot run here.") : null);

    const guard = h("div", { class: "panel" },
      h("div", { class: "row" },
        h("span", { class: "counter" }, h("b", { id: "cntToday" }, String(nToday)), " created today"),
        h("span", { class: "counter" }, h("b", { id: "cntWeek" }, String(nWeek)), " this week"),
        h("span", { class: "small muted" }, c ? "for " + c.name : "for the current client")),
      h("p", { class: "callout warn", style: "margin:12px 0 0" }, "Google penalises sites for mass-produced pages that add nothing new. Publish only pages a person has read and fact-checked, ramp up gradually, and watch Search Console for 'Crawled - currently not indexed'."));

    const cur = R.current && R.jobs.includes(R.current) ? R.current : R.jobs.find((j) => j.status === "running" || j.status === "paused") || null;
    let pipeline = null;
    if (cur) {
      const track = R.scoreTrack(cur);
      pipeline = h("div", { class: "panel", id: "pipeline" },
        h("h2", {}, cur.keyword || "Improve " + (cur.pageUrl || "page"), h("span", { class: "small muted", style: "font-weight:400" }, " · " + Types.label(cur.assetType) + (MODE_LABEL[cur.mode] ? " (" + MODE_LABEL[cur.mode] + ")" : "") + " · " + (cur.clientName || ""))),
        h("ol", { class: "steps", "aria-label": "Pipeline steps" }, (cur.ctx && cur.ctx.steps ? cur.ctx.steps : []).map((s) => h("li", { class: s.status, title: s.status }, s.label + (s.status === "running" ? " (running)" : s.status === "error" ? " (stopped)" : "")))),
        h("div", { class: "score-track", id: "scoreTrack" }, track.length ? ["Before", ...track.flatMap((n, i) => [i ? h("span", { "aria-hidden": "true" }, "→") : null, scoreChip(n)]), "After"] : h("span", { class: "muted small" }, "No score yet")),
        honestyNote(),
        h("details", { open: R.streamOpen, ontoggle: (e) => { R.streamOpen = e.target.open; } },
          h("summary", {}, "Live output: ", h("span", { id: "streamLabel" }, R.stream.label || "waiting")),
          h("pre", { class: "stream", id: "streamText" }, R.stream.text || "")),
        cur.status === "done" && cur.assetId ? h("div", { class: "row", style: "margin-top:10px" }, btn("Open result", () => go("#library/" + cur.assetId), { primary: true })) : null);
    }

    const list = R.jobs.length ? h("ul", { class: "job-list", id: "jobList" }, R.jobs.map((j) => h("li", {},
      h("span", { class: "chip st-" + (j.status === "waiting" ? "queued" : j.status) }, j.status),
      h("span", { class: "jk" }, j.keyword || "Improve " + (j.pageUrl || "page") + " (keep current focus)"),
      h("span", { class: "small muted" }, Types.short(j.assetType) + (MODE_LABEL[j.mode] ? " (" + MODE_LABEL[j.mode] + ")" : "") + " · " + (j.clientName || "") + (j.instructions ? " · has extra instructions" : "")),
      h("span", { class: "spacer" }),
      j.result ? h("span", { class: "row", style: "gap:6px" }, scoreChip(j.result.before, "Before"), scoreChip(j.result.after, "After"), statusChip(j.result.status)) : null,
      j.error ? h("span", { class: "small", style: "color:var(--bad)" }, j.error) : null,
      j.status === "done" && j.assetId ? btn("Open", () => go("#library/" + j.assetId), { small: true }) : null,
      btn("View prompt", () => UI.viewPrompt({ job: j }), { small: true }),
      j.status !== "running" && j.status !== "done" ? btn("Remove", () => R.removeJob(j.id), { small: true }) : null)))
      : emptyMsg("The queue is empty. Select keywords in the Keywords view and press Queue selected.");

    // keywords left as "queued" by an earlier session
    let stale = null;
    if (c) {
      const live = new Set(R.jobs.map((j) => j.keywordId));
      const st = asArray(c.keywords).filter((k) => k.status === "queued" && !live.has(k.id));
      if (st.length) stale = h("p", { class: "callout" }, st.length + " keyword" + (st.length > 1 ? "s are" : " is") + " marked queued from an earlier session, but the queue lives only in this page. ",
        h("button", { type: "button", class: "linkbtn", onclick: () => { st.forEach((k) => R.enqueue({ clientId: c.id, clientName: c.name, keywordId: k.id, keyword: k.keyword, assetType: k.assetType || "landing" })); render(); } }, "Queue them again"), " or ",
        h("button", { type: "button", class: "linkbtn", onclick: () => { const cur2 = clone(asArray(c.keywords)); cur2.forEach((k) => { if (k.status === "queued" && !live.has(k.id)) k.status = k.assetId ? "done" : "new"; }); saveKeywords(c, cur2); } }, "mark them new"), ".");
    }
    return h("div", {}, guard, controls, pipeline, h("div", { class: "panel" }, h("h2", {}, "Queue (" + R.jobs.length + ")"), stale, list));
  }

  /* =========================== LIBRARY =========================== */
  function canPublish(a) {
    const ph = Lint.placeholders(fullText(a.final));
    if (!a.factChecked) return "Tick \"A person has read and fact-checked this\" first";
    if (ph.length) return "Fill the " + ph.length + " [ADD: ...] placeholder" + (ph.length > 1 ? "s" : "") + " in the final text first (Markdown tab)";
    return "";
  }
  function fullText(f) { f = f || {}; return [f.titleTag, f.metaDescription, f.h1, f.markdown, f.schemaNotes, ...(f.images || []).map((i) => i.altText + " " + i.description)].join("\n"); }
  function relint(a) {
    const c = store.getClient(a.clientId) || {};
    const banned = Prompts.banList(c, store.getSettings());
    const l = Lint.run(a.final, { keyword: a.keyword, type: a.assetType, banned, brand: c.name || "" });
    const others = store.listAssets(a.clientId).filter((x) => x.id !== a.id && x.assetType === a.assetType && x.final).map((x) => ({ id: x.id, keyword: x.keyword, markdown: x.final.markdown }));
    const sim = Lint.distinctness(a.final.markdown, a.keyword, others, c.name || "");
    if (sim.score >= 0.35) l.issues.push({ rule: "distinct", severity: "high", criterion: "seo", message: "Reads like a variant of \"" + sim.keyword + "\" (similarity " + sim.score.toFixed(2) + ")", quote: "" });
    a.lint = l.issues; a.placeholders = l.placeholders; a.similarity = sim;
    if (sim.score >= 0.5) a.status = "too similar";
    return a;
  }
  function stageOf(a) { return a.published ? "published" : a.approved ? "approved" : a.factChecked ? "reviewed" : "draft"; }
  function publishAsset(id, url) {
    const x = clone(store.getAsset(id)); if (!x) return;
    x.published = true; x.publishedUrl = url; x.publishedAt = nowIso(); store.saveAsset(x); render();
  }
  function askPublishedUrl(a, onDone) {
    const c = store.getClient(a.clientId) || {};
    const inp = h("input", { type: "text", id: "pubUrlInput", value: a.publishedUrl || Url.ofAsset(a, c) || "", placeholder: "https://..." });
    openDialog({ title: "Published URL", body: h("div", {}, h("p", { class: "small muted" }, "Where is this page live? The URL is required to mark it published; Results uses it to match Search Console data."), field("URL", inp, null, { id: "pubUrlInput" })),
      actions: [{ label: "Cancel" }, { label: "Mark published", primary: true, onClick: () => { const u = Url.abs(inp.value.trim()); if (!u) { toast("Enter the full URL, starting with https://", "err"); return false; } onDone(u); } }] });
  }
  function gateControls(a, compact) {
    const reason = canPublish(a);
    const fc = h("input", { type: "checkbox", checked: !!a.factChecked, id: (compact ? "fc_" : "fcd_") + a.id, onchange: (e) => {
      const x = clone(store.getAsset(a.id)); x.factChecked = e.target.checked; if (!x.factChecked) { x.published = false; x.approved = false; } store.saveAsset(x); render(); } });
    const pub = h("input", { type: "checkbox", checked: !!a.published, disabled: !!reason && !a.published, title: reason || "", id: (compact ? "pb_" : "pbd_") + a.id, onchange: (e) => {
      const x = clone(store.getAsset(a.id));
      if (e.target.checked && canPublish(x)) { e.target.checked = false; toast(canPublish(x), "err"); return; }
      if (e.target.checked) {
        const url = x.publishedUrl || Url.ofAsset(x, store.getClient(x.clientId));
        if (url && Url.abs(url)) { publishAsset(a.id, Url.abs(url)); toast("Published at " + Url.abs(url) + ". Change the URL in the asset if it differs."); }
        else { e.target.checked = false; askPublishedUrl(x, (u) => publishAsset(a.id, u)); }
        return;
      }
      x.published = false; store.saveAsset(x); render(); } });
    if (compact) return { fc, pub, reason };
    const apr = h("input", { type: "checkbox", checked: !!a.approved, disabled: !a.factChecked && !a.approved, title: a.factChecked ? "" : "Fact-check first", id: "apd_" + a.id, onchange: (e) => { const x = clone(store.getAsset(a.id)); x.approved = e.target.checked; store.saveAsset(x); render(); } });
    return h("div", {},
      h("div", { class: "row" },
        h("label", { class: "check small", for: fc.id }, fc, "A person has read and fact-checked this"),
        h("label", { class: "check small", for: apr.id, title: apr.title || "" }, apr, "Approved"),
        h("label", { class: "check small", for: pub.id, title: reason || "" }, pub, "Published"),
        h("span", { class: "chip stage-" + stageOf(a) }, stageOf(a)),
        reason ? h("span", { class: "tiny muted", id: "pubReason" }, reason) : null),
      h("p", { class: "tiny muted", style: "margin:4px 0 0" }, "Flow: draft, then reviewed (fact-check ticked), approved, published. The fact-check and placeholder gate is fixed and cannot be switched off."));
  }
  function workflowFields(a) {
    const mk = (key, label, type, ph) => {
      const inp = h("input", { type, value: a[key] || "", id: "wf_" + key, placeholder: ph || "" });
      const save = debounce(() => { const x = clone(store.getAsset(a.id)); if (!x) return; let v = inp.value.trim(); if (key === "publishedUrl" && v) { const u = Url.abs(v); if (!u) { toast("Published URL must start with https://", "err"); return; } v = u; } if (v) x[key] = v; else delete x[key]; store.saveAsset(x); }, 800);
      inp.addEventListener(type === "date" ? "change" : "input", save); inp.addEventListener("blur", () => save.flush());
      return h("div", { class: "field", style: "margin:0;min-width:150px;flex:1" }, h("label", { for: inp.id, class: "small" }, label), inp);
    };
    return h("div", { class: "row top", style: "margin-top:10px" }, mk("assignee", "Assignee", "text", "Who owns this"), mk("dueDate", "Due date", "date"), mk("publishedUrl", "Published URL", "text", "https://..."),
      a.publishedAt ? h("div", { class: "small muted", style: "align-self:end" }, "Published " + fmtDate(a.publishedAt)) : null);
  }
  function notesInput(a, id) {
    const inp = h("input", { type: "text", value: a.notes || "", placeholder: "Notes", "aria-label": "Notes for " + a.keyword, id });
    const save = debounce(() => { const x = clone(store.getAsset(a.id)); if (!x) return; x.notes = inp.value; store.saveAsset(x); }, 800);
    inp.addEventListener("input", save); inp.addEventListener("blur", () => save.flush());
    return inp;
  }

  function dueState(a) {
    if (!a.dueDate) return "none";
    const t = todayStr();
    if (a.dueDate < t && !a.published) return "overdue";
    const d = new Date(); d.setDate(d.getDate() + 7);
    const wk = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    return a.dueDate <= wk ? "week" : "later";
  }
  function viewLibrary() {
    if (A.param && A.param !== "links") { const a = store.getAsset(A.param); if (a) return assetDetail(a); }
    const c = currentClient();
    if (!c) return needClient("The library needs a client");
    const ui = A.ui.lib;
    ui.list = A.param === "links" ? "links" : "assets";
    const listTabs = h("div", { class: "tabs", role: "tablist" }, [["assets", "Assets"], ["links", "Links"]].map(([id, label]) => h("button", { type: "button", role: "tab", id: "libtab_" + id, "aria-selected": ui.list === id ? "true" : "false", onclick: () => go(id === "links" ? "#library/links" : "#library") }, label)));
    if (ui.list === "links") return h("div", { class: "panel" }, h("h2", {}, "Library: " + (c.name || "")), listTabs, UI.linksTab(c));
    const all = store.listAssets(c.id);
    let assets = all.slice();
    const counts = { draft: 0, reviewed: 0, approved: 0, published: 0 };
    all.forEach((a) => counts[stageOf(a)]++);
    if (ui.type !== "all") assets = assets.filter((a) => a.assetType === ui.type);
    if (ui.status !== "all") assets = assets.filter((a) => a.status === ui.status);
    if (ui.stage !== "all") assets = assets.filter((a) => stageOf(a) === ui.stage);
    if (ui.assignee) assets = assets.filter((a) => (a.assignee || "") === (ui.assignee === "(none)" ? "" : ui.assignee));
    if (ui.due !== "all") assets = assets.filter((a) => dueState(a) === ui.due || (ui.due === "week" && dueState(a) === "overdue"));
    for (const id of Array.from(ui.selected)) if (!all.some((a) => a.id === id)) ui.selected.delete(id);
    const typeIds = Array.from(new Set(Types.all().map((t) => t.id).concat(all.map((a) => a.assetType))));
    const assignees = Array.from(new Set(all.map((a) => a.assignee || "").filter(Boolean))).sort();
    const sel = (label, value, opts, onch) => h("label", { class: "row small", style: "gap:6px" }, label, h("select", { onchange: (e) => { onch(e.target.value); render(); } }, opts.map(([v, l]) => h("option", { value: v, selected: value === v }, l))));
    const filters = h("div", { class: "row", style: "margin-bottom:10px" },
      sel("Type", ui.type, [["all", "all"], ...typeIds.map((t) => [t, Types.label(t)])], (v) => { ui.type = v; }),
      sel("Status", ui.status, ["all", "passed", "below target", "needs facts", "truncated", "too similar"].map((x) => [x, x]), (v) => { ui.status = v; }),
      sel("Stage", ui.stage, ["all", "draft", "reviewed", "approved", "published"].map((x) => [x, x]), (v) => { ui.stage = v; }),
      sel("Assignee", ui.assignee, [["", "anyone"], ["(none)", "unassigned"], ...assignees.map((x) => [x, x])], (v) => { ui.assignee = v; }),
      sel("Due", ui.due, [["all", "any"], ["overdue", "overdue"], ["week", "within 7 days"], ["none", "no date"]], (v) => { ui.due = v; }));
    const nSel = ui.selected.size;
    const batch = h("div", { class: "row", style: "margin-bottom:10px" },
      h("span", { class: "small muted" }, nSel + " selected"),
      btn("Export selected", () => UI.exportAssets(all.filter((a) => ui.selected.has(a.id)), c), { small: true, disabledReason: nSel ? "" : "Tick assets in the first column first", id: "exportSelBtn" }));
    const visIds = assets.map((a) => a.id);
    const table = assets.length ? h("div", { class: "table-wrap" }, h("table", { class: "data", id: "libTable" },
      h("thead", {}, h("tr", {}, h("th", {}, h("input", { type: "checkbox", "aria-label": "Select all shown", checked: visIds.length && visIds.every((id) => ui.selected.has(id)), onchange: (e) => { visIds.forEach((id) => e.target.checked ? ui.selected.add(id) : ui.selected.delete(id)); render(); } })),
        ...["Keyword", "Type", "Before", "After", "Rounds", "Date", "Status", "Stage", "Assignee", "Due", "Fact-checked", "Published", "Notes"].map((t) => h("th", {}, t)))),
      h("tbody", {}, assets.map((a) => {
        const g = gateControls(a, true);
        const ds = dueState(a);
        return h("tr", { dataset: { asset: a.id } },
          h("td", {}, h("input", { type: "checkbox", "aria-label": "Select " + a.keyword, checked: ui.selected.has(a.id), onchange: (e) => { e.target.checked ? ui.selected.add(a.id) : ui.selected.delete(a.id); render(); } })),
          h("td", { class: "kw" }, h("button", { type: "button", class: "linkbtn", onclick: () => go("#library/" + a.id) }, a.keyword),
            a.kind === "improve" ? h("div", { class: "tiny muted" }, "Improves " + ((a.original && a.original.url) || "an existing page")) : null,
            a.overlapReason ? h("div", { class: "tiny", style: "color:var(--mid)" }, "New page despite overlap: " + a.overlapReason) : null),
          h("td", { class: "nowrap" }, Types.short(a.assetType)),
          h("td", {}, scoreChip(a.before)), h("td", {}, scoreChip(a.after)), h("td", {}, String(a.rounds || 0)),
          h("td", { class: "nowrap small" }, fmtDate(a.createdAt)), h("td", {}, statusChip(a.status), a.possiblyTruncated && a.status !== "truncated" ? h("div", { class: "tiny muted" }, "possibly truncated") : null),
          h("td", {}, h("span", { class: "chip stage-" + stageOf(a) }, stageOf(a))),
          h("td", { class: "small" }, a.assignee || h("span", { class: "muted" }, "-")),
          h("td", { class: "small nowrap" + (ds === "overdue" ? " overdue" : "") }, a.dueDate ? a.dueDate + (ds === "overdue" ? " (overdue)" : "") : h("span", { class: "muted" }, "-")),
          h("td", {}, h("label", { class: "sr-only", for: g.fc.id }, "Fact-checked"), g.fc),
          h("td", { title: g.reason }, h("label", { class: "sr-only", for: g.pub.id }, "Published"), g.pub),
          h("td", { style: "min-width:160px" }, notesInput(a, "note_" + a.id)));
      }))))
      : emptyMsg(all.length ? "No assets match these filters." : "No assets yet for this client. Queue keywords and run the machine.");
    return h("div", { class: "panel" }, h("h2", {}, "Library: " + (c.name || "")), listTabs,
      h("div", { class: "row small", id: "libCounts", style: "margin-bottom:10px" }, ["draft", "reviewed", "approved", "published"].map((k) => h("span", { class: "counter" }, h("b", {}, String(counts[k])), " " + k))),
      filters, batch, table, honestyNote());
  }

  const TABS = [["preview", "Preview"], ["markdown", "Markdown"], ["html", "HTML"], ["seo", "SEO fields"], ["schema", "Schema"], ["scorecard", "Scorecard"], ["first", "First draft"], ["changes", "Changes"], ["export", "Export"]];
  function assetDetail(a) {
    const ui = A.ui.lib;
    const f = a.final || {};
    const c = store.getClient(a.clientId) || {};
    const base = slugify(a.keyword, 8) + "-" + a.assetType;
    const queued = Runner.jobs.some((j) => j.assetId === a.id && j.status !== "done");
    const isImp = a.kind === "improve";
    if (ui.tab === "changes" && !isImp) ui.tab = "preview";
    const aiReason = aiDisabledReason() || (queued ? "This asset already has a job in the queue" : "");
    const head = h("div", { class: "panel" },
      h("div", { class: "row" }, h("button", { type: "button", class: "linkbtn small", onclick: () => go("#library") }, "Back to library")),
      h("h2", { style: "margin:8px 0 4px" }, a.keyword),
      h("div", { class: "row small" }, h("span", { class: "chip neutral" }, Types.label(a.assetType)), isImp ? h("span", { class: "chip neutral" }, "improves an existing page") : null, statusChip(a.status),
        h("span", { class: "score-track", style: "font-size:.95rem" }, "Before", scoreChip(a.before), h("span", { "aria-hidden": "true" }, "→"), scoreChip(a.after), "After"),
        h("span", { class: "muted" }, (a.rounds || 0) + " revision round" + (a.rounds === 1 ? "" : "s") + " · " + fmtDate(a.createdAt) + " · " + (c.name || "")),
        a.possiblyTruncated ? h("span", { class: "chip st-truncated" }, "possibly truncated") : null,
        a.edited ? h("span", { class: "chip neutral", title: "The team edited the final text after scoring; lint was re-run, the AI review was not" }, "edited") : null),
      honestyNote(),
      a.overlapReason ? h("p", { class: "small", style: "color:var(--mid);margin:6px 0 0" }, "New page despite overlap: " + a.overlapReason) : null,
      a.instructions ? h("p", { class: "small", style: "margin:6px 0 0" }, h("strong", {}, "Extra instructions for this job: "), a.instructions) : null,
      isImp && a.keywordInferred ? h("p", { class: "small muted", style: "margin:6px 0 0" }, "Target keyword inferred by the reviewer from the existing page (\"keep current focus\").") : null,
      h("div", { style: "margin-top:10px" }, gateControls(a, false)),
      workflowFields(a),
      h("div", { class: "row", style: "margin-top:10px" }, h("label", { for: "noteDetail", class: "small" }, "Notes"), h("div", { style: "flex:1;min-width:200px" }, notesInput(a, "noteDetail"))),
      h("div", { class: "row", style: "margin-top:12px" },
        btn("Run another round", () => { Runner.enqueue({ clientId: a.clientId, clientName: c.name, keywordId: a.keywordId, keyword: a.keyword, assetType: a.assetType, mode: "round", assetId: a.id }); toast("Queued one more review and revision. Press Start in Run."); go("#run"); }, { disabledReason: aiReason }),
        btn("Revise with instructions", () => UI.openReviseDialog(a), { disabledReason: aiReason, id: "reviseInstrBtn" }),
        btn("Regenerate", async () => {
          if (!(await confirmDialog(isImp ? "Regenerate runs the improve job again from the captured page and replaces this asset when it finishes. Notes are kept; the fact-check and published ticks are cleared." : "Regenerate writes a new draft from scratch and replaces this asset when it finishes. Notes are kept; the fact-check and published ticks are cleared.", { okLabel: "Regenerate" }))) return;
          if (isImp) {
            if (!store.getPage(a.sourcePageId)) { toast("The page snapshot this asset came from was removed. Capture the page again in Site pages, then use Improve.", "err"); return; }
            Runner.enqueue({ clientId: a.clientId, clientName: c.name, keywordId: a.keywordId, keyword: a.keywordInferred ? "" : a.keyword, assetType: a.assetType, mode: "improve", pageId: a.sourcePageId, assetId: a.id, instructions: a.instructions || "" });
          } else Runner.enqueue({ clientId: a.clientId, clientName: c.name, keywordId: a.keywordId, keyword: a.keyword, assetType: a.assetType, mode: "regenerate", assetId: a.id });
          toast("Regeneration queued. Press Start in Run."); go("#run");
        }, { disabledReason: aiReason }),
        btn("View the exact prompt", () => UI.viewPrompt({ asset: a }), {}),
        btn("Delete", async () => {
          if (!(await confirmDialog("Delete the asset for \"" + a.keyword + "\"? This cannot be undone.", { okLabel: "Delete", danger: true }))) return;
          store.deleteAsset(a.id);
          if (a.keywordId) Runner.setKeywordStatus(a.clientId, a.keywordId, (k) => { if (k.assetId === a.id) { k.assetId = ""; k.status = "new"; k.bestScore = null; } });
          go("#library");
        }, { danger: true })));
    const tabs = h("div", { class: "tabs", role: "tablist" }, TABS.filter(([id]) => id !== "changes" || isImp).map(([id, label]) => h("button", { type: "button", role: "tab", id: "tab_" + id, "aria-selected": ui.tab === id ? "true" : "false", onclick: () => { ui.tab = id; render(); } }, label)));
    let body;
    switch (ui.tab) {
      case "markdown": {
        const ta = h("textarea", { class: "code big", id: "mdEdit", style: "min-height:420px", value: f.markdown || "", "aria-label": "Final Markdown" });
        const saveBtn = btn("Save edits", () => {
          const x = clone(store.getAsset(a.id)); x.final = Object.assign({}, x.final, { markdown: ta.value }); x.edited = true; relint(x); store.saveAsset(x); toast("Saved. Lint re-run; the AI review was not."); render();
        }, { primary: true, id: "saveMd" });
        body = h("div", {}, h("p", { class: "small muted" }, "Edit the final text here (for example to replace [ADD: ...] placeholders with real facts). Saving re-runs the automatic checks, not the AI review."),
          ta, h("div", { class: "row", style: "margin-top:10px" }, saveBtn, copyBtn(() => ta.value, "Copy Markdown"), downloadBtn(base + ".md", () => ta.value, "Download .md")));
        break;
      }
      case "html": {
        const html = MD.render(f.markdown || "");
        body = h("div", {}, h("p", { class: "small muted" }, "Clean semantic HTML body fragment (headings, paragraphs, lists, tables, links). No classes or inline styles."),
          h("div", { class: "row", style: "margin-bottom:10px" }, copyBtn(() => html, "Copy HTML"), downloadBtn(base + ".html", () => html, "Download .html")),
          h("pre", { class: "out", id: "htmlOut" }, html));
        break;
      }
      case "seo": body = seoFields(a); break;
      case "schema": {
        const blocks = Lint.parseSchemaBlocks(f.schema || []);
        body = h("div", {},
          blocks.length ? blocks.map((b, i) => h("div", { class: "seo-field" },
            h("div", { class: "row" }, h("strong", {}, "JSON-LD block " + (i + 1) + (b.ok ? ": " + (b.obj["@type"] || "(no @type)") : ": does not parse")), h("span", { class: "spacer" }), copyBtn(() => b.ok ? '<script type="application/ld+json">\n' + JSON.stringify(b.obj, null, 2) + "\n<\/script>" : b.raw, "Copy with script tag"), copyBtn(() => b.raw, "Copy JSON")),
            h("pre", { class: "out" }, b.ok ? JSON.stringify(b.obj, null, 2) : b.raw))) : emptyMsg(Types.get(a.assetType).lintProfile === "local" ? "The local pack has no schema." : "No JSON-LD in this asset."),
          f.schemaNotes ? h("div", { class: "callout" }, h("strong", {}, "Note: "), f.schemaNotes) : null,
          h("p", { class: "note" }, "Validate with Google's Rich Results Test before publishing. FAQPage and self-review markup are intentionally not produced."));
        break;
      }
      case "scorecard": body = scorecard(a); break;
      case "changes": body = UI.changesTab(a); break;
      case "export": body = UI.exportTab(a); break;
      case "first": {
        const fd = a.firstDraft || {};
        body = h("div", {}, h("p", { class: "small muted" }, "The first draft as written, before any review. Compare with the Preview tab."),
          fd.titleTag ? h("p", { class: "small" }, h("strong", {}, "Title: "), fd.titleTag) : null,
          fd.metaDescription ? h("p", { class: "small" }, h("strong", {}, "Meta: "), fd.metaDescription) : null,
          h("div", { class: "md", html: MD.render(fd.markdown || "", { highlightAdd: true }) }));
        break;
      }
      default:
        body = h("div", {},
          f.titleTag ? h("div", { class: "small", style: "margin-bottom:12px;padding:10px;border:1px solid var(--border);border-radius:6px" },
            h("div", { style: "color:var(--accent);font-size:1.05rem" }, f.titleTag), h("div", { class: "muted" }, (c.website || "").replace(/\/+$/, "") + (f.slug || "")), h("div", {}, f.metaDescription)) : null,
          h("div", { class: "md", id: "previewMd", html: MD.render(f.markdown || "", { highlightAdd: true }) }));
    }
    return h("div", {}, head, h("div", { class: "panel" }, tabs, h("div", { role: "tabpanel", "aria-labelledby": "tab_" + ui.tab }, body)));
  }

  function seoFields(a) {
    const f = a.final || {};
    const trec = Types.get(a.assetType);
    if (trec.lintProfile === "local" || (!trec.builtin && !["titleTag", "metaDescription", "slug", "h1"].some((x) => trec.fields.includes(x)))) return h("div", {}, h("p", { class: "muted" }, trec.lintProfile === "local" ? "The local presence pack is used off the website, so it has no title tag, meta description or slug. Copy each section from the Markdown tab." : "This asset type has no SEO fields. Copy the text from the Markdown tab."));
    const save = debounce((key, value) => { const x = clone(store.getAsset(a.id)); if (!x) return; x.final = Object.assign({}, x.final, { [key]: value }); x.edited = true; relint(x); store.saveAsset(x); }, 800);
    const one = (key, label, limits) => {
      const isArea = key === "metaDescription";
      const inp = isArea ? h("textarea", { rows: 2, value: f[key] || "", id: "seo_" + key }) : h("input", { type: "text", value: f[key] || "", id: "seo_" + key });
      const cnt = h("span", { class: "count", "aria-live": "polite" });
      const upd = () => {
        const n = inp.value.length;
        let txt = n + " characters";
        let over = false;
        if (limits && limits.max) { txt += " / max " + limits.max; over = n > limits.max; }
        if (limits && limits.min && n < limits.min) { txt += " (min " + limits.min + ")"; over = true; }
        if (limits && limits.words) { const w = inp.value.split("/").filter(Boolean).pop() || ""; const wc = w.split("-").filter(Boolean).length; txt += " · " + wc + " words in last segment (max 6)"; if (wc > 6) over = true; }
        cnt.textContent = txt; cnt.classList.toggle("over", over);
      };
      inp.addEventListener("input", () => { upd(); save(key, inp.value.trim()); });
      inp.addEventListener("blur", () => save.flush(key, inp.value.trim()));
      upd();
      return h("div", { class: "seo-field" }, h("div", { class: "row" }, h("label", { for: inp.id }, label), h("span", { class: "spacer" }), cnt, copyBtn(() => inp.value)), inp);
    };
    const list = (title, items, fmt, copyFmt) => h("div", { class: "seo-field" }, h("div", { class: "row" }, h("strong", {}, title)),
      items.length ? h("ul", { class: "issue-list" }, items.map((it) => h("li", { class: "row" }, h("span", { style: "flex:1;min-width:0" }, fmt(it)), copyBtn(() => copyFmt(it))))) : h("p", { class: "muted small" }, "None"));
    return h("div", {},
      one("titleTag", "Title tag", { max: 60 }), one("metaDescription", "Meta description", { max: 155, min: 110 }), one("slug", "URL slug", { words: true }), one("h1", "H1"),
      one("primaryKeyword", "Primary keyword"),
      list("Secondary keywords", f.secondaryKeywords || [], (s) => s + " (" + s.length + " characters)", (s) => s),
      list("Suggested internal links", f.internalLinks || [], (l) => h("span", {}, h("strong", {}, l.anchor), " → " + l.targetUrlOrPageIdea), (l) => l.anchor + " | " + l.targetUrlOrPageIdea),
      list("Image suggestions", f.images || [], (i) => h("span", {}, h("strong", {}, i.placement + ": "), i.description, h("br"), h("span", { class: "small" }, "Alt text: " + i.altText + " (" + String(i.altText || "").length + " characters)"), h("br"), h("span", { class: "tiny muted" }, "File name: " + slugify((f.slug || "").split("/").filter(Boolean)[0] || "page") + "_" + slugify((f.slug || "").split("/").filter(Boolean).pop() || a.keyword) + (i === (f.images || [])[0] ? "" : "_" + slugify(i.description, 4)) + ".webp")), (i) => i.altText),
      h("p", { class: "note" }, "Edits here are saved to the final asset and re-run the automatic checks."));
  }

  function issuesList(items, render1) { return items.length ? h("ul", { class: "issue-list" }, items.map(render1)) : h("p", { class: "muted small" }, "None"); }
  function lintItem(i) { return h("li", {}, h("span", { class: "chip sev-" + i.severity }, i.severity), " ", h("span", { class: "tiny muted" }, i.criterion), " ", i.message, i.quote ? h("div", {}, h("q", {}, i.quote)) : null); }
  function reviewItem(i) { return h("li", {}, h("span", { class: "chip sev-" + i.severity }, i.severity), " ", h("span", { class: "tiny muted" }, i.criterion), i.quote ? h("div", {}, h("q", {}, i.quote)) : null, h("div", {}, "Fix: " + i.fix)); }

  function scorecard(a) {
    const hist = a.history || [];
    const best = hist[a.bestRound != null ? a.bestRound : hist.length - 1] || {};
    const extraNames = {};
    hist.forEach((r) => (r.criteria || []).forEach((x) => { extraNames[x.key] = x.name; }));
    const crit = ["grammar", "accuracy", "human", "seo", "aeo", ...Object.keys(extraNames).sort()];
    const rlabel = (r) => r.kind === "draft" ? (a.kind === "improve" ? "Rewrite" : "Draft") : r.kind === "current" ? "Current text" : r.kind === "original" ? "Existing page (before)" : "Revision " + r.round;
    const table = h("div", { class: "table-wrap" }, h("table", { class: "data", id: "scoreTable" },
      h("thead", {}, h("tr", {}, h("th", {}, "Round"), ...crit.map((c) => h("th", {}, extraNames[c] || (c === "aeo" ? "AEO" : c === "seo" ? "SEO" : c[0].toUpperCase() + c.slice(1)))), h("th", {}, "Overall"), h("th", {}, "Reviewer's own overall"))),
      h("tbody", {}, hist.map((r, i) => h("tr", {},
        h("td", { class: "nowrap" }, rlabel(r) + (i === a.bestRound ? " (final)" : "")),
        ...crit.map((c) => h("td", { title: r.rawScores && r.rawScores[c] !== r.scores[c] ? "Reviewer gave " + r.rawScores[c] + "; capped by automatic checks" : null }, r.scores[c] == null ? "-" : fmtScore(r.scores[c]) + (r.rawScores && r.rawScores[c] !== r.scores[c] ? "*" : ""))),
        h("td", {}, scoreChip(r.overall)), h("td", { class: "muted" }, fmtScore(r.modelOverall)))))));
    const rounds = hist.map((r, i) => h("details", { class: "seo-field" },
      h("summary", {}, rlabel(r) + ": " + (r.issues || []).length + " reviewer issues, " + (r.lintIssues || []).length + " automatic findings"),
      r.verdict ? h("p", { class: "small" }, h("strong", {}, "Verdict: "), r.verdict) : null,
      (r.caps || []).length ? h("p", { class: "small" }, h("strong", {}, "Caps applied: "), r.caps.join("; ")) : null,
      h("h3", {}, "Reviewer issues"), issuesList(r.issues || [], reviewItem),
      (r.inventedClaims || []).length ? h("div", {}, h("h3", {}, "Invented claims"), h("ul", {}, r.inventedClaims.map((x) => h("li", {}, x)))) : null,
      h("h3", {}, "Automatic findings"), issuesList(r.lintIssues || [], lintItem)));
    const lint = (a.lint || []).filter((i) => i.severity !== "info");
    const ph = Lint.placeholders(fullText(a.final));
    const sim = a.similarity || { score: 0 };
    const simOther = sim.id ? store.getAsset(sim.id) : null;
    return h("div", {},
      h("p", { class: "small" }, "The overall score is the page's own calculation: the mean of the five criteria (plus any extra house criteria), with human or SEO capped at 8 when the automatic checks find a high-severity problem, overall capped at accuracy + 1 when accuracy is below 8, and at 8 when fewer than three client facts are used. * marks a capped score."),
      table, honestyNote(),
      h("h3", { style: "margin-top:18px" }, "Remaining concerns (final version)"),
      best.verdict ? h("p", {}, best.verdict) : null,
      issuesList(best.issues || [], reviewItem),
      (best.missingFacts || []).length ? h("div", {}, h("h3", {}, "Facts to add to the client profile"), h("ul", {}, best.missingFacts.map((x) => h("li", {}, x)))) : null,
      h("h3", {}, "Client facts used (" + (best.clientFactsUsed || []).length + ")"),
      (best.clientFactsUsed || []).length ? h("ul", {}, best.clientFactsUsed.map((x) => h("li", {}, x))) : h("p", { class: "muted small" }, "None reported"),
      h("h3", {}, "Distinctness"),
      h("p", { id: "distinctness" }, sim.id ? "Highest similarity " + sim.score.toFixed(2) + " with \"" + (sim.keyword || "") + "\" (5-word shingles, keyword terms and client name removed). " : "No other " + Types.label(a.assetType).toLowerCase() + " for this client to compare with yet. ",
        sim.score >= 0.5 ? h("strong", { style: "color:var(--bad)" }, "0.5 or more: too similar to publish as a separate page.") : sim.score >= 0.35 ? h("strong", { style: "color:var(--mid)" }, "0.35 or more: reads like a variant.") : sim.id ? "Below 0.35: distinct enough." : null,
        simOther ? h("span", {}, " ", h("button", { type: "button", class: "linkbtn", onclick: () => go("#library/" + simOther.id) }, "Open it")) : null),
      h("h3", {}, "Automatic checks on the final text (" + lint.length + ")"), issuesList(lint, lintItem),
      h("h3", {}, "[ADD: ...] placeholders to fill before publishing (" + ph.length + ")"),
      ph.length ? h("ul", { id: "placeholderList" }, ph.map((p) => h("li", {}, p))) : h("p", { class: "muted small", id: "placeholderList" }, "None"),
      h("h3", {}, "Round history"), rounds);
  }

  /* =========================== PLAYBOOK =========================== */
  function viewPlaybook() {
    const docs = [["playbook", "Playbook", KB.playbook], ["templates", "Asset templates", KB.templates], ["keywords", "Keyword method", KB.keywords], ["aeo", "2026 SEO/AEO rules", KB.aeo], ["audit", "Site audit checklist", KB.audit]];
    if (!docs.some((d) => d[0] === A.ui.playbookTab)) A.ui.playbookTab = "playbook";
    const tab = A.ui.playbookTab;
    const tabs = h("div", { class: "tabs", role: "tablist" }, docs.map(([id, label]) => h("button", { type: "button", role: "tab", "aria-selected": tab === id ? "true" : "false", onclick: () => { A.ui.playbookTab = id; render(); } }, label)));
    const d = docs.find((x) => x[0] === tab) || docs[0];
    return h("div", { class: "panel" }, h("h2", {}, "Playbook"), h("p", { class: "small muted" }, "The fundamentals the machine works from. These documents are embedded in every prompt; they are read-only here. House prompts, banned phrases, asset types and review criteria are edited in ", h("a", { href: "#settings" }, "Settings"), "."), tabs, h("div", { class: "md", html: MD.render(d[2]) }));
  }

  /* ---- init ---- */
  async function init() {
    caps.mock = /mock/i.test(location.hash) || window.__MOCK_SAMPLE__ === true;
    try { A.currentClientId = localStorage.getItem("seoam:current") || ""; } catch (e) {}
    window.addEventListener("hashchange", () => { autosave.flush(); document.body.classList.remove("nav-open"); const mb = $("#menuBtn"); if (mb) mb.setAttribute("aria-expanded", "false"); render(); window.scrollTo(0, 0); });
    const mb = $("#menuBtn");
    if (mb) mb.addEventListener("click", () => { const open = document.body.classList.toggle("nav-open"); mb.setAttribute("aria-expanded", open ? "true" : "false"); });
    $("#clientSwitch").addEventListener("change", (e) => { autosave.flush(); setCurrentClient(e.target.value); });
    store.subscribe(requestRender);
    render();
    store.init().then(() => render());
    setTimeout(async () => {
      if (caps.mock) { AI.setSample(makeMockSample()); caps.aiState = "ready"; caps.aiReason = ""; }
      const [s, d] = await Promise.all([caps.mock ? Promise.resolve(null) : use("sample"), use("downloads")]);
      if (!caps.mock) {
        AI.setSample(s);
        if (AI.available) { caps.aiState = "ready"; caps.aiReason = ""; }
        else { caps.aiState = "unavailable"; caps.aiReason = "AI is unavailable in this view"; }
      }
      caps.downloads = d && typeof d.save === "function" ? d : null;
      render();
    }, 0);
  }

  Object.assign(UI, { stageOf, askPublishedUrl, btn, field, needClient, emptyMsg, go, render, currentClient, aiErrorToast, saveKeywords, gateControls, notesInput, fullText, relint, canPublish, lintItem, reviewItem, issuesList, setCurrentClient });
  return Object.assign(A, { init, render, requestRender, updateAiStatus, go, relint, canPublish });
})();
