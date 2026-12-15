/**
 * The background worker: a dispatcher that turns runnable Postgres jobs into BullMQ messages,
 * and a BullMQ worker that runs them.
 *
 * BullMQ behaviour relied on (docs checked 2026-12-15):
 * - Adding a job whose jobId already exists is ignored until the earlier one is removed
 *   (removeOnComplete / removeOnFail), and custom ids may not contain ":" or be digits only:
 *   https://docs.bullmq.io/guide/jobs/job-ids   (message ids are "job_...__<time>", unique per send)
 * - An ioredis connection passed to a Worker must have maxRetriesPerRequest: null:
 *   https://docs.bullmq.io/guide/connections
 *
 * Safety against double runs, in order: the atomic claim in Postgres (only a waiting or
 * paused job in a running queue can be claimed), and a per-client advisory lock held for
 * the whole run (at most one job per client at a time).
 */
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import type pg from "pg";
import type { Config } from "../config.js";
import { liveSample } from "../llm/factory.js";
import { claimJob, cleanMockFlags, finishJob, getMockWindow, getRunnerState, recoverOrphans, runnableJobs, updateMockWindow } from "../repo/jobs.js";
import { runJob, type StreamSink } from "./run-job.js";

export const QUEUE_NAME = "seo-pipeline";
/** The API publishes here after Start or a new job, so the worker dispatches at once instead of at its next tick. */
export const NUDGE_CHANNEL = "seo:dispatch";

export function redisStream(redis: Redis): StreamSink {
  return {
    publish: async (jobId, s) => { await redis.set(`stream:${jobId}`, JSON.stringify(s), "EX", 3600); },
    clear: async (jobId) => { await redis.del(`stream:${jobId}`); },
  };
}

export interface WorkerHandle { close(): Promise<void>; dispatchNow(): Promise<void>; active: Set<string> }

export async function startWorker(cfg: Config, pool: pg.Pool, opts: { dispatchMs?: number; log?: (m: string) => void } = {}): Promise<WorkerHandle> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const connection = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  const kv = new Redis(cfg.redisUrl, { maxRetriesPerRequest: 3 });
  connection.on("error", (e) => log(`[worker] redis: ${e.message}`));
  kv.on("error", (e) => log(`[worker] redis: ${e.message}`));
  const queue = new Queue(QUEUE_NAME, { connection });
  const stream = redisStream(kv);
  const active = new Set<string>();

  // Anything left "running" by a previous process is resumed from its last checkpoint.
  const recovered = await recoverOrphans(pool, active);
  if (recovered.length) log(`[worker] resuming ${recovered.length} interrupted job(s): ${recovered.join(", ")}`);

  const worker = new Worker(QUEUE_NAME, async (bj) => {
    const id = String(bj.data?.jobId ?? "");
    const row = await pool.query("SELECT client_id FROM jobs WHERE id = $1", [id]);
    if (!row.rowCount) return;
    const clientId: string = row.rows[0].client_id;
    const c = await pool.connect();
    let locked = false;
    try {
      locked = (await c.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", ["client:" + clientId])).rows[0].ok;
      if (!locked) return; // another job for this client is running; the dispatcher retries later
      const claimed = await claimJob(c, id);
      sent.delete(id);
      if (!claimed) return; // already running elsewhere, finished, stopped, or the queue isn't running
      active.add(id);
      const job = claimed.job;
      const mock = claimed.mock || cfg.llm.mode === "mock";
      const sample = mock ? null : liveSample(cfg, pool, kv, { clientId, jobId: id });
      if (!mock && !sample) {
        await finishJob(pool, job, { status: "paused", pauseReason: "error", pauseMessage: "The job stopped with an error: no OpenRouter API key is set on the server (OPENROUTER_API_KEY in /opt/seo/secrets.env). Press Resume after adding it.", error: "OpenRouter API key missing" });
        return;
      }
      // v2 mock test flags: the shared "window" from the page's last Start, then the job's own
      const shared = mock ? cleanMockFlags(await getMockWindow(pool)) : {};
      const windowFlags = mock ? { ...shared, ...cleanMockFlags(job.mockFlags) } : undefined;
      const onMockWindow = mock ? (after: Record<string, unknown>) => updateMockWindow(pool, shared, after) : undefined;
      log(`[worker] job ${id} started (${mock ? "mock" : "live"})`);
      const mockDelayMs = !mock ? 0 : Number(job.mockFlags?.__SERVER_MOCK_DELAY_MS__) || Number(process.env.SERVER_MOCK_DELAY_MS) || 0;
      const out = await runJob({ pool, job, sample, windowFlags, onMockWindow, mockDelayMs, stream, log });
      log(`[worker] job ${id} ${out.status}${out.pauseReason ? " (" + out.pauseReason + ")" : ""}`);
    } finally {
      active.delete(id);
      if (locked) await c.query("SELECT pg_advisory_unlock(hashtext($1))", ["client:" + clientId]).catch(() => {});
      c.release();
      setTimeout(() => { void dispatch(); }, 50);
    }
  }, { connection, concurrency: cfg.worker.concurrency, removeOnComplete: { count: 0 }, removeOnFail: { count: 0 } });
  worker.on("failed", (j, e) => log(`[worker] message ${j?.id} failed: ${e.message}`));
  worker.on("error", (e) => log(`[worker] error: ${e.message}`));

  let dispatching = false;
  const sent = new Map<string, number>();
  async function dispatch() {
    if (dispatching) return;
    dispatching = true;
    try {
      const rs = await getRunnerState(pool);
      if (rs.state !== "running" || rs.pauseReason === "stopping") return;
      const free = cfg.worker.concurrency - active.size;
      if (free <= 0) return;
      const now = Date.now();
      for (const id of await runnableJobs(pool, free)) {
        // A message that was sent but not yet claimed is given 30 s before another is sent.
        // Message ids are unique per send: a dead worker's message stays "active" in Redis
        // until BullMQ's stall check, and must not block the job from being sent again.
        if (now - (sent.get(id) ?? 0) < 30_000) continue;
        sent.set(id, now);
        await queue.add("run", { jobId: id }, { jobId: `${id}__${now.toString(36)}`, removeOnComplete: true, removeOnFail: true, attempts: 1 });
      }
      for (const [id, t] of sent) if (now - t > 300_000) sent.delete(id);
    } catch (e: any) {
      log(`[worker] dispatch failed: ${e.message}`);
    } finally { dispatching = false; }
  }
  const timer = setInterval(() => { void dispatch(); }, opts.dispatchMs ?? 1500);
  const sub = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
  sub.on("error", (e) => log(`[worker] redis: ${e.message}`));
  await sub.subscribe(NUDGE_CHANNEL).catch((e) => log(`[worker] could not subscribe: ${e.message}`));
  sub.on("message", () => { void dispatch(); });
  void dispatch();

  return {
    active,
    dispatchNow: dispatch,
    async close() {
      clearInterval(timer);
      sub.disconnect();
      await worker.close(true);
      await queue.close();
      connection.disconnect(); kv.disconnect();
    },
  };
}
