/* ===== pipeline queue, run by the server =====
 * Same interface the v2 screens use (jobs, state, pauseReason, pauseMessage, current, settings,
 * stream, streamOpen, enqueue, removeJob, clearFinished, start, stop, scoreTrack,
 * setKeywordStatus, saveSettings). The jobs themselves run in the background worker with the
 * unchanged v2 pipeline, so they keep running when this page is closed.
 */
const Runner = (() => {
  const S = window.__seoServer;
  const R = {
    jobs: [], state: "idle", pauseReason: "", pauseMessage: "", current: null, controller: null, stopRequested: false,
    settings: { target: 9.0, maxRounds: 3 },
    stream: { label: "", text: "" }, streamOpen: false,
  };
  const changed = () => { if (typeof App !== "undefined") App.requestRender(); };
  const pendingIds = new Set(); // queued here, not yet confirmed by the server
  const removedIds = new Set();
  let settingsDirty = false;

  function apiError(what, e) { console.warn("[runner]", what, e); toast(what + ": " + ((e && e.message) || "server error"), "err"); }

  // An answer to a poll that started before the last Start/Stop/queue action describes the
  // queue as it was before that action; applying it would undo what the page just showed.
  let lastAction = 0;
  const acted = () => { lastAction = Date.now(); };

  S.onState((st) => {
    if (st.__startedAt && st.__startedAt < lastAction) return;
    const fromServer = (st.jobs || []).filter((j) => !removedIds.has(j.id));
    const ids = new Set(fromServer.map((j) => j.id));
    for (const id of Array.from(pendingIds)) if (ids.has(id)) pendingIds.delete(id);
    const local = R.jobs.filter((j) => pendingIds.has(j.id) && !ids.has(j.id));
    R.jobs = fromServer.concat(local);
    const rn = st.runner || {};
    R.state = rn.state || "idle"; R.pauseReason = rn.pauseReason || ""; R.pauseMessage = rn.pauseMessage || "";
    if (rn.settings && !settingsDirty) R.settings = { target: rn.settings.target, maxRounds: rn.settings.maxRounds };
    R.current = R.jobs.find((j) => j.id === rn.current) || R.jobs.slice().reverse().find((j) => j.status === "paused" || j.status === "done") || null;
    const s = rn.stream || {};
    if (s.jobId) {
      R.stream = { label: s.label || "", text: s.text || "" };
      const el = document.getElementById("streamText"); if (el) el.textContent = R.stream.text;
      const lb = document.getElementById("streamLabel"); if (lb) lb.textContent = R.stream.label || "waiting";
    }
    changed();
  });

  R.saveSettings = () => {
    settingsDirty = true;
    S.api("PUT", "/api/runner/settings", R.settings).then((x) => { R.settings = x; }, (e) => apiError("Could not save run settings", e)).finally(() => { settingsDirty = false; changed(); });
  };

  function enqueue(spec) {
    const job = Object.assign({ id: uid("job_"), status: "waiting", mode: "new", createdAt: nowIso(), ctx: null, error: "" }, spec);
    acted(); R.jobs.push(job); pendingIds.add(job.id);
    changed();
    const drop = () => { pendingIds.delete(job.id); R.jobs = R.jobs.filter((x) => x.id !== job.id); changed(); };
    const send = (extra) => S.api("POST", "/api/jobs", Object.assign({}, job, { mock: !!caps.mock }, extra || {}));
    send().then(() => S.poll(), (e) => {
      // The server found a page of this site already showing for the keyword. A new page is still
      // allowed when the person gives a reason; the reason is recorded in the audit log.
      if (e && e.code === "overlap" && e.overridable) {
        return askOverlapReason(job.keyword, e.message).then((reason) => {
          if (!reason) return drop();
          return send({ overlapDecision: "new", overlapReason: reason }).then(() => S.poll(), (e2) => { drop(); apiError("Could not queue \"" + (job.keyword || "job") + "\"", e2); });
        });
      }
      drop(); apiError("Could not queue \"" + (job.keyword || "job") + "\"", e);
    });
    return job;
  }

  /** Ask why a new page is wanted although the site already shows for this search. Resolves to the reason, or "" when cancelled. */
  function askOverlapReason(keyword, message) {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.id = "overlapDialog";
      dlg.style.cssText = "max-width:min(560px,92vw);border:1px solid #ccc;border-radius:10px;padding:18px;font:inherit";
      const h = document.createElement("h3"); h.textContent = "This site already shows for \"" + (keyword || "this search") + "\""; h.style.margin = "0 0 8px";
      const p = document.createElement("p"); p.textContent = message; p.style.cssText = "margin:0 0 12px;overflow-wrap:anywhere";
      const lab = document.createElement("label"); lab.textContent = "To write a new page anyway, say why (kept in the audit log):"; lab.style.display = "block";
      const ta = document.createElement("textarea"); ta.id = "overlapReason"; ta.rows = 3; ta.maxLength = 500; ta.style.cssText = "width:100%;box-sizing:border-box;margin:6px 0 12px;font:inherit";
      lab.appendChild(ta);
      const row = document.createElement("div"); row.style.cssText = "display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap";
      const cancel = document.createElement("button"); cancel.type = "button"; cancel.id = "overlapCancel"; cancel.textContent = "Cancel"; cancel.style.minHeight = "40px";
      const ok = document.createElement("button"); ok.type = "button"; ok.id = "overlapConfirm"; ok.textContent = "Write a new page"; ok.style.minHeight = "40px"; ok.disabled = true;
      ta.addEventListener("input", () => { ok.disabled = !ta.value.trim(); });
      const done = (v) => { try { dlg.close(); } catch (e) { /* already closed */ } dlg.remove(); resolve(v); };
      cancel.addEventListener("click", () => done(""));
      ok.addEventListener("click", () => done(ta.value.trim()));
      dlg.addEventListener("cancel", (ev) => { ev.preventDefault(); done(""); });
      row.appendChild(cancel); row.appendChild(ok);
      dlg.appendChild(h); dlg.appendChild(p); dlg.appendChild(lab); dlg.appendChild(row);
      document.body.appendChild(dlg);
      if (dlg.showModal) dlg.showModal(); else dlg.setAttribute("open", "");
      ta.focus();
    });
  }
  function removeJob(id) {
    const j = R.jobs.find((x) => x.id === id);
    if (!j || j.status === "running") return;
    acted(); R.jobs = R.jobs.filter((x) => x.id !== id); removedIds.add(id);
    if (R.current === j) R.current = null;
    changed();
    S.api("DELETE", "/api/jobs/" + encodeURIComponent(id)).then(() => S.poll(), (e) => apiError("Could not remove the job", e)).finally(() => setTimeout(() => removedIds.delete(id), 10000));
  }
  function clearFinished() {
    R.jobs = R.jobs.filter((j) => j.status !== "done" && j.status !== "failed");
    if (R.current && R.current.status === "done") R.current = null;
    changed();
    S.api("POST", "/api/jobs/clear-finished").then(() => S.poll(), (e) => apiError("Could not clear finished jobs", e));
  }

  /** Same signature as v2: fn changes a copy of the keyword; the changed fields are sent to the server. */
  function setKeywordStatus(clientId, keywordId, fn) {
    const c = store.getClient(clientId); if (!c) return;
    const k0 = asArray(c.keywords).find((x) => x.id === keywordId); if (!k0) return;
    const k = clone(k0); fn(k);
    const set = {};
    for (const f of ["status", "assetId", "bestScore", "assetType"]) if (JSON.stringify(k[f]) !== JSON.stringify(k0[f])) set[f] = k[f] === undefined ? null : k[f];
    if (!Object.keys(set).length) return;
    S.api("POST", "/api/clients/" + encodeURIComponent(clientId) + "/keywords/" + encodeURIComponent(keywordId), { set }).then(() => S.poll(), (e) => apiError("Could not update the keyword", e));
  }

  async function start() {
    if (R.state === "running") return;
    if (!AI.available) { toast(aiDisabledReason(), "err"); return; }
    acted(); R.state = "running"; R.pauseReason = ""; R.pauseMessage = ""; changed();
    const body = {};
    if (caps.mock) {
      // v2 mock test flags (window.__MOCK_*__) go to the worker's mock, which runs the jobs now.
      // The rate-limit flag is one-shot: v2's mock turned it off when it fired; the server's will.
      const f = {};
      for (const k of Object.keys(window)) if (/^__MOCK_[A-Z_]+__$/.test(k)) f[k] = window[k];
      body.mockWindow = f;
      if (window.__MOCK_RATE_LIMIT_ONCE__) window.__MOCK_RATE_LIMIT_ONCE__ = false;
    }
    try { await S.api("POST", "/api/runner/start", body); } catch (e) { apiError("Could not start the queue", e); }
    acted(); // the start is now on the server: only answers from polls begun after this count
    S.poll(); setTimeout(S.poll, 350); setTimeout(S.poll, 700);
  }
  function stop() {
    acted();
    S.api("POST", "/api/runner/stop").then(() => { acted(); S.poll(); setTimeout(S.poll, 400); }, (e) => apiError("Could not stop the queue", e));
    changed();
  }

  /** Score track for display: [overall...] (improve jobs start with the existing page's score) */
  function scoreTrack(job) {
    if (!job || !job.ctx) return [];
    const t = (job.ctx.versions || []).filter((v) => v.scored).map((v) => v.scored.overall);
    return job.ctx.original && job.ctx.original.scored ? [job.ctx.original.scored.overall].concat(t) : t;
  }

  return Object.assign(R, { enqueue, removeJob, clearFinished, start, stop, scoreTrack, setKeywordStatus });
})();
