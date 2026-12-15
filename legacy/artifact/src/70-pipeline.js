/* ===== pipeline: queue, one job at a time, draft -> review -> revise loop ===== */
const Runner = (() => {
  const R = {
    jobs: [], state: "idle", pauseReason: "", pauseMessage: "", current: null, controller: null, stopRequested: false,
    settings: { target: 9.0, maxRounds: 3 },
    stream: { label: "", text: "" }, streamOpen: false,
  };
  try { const s = JSON.parse(localStorage.getItem("seoam:runSettings") || "null"); if (s) { if (s.target >= 8 && s.target <= 10) R.settings.target = s.target; if (s.maxRounds >= 1 && s.maxRounds <= 5) R.settings.maxRounds = s.maxRounds; } } catch (e) {}
  R.saveSettings = () => { try { localStorage.setItem("seoam:runSettings", JSON.stringify(R.settings)); } catch (e) {} };

  const changed = () => { if (typeof App !== "undefined") App.requestRender(); };
  let streamRaf = 0;
  function setStream(label, text) {
    R.stream = { label, text };
    if (streamRaf) return;
    streamRaf = requestAnimationFrame(() => {
      streamRaf = 0;
      const el = document.getElementById("streamText"); if (el) { el.textContent = R.stream.text; }
      const lb = document.getElementById("streamLabel"); if (lb) lb.textContent = R.stream.label;
    });
  }

  function checkStop() { if (R.stopRequested) throw { code: "aborted", message: "Stopped" }; }

  function enqueue(spec) {
    const job = Object.assign({ id: uid("job_"), status: "waiting", mode: "new", createdAt: nowIso(), ctx: null, error: "" }, spec);
    R.jobs.push(job);
    changed();
    return job;
  }
  function removeJob(id) {
    const j = R.jobs.find((x) => x.id === id);
    if (!j || j.status === "running") return;
    R.jobs = R.jobs.filter((x) => x.id !== id);
    if (j.status !== "done" && j.keywordId) setKeywordStatus(j.clientId, j.keywordId, (k) => { if (k.status === "queued") k.status = k.assetId ? "done" : "new"; });
    if (R.current === j) R.current = null;
    if (R.state === "paused" && !R.jobs.some((x) => x.status === "paused")) { R.state = "idle"; R.pauseReason = ""; }
    changed();
  }
  function clearFinished() { R.jobs = R.jobs.filter((j) => j.status !== "done" && j.status !== "failed"); if (R.current && R.current.status === "done") R.current = null; changed(); }

  function setKeywordStatus(clientId, keywordId, fn) {
    const c = store.getClient(clientId); if (!c) return;
    const kws = clone(asArray(c.keywords));
    const k = kws.find((x) => x.id === keywordId); if (!k) return;
    fn(k);
    store.saveClient(Object.assign({}, c, { keywords: kws }));
  }

  async function start() {
    if (R.state === "running") return;
    if (!AI.available) { toast(aiDisabledReason(), "err"); return; }
    R.state = "running"; R.pauseReason = ""; R.pauseMessage = ""; R.stopRequested = false;
    changed();
    while (!R.stopRequested) {
      const job = R.jobs.find((j) => j.status === "paused") || R.jobs.find((j) => j.status === "waiting");
      if (!job) break;
      R.current = job; job.status = "running"; job.error = ""; changed();
      try {
        await runJob(job);
        job.status = "done";
      } catch (e) {
        const err = e && e.code ? e : { code: "error", message: (e && e.message) || String(e) };
        console.warn("[runner] job halted:", err.code, err.message);
        job.status = "paused";
        R.state = "paused";
        if (err.code === "aborted") { R.pauseReason = "stopped"; R.pauseMessage = "Stopped. Press Resume to continue this job from where it stopped."; }
        else if (err.code === "rate_limited") { R.pauseReason = "rate_limited"; R.pauseMessage = "Rate limited. Wait a minute or two, then press Resume."; }
        else if (err.code === "not_granted") { R.pauseReason = "not_granted"; R.pauseMessage = "Claude access was not granted for this page, so the machine cannot run."; caps.aiState = "denied"; caps.aiReason = "Claude access was not granted for this page"; App.updateAiStatus(); }
        else { R.pauseReason = "error"; R.pauseMessage = "The job stopped with an error: " + err.message + ". Press Resume to retry this step once, or remove the job."; job.error = err.message; }
        markStep(job, null, "error");
        break;
      } finally { R.controller = null; changed(); }
    }
    if (R.state === "running") R.state = "idle";
    R.stopRequested = false;
    changed();
  }
  function stop() {
    R.stopRequested = true;
    if (R.controller) { try { R.controller.abort(); } catch (e) {} }
    changed();
  }

  /* ---- steps ---- */
  function planSteps(job, maxRounds, needInitialReview) {
    const s = [{ id: "brief", label: "Brief" }];
    if (job.mode === "round") {
      if (needInitialReview) s.push({ id: "review0", label: "Review current" });
      s.push({ id: "revise1", label: "Revise" }, { id: "review1", label: "Review" });
    } else if (job.mode === "instruct") {
      s.push({ id: "revise1", label: "Revise with instructions" }, { id: "review1", label: "Review" });
    } else {
      if (job.mode === "improve") s.push({ id: "review0", label: "Review existing page" });
      s.push({ id: "draft", label: job.mode === "improve" ? "Rewrite" : "Draft" }, { id: "review1", label: "Review 1" });
      for (let k = 1; k <= maxRounds; k++) s.push({ id: "revise" + k, label: "Revise " + k }, { id: "review" + (k + 1), label: "Review " + (k + 1) });
    }
    s.push({ id: "final", label: "Final" });
    return s.map((x) => Object.assign(x, { status: "waiting" }));
  }
  function markStep(job, id, status) {
    if (!job.ctx || !job.ctx.steps) return;
    if (id == null) { const r = job.ctx.steps.find((s) => s.status === "running"); if (r) r.status = status; changed(); return; }
    const s = job.ctx.steps.find((x) => x.id === id); if (s) s.status = status;
    changed();
  }

  /* ---- calls ---- */
  function cutAtSentence(t) {
    let best = -1;
    const re = /[.!?]["')\]]?(?=\s)|\n/g; let m;
    while ((m = re.exec(t))) best = m.index + m[0].length;
    return best > 0 ? t.slice(0, best) : t;
  }
  function joinCont(a, b) {
    const c = String(b || "").replace(/^\s+/, "");
    if (!c) return a;
    if (/\n$/.test(a) || /^(#|===|-\s|\d+\.\s|\|)/.test(c)) return a.replace(/\s*$/, "") + "\n" + c;
    return a.replace(/\s*$/, "") + " " + c;
  }
  async function writeCall(prompt, label, extra = {}) {
    checkStop();
    R.controller = new AbortController();
    setStream(label, "");
    const r = await AI.text(prompt, Object.assign({ modelTier: "complex", signal: R.controller.signal, onText: (u) => setStream(label, u && u.text != null ? u.text : "") }, extra));
    let text = r.text, truncated = r.truncated;
    if (truncated) {
      checkStop();
      const cut = cutAtSentence(text);
      R.controller = new AbortController();
      const r2 = await AI.text([{ role: "user", content: prompt }, { role: "assistant", content: cut }, { role: "user", content: Prompts.continuation() }],
        { modelTier: "complex", signal: R.controller.signal, onText: (u) => setStream(label + " (continued)", cut + (u && u.text ? u.text : "")) });
      text = joinCont(cut, r2.text);
      truncated = r2.truncated;
    }
    setStream(label, text);
    let parsed = Prompts.parse(text);
    if (!parsed.fieldsFound.length && /^\s*#\s/.test(text)) parsed = { asset: Object.assign(Prompts.parse("").asset, { markdown: text.trim() }), complete: false, fieldsFound: ["markdown"] };
    if (!parsed.asset.markdown) throw { code: "format", message: "the model's answer did not contain the asset body in the expected format" };
    const changes = parsed.asset.changes || null;
    return { asset: JSON.parse(JSON.stringify(parsed.asset)), truncated, changes };
  }
  const CRIT = ["grammar", "accuracy", "human", "seo", "aeo"];
  function validateReview(criteria) {
    return (v) => {
      if (!v || typeof v !== "object" || Array.isArray(v)) return "not an object";
      if (!v.scores || typeof v.scores !== "object") return "missing scores";
      for (const c of criteria) if (!isFinite(parseFloat(v.scores[c]))) return "missing score " + c;
      return "";
    };
  }
  function normReview(v, criteria) {
    const scores = {};
    for (const c of criteria) scores[c] = Math.max(0, Math.min(10, round1(parseFloat(v.scores[c]))));
    const strs = (a) => asArray(a).map((x) => typeof x === "string" ? x : (x && (x.claim || x.text || x.fact)) || JSON.stringify(x)).filter(Boolean);
    return {
      scores, modelOverall: isFinite(parseFloat(v.overall)) ? round1(parseFloat(v.overall)) : null,
      issues: asArray(v.issues).filter((i) => i && typeof i === "object").map((i) => ({
        criterion: criteria.includes(String(i.criterion).toLowerCase()) ? String(i.criterion).toLowerCase() : "seo",
        severity: ["high", "medium", "low"].includes(String(i.severity).toLowerCase()) ? String(i.severity).toLowerCase() : "medium",
        quote: String(i.quote || "").slice(0, 400), fix: String(i.fix || "").slice(0, 600),
      })),
      inventedClaims: strs(v.inventedClaims), missingFacts: strs(v.missingFacts), clientFactsUsed: strs(v.clientFactsUsed),
      inferredKeyword: typeof v.inferredKeyword === "string" ? v.inferredKeyword.trim().slice(0, 120) : "",
      verdict: String(v.verdict || "").slice(0, 400),
    };
  }
  async function reviewCall(prompt, label, criteria) {
    checkStop();
    R.controller = new AbortController();
    setStream(label, "Waiting for the reviewer's JSON...");
    const v = await AI.json(prompt, { modelTier: "complex", signal: R.controller.signal }, validateReview(criteria));
    const n = normReview(v, criteria);
    setStream(label, JSON.stringify(v, null, 2));
    return n;
  }

  /* ---- scoring: the page's computed overall is the score of record ---- */
  function scoreVersion(v, env) {
    const criteria = env.criteria || CRIT;
    const lint = Lint.run(v.asset, { keyword: env.keyword, type: env.type, typeRec: env.typeRec, banned: env.banned, brand: env.brand, keepSlug: env.keepSlug });
    const issues = lint.issues.slice();
    const sim = Lint.distinctness(v.asset.markdown, env.keyword, env.sameType, env.brand);
    if (sim.score >= 0.35) issues.push({ rule: "distinct", severity: "high", criterion: "seo", message: "Reads like a variant of \"" + sim.keyword + "\" (5-word shingle similarity " + sim.score.toFixed(2) + "). Rewrite shared passages around what is specific to this keyword.", quote: "" });
    const rv = v.review;
    const s = Object.assign({}, rv.scores);
    const capsApplied = [];
    const highHuman = issues.some((i) => i.severity === "high" && i.criterion === "human");
    const highSeo = issues.some((i) => i.severity === "high" && i.criterion === "seo");
    if (highHuman && s.human > 8) { s.human = 8; capsApplied.push("human capped at 8 (automatic check found a high-severity AI tell)"); }
    if (highSeo && s.seo > 8) { s.seo = 8; capsApplied.push("seo capped at 8 (automatic check found a high-severity SEO problem)"); }
    const used = criteria.filter((c) => typeof s[c] === "number" && isFinite(s[c]));
    let overall = used.reduce((t, c) => t + s[c], 0) / Math.max(1, used.length);
    if (s.accuracy < 8 && overall > s.accuracy + 1) { overall = s.accuracy + 1; capsApplied.push("overall capped at accuracy + 1 (accuracy below 8)"); }
    const factsCount = rv.clientFactsUsed.length;
    if (factsCount < 3) {
      issues.push({ rule: "client-facts", severity: "high", criterion: "accuracy", message: "Only " + factsCount + " specific client fact" + (factsCount === 1 ? "" : "s") + " used (at least 3 required)", quote: "" });
      if (overall > 8) { overall = 8; capsApplied.push("overall capped at 8 (fewer than 3 client facts)"); }
    }
    return { scores: s, rawScores: rv.scores, overall: round1(overall), caps: capsApplied, lint: issues, placeholders: lint.placeholders, words: lint.words, similarity: sim };
  }
  function issuesText(v) {
    const rv = v.review, sc = v.scored;
    const out = [];
    if (rv.verdict) out.push("Editor's verdict: " + rv.verdict);
    out.push("Scores out of 10 (after automatic caps): " + Object.keys(sc.scores).map((c) => c + " " + sc.scores[c]).join(", ") + "; overall " + sc.overall + ".");
    out.push("Issues found by the editor:");
    if (!rv.issues.length) out.push("(none listed)");
    rv.issues.forEach((i, n) => out.push((n + 1) + ". [" + i.severity + "][" + i.criterion + "] " + (i.quote ? "Text: \"" + i.quote + "\" " : "") + "Fix: " + i.fix));
    if (rv.inventedClaims.length) { out.push("", "Invented claims (not in the client profile). Replace each with an [ADD: ...] placeholder or cut it:"); rv.inventedClaims.forEach((c) => out.push("- " + c)); }
    if (rv.missingFacts.length) { out.push("", "Facts the editor says are missing. Do not invent them; use [ADD: ...] placeholders where they belong:"); rv.missingFacts.forEach((c) => out.push("- " + c)); }
    const lint = sc.lint.filter((i) => i.severity !== "info");
    out.push("", "Findings from the automatic checks (fix every high and medium one):");
    if (!lint.length) out.push("(none)");
    lint.forEach((i, n) => out.push((n + 1) + ". [" + i.severity + "][" + i.criterion + "] " + i.message + (i.quote ? " Text: \"" + i.quote + "\"" : "")));
    return out.join("\n");
  }

  function statusFor(best, env, truncated) {
    if (best.scored.similarity.score >= 0.5) return "too similar";
    if (truncated) return "truncated";
    if (best.scored.overall >= env.target) return "passed";
    const highs = [...best.review.issues.filter((i) => i.severity === "high").map((i) => i.quote + " " + i.fix), ...best.scored.lint.filter((i) => i.severity === "high").map((i) => i.message)];
    const factRe = /\[ADD|missing (fact|detail|number|proof|information)|not in (the )?(client )?profile|placeholder|needs? (a |more )?(real|specific|verifiable|client)|client facts?|add (a |the )?(real|specific|verified)|unverified|source for/i;
    const fact = highs.filter((t) => factRe.test(t)).length;
    if ((fact > 0 && fact * 2 >= highs.length) || (!highs.length && (best.scored.placeholders.length || best.review.missingFacts.length))) return "needs facts";
    return "below target";
  }

  /** The source page an asset improves, in snapshot shape (stored on improve assets as `original`). */
  function originalOf(pg) {
    return { url: pg.url || "", title: pg.title || "", metaDescription: pg.metaDescription || "", h1: pg.h1 || "", headings: (pg.headings || []).slice(0, 80), text: String(pg.text || "").slice(0, 20000),
      wordCount: pg.wordCount || 0, schemaTypes: pg.schemaTypes || [], internalLinks: (pg.internalLinks || []).slice(0, 40), capturedAt: pg.capturedAt || "", source: pg.source || "" };
  }
  function keepSlug(ctx, asset) {
    if (!ctx.keepSlugPath) return asset;
    const want = ctx.keepSlugPath, got = String(asset.slug || "").trim();
    if (got && Url.path(got) !== want && got !== want) ctx.slugRec = { from: want, to: got, note: "needs a 301 redirect" };
    asset.slug = want;
    return asset;
  }
  function auditText(findings) { return findings.length ? findings.map((f) => "- [" + f.severity + "] " + f.message + (f.quote ? " Text: \"" + String(f.quote).slice(0, 160) + "\"" : "") + " Fix: " + f.fix).join("\n") : "(no findings)"; }

  /* ---- the job ---- */
  async function runJob(job) {
    const client = store.getClient(job.clientId);
    if (!client) throw { code: "error", message: "client not found (was it deleted?)" };
    const settings = store.getSettings();
    const H = House.get(settings);
    const existing = job.assetId ? store.getAsset(job.assetId) : null;
    if ((job.mode === "round" || job.mode === "instruct") && !existing) throw { code: "error", message: "asset not found" };
    const typeRec = Types.get(job.assetType, settings);
    const kwMeta = asArray(client.keywords).find((k) => k.id === job.keywordId) || null;
    const target = job.target || House.target(client, R.settings.target);
    const single = job.mode === "round" || job.mode === "instruct";
    const maxRounds = single ? 1 : (job.maxRounds || House.maxRounds(client, R.settings.maxRounds));
    let sourcePage = null;
    if (job.mode === "improve") { sourcePage = store.getPage(job.pageId); if (!sourcePage) throw { code: "error", message: "the page snapshot was removed; capture the page again" }; sourcePage = originalOf(sourcePage); }
    else if (existing && existing.kind === "improve" && existing.original) sourcePage = existing.original;
    const instructions = job.mode === "instruct" ? (existing && existing.instructions) || "" : (job.instructions != null ? job.instructions : (existing && existing.instructions) || "");
    const others = store.listAssets(client.id).filter((a) => a.id !== job.assetId && a.final);
    const criteria = CRIT.concat(H.extraCriteria.map((x) => x.key));
    const env = {
      keyword: job.keyword, type: job.assetType, typeRec, target, banned: Prompts.banList(client, settings), brand: client.name || "", criteria, keepSlug: !!sourcePage,
      sameType: others.filter((a) => a.assetType === job.assetType).map((a) => ({ id: a.id, keyword: a.keyword, markdown: a.final.markdown || "" })),
      criteriaNames: H.extraCriteria.map((x) => ({ key: x.key, name: x.name })),
    };
    const mkCtx = () => ({ client, keyword: job.keyword, type: job.assetType, typeRec, kwMeta, others, instructions, sourcePage });

    let ctx = job.ctx;
    if (!ctx) {
      ctx = job.ctx = { versions: [], round: 0, firstDraft: null, truncated: false, startedAt: nowIso(), keepSlugPath: sourcePage ? Url.path(sourcePage.url) : "" };
      if (job.mode === "round") {
        const hist = existing.history || [];
        const bestH = hist[existing.bestRound != null ? existing.bestRound : hist.length - 1];
        const reuse = !existing.edited && bestH && bestH.rawScores && criteria.every((c) => typeof bestH.rawScores[c] === "number");
        const v = { asset: clone(existing.final), kind: "current", round: existing.rounds || 0, review: null, seeded: true };
        if (reuse) {
          v.review = { scores: bestH.rawScores, modelOverall: bestH.modelOverall, issues: bestH.issues || [], inventedClaims: bestH.inventedClaims || [], missingFacts: bestH.missingFacts || [], clientFactsUsed: bestH.clientFactsUsed || [], verdict: bestH.verdict || "" };
          v.scored = scoreVersion(v, env);
          v.reused = true;
        }
        ctx.versions.push(v);
        ctx.round = existing.rounds || 0;
        ctx.steps = planSteps(job, maxRounds, !reuse);
      } else if (job.mode === "instruct") {
        ctx.versions.push({ asset: clone(existing.final), kind: "current", round: existing.rounds || 0, review: null, seeded: true, skipReview: true });
        ctx.round = existing.rounds || 0;
        ctx.steps = planSteps(job, 1, false);
      } else ctx.steps = planSteps(job, maxRounds, false);
    }
    ctx.source = sourcePage;
    markStep(job, "brief", "done");

    /* improve, step 1: review the existing page as it is ("Before") */
    if (job.mode === "improve" && !ctx.original) {
      markStep(job, "review0", "running");
      const snapDoc = store.getPage(job.pageId);
      const findings = PageAudit.run(snapDoc, { client, banned: env.banned, snapshots: store.listPages(client.id) });
      const pageAsset = Extract.asAsset(sourcePage);
      const bctx0 = Object.assign(mkCtx(), { keyword: job.keyword || "(not chosen: infer it from the page)" });
      const rv = await reviewCall(Prompts.reviewer(bctx0, Prompts.serialize(pageAsset), settings, { existingPage: true, inferKeyword: !job.keyword, auditFindings: auditText(findings) }), "Review existing page", criteria);
      if (!job.keyword) { job.keyword = rv.inferredKeyword || sourcePage.h1 || sourcePage.title || Url.path(sourcePage.url); job.inferred = true; }
      env.keyword = job.keyword;
      const v = { asset: pageAsset, kind: "original", round: 0, review: rv, at: nowIso() };
      v.scored = scoreVersion(v, env);
      ctx.original = v; ctx.audit = findings;
      markStep(job, "review0", "done");
    }
    if (job.mode === "improve") env.keyword = job.keyword;
    const bctx = mkCtx();

    if ((job.mode === "new" || job.mode === "regenerate" || job.mode === "improve") && !ctx.versions.length) {
      markStep(job, "draft", "running");
      let r;
      if (job.mode === "improve") r = await writeCall(Prompts.improver(bctx, Prompts.serialize(ctx.original.asset), issuesText(ctx.original) + "\n\nAutomatic audit of the live page:\n" + auditText(ctx.audit || []), settings), "Rewrite");
      else r = await writeCall(Prompts.writer(bctx, settings), "Draft", job.mode === "regenerate" ? { cache: false } : {});
      keepSlug(ctx, r.asset);
      ctx.versions.push({ asset: r.asset, kind: "draft", round: 0, review: null, truncated: r.truncated, changes: r.changes });
      ctx.firstDraft = clone(r.asset);
      markStep(job, "draft", "done");
    }

    if (job.mode === "instruct") {
      if (ctx.versions.length === 1) {
        markStep(job, "revise1", "running");
        const cur = ctx.versions[0];
        const r = await writeCall(Prompts.reviser(bctx, Prompts.serialize(cur.asset), job.instructions || "", settings, { instructed: true, limitFields: job.limitFields }), "Revise with instructions");
        let next = r.asset;
        if (job.limitFields && job.limitFields.length) { next = clone(cur.asset); for (const f of job.limitFields) next[f] = r.asset[f]; }
        keepSlug(ctx, next);
        ctx.round++;
        ctx.versions.push({ asset: next, kind: "revise", round: ctx.round, review: null, truncated: r.truncated, changes: r.changes });
        markStep(job, "revise1", "done");
      }
      const v = ctx.versions[1];
      if (!v.review) {
        markStep(job, "review1", "running");
        v.review = await reviewCall(Prompts.reviewer(bctx, Prompts.serialize(v.asset), settings), "Review", criteria);
        v.scored = scoreVersion(v, env); v.at = nowIso();
      }
      markStep(job, "review1", "done");
      finalize(job, client, existing, env, settings);
      return;
    }

    const startRound = job.mode === "round" ? (existing.rounds || 0) : 0;
    while (true) {
      const v = ctx.versions[ctx.versions.length - 1];
      const k = ctx.round - startRound;
      const reviewId = job.mode === "round" ? (v.seeded ? "review0" : "review1") : "review" + (k + 1);
      if (!v.review) {
        markStep(job, reviewId, "running");
        v.review = await reviewCall(Prompts.reviewer(bctx, Prompts.serialize(v.asset), settings), job.mode === "round" ? "Review" : "Review " + (k + 1), criteria);
        v.scored = scoreVersion(v, env);
        v.at = nowIso();
      }
      markStep(job, reviewId, "done");
      changed();
      const mustRevise = job.mode === "round" && k === 0;
      if (!mustRevise && v.scored.overall >= target) break;
      if (k >= maxRounds) break;
      const reviseId = job.mode === "round" ? "revise1" : "revise" + (k + 1);
      markStep(job, reviseId, "running");
      const r = await writeCall(Prompts.reviser(bctx, Prompts.serialize(v.asset), issuesText(v), settings, { withChanges: !!sourcePage }), job.mode === "round" ? "Revise" : "Revise " + (k + 1));
      keepSlug(ctx, r.asset);
      ctx.round++;
      ctx.versions.push({ asset: r.asset, kind: "revise", round: ctx.round, review: null, truncated: r.truncated, changes: r.changes });
      markStep(job, reviseId, "done");
    }
    finalize(job, client, existing, env, settings);
  }

  function finalize(job, client, existing, env, settings) {
    const ctx = job.ctx;
    const reviewed = ctx.versions.filter((v) => v.scored);
    let best = reviewed[0];
    if (job.mode === "instruct") best = reviewed[reviewed.length - 1];
    else for (const v of reviewed) if (v.scored.overall >= best.scored.overall) best = v;
    const truncated = !!best.truncated;
    const status = statusFor(best, env, truncated);
    const histEntry = (v) => {
      const e = {
        round: v.round, kind: v.kind, at: v.at || nowIso(), scores: v.scored.scores, rawScores: v.review.scores, overall: v.scored.overall, modelOverall: v.review.modelOverall,
        caps: v.scored.caps, issues: v.review.issues, lintIssues: v.scored.lint.filter((i) => i.severity !== "info"), inventedClaims: v.review.inventedClaims,
        missingFacts: v.review.missingFacts, clientFactsUsed: v.review.clientFactsUsed, verdict: v.review.verdict, similarity: v.scored.similarity, words: v.scored.words,
      };
      if (env.criteriaNames.length) e.criteria = env.criteriaNames;
      return e;
    };
    let history, bestRound;
    const base = existing && job.mode !== "new" ? existing : null;
    const appendMode = job.mode === "round" || job.mode === "instruct";
    if (appendMode) {
      history = (existing.history || []).slice();
      bestRound = existing.bestRound != null ? existing.bestRound : history.length - 1;
      for (const v of reviewed) if (!v.reused) { history.push(histEntry(v)); if (v === best) bestRound = history.length - 1; }
    } else {
      history = (ctx.original ? [histEntry(ctx.original)] : []).concat(reviewed.map(histEntry));
      bestRound = history.length - reviewed.length + reviewed.indexOf(best);
    }
    const lintFinal = best.scored.lint;
    const keepTicks = appendMode && best.reused;
    const isImprove = job.mode === "improve" || (base && base.kind === "improve");
    const asset = {
      id: job.assetId || (client.id + "-" + slugify(job.keyword, 6) + "-" + job.assetType + "-" + Date.now().toString(36)),
      clientId: client.id, keyword: job.keyword, keywordId: job.keywordId || (base && base.keywordId) || "", assetType: job.assetType,
      createdAt: base && appendMode ? base.createdAt : nowIso(),
      status, target: env.target,
      before: appendMode ? base.before : history[0].overall,
      after: best.scored.overall,
      rounds: ctx.round,
      possiblyTruncated: truncated,
      final: best.asset,
      firstDraft: appendMode ? base.firstDraft : ctx.firstDraft,
      history, bestRound,
      lint: lintFinal, placeholders: best.scored.placeholders, similarity: best.scored.similarity,
      factChecked: keepTicks ? !!base.factChecked : false,
      published: keepTicks ? !!base.published : false,
      notes: base ? base.notes || "" : "",
      edited: keepTicks ? !!base.edited : false,
    };
    // v2 fields (optional; absent on v1 docs)
    if (base) for (const k of ["assignee", "dueDate", "publishedUrl", "overlapReason"]) if (base[k]) asset[k] = base[k];
    if (keepTicks && base.approved) asset.approved = true;
    if (keepTicks && base.publishedAt) asset.publishedAt = base.publishedAt;
    const instr = job.mode === "instruct" ? (base && base.instructions) || "" : (job.instructions != null ? job.instructions : (base && base.instructions) || "");
    if (instr) asset.instructions = instr;
    if (job.mode === "instruct") asset.revisions = (base.revisions || []).concat([{ at: nowIso(), instructions: String(job.instructions || "").slice(0, 2000), limitFields: job.limitFields || [], score: best.scored.overall }]).slice(-20);
    else if (base && base.revisions && appendMode) asset.revisions = base.revisions;
    const kwMeta = asArray(client.keywords).find((k) => k.id === asset.keywordId);
    if (kwMeta && kwMeta.decision === "new" && kwMeta.decisionReason) asset.overlapReason = kwMeta.decisionReason;
    if (isImprove) {
      asset.kind = "improve";
      if (job.mode === "improve") {
        const snap = store.getPage(job.pageId) || {};
        asset.sourcePageId = job.pageId; asset.sourceSnapshotAt = snap.capturedAt || ""; asset.original = ctx.source || originalOf(snap);
        if (job.inferred) asset.keywordInferred = true;
      } else { asset.sourcePageId = base.sourcePageId; asset.sourceSnapshotAt = base.sourceSnapshotAt; asset.original = base.original; if (base.keywordInferred) asset.keywordInferred = true; }
      const modelChanges = best.changes || (appendMode ? null : (ctx.versions.slice().reverse().find((v) => v.changes) || {}).changes);
      asset.changes = Changes.merge(modelChanges || (appendMode && base.changes ? base.changes.filter((c) => !c.computed) : []), Extract.asAsset(asset.original), best.asset);
      const rec = ctx.slugRec || (appendMode ? base.slugRecommendation : null);
      if (rec) asset.slugRecommendation = rec;
    }
    store.saveAsset(asset);
    job.assetId = asset.id;
    job.result = { before: asset.before, after: asset.after, status };
    if (job.keywordId) setKeywordStatus(client.id, job.keywordId, (k) => { k.status = "done"; k.assetId = asset.id; k.bestScore = Math.max(k.bestScore || 0, asset.after); k.assetType = k.assetType || job.assetType; });
    ctx.versions = ctx.versions.map((v) => ({ kind: v.kind, round: v.round, scored: v.scored ? { overall: v.scored.overall } : null, review: v.review ? {} : null }));
    ctx.source = null;
    if (ctx.original) ctx.original = { kind: "original", scored: { overall: ctx.original.scored.overall }, review: {} };
    markStep(job, "final", "done");
    for (const s of ctx.steps) if (s.status === "waiting") s.status = "skipped";
    toast("Finished: " + job.keyword + " (" + status + ", " + fmtScore(asset.after) + ")");
  }

  /** Score track for display: [overall...] (improve jobs start with the existing page's score) */
  function scoreTrack(job) {
    if (!job || !job.ctx) return [];
    const t = job.ctx.versions.filter((v) => v.scored).map((v) => v.scored.overall);
    return job.ctx.original && job.ctx.original.scored ? [job.ctx.original.scored.overall].concat(t) : t;
  }

  return Object.assign(R, { enqueue, removeJob, clearFinished, start, stop, scoreTrack, setKeywordStatus, _scoreVersion: scoreVersion, _statusFor: statusFor, _cutAtSentence: cutAtSentence, _joinCont: joinCont, CRIT });
})();
