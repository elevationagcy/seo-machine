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
    S.api("POST", "/api/jobs", Object.assign({}, job, { mock: !!caps.mock }))
      .then(() => S.poll(), (e) => { pendingIds.delete(job.id); R.jobs = R.jobs.filter((x) => x.id !== job.id); apiError("Could not queue \"" + (job.keyword || "job") + "\"", e); changed(); });
    return job;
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
