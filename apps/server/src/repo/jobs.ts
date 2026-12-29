/**
 * Jobs and the queue's run state, stored in Postgres (the source of truth).
 * BullMQ only carries "run job X now" messages; if Redis loses them, the dispatcher
 * re-sends from here.
 *
 * Run-state rules are the v2 rules (legacy 70-pipeline.js start/stop/removeJob):
 * - Start/Resume: state -> running; paused jobs run before waiting jobs.
 * - A job that fails or is stopped becomes "paused" and pauses the whole queue with a reason.
 * - Removing the last paused job while paused returns the queue to idle.
 * - Removing an unfinished job puts its keyword back from "queued" to "new" (or "done").
 */
import type pg from "pg";
import { withTx } from "../db/client.js";
import { patchKeywords } from "./docs.js";

export type JobStatus = "waiting" | "running" | "paused" | "done";
export interface RunnerState { state: "idle" | "running" | "paused"; pauseReason: string; pauseMessage: string }

const ID_RE = /^job_[A-Za-z0-9_-]{1,80}$/;
const MODES = new Set(["new", "round", "instruct", "improve", "regenerate"]);
const SPEC_FIELDS = ["clientId", "clientName", "keywordId", "keyword", "assetType", "mode", "assetId", "pageId", "instructions", "limitFields", "target", "maxRounds", "inferred", "notOnApprovedList"];

export class JobError extends Error { constructor(public status: number, message: string) { super(message); } }

/** What the browser sees for a job: the v2 object with the heavy parts of ctx left out. */
export function slimJob(job: any): any {
  const ctx = job?.ctx;
  if (!ctx) return job;
  return {
    ...job,
    ctx: {
      steps: ctx.steps ?? [],
      round: ctx.round ?? 0,
      truncated: !!ctx.truncated,
      versions: (ctx.versions ?? []).map((v: any) => ({ kind: v.kind, round: v.round, scored: v.scored ? { overall: v.scored.overall } : null, review: v.review ? {} : null })),
      original: ctx.original && ctx.original.scored ? { kind: "original", scored: { overall: ctx.original.scored.overall }, review: {} } : undefined,
    },
  };
}

export async function getRunnerState(q: pg.Pool | pg.PoolClient): Promise<RunnerState> {
  const r = await q.query("SELECT state, pause_reason, pause_message FROM runner_state WHERE id = 'main'");
  const x = r.rows[0] ?? { state: "idle", pause_reason: "", pause_message: "" };
  return { state: x.state, pauseReason: x.pause_reason, pauseMessage: x.pause_message };
}

export async function setRunnerState(q: pg.Pool | pg.PoolClient, s: RunnerState): Promise<void> {
  await q.query("UPDATE runner_state SET state = $1, pause_reason = $2, pause_message = $3, updated_at = now() WHERE id = 'main'", [s.state, s.pauseReason, s.pauseMessage]);
}

export async function listJobs(pool: pg.Pool): Promise<any[]> {
  const r = await pool.query("SELECT job, status, started_at FROM jobs WHERE status <> 'removed' ORDER BY created_at, id");
  return r.rows.map((x) => slimJob({ ...x.job, status: x.status }));
}

export async function getJob(pool: pg.Pool | pg.PoolClient, id: string): Promise<{ job: any; status: JobStatus; stopRequested: boolean; mock: boolean } | null> {
  const r = await pool.query("SELECT job, status, stop_requested, mock FROM jobs WHERE id = $1", [id]);
  if (!r.rowCount) return null;
  return { job: { ...r.rows[0].job, status: r.rows[0].status }, status: r.rows[0].status, stopRequested: r.rows[0].stop_requested, mock: r.rows[0].mock };
}

