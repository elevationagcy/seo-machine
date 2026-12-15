/* ===== settings (#settings): asset types as data, prompt layers, extra review criteria, per-client overrides, import/export ===== */
(() => {
  function saveHouse(patch) { const cur = store.getSettings() || {}; store.saveSettings(Object.assign({}, cur, patch)); }
  const TABS = [["types", "Asset types"], ["prompts", "Prompts"], ["criteria", "Review criteria"], ["client", "Client overrides"], ["io", "Import / export"]];

  VIEW_FNS.settings = function viewSettings() {
    const ui = App.ui.settings;
    if (TABS.some(([id]) => id === App.param)) ui.tab = App.param;
    const tabs = h("div", { class: "tabs", role: "tablist" }, TABS.map(([id, label]) => h("button", { type: "button", role: "tab", id: "settab_" + id, "aria-selected": ui.tab === id ? "true" : "false", onclick: () => { ui.tab = id; UI.go("#settings/" + id); } }, label)));
    const body = { types: typesTab, prompts: promptsTab, criteria: criteriaTab, client: clientTab, io: ioTab }[ui.tab] || typesTab;
    return h("div", { class: "panel" }, h("h2", {}, "Settings"),
      h("div", { class: "callout", id: "fixedRules" }, h("strong", {}, "Fixed guardrails. "), FIXED_RULES_LABEL),
      h("p", { class: "small muted" }, "House settings are stored in the shared settings (settings/house) and used by every run. Client overrides are stored on the client."),
      tabs, body());
  };

  /* ---- asset types ---- */
  function typesTab() {
    const { btn, field } = UI;
    const ui = App.ui.settings;
    const all = Types.all();
    if (!all.some((t) => t.id === ui.typeId)) ui.typeId = all[0].id;
    const t0 = all.find((x) => x.id === ui.typeId);
    const t = ui.draft && ui.draft.id === t0.id ? Object.assign({}, t0, ui.draft) : t0;
    const list = h("ul", { class: "client-list", id: "typeList" }, all.map((x) => h("li", {}, h("button", { type: "button", "aria-current": x.id === t.id ? "true" : "false", onclick: () => { ui.typeId = x.id; ui.draft = null; App.render(); } },
      h("span", { class: "cname" }, x.name), h("span", { class: "small muted" }, x.id + (x.builtin ? (x.edited ? " · built-in, edited" : " · built-in") : " · custom") + " · checks: " + x.lintProfile)))));
    const name = h("input", { type: "text", id: "tyName", value: t.name }), short = h("input", { type: "text", id: "tyShort", value: t.short });
    const desc = h("input", { type: "text", id: "tyDesc", value: t.description });
    const instr = h("textarea", { class: "big", id: "tyInstr", value: t.instructions });
    const fieldBoxes = TYPE_FIELDS.map(([k, l]) => { const i = h("input", { type: "checkbox", id: "tyF_" + k, checked: t.fields.includes(k), dataset: { f: k } }); return h("label", { class: "check small", for: i.id }, i, l); });
    const schema = h("input", { type: "text", id: "tySchema", value: t.schemaTypes.join(", ") });
    const wmin = h("input", { type: "number", id: "tyWmin", min: "0", step: "50", value: String(t.wordRange[0]) }), wmax = h("input", { type: "number", id: "tyWmax", min: "0", step: "50", value: String(t.wordRange[1]) });
    const lint = h("select", { id: "tyLint" }, Object.entries(LINT_PROFILES).map(([k, l]) => h("option", { value: k, selected: t.lintProfile === k }, l)));
    const tpl = h("select", { id: "tyTpl" }, Object.entries(KB_TEMPLATES).map(([k, l]) => h("option", { value: k, selected: t.kbTemplate === k }, l)));
    const record = () => ({
      id: t.id, name: name.value.trim() || t.name, short: short.value.trim() || name.value.trim() || t.short, description: desc.value.trim(), instructions: instr.value,
      fields: fieldBoxes.map((l) => l.querySelector("input")).filter((i) => i.checked).map((i) => i.dataset.f),
      schemaTypes: schema.value.split(",").map((x) => x.trim()).filter(Boolean), wordRange: [parseInt(wmin.value, 10) || 0, parseInt(wmax.value, 10) || 0],
      lintProfile: lint.value, kbTemplate: tpl.value,
    });
    const storeRecord = (rec) => {
      ui.draft = null;
      const H = House.get();
      const arr = H.assetTypes.filter((r) => r && r.id !== rec.id).concat([rec]);
      saveHouse({ assetTypes: arr });
    };
    const uniqueId = (base) => { let id = slugify(base) || "type"; if (id.length > 40) id = id.slice(0, 40); let n = 2; const ids = new Set(Types.all().map((x) => x.id)); let out = id; while (ids.has(out)) out = id + "-" + n++; return out; };
    const form = h("div", { class: "panel", id: "typeForm" },
      h("div", { class: "row" }, h("h3", { style: "margin:0" }, t.name), h("span", { class: "spacer" }), h("span", { class: "chip neutral" }, t.builtin ? (t.edited ? "built-in (edited)" : "built-in") : "custom")),
      h("p", { class: "small muted" }, "The pipeline, the automatic checks and the library all work from this record. Tokens in the instructions: {brand} (business name), {keyword}, {byline} and {author} (filled only when the profile names a person). The JSON-LD and no-invented-facts rules are added automatically and cannot be removed here."),
      h("div", { class: "form-grid" }, field("Name", name, null, { id: "tyName" }), field("Short label", short, null, { id: "tyShort" }), field("Description (one line, shown to the writer)", desc, null, { id: "tyDesc", full: true }),
        field("Instructions (the type-specific part of the writer prompt)", instr, null, { id: "tyInstr", full: true })),
      h("fieldset", { style: "border:none;padding:0;margin:0 0 12px" }, h("legend", { class: "small", style: "font-weight:600;margin-bottom:6px" }, "Fields this type outputs (besides the Markdown body)"), h("div", { class: "row" }, fieldBoxes)),
      h("div", { class: "form-grid" }, field("Expected JSON-LD types", schema, "Comma separated, e.g. LocalBusiness, Service, BreadcrumbList. LocalBusiness matches any subtype.", { id: "tySchema" }),
        h("div", { class: "row top" }, field("Min words", wmin, null, { id: "tyWmin" }), field("Max words", wmax, "0 = no guide", { id: "tyWmax" })),
        field("Automatic checks", lint, "Custom types use text checks only unless you choose a profile.", { id: "tyLint" }), field("Playbook template included in the prompt", tpl, null, { id: "tyTpl" })),
      h("div", { class: "row" },
        btn("Save type", () => { storeRecord(record()); toast("Asset type saved"); App.render(); }, { primary: true, id: "tySave" }),
        btn("Duplicate", () => { const r = record(); r.name = r.name + " (copy)"; r.short = r.short + " copy"; r.id = uniqueId(r.name); storeRecord(r); App.ui.settings.typeId = r.id; toast("Duplicated as " + r.name); App.render(); }, { id: "tyDup" }),
        t.builtin ? btn("Reset to default", async () => { if (!(await confirmDialog("Reset \"" + t.name + "\" to the built-in default? Your edits to this type are discarded.", { okLabel: "Reset" }))) return; ui.draft = null; saveHouse({ assetTypes: House.get().assetTypes.filter((r) => r.id !== t.id) }); toast("Reset to default"); App.render(); }, { disabledReason: t.edited ? "" : "This type has not been edited", id: "tyReset" }) : null,
        !t.builtin ? btn("Delete type", async () => {
          const used = store.listAssets().filter((a) => a.assetType === t.id).length;
          if (!(await confirmDialog("Delete the asset type \"" + t.name + "\"?" + (used ? " " + used + " existing asset(s) keep their content and show the type id." : ""), { okLabel: "Delete", danger: true }))) return;
          saveHouse({ assetTypes: House.get().assetTypes.filter((r) => r.id !== t.id) }); App.ui.settings.typeId = "landing"; App.render();
        }, { danger: true, id: "tyDelete" }) : null));
    const newType = () => {
      const nm = h("input", { type: "text", id: "newTypeName", placeholder: "e.g. Service-area page, Case study, Comparison page, About page, Press release, Email, Video script" });
      openDialog({ title: "New asset type", body: h("div", {}, field("Name", nm, "You can fill in the instructions and fields after creating it.", { id: "newTypeName" })),
        actions: [{ label: "Cancel" }, { label: "Create", primary: true, onClick: () => {
          const n = nm.value.trim(); if (!n) { toast("Give the type a name", "err"); return false; }
          const rec = { id: uniqueId(n), name: n, short: n, description: n, instructions: "Write a " + n.toLowerCase() + " for {brand} about \"{keyword}\". Open with a 1-2 sentence direct answer that names {brand} and the place. Use H2 sections for the main points and only facts from the profile.", fields: ["titleTag", "metaDescription", "slug", "h1"], schemaTypes: [], wordRange: [300, 900], lintProfile: "none", kbTemplate: "none" };
          storeRecord(rec); App.ui.settings.typeId = rec.id; toast("Asset type created"); App.render();
        } }] });
    };
    const keepDraft = () => { ui.draft = record(); };
    form.addEventListener("input", keepDraft); form.addEventListener("change", keepDraft);
        return h("div", { class: "grid2" }, h("div", { class: "panel" }, h("div", { class: "row" }, h("h3", { style: "margin:0" }, "Asset types"), h("span", { class: "spacer" }), btn("New type", newType, { small: true, primary: true, id: "newTypeBtn" })), list), form);
  }

  /* ---- prompt layers ---- */
  function promptsTab() {
    const { btn, field } = UI;
    const s = store.getSettings() || {};
    const H = House.get(s);
    const wr = h("textarea", { class: "big", id: "houseWriter", value: H.writerRules });
    const rp = h("textarea", { class: "big", id: "housePrompt", value: s.reviewPrompt || DEFAULT_REVIEW_PROMPT });
    const bl = h("textarea", { class: "big code", id: "houseBanned", value: H.bannedPhrases.join("\n") });
    const saveState = h("span", { class: "small muted", "aria-live": "polite", id: "houseSaveState" }, s.updatedAt ? "Saved" : "Using defaults");
    const save = debounce(() => {
      saveHouse({ writerRules: wr.value.trim() === DEFAULT_WRITER_RULES ? null : wr.value, reviewPrompt: rp.value.trim() || DEFAULT_REVIEW_PROMPT, bannedPhrases: bl.value.split("\n").map((x) => x.trim()).filter(Boolean) });
      saveState.textContent = "Saved";
    }, 800);
    [wr, rp, bl].forEach((t) => { t.addEventListener("input", () => { saveState.textContent = "Unsaved changes"; save(); }); t.addEventListener("blur", () => save.flush()); });
    const pvType = h("select", { id: "pvType" }, Types.all().map((t) => h("option", { value: t.id }, t.name)));
    const pvKw = h("input", { type: "text", id: "pvKeyword", placeholder: "keyword to preview with" });
    const c = UI.currentClient();
    return h("div", {},
      h("div", { class: "row" }, h("h3", { style: "margin:0" }, "Fixed rules (read-only)"), h("span", { class: "spacer" }), saveState),
      h("ol", { class: "small", id: "fixedList" }, FIXED_RULES.map((r) => h("li", {}, r.replace("{pageFacts}", "")))),
      h("p", { class: "note" }, "These always come first in the writer prompt. Everything below is added after them, and the prompt says the fixed rules win on conflict."),
      h("h3", { style: "margin-top:16px" }, "House writer rules"), h("p", { class: "note" }, "One rule per line. Numbering is added automatically."), wr,
      h("div", { class: "row", style: "margin:8px 0 18px" }, btn("Reset to default", () => { wr.value = DEFAULT_WRITER_RULES; save(); save.flush(); }, { small: true })),
      h("h3", {}, "House review prompt"), h("p", { class: "note" }, "The reviewer sees this prompt, the brief, the client profile and the rubric. Scoring instructions and the JSON format are added automatically."),
      rp, h("div", { class: "row", style: "margin:8px 0 18px" }, btn("Reset to default", () => { rp.value = DEFAULT_REVIEW_PROMPT; save(); save.flush(); }, { small: true })),
      h("h3", {}, "Banned phrases"), h("p", { class: "note" }, "One per line, case-insensitive; * matches any few words. Client-specific phrases are added on the client profile or under Client overrides."),
      bl, h("div", { class: "row", style: "margin:8px 0 18px" }, btn("Reset to default", () => { bl.value = DEFAULT_BANNED.join("\n"); save(); save.flush(); }, { small: true })),
      h("h3", {}, "View the exact prompt"), h("p", { class: "note" }, "See the fully assembled writer, reviewer and reviser prompts for " + (c ? c.name : "the current client") + " with these settings."),
      h("div", { class: "row" }, field("Asset type", pvType, null, { id: "pvType" }), field("Keyword", pvKw, null, { id: "pvKeyword" }),
        btn("View the exact prompt", () => { if (!c) { toast("Pick a client first", "err"); return; } UI.viewPrompt({ job: { clientId: c.id, keyword: pvKw.value.trim() || "example keyword", assetType: pvType.value, mode: "new" } }); }, { id: "pvBtn", disabledReason: c ? "" : "Pick a client first" })));
  }

  /* ---- extra review criteria ---- */
  function criteriaTab() {
    const { btn, field } = UI;
    const s = store.getSettings() || {};
    const cur = Array.isArray(s.extraCriteria) ? s.extraCriteria : [];
    const rows = [0, 1, 2].map((i) => {
      const n = h("input", { type: "text", id: "crit" + (i + 1) + "Name", value: (cur[i] && cur[i].name) || "", placeholder: i === 0 ? "e.g. Brand voice" : "" });
      const d = h("input", { type: "text", id: "crit" + (i + 1) + "Desc", value: (cur[i] && cur[i].description) || "", placeholder: i === 0 ? "e.g. Sounds like the founder: short, direct, no hype" : "" });
      return { n, d, el: h("div", { class: "form-grid" }, field("Criterion " + (i + 1) + " name", n, null, { id: n.id }), field("What the reviewer checks", d, null, { id: d.id })) };
    });
    return h("div", {},
      h("p", { class: "small" }, "Up to three extra criteria, scored 1-10 by the reviewer alongside grammar, accuracy, human, SEO and AEO, and included in the overall mean. The automatic caps still apply."),
      rows.map((r) => r.el),
      h("div", { class: "row" }, btn("Save criteria", () => {
        const arr = rows.map((r) => ({ name: r.n.value.trim(), description: r.d.value.trim() })).filter((x) => x.name);
        saveHouse({ extraCriteria: arr }); toast(arr.length ? arr.length + " extra criteri" + (arr.length > 1 ? "a" : "on") + " saved" : "Extra criteria cleared"); App.render();
      }, { primary: true, id: "critSave" }), btn("Clear all", () => { saveHouse({ extraCriteria: [] }); App.render(); }, {})));
  }

  /* ---- per-client overrides ---- */
  function clientTab() {
    const { btn, field, needClient } = UI;
    const c = UI.currentClient();
    if (!c) return needClient("Client overrides need a client");
    const o = House.overrides(c);
    const mk = (key, label, kind, hint, extra = {}) => {
      const el = kind === "area" ? h("textarea", Object.assign({ id: "ov_" + key, rows: 3, value: o[key] || "" }, extra)) : h("input", Object.assign({ type: kind, id: "ov_" + key, value: o[key] != null ? String(o[key]) : "" }, extra));
      return { key, el, f: field(label, el, hint, { id: "ov_" + key, full: kind === "area" }) };
    };
    const items = [
      mk("writerInstructions", "Extra writer instructions", "area", "Added after the fixed and house rules for every job for this client."),
      mk("reviewerInstructions", "Extra reviewer instructions", "area", "Added to the review prompt for this client."),
      mk("targetScore", "Target score", "number", "8 to 10; empty = the Run view setting", { min: "8", max: "10", step: "0.1" }),
      mk("maxRounds", "Max revision rounds", "number", "1 to 5; empty = the Run view setting", { min: "1", max: "5", step: "1" }),
      mk("ctaText", "Default CTA text", "text", "e.g. Book a free strategy call"),
      mk("ctaUrl", "Default CTA URL", "text", "https://..."),
    ];
    const pref = h("select", { id: "ov_preferredType" }, Types.all().map((t) => h("option", { value: t.id, selected: (o.preferredType || "landing") === t.id }, t.name)));
    const banned = h("textarea", { id: "ov_banned", rows: 3, value: asArray(c.bannedPhrases).join("\n") });
    const state = h("span", { class: "small muted", id: "ovState", "aria-live": "polite" }, "Saved");
    const save = debounce(() => {
      const cc = store.getClient(c.id); if (!cc) return;
      const next = Object.assign({}, House.overrides(cc));
      for (const it of items) {
        let v = it.el.value.trim();
        if (it.key === "targetScore") { const n = parseFloat(v); v = n >= 8 && n <= 10 ? round1(n) : ""; }
        if (it.key === "maxRounds") { const n = parseInt(v, 10); v = n >= 1 && n <= 5 ? n : ""; }
        if (it.key === "ctaUrl" && v && !Url.abs(v)) { toast("CTA URL must start with https://", "err"); v = ""; }
        if (v === "" || v == null) delete next[it.key]; else next[it.key] = v;
      }
      next.preferredType = pref.value;
      store.saveClient(Object.assign({}, cc, { overrides: next, bannedPhrases: banned.value.split("\n").map((x) => x.trim()).filter(Boolean) }));
      state.textContent = "Saved";
    }, 800);
    [...items.map((i) => i.el), banned].forEach((el) => { el.addEventListener("input", () => { state.textContent = "Unsaved changes"; save(); }); el.addEventListener("blur", () => save.flush()); });
    pref.addEventListener("change", () => { save(); save.flush(); });
    return h("div", {},
      h("div", { class: "row" }, h("h3", { style: "margin:0" }, "Overrides for " + (c.name || c.id)), h("span", { class: "spacer" }), state),
      h("p", { class: "note" }, "Stored on the client under \"overrides\". Empty fields fall back to the house settings."),
      h("div", { class: "form-grid", style: "margin-top:10px" }, items.map((i) => i.f), field("Preferred asset type", pref, "Default for new and imported keywords", { id: "ov_preferredType" }), field("Client banned phrases", banned, "One per line; added to the house list", { id: "ov_banned", full: true })));
  }

  /* ---- export / import all settings ---- */
  function ioTab() {
    const { btn } = UI;
    const exportObj = () => {
      const s = Object.assign({}, store.getSettings() || {}); delete s.id; delete s.updatedAt;
      const clients = {}; for (const c of store.listClients()) if (c.overrides || asArray(c.bannedPhrases).length) clients[c.id] = { overrides: c.overrides || {}, bannedPhrases: asArray(c.bannedPhrases) };
      return { kind: "seo-asset-machine-settings", version: 2, exportedAt: nowIso(), house: s, clients };
    };
    const ta = h("textarea", { class: "code big", id: "settingsJson", placeholder: "Paste a settings export here to import it" });
    const preview = h("div", { id: "settingsImportPreview" });
    return h("div", {},
      h("h3", {}, "Export"), h("p", { class: "small muted" }, "House settings (prompts, banned phrases, asset types, review criteria) plus each client's overrides."),
      h("div", { class: "row", style: "margin-bottom:16px" }, btn("Copy settings JSON", () => copyText(JSON.stringify(exportObj(), null, 2)), { id: "setCopy" }), downloadBtn("seo-asset-machine-settings.json", () => JSON.stringify(exportObj(), null, 2), "Download settings JSON")),
      h("h3", {}, "Import"), ta,
      h("div", { class: "row", style: "margin-top:8px" }, btn("Preview import", () => {
        preview.replaceChildren();
        let v; try { v = JSON.parse(ta.value); } catch (e) { preview.appendChild(h("p", { class: "callout warn" }, "Not valid JSON: " + e.message)); return; }
        if (!v || typeof v !== "object" || !v.house || typeof v.house !== "object") { preview.appendChild(h("p", { class: "callout warn" }, "Expected an export with a \"house\" object.")); return; }
        const H = House.get(v.house);
        const nClients = Object.keys(v.clients || {}).filter((id) => store.getClient(id)).length;
        preview.append(h("ul", { class: "small" }, h("li", {}, H.assetTypes.length + " asset type record(s)"), h("li", {}, H.extraCriteria.length + " extra review criteria"), h("li", {}, H.bannedPhrases.length + " banned phrases"), h("li", {}, (v.house.writerRules ? "custom" : "default") + " writer rules; " + (v.house.reviewPrompt ? "custom" : "default") + " review prompt"), h("li", {}, nClients + " matching client(s) with overrides")),
          btn("Apply import", () => {
            const keep = ["reviewPrompt", "bannedPhrases", "writerRules", "extraCriteria", "assetTypes"];
            const patch = {}; for (const k of keep) if (k in v.house) patch[k] = v.house[k];
            saveHouse(patch);
            for (const [id, x] of Object.entries(v.clients || {})) { const c = store.getClient(id); if (c && x && typeof x === "object") store.saveClient(Object.assign({}, c, { overrides: x.overrides || {}, bannedPhrases: asArray(x.bannedPhrases) })); }
            toast("Settings imported"); App.render();
          }, { primary: true, id: "setApply" }));
      }, { id: "setPreview" })), preview);
  }
})();
