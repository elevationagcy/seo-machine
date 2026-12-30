/* ===== server connection: provides the three capabilities the v2 page asked its host for =====
 * The v2 page called window.claude.use("db" | "sample" | "downloads"). On the server those are:
 *   db        -> this API (documents in Postgres), polled for changes every few seconds
 *   sample    -> POST /api/ai/sample (only the profile-fill and keyword-suggestion prompts;
 *                pipeline jobs run in the background worker, not in the browser)
 *   downloads -> an ordinary browser download
 * The v2 store (20-store.js) and app (80-app.js) run unchanged on top of this.
 */
(function () {
  "use strict";
  const COLS = ["clients", "assets", "settings", "pages", "metrics", "audits"];
  const mirror = {}; COLS.forEach((c) => { mirror[c] = new Map(); });
  const handlers = {}; COLS.forEach((c) => { handlers[c] = new Set(); });
  const stateListeners = new Set();
  let since = null, polling = false, timer = 0, meta = null, lastState = null, failures = 0;

  async function api(method, path, body) {
    const r = await fetch(path, { method, headers: body !== undefined ? { "Content-Type": "application/json" } : {}, body: body !== undefined ? JSON.stringify(body) : undefined, credentials: "same-origin", cache: "no-store" });
    let j = null; try { j = await r.json(); } catch (e) { /* empty body */ }
    if (r.status === 401) signedOut();
    if (!r.ok) { const err = (j && j.error) || {}; throw { code: err.code || "http_" + r.status, message: err.message || "HTTP " + r.status, status: r.status, overridable: err.overridable === true }; }
    return j;
  }

  /** Session ended (signed out elsewhere, expired): go to the sign-in page and come back here after. */
  let leaving = false;
  function signedOut() {
    if (leaving) return; leaving = true;
    location.href = "/login?next=" + encodeURIComponent(location.pathname + location.search + location.hash);
  }

  /** Account link and sign-out in the footer, next to the "saved" status. */
  function addAccountLinks() {
    const f = document.querySelector(".footer-inner");
    if (!f || document.getElementById("acctLinks")) return;
    const span = document.createElement("span");
    span.id = "acctLinks";
    span.innerHTML = '<a href="/inbox">Inbox</a> · <a href="/strategy">Strategy</a> · <a href="/data">Data</a> · <a href="/publishing">Publishing</a> · <a href="/account">Account</a> · <form method="post" action="/logout" style="display:inline"><button type="submit" style="background:none;border:0;padding:0;color:var(--accent);cursor:pointer;font:inherit;text-decoration:underline">Sign out</button></form>';
    f.appendChild(span);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addAccountLinks); else addAccountLinks();

  function snapshot(col) { return Array.from(mirror[col].entries()).map(([id, data]) => ({ id, data })); }
  function emitCol(col) { const s = snapshot(col); handlers[col].forEach((h) => { try { h(s); } catch (e) { console.error(e); } }); }

  let again = false;
  // Local writes per document: a poll answer that started before a write (or while it is in flight)
  // carries the document as it was before it, so it must not overwrite the newer local copy.
  const writes = new Map(); // "col/id" -> { at, inFlight }
  const stale = (col, id, startedAt) => { const w = writes.get(col + "/" + id); return !!w && (w.inFlight || w.at >= startedAt); };
  async function poll() {
    if (polling) { again = true; return; } // a poll asked for during another runs right after it
    polling = true;
    clearTimeout(timer);
    const startedAt = Date.now();
    try {
      const st = await api("GET", "/api/state" + (since ? "?since=" + encodeURIComponent(since) : ""));
      st.__startedAt = startedAt;
      failures = 0;
      const changed = new Set();
      if (st.full) COLS.forEach((c) => {
        const keep = new Map([...mirror[c]].filter(([id]) => stale(c, id, startedAt))); // newer local copies survive a full reload
        mirror[c] = keep; changed.add(c);
      });
      for (const c of COLS) for (const d of (st.docs && st.docs[c]) || []) { if (stale(c, d.id, startedAt)) continue; mirror[c].set(d.id, d.data); changed.add(c); }
      for (const d of st.deleted || []) if (mirror[d.collection] && !stale(d.collection, d.id, startedAt) && mirror[d.collection].delete(d.id)) changed.add(d.collection);
      since = st.serverTime;
      changed.forEach(emitCol);
      lastState = st;
      stateListeners.forEach((f) => { try { f(st); } catch (e) { console.error(e); } });
    } catch (e) {
      failures++;
      console.warn("[server] poll failed", e);
    } finally {
      polling = false;
      const running = lastState && lastState.runner && lastState.runner.state === "running";
      if (again) { again = false; timer = setTimeout(poll, 0); }
      else timer = setTimeout(poll, failures ? Math.min(30000, 2000 * failures) : running ? 1000 : 4000);
    }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });

  async function write(col, id, send, apply) {
    const key = col + "/" + id;
    writes.set(key, { at: Date.now(), inFlight: true });
    try { await send(); apply(); }
    catch (e) { since = null; throw e; } // a failed write: the next poll reloads everything from the server
    finally { writes.set(key, { at: Date.now(), inFlight: false }); setTimeout(poll, 300); }
  }

  const db = {
    collection(col) {
      return {
        onSnapshot(handler, onErr) {
          handlers[col].add(handler);
          if (lastState) handler(snapshot(col)); else poll().catch(onErr);
          return () => handlers[col].delete(handler);
        },
        doc(id) {
          const path = "/api/docs/" + encodeURIComponent(col) + "/" + encodeURIComponent(id);
          return {
            set: (obj) => write(col, id, () => api("PUT", path, obj), () => mirror[col].set(id, obj)),
            delete: () => write(col, id, () => api("DELETE", path), () => mirror[col].delete(id)),
          };
        },
      };
    },
  };

  /** The v2 "sample" contract, served by the API. Streaming is not forwarded: onText gets the whole reply once. */
  function makeSample() {
    const call = async (input, opts, json) => {
      opts = opts || {};
      const ctl = new AbortController();
      if (opts.signal) { if (opts.signal.aborted) throw { code: "aborted", message: "Stopped" }; opts.signal.addEventListener("abort", () => ctl.abort(), { once: true }); }
      try {
        const r = await fetch("/api/ai/sample", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input, json: !!json }), signal: ctl.signal, credentials: "same-origin" });
        let j = null; try { j = await r.json(); } catch (e) { /* none */ }
        if (r.status === 401) signedOut();
        if (!r.ok) { const err = (j && j.error) || {}; throw { code: err.code === "cancelled" ? "aborted" : err.code || "error", message: err.message || "HTTP " + r.status }; }
        if (!json && typeof opts.onText === "function") { try { opts.onText({ text: j.text, delta: j.text }); } catch (e) { /* display only */ } }
        return json ? j.value : { text: j.text, truncated: !!j.truncated };
      } catch (e) {
        if (e && e.name === "AbortError") throw { code: "aborted", message: "Stopped" };
        throw e;
      }
    };
    const s = (input, opts) => call(input, opts, false);
    s.json = (input, opts) => call(input, opts, true);
    return s;
  }

  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data], { type: /\.json$/i.test(filename) ? "application/json" : /\.csv$/i.test(filename) ? "text/csv" : /\.html?$/i.test(filename) ? "text/html" : "text/plain" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = filename || "download.txt";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    },
  };

  // A window.claude that is already defined (only ever a test double: the legacy suites inject
  // fakes before the page loads) is left in place, so those suites test the unchanged v2 code.
  if (!window.claude) window.claude = {
    async use(name) {
      if (name === "db") return db;
      if (name === "downloads") return downloads;
      if (name === "sample") {
        try { meta = meta || await api("GET", "/api/meta"); } catch (e) { return null; }
        return meta && meta.llm && meta.llm.available && meta.llm.mode !== "mock" ? makeSample() : null;
      }
      return null;
    },
  };
  window.__seoServer = {
    api, poll,
    onState(fn) { stateListeners.add(fn); if (lastState) fn(lastState); return () => stateListeners.delete(fn); },
    get state() { return lastState; },
  };
})();