export async function createJob(pool: pg.Pool, spec: any, opts: { mock: boolean }): Promise<any> {
  if (!spec || typeof spec !== "object") throw new JobError(400, "job spec required");
  const id = typeof spec.id === "string" ? spec.id : "";
  if (!ID_RE.test(id)) throw new JobError(400, "job id must look like job_xxx");
  const mode = spec.mode ?? "new";
  if (!MODES.has(mode)) throw new JobError(400, "unknown job mode");
  const job: any = { id, status: "waiting", mode, createdAt: typeof spec.createdAt === "string" ? spec.createdAt : new Date().toISOString(), ctx: null, error: "" };
  for (const f of SPEC_FIELDS) if (spec[f] !== undefined) job[f] = spec[f];
  if (opts.mock && spec.mockFlags && typeof spec.mockFlags === "object") job.mockFlags = spec.mockFlags; // per-job test hooks (mock only)
  job.mode = mode;
  if (typeof job.clientId !== "string") throw new JobError(400, "clientId required");
  return withTx(pool, async (c) => {
    const cl = await c.query("SELECT data FROM clients WHERE id = $1 FOR UPDATE", [job.clientId]);
    if (!cl.rowCount) throw new JobError(409, "client does not exist");
    const ins = await c.query(
      "INSERT INTO jobs (id, client_id, status, mode, mock, job) VALUES ($1, $2, 'waiting', $3, $4, $5) ON CONFLICT (id) DO NOTHING RETURNING id",
      [id, job.clientId, mode, opts.mock, job],
    );
    if (!ins.rowCount) throw new JobError(409, "job already exists");
    // v2 doQueue: a keyword that isn't done becomes "queued" (done in the server, because
    // keyword status is server-owned; legacy 80-app.js:696)
    if (job.keywordId && mode === "new") {
      const data = cl.rows[0].data;
      const kws = (Array.isArray(data.keywords) ? data.keywords : []).map((k: any) => (k && k.id === job.keywordId && k.status !== "done" ? { ...k, status: "queued" } : k));
      await c.query("UPDATE clients SET data = jsonb_set(data, '{keywords}', $2::jsonb), version = version + 1, updated_at = now() WHERE id = $1", [job.clientId, JSON.stringify(kws)]);
    }
    return job;
  });
}

export async function removeJob(pool: pg.Pool, id: string): Promise<void> {
  const row = await getJob(pool, id);
  if (!row || row.status === "running") return; // v2: a running job can't be removed
  await withTx(pool, async (c) => {
    await c.query("DELETE FROM jobs WHERE id = $1 AND status <> 'running'", [id]);
    await c.query("INSERT INTO tombstones (collection, doc_id, client_id) VALUES ('jobs', $1, $2)", [id, row.job.clientId]);
    const rs = await getRunnerState(c);
    if (rs.state === "paused") {
      const left = await c.query("SELECT 1 FROM jobs WHERE status = 'paused' LIMIT 1");
      if (!left.rowCount) await setRunnerState(c, { state: "idle", pauseReason: "", pauseMessage: "" });
    }
  });
  if (row.status !== "done" && row.job.keywordId) {
    const r = await pool.query("SELECT data FROM clients WHERE id = $1", [row.job.clientId]);
    const k = r.rows[0]?.data?.keywords?.find?.((x: any) => x && x.id === row.job.keywordId);
    if (k && k.status === "queued") await patchKeywords(pool, row.job.clientId, [{ id: k.id, set: { status: k.assetId ? "done" : "new" } }]);
  }
}

export async function clearFinished(pool: pg.Pool): Promise<number> {
  return withTx(pool, async (c) => {
    const r = await c.query("DELETE FROM jobs WHERE status = 'done' RETURNING id, client_id");
    for (const x of r.rows) await c.query("INSERT INTO tombstones (collection, doc_id, client_id) VALUES ('jobs', $1, $2)", [x.id, x.client_id]);
    return r.rowCount ?? 0;
  });
}

export const MOCK_FLAG_RE = /^__MOCK_[A-Z_]+__$/;
export function cleanMockFlags(f: unknown): Record<string, unknown> {
  if (!f || typeof f !== "object") return {};
  return Object.fromEntries(Object.entries(f as Record<string, unknown>).filter(([k, v]) => MOCK_FLAG_RE.test(k) && (typeof v === "boolean" || typeof v === "string" || typeof v === "number")));
}

