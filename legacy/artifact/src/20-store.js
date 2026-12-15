/* ===== store: one interface, three implementations (db, localStorage, memory) ===== */
const store = (() => {
  const COLS = ["clients", "assets", "settings", "pages", "metrics", "audits"];
  const cache = { clients: new Map(), assets: new Map(), settings: new Map(), pages: new Map(), metrics: new Map(), audits: new Map() };
  const listeners = new Set();
  let mode = "loading"; // loading | db | local | memory
  let impl = null;
  let ready = false;
  let shapeLogged = false;
  const lastWritten = new Map(); // "col/id" -> json
  const pending = new Map();     // "col/id" -> {col, id, obj|null(delete)}
  const inflight = new Set();
  const timers = new Map();
  const unsubs = [];

  const emit = () => { for (const f of listeners) { try { f(); } catch (e) { console.error(e); } } };
  const key = (c, id) => c + "/" + id;

  /* ---- tolerant snapshot adapter ---- */
  function adaptSnapshot(s) {
    if (!shapeLogged) {
      shapeLogged = true;
      let shape;
      try {
        shape = Array.isArray(s) ? "array(" + s.length + ")" : s && typeof s === "object" ? "object keys: " + Object.keys(s).slice(0, 12).join(",") : typeof s;
        const first = Array.isArray(s) ? s[0] : (s && Array.isArray(s.docs)) ? s.docs[0] : null;
        if (first) shape += " | first doc keys: " + Object.keys(first).join(",") + " | data is " + typeof first.data;
      } catch (e) { shape = "unknown"; }
      console.debug("[store] snapshot shape:", shape);
    }
    let arr = [];
    if (Array.isArray(s)) arr = s;
    else if (s && Array.isArray(s.docs)) arr = s.docs;
    else if (s && typeof s.forEach === "function" && !(s instanceof Map)) { s.forEach((d) => arr.push(d)); }
    else if (s instanceof Map) { s.forEach((v, k) => arr.push({ id: k, data: v })); }
    else if (s && typeof s === "object") arr = Object.entries(s).map(([id, v]) => ({ id, data: v }));
    const out = [];
    for (const d of arr) {
      if (!d || typeof d !== "object") continue;
      let data;
      try { data = typeof d.data === "function" ? d.data() : (d.data !== undefined && typeof d.data === "object" ? d.data : d); }
      catch (e) { data = null; }
      if (!data || typeof data !== "object") continue;
      const id = d.id != null ? String(d.id) : (d.ref && d.ref.id) ? String(d.ref.id) : data.id != null ? String(data.id) : null;
      if (!id) continue;
      out.push({ id, data });
    }
    return out;
  }

  function applySnapshot(col, snap) {
    const docs = adaptSnapshot(snap);
    const next = new Map();
    for (const { id, data } of docs) {
      const k = key(col, id);
      if (pending.has(k) || inflight.has(k)) { const cur = cache[col].get(id); if (cur) { next.set(id, cur); continue; } }
      const clean = stripId(data);
      next.set(id, Object.assign({}, clean, { id }));
      lastWritten.set(k, JSON.stringify(clean));
    }
    // keep local docs that are still being written (not echoed yet)
    for (const [id, v] of cache[col]) {
      const k = key(col, id);
      if (!next.has(id) && (pending.has(k) || inflight.has(k)) && pending.get(k)?.obj !== null) next.set(id, v);
    }
    cache[col] = next;
    emit();
  }
  function stripId(o) { const { id, ...rest } = o || {}; return rest; }

  /* ---- implementations ---- */
  function makeDbImpl(db) {
    return {
      name: "db",
      write: (col, id, obj) => Promise.resolve(db.collection(col).doc(id).set(obj)),
      remove: (col, id) => Promise.resolve(db.collection(col).doc(id).delete()),
    };
  }
  const LS_PREFIX = "seoam:v1:";
  function lsAvailable() {
    try { const k = LS_PREFIX + "__t"; window.localStorage.setItem(k, "1"); window.localStorage.removeItem(k); return true; } catch (e) { return false; }
  }
  const localImpl = {
    name: "local",
    load() {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith(LS_PREFIX)) continue;
        const rest = k.slice(LS_PREFIX.length);
        const slash = rest.indexOf("/");
        if (slash < 0) continue;
        const col = rest.slice(0, slash), id = rest.slice(slash + 1);
        if (!cache[col]) continue;
        try { const data = JSON.parse(localStorage.getItem(k)); cache[col].set(id, Object.assign({}, data, { id })); lastWritten.set(key(col, id), JSON.stringify(data)); } catch (e) { /* skip bad entry */ }
      }
    },
    write: async (col, id, obj) => { localStorage.setItem(LS_PREFIX + col + "/" + id, JSON.stringify(obj)); },
    remove: async (col, id) => { localStorage.removeItem(LS_PREFIX + col + "/" + id); },
  };
  const memoryImpl = { name: "memory", write: async () => {}, remove: async () => {} };

  /* ---- write queue: one write at a time per doc, only on change ---- */
  function schedule(col, id, obj, delay) {
    const k = key(col, id);
    pending.set(k, { col, id, obj });
    clearTimeout(timers.get(k));
    if (delay > 0) timers.set(k, setTimeout(() => { timers.delete(k); flush(k); }, delay));
    else { timers.delete(k); flush(k); }
  }
  async function flush(k) {
    if (inflight.has(k) || !impl) return;
    while (pending.has(k) && !timers.has(k)) {
      const { col, id, obj } = pending.get(k);
      pending.delete(k);
      inflight.add(k);
      try {
        if (obj === null) { await impl.remove(col, id); lastWritten.delete(k); }
        else {
          const json = JSON.stringify(obj);
          if (json !== lastWritten.get(k)) { await impl.write(col, id, JSON.parse(json)); lastWritten.set(k, json); }
        }
      } catch (e) {
        console.warn("[store] write failed", k, e);
        toast("Could not save " + col.replace(/s$/, "") + ": " + ((e && e.message) || "unknown error"), "err");
      } finally { inflight.delete(k); }
    }
    emit();
  }
  function flushAll() { for (const [k, t] of timers) { clearTimeout(t); timers.delete(k); flush(k); } }
  window.addEventListener("pagehide", flushAll);

  function put(col, id, obj, delay = 0) {
    const data = stripId(obj);
    cache[col].set(id, Object.assign({}, data, { id }));
    emit();
    schedule(col, id, data, delay);
  }
  function del(col, id) {
    cache[col].delete(id);
    emit();
    schedule(col, id, null, 0);
  }

  /* ---- init: db (10 s timeout) -> localStorage -> memory ---- */
  async function init() {
    const deadline = Date.now() + 10000;
    const timeLeft = () => Math.max(0, deadline - Date.now());
    const timeout = (ms) => new Promise((r) => setTimeout(() => r("__timeout__"), ms));
    let db = null;
    try { db = await Promise.race([use("db"), timeout(timeLeft())]); } catch (e) { db = null; }
    if (db && db !== "__timeout__" && typeof db.collection === "function") {
      try {
        let gotClients;
        const first = new Promise((r) => { gotClients = r; });
        for (const col of COLS) {
          const ref = db.collection(col);
          const handler = (snap) => { if (impl && impl.name !== "db") return; applySnapshot(col, snap); if (col === "clients") gotClients(true); };
          const onErr = (e) => { console.warn("[store] snapshot error", col, e); };
          if (typeof ref.onSnapshot === "function") {
            const u = ref.onSnapshot(handler, onErr);
            if (typeof u === "function") unsubs.push(u);
          } else if (typeof ref.get === "function") {
            Promise.resolve(ref.get()).then(handler, onErr);
          } else throw new Error("collection has neither onSnapshot nor get");
        }
        impl = makeDbImpl(db);
        const r = await Promise.race([first, timeout(timeLeft())]);
        if (r === true) { mode = "db"; ready = true; emit(); return mode; }
        console.warn("[store] shared workspace did not answer within 10 s; falling back");
        impl = null;
        unsubs.forEach((u) => { try { u(); } catch (e) {} });
      } catch (e) { console.warn("[store] db init failed", e); impl = null; }
    }
    if (lsAvailable()) { impl = localImpl; mode = "local"; try { localImpl.load(); } catch (e) { console.warn(e); } }
    else { impl = memoryImpl; mode = "memory"; }
    ready = true;
    emit();
    return mode;
  }

  const byUpdated = (a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  return {
    init,
    get mode() { return mode; },
    get ready() { return ready; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    adaptSnapshot,
    listClients: () => Array.from(cache.clients.values()).sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""))),
    getClient: (id) => cache.clients.get(id) || null,
    saveClient(obj, { debounce: d = 0 } = {}) { const o = Object.assign({}, obj, { updatedAt: nowIso() }); if (!o.createdAt) o.createdAt = o.updatedAt; put("clients", obj.id, o, d); return cache.clients.get(obj.id); },
    deleteClient: (id) => del("clients", id),
    listAssets: (clientId) => Array.from(cache.assets.values()).filter((a) => !clientId || a.clientId === clientId).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))),
    getAsset: (id) => cache.assets.get(id) || null,
    saveAsset(obj, { debounce: d = 0 } = {}) { const o = shrinkAsset(Object.assign({}, obj, { updatedAt: nowIso() })); put("assets", obj.id, o, d); return cache.assets.get(obj.id); },
    deleteAsset: (id) => del("assets", id),
    getSettings: () => cache.settings.get("house") || null,
    saveSettings(obj, { debounce: d = 0 } = {}) { put("settings", "house", Object.assign({}, obj, { updatedAt: nowIso() }), d); },
    /* v2 collections: pages/{clientId--slug}, metrics/{clientId--YYYY-MM-DD--kind}, audits/{clientId} */
    listPages: (clientId) => Array.from(cache.pages.values()).filter((p) => !clientId || p.clientId === clientId).sort((a, b) => String(a.url || "").localeCompare(String(b.url || ""))),
    getPage: (id) => cache.pages.get(id) || null,
    savePage(obj) { put("pages", obj.id, Object.assign({}, obj, { updatedAt: nowIso() }), 0); return cache.pages.get(obj.id); },
    deletePage: (id) => del("pages", id),
    listMetrics: (clientId, kind) => Array.from(cache.metrics.values()).filter((m) => (!clientId || m.clientId === clientId) && (!kind || m.kind === kind)).sort((a, b) => String(a.date || "").localeCompare(String(b.date || ""))),
    getMetric: (id) => cache.metrics.get(id) || null,
    saveMetric(obj) { put("metrics", obj.id, obj, 0); return cache.metrics.get(obj.id); },
    deleteMetric: (id) => del("metrics", id),
    getAudit: (clientId) => cache.audits.get(clientId) || null,
    saveAudit(obj, { debounce: d = 0 } = {}) { put("audits", obj.id, Object.assign({}, obj, { updatedAt: nowIso() }), d); return cache.audits.get(obj.id); },
    isSaving: () => pending.size > 0 || inflight.size > 0,
    flushAll,
    _byUpdated: byUpdated,
  };
})();

/** Keep each asset doc under ~200 KB: trim round history detail if needed. */
function shrinkAsset(a) {
  const size = () => JSON.stringify(a).length;
  if (size() < 190000) return a;
  a = clone(a);
  for (const r of a.history || []) { if (r.issues && r.issues.length > 15) r.issues = r.issues.slice(0, 15); }
  if (size() < 190000) return a;
  for (const r of a.history || []) { (r.issues || []).forEach((i) => { i.quote = String(i.quote || "").slice(0, 160); i.fix = String(i.fix || "").slice(0, 200); }); }
  if (size() < 190000) return a;
  if (a.firstDraft) a.firstDraft = { markdown: String(a.firstDraft.markdown || "").slice(0, 60000), note: "trimmed to fit storage" };
  return a;
}
