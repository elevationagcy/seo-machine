/**
 * Run one pipeline job on the server with the unchanged v2 pipeline (packages/kernel).
 *
 * The v2 Runner is given a queue of exactly one job and started. Everything it reads comes
 * from a snapshot of that client's documents taken when the job starts; everything it writes
 * goes to Postgres:
 *   store.saveAsset   -> the finished asset (repo putDoc)
 *   store.saveClient  -> only the keyword fields the pipeline changed (repo patchKeywords),
 *                        so a profile edit made in the browser meanwhile is kept
 *   App.requestRender -> a debounced checkpoint of job.ctx, which is what lets the job
 *                        resume mid-way after a crash or reboot
 * Stop requests are read from the database every second and passed to Runner.stop().
 *
 * Scoring method (docs/SCORING-V3.md section 8): chosen once per job, when the job first starts,
 * from settings.runner.scoring, and stored on the job itself (`job.scoring`, in the job row's
 * `job` document, which every checkpoint and the final save carry along). A job resumed after a
 * stop, a budget pause, a crash or a reboot reads it from there, so it keeps the method it
 * started with even if the owner switched meanwhile. Mock jobs always use v2.
 */
import type pg from "pg";
import { createKernel, type KernelStore, type SampleFn } from "@seo/kernel";
import { getRunnerSettings, isScoringMethod, loadClientWorld, patchKeywords, putDoc, type ScoringMethod } from "../repo/docs.js";
import { checkpointJob, finishJob, type JobOutcome } from "../repo/jobs.js";
import { forceV2ForYmyl } from "../serp/ymyl.js";

export interface StreamSink { publish(jobId: string, s: { label: string; text: string }): void | Promise<void>; clear(jobId: string): void | Promise<void> }

export interface RunJobOptions {
  /** scoped to this job's client: every read and write of client data goes through it */
  pool: pg.Pool;
  /** system scope, only for the global queue state when the job ends (defaults to pool) */
  sysPool?: pg.Pool;
  job: any;
  /** Phase 3: live-SERP summary, competitor texts and YMYL mode for this job (live jobs only; see serp/brief.ts). */
  jobContext?: import("@seo/kernel").JobContext;
  /** null = use the kernel's MockLLM (the v2 mock) */
  sample: SampleFn | null;
  windowFlags?: Record<string, unknown>;
  /** Set by the budget guard when a budget stopped the job (budgets.ts withBudget). */
  budgetState?: { hit: string | null };
  /** Mock only: called after the run with the mock's window flags as they ended up. */
  onMockWindow?: (flags: Record<string, unknown>) => Promise<void>;
  /** Mock only: extra wait per call, so tests can stop or kill a job part-way. */
  mockDelayMs?: number;
  stream?: StreamSink;
  checkpointMs?: number;
  stopPollMs?: number;
  log?: (msg: string) => void;
}

/** What runJob returns: the outcome, plus the scoring method the job ran with (for its audit entry). */
export interface RunJobResult extends JobOutcome { scoring: ScoringMethod }

/**
 * The scoring method a job runs with.
 * - Mock jobs: always "v2". The v2 MockLLM is v2's scripted reviewer: it returns v2-shaped
 *   reviews, which v3 scoring can't read.
 * - A job that already has one (it started before): that one, for the life of the job.
 * - A job with saved progress but no method recorded started before the setting existed, so it
 *   started under v2 and stays on v2.
 * - Otherwise (a job starting now): the machine's current setting.
 */
export function resolveJobScoring(job: any, opts: { mock: boolean; setting: ScoringMethod }): ScoringMethod {
  if (opts.mock) return "v2";
  if (isScoringMethod(job?.scoring)) return job.scoring;
  if (job?.ctx) return "v2";
  return opts.setting;
}

/** Record the method on the job row at once, so even a crash before the first checkpoint can't change it. */
async function pinJobScoring(pool: pg.Pool, jobId: string, scoring: ScoringMethod): Promise<void> {
  await pool.query("UPDATE jobs SET job = jsonb_set(job, '{scoring}', to_jsonb($2::text)), updated_at = now() WHERE id = $1 AND status = 'running'", [jobId, scoring]);
}

const outcomeOnly = ({ scoring: _s, ...out }: RunJobResult): JobOutcome => out;

function clone<T>(x: T): T { return x == null ? x : JSON.parse(JSON.stringify(x)); }