/** v2 Start / Resume. mockWindow: in mock mode, the page's current v2 mock flags. */
export async function startRunner(pool: pg.Pool, mockWindow?: Record<string, unknown>): Promise<RunnerState> {
  await withTx(pool, async (c) => {
    await c.query("SELECT 1 FROM runner_state WHERE id = 'main' FOR UPDATE");
    if (mockWindow) await c.query("UPDATE runner_state SET mock_window = $1 WHERE id = 'main'", [cleanMockFlags(mockWindow)]);
    const rs = await getRunnerState(c);
    if (rs.state === "running") return;
    await c.query("UPDATE jobs SET stop_requested = false WHERE status IN ('waiting', 'paused')");
    await setRunnerState(c, { state: "running", pauseReason: "", pauseMessage: "" });
  });
  return getRunnerState(pool);
}

/**
 * v2 Stop: running jobs stop at the next safe point and pause; nothing new starts.
 * As in v2, the queue stays "running" until the job has actually stopped (marked here with
 * pause_reason "stopping"), then becomes "paused" with the v2 "Stopped" message. That way a
 * Resume pressed too early can't be overwritten by the job pausing afterwards.
 */
export async function stopRunner(pool: pg.Pool): Promise<RunnerState> {
  await withTx(pool, async (c) => {
    await c.query("SELECT 1 FROM runner_state WHERE id = 'main' FOR UPDATE");
    const running = await c.query("UPDATE jobs SET stop_requested = true WHERE status = 'running' RETURNING id");
    const rs = await getRunnerState(c);
    if (rs.state !== "running") return;
    if (running.rowCount) { await setRunnerState(c, { state: "running", pauseReason: "stopping", pauseMessage: "" }); return; }
    // Started but no job picked up yet: v2 had already marked the next job running at Start,
    // so Stop paused it. Do the same with the job that would have run next.
    const next = await c.query("SELECT id FROM jobs WHERE status IN ('paused', 'waiting') ORDER BY (status = 'paused') DESC, created_at, id LIMIT 1 FOR UPDATE");
    if (!next.rowCount) { await setRunnerState(c, { state: "idle", pauseReason: "", pauseMessage: "" }); return; }
    await c.query("UPDATE jobs SET status = 'paused', stop_requested = true, updated_at = now() WHERE id = $1", [next.rows[0].id]);
    await setRunnerState(c, { state: "paused", pauseReason: "stopped", pauseMessage: "Stopped. Press Resume to continue this job from where it stopped." });
  });
  return getRunnerState(pool);
}

/** Atomically claim a job for running: only if it is waiting/paused and the queue is running. */
export async function claimJob(c: pg.PoolClient, id: string): Promise<any | null> {
  const r = await c.query(
    `UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, now()), attempts = attempts + 1, updated_at = now(),
            job = jsonb_set(job, '{error}', '""'::jsonb)
      WHERE id = $1 AND status IN ('waiting', 'paused') AND stop_requested = false
        AND (SELECT state = 'running' AND pause_reason <> 'stopping' FROM runner_state WHERE id = 'main')
      RETURNING job, mock`,
    [id],
  );
  return r.rowCount ? { job: r.rows[0].job, mock: r.rows[0].mock } : null;
}

/** Save the job's progress (ctx) while it runs. Only while it is still ours and running. */
export async function checkpointJob(pool: pg.Pool, job: any): Promise<boolean> {
  const { status, ...rest } = job;
  const r = await pool.query("UPDATE jobs SET job = $2, updated_at = now() WHERE id = $1 AND status = 'running' RETURNING stop_requested", [job.id, { ...rest, status: "running" }]);
  return r.rowCount ? !!r.rows[0].stop_requested : true;
}