/** Store with the v2 20-store.js read interface over a one-client snapshot. */
export function snapshotStore(world: { client: any; settings: any; assets: any[]; pages: any[] }, writes: {
  saveAsset(a: any): void; saveClient(c: any, before: any): void;
}): KernelStore {
  const client = world.client ? clone(world.client) : null;
  let clientDoc = client;
  const assets = new Map(world.assets.map((a) => [a.id, clone(a)]));
  const pages = new Map(world.pages.map((p) => [p.id, clone(p)]));
  const byCreatedDesc = (a: any, b: any) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
  const s: any = {
    mode: "db", ready: true,
    init: async () => {}, subscribe: () => () => {}, isSaving: () => false, flushAll: async () => {},
    listClients: () => (clientDoc ? [clone(clientDoc)] : []),
    getClient: (id: string) => (clientDoc && clientDoc.id === id ? clone(clientDoc) : null),
    saveClient: (c: any) => {
      const before = clientDoc;
      const now = new Date().toISOString();
      clientDoc = Object.assign({}, clone(c), { updatedAt: now, createdAt: c.createdAt || now });
      writes.saveClient(clientDoc, before);
      return clone(clientDoc);
    },
    deleteClient: () => { throw new Error("the pipeline does not delete clients"); },
    listAssets: (clientId?: string) => Array.from(assets.values()).filter((a) => !clientId || a.clientId === clientId).sort(byCreatedDesc).map(clone),
    getAsset: (id: string) => clone(assets.get(id) ?? null),
    saveAsset: (a: any) => {
      const now = new Date().toISOString();
      const doc = Object.assign({}, clone(a), { updatedAt: now, createdAt: a.createdAt || now });
      assets.set(doc.id, doc);
      writes.saveAsset(doc);
      return clone(doc);
    },
    deleteAsset: () => { throw new Error("the pipeline does not delete assets"); },
    getSettings: () => clone(world.settings ?? null),
    saveSettings: () => { throw new Error("the pipeline does not change settings"); },
    listPages: (clientId?: string) => Array.from(pages.values()).filter((p) => !clientId || p.clientId === clientId).sort((a, b) => String(a.url || "").localeCompare(String(b.url || ""))).map(clone),
    getPage: (id: string) => clone(pages.get(id) ?? null),
    savePage: () => { throw new Error("the pipeline does not save pages"); },
    deletePage: () => { throw new Error("the pipeline does not delete pages"); },
    listMetrics: () => [], getMetric: () => null, saveMetric: () => {}, deleteMetric: () => {},
    getAudit: () => null, saveAudit: () => {},
  };
  return s as KernelStore;
}

/** Keyword fields that differ between two versions of a client document. */
export function keywordPatches(before: any, after: any): Array<{ id: string; set: Record<string, unknown> }> {
  const old = new Map((Array.isArray(before?.keywords) ? before.keywords : []).filter((k: any) => k && k.id).map((k: any) => [k.id, k]));
  const out: Array<{ id: string; set: Record<string, unknown> }> = [];
  for (const k of Array.isArray(after?.keywords) ? after.keywords : []) {
    if (!k || !k.id) continue;
    const o: any = old.get(k.id) ?? {};
    const set: Record<string, unknown> = {};
    for (const f of new Set([...Object.keys(o), ...Object.keys(k)])) {
      if (JSON.stringify(o[f]) !== JSON.stringify(k[f])) set[f] = k[f];
    }
    if (Object.keys(set).length) out.push({ id: k.id, set });
  }
  return out;
}