export interface JobOutcome { status: "done" | "paused"; pauseReason?: string; pauseMessage?: string; error?: string }

export async function finishJob(pool: pg.Pool, job: any, out: JobOutcome): Promise<void> {
  const { status, ...rest } = job;
  await withTx(pool, async (c) => {
    await c.query(
      `UPDATE jobs SET status = $2, job = $3, error = $4, pause_reason = $5, asset_id = $6, stop_requested = false,
              finished_at = CASE WHEN $2 = 'done' THEN now() ELSE finished_at END, updated_at = now()
        WHERE id = $1`,
      [job.id, out.status, { ...rest, status: out.status }, out.error ?? null, out.pauseReason ?? null, job.assetId ?? null],
    );
    if (out.status === "paused") {
      await c.query("SELECT 1 FROM runner_state WHERE id = 'main' FOR UPDATE");
      await setRunnerState(c, { state: "paused", pauseReason: out.pauseReason ?? "error", pauseMessage: out.pauseMessage ?? "" });
    } else {
      // v2: when nothing is left to run, or Stop was pressed and nothing is running, the queue goes idle
      await c.query("SELECT 1 FROM runner_state WHERE id = 'main' FOR UPDATE");
      const rs = await getRunnerState(c);
      if (rs.state === "running") {
        const stopping = rs.pauseReason === "stopping";
        const left = await c.query(`SELECT 1 FROM jobs WHERE status IN (${stopping ? "'running'" : "'waiting', 'paused', 'running'"}) LIMIT 1`);
        if (!left.rowCount) await setRunnerState(c, { state: "idle", pauseReason: "", pauseMessage: "" });
      }
    }
  });
}

/** After a crash or reboot: jobs left "running" with no live worker go back to the queue and resume from their saved ctx. */
export async function recoverOrphans(pool: pg.Pool, liveIds: Set<string>): Promise<string[]> {
  const r = await pool.query("SELECT id FROM jobs WHERE status = 'running'");
  const orphans = r.rows.map((x) => x.id).filter((id) => !liveIds.has(id));
  if (orphans.length) await pool.query("UPDATE jobs SET status = 'waiting', updated_at = now() WHERE id = ANY($1) AND status = 'running'", [orphans]);
  return orphans;
}

/** Jobs the dispatcher may start now: paused first (v2 order), then oldest waiting; one per client. */
export async function runnableJobs(pool: pg.Pool, limit: number): Promise<string[]> {
  const r = await pool.query(
    `SELECT id, client_id FROM jobs j
      WHERE status IN ('paused', 'waiting') AND stop_requested = false
        AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.status = 'running' AND r.client_id = j.client_id)
      ORDER BY (status = 'paused') DESC, created_at, id`,
  );
  const seen = new Set<string>(); const out: string[] = [];
  for (const x of r.rows) { if (seen.has(x.client_id)) continue; seen.add(x.client_id); out.push(x.id); if (out.length >= limit) break; }
  return out;
}

export async function addJobCost(pool: pg.Pool, jobId: string, usd: number): Promise<void> {
  if (usd > 0) await pool.query("UPDATE jobs SET cost_usd = cost_usd + $2 WHERE id = $1", [jobId, usd]);
}

export async function getMockWindow(pool: pg.Pool): Promise<Record<string, unknown>> {
  const r = await pool.query("SELECT mock_window FROM runner_state WHERE id = 'main'");
  return r.rows[0]?.mock_window ?? {};
}
/** Write back flags the v2 mock changed (it turns a one-shot flag off after it fires). */
export async function updateMockWindow(pool: pg.Pool, before: Record<string, unknown>, after: Record<string, unknown>): Promise<void> {
  const changed: Record<string, unknown> = {};
  for (const k of Object.keys(before)) if (after[k] !== before[k]) changed[k] = after[k];
  if (Object.keys(changed).length) await pool.query("UPDATE runner_state SET mock_window = mock_window || $1::jsonb WHERE id = 'main'", [JSON.stringify(changed)]);
}