export async function runJob(o: RunJobOptions): Promise<RunJobResult> {
  const { pool } = o;
  const sysPool = o.sysPool ?? pool;
  const log = o.log ?? (() => {});
  const runSettings = await getRunnerSettings(pool);
  // sample null = the v2 MockLLM (see RunJobOptions.sample): mock jobs always score with v2.
  // A YMYL job always scores with v2, whatever the setting or an earlier start recorded (build prompt 8.1; the kernel refuses YMYL with v3).
  const scoring = forceV2ForYmyl(resolveJobScoring(o.job, { mock: !o.sample, setting: runSettings.scoring }), o.jobContext);
  const job = Object.assign({}, o.job, { scoring });
  const pending: Promise<unknown>[] = [];
  const writeErrors: string[] = [];
  const track = (p: Promise<unknown>) => { const q = p.catch((e) => { writeErrors.push(String(e?.message ?? e)); }); pending.push(q); return q; };

  const world = await loadClientWorld(pool, job.clientId);
  if (!world.client) {
    const out: RunJobResult = { scoring, status: "paused", pauseReason: "error", pauseMessage: "The job stopped with an error: client not found (was it deleted?). Press Resume to retry this step once, or remove the job.", error: "client not found (was it deleted?)" };
    await finishJob(sysPool, job, outcomeOnly(out));
    return out;
  }
  const store = snapshotStore(world, {
    saveAsset: (a) => { track(putDoc(pool, "assets", a.id, a)); },
    saveClient: (c, before) => { track(patchKeywords(pool, job.clientId, keywordPatches(before, c))); },
  });

  if (o.job?.scoring !== scoring) await pinJobScoring(pool, job.id, scoring);
  log(`[job ${job.id}] scoring ${scoring}`);

  let dirty = false; let saving: Promise<unknown> | null = null; let stopSeen = false;
  const K = createKernel({
    store, sample: o.sample, runSettings: { target: runSettings.target, maxRounds: runSettings.maxRounds }, windowFlags: o.windowFlags, scoring,
    ...(o.sample && o.jobContext ? { jobContext: o.jobContext } : {}),
    onChange: () => { dirty = true; },
    toast: (m) => log(`[job ${job.id}] ${m}`),
  });
  if (!o.sample) {
    const mock: any = K.makeMockSample();
    const d = Math.max(0, Math.min(10_000, Number(o.mockDelayMs) || 0));
    if (!d) K.AI.setSample(mock);
    else {
      const wait = () => new Promise((r) => setTimeout(r, d));
      const slow: any = async (i: any, op: any) => { await wait(); return mock(i, op); };
      slow.json = async (i: any, op: any) => { await wait(); return mock.json(i, op); };
      K.AI.setSample(slow);
    }
  }
  const R = K.Runner;
  const live = Object.assign({}, job, { status: "waiting" });
  R.jobs = [live];

  const flush = async () => {
    if (saving) await saving;
    if (!dirty) return;
    dirty = false;
    saving = checkpointJob(pool, Object.assign({}, live, { status: "running" })).then((stop) => { if (stop && !stopSeen) { stopSeen = true; R.stop(); } }).catch((e) => log(`[job ${job.id}] checkpoint failed: ${e.message}`)).finally(() => { saving = null; });
    await saving;
  };
  let lastStream = "";
  const tick = setInterval(() => { void flush(); }, o.checkpointMs ?? 300);
  const streamTick = setInterval(() => {
    if (o.stream) {
      const s = R.stream || { label: "", text: "" };
      const key = s.label + "\u0000" + s.text.length;
      if (key !== lastStream) { lastStream = key; void o.stream.publish(job.id, { label: s.label, text: s.text }); }
    }
  }, 250);
  const stopPoll = setInterval(async () => {
    try {
      const r = await pool.query("SELECT stop_requested FROM jobs WHERE id = $1", [job.id]);
      if ((!r.rowCount || r.rows[0].stop_requested) && !stopSeen) { stopSeen = true; R.stop(); }
    } catch { /* next poll */ }
  }, o.stopPollMs ?? 1000);

  try {
    await R.start();
  } finally {
    clearInterval(tick); clearInterval(streamTick); clearInterval(stopPoll);
  }
  await Promise.all(pending);
  if (saving) await saving;

  let out: RunJobResult;
  if (writeErrors.length) {
    out = { scoring, status: "paused", pauseReason: "error", pauseMessage: "The job stopped with an error: could not save its result (" + writeErrors[0] + "). Press Resume to retry this step once, or remove the job.", error: writeErrors[0] };
    live.status = "paused";
  } else if (o.budgetState?.hit && live.status !== "done") {
    out = { scoring, status: "paused", pauseReason: "budget", pauseMessage: o.budgetState.hit, error: o.budgetState.hit };
    live.status = "paused"; live.error = o.budgetState.hit;
  } else if (live.status === "done") out = { scoring, status: "done" };
  else out = { scoring, status: "paused", pauseReason: R.pauseReason || "error", pauseMessage: R.pauseMessage || "The job stopped.", error: live.error || undefined };
  if (!o.sample && o.onMockWindow) await o.onMockWindow(Object.assign({}, K.window)).catch(() => {});
  await finishJob(sysPool, live, outcomeOnly(out));
  if (o.stream) await o.stream.clear(job.id);
  return out;
}
