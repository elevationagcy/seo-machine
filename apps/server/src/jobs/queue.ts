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
import { scoped } from "../db/client.js";
import type { Config } from "../config.js";
import { liveSample } from "../llm/factory.js";
import { claimJob, cleanMockFlags, finishJob, getMockWindow, getRunnerState, recoverOrphans, runnableJobs, updateMockWindow } from "../repo/jobs.js";
import { prepareJobContext } from "../serp/brief.js";
import { syncInbox } from "../inbox/sync.js";
import { runJob, type StreamSink } from "./run-job.js";
import type { Alerter } from "../alerts.js";
import { checkBudget, withBudget } from "../budgets.js";
import { clientStatus } from "../clients.js";
import { audit } from "../repo/audit.js";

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

/**
 * raw: a pool connected as the app role (seo_app). The dispatcher and queue state use a
 * system scope (all clients); each job runs with a scope of its own client only, so
 * Postgres refuses anything the pipeline might try against another client's rows.
 */
export async function startWorker(cfg: Config, raw: pg.Pool, opts: { dispatchMs?: number; log?: (m: string) => void; alerter?: Alerter | null } = {}): Promise<WorkerHandle> {
  const alerter = opts.alerter ?? null;
  const log = opts.log ?? ((m: string) => console.log(m));
  const pool = scoped(raw, "all");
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
      const jobPool = scoped(raw, [clientId]);
      if (clientStatus(cfg, clientId) === "dormant") {
        await finishJob(pool, job, { status: "paused", pauseReason: "dormant", pauseMessage: `Paused: ${clientId} is dormant. Switch it to active in config/owner.yaml, or remove the job.`, error: "client is dormant" });
        return;
      }
      const budgetState = { hit: null as string | null };
      const live = mock ? null : liveSample(cfg, pool, kv, { clientId, jobId: id }, alerter);
      if (!mock && !live) {
        await finishJob(pool, job, { status: "paused", pauseReason: "error", pauseMessage: "The job stopped with an error: no OpenRouter API key is set on the server (OPENROUTER_API_KEY in /opt/seo/secrets.env). Press Resume after adding it.", error: "OpenRouter API key missing" });
        return;
      }
      if (!mock) {
        const b = await checkBudget(pool, clientId, id);
        if (!b.ok) {
          await finishJob(pool, job, { status: "paused", pauseReason: "budget", pauseMessage: b.message, error: b.message });
          await audit(pool, { actorType: "job", actorId: id, action: "job.paused.budget", clientId, reason: b.message });
          return;
        }
      }
      // sample null = the v2 MockLLM; runJob then always scores with v2 (resolveJobScoring in run-job.ts).
      const sample = live ? withBudget(live, pool, clientId, id, budgetState) : null;
      // v2 mock test flags: the shared "window" from the page's last Start, then the job's own
      const shared = mock ? cleanMockFlags(await getMockWindow(pool)) : {};
      const windowFlags = mock ? { ...shared, ...cleanMockFlags(job.mockFlags) } : undefined;
      const onMockWindow = mock ? (after: Record<string, unknown>) => updateMockWindow(pool, shared, after) : undefined;
      log(`[worker] job ${id} started (${mock ? "mock" : "live"})`);
      const mockDelayMs = !mock ? 0 : Number(job.mockFlags?.__SERVER_MOCK_DELAY_MS__) || Number(process.env.SERVER_MOCK_DELAY_MS) || 0;
      // Phase 3: the live-SERP brief, competitor texts and YMYL flag (never for mock jobs; never throws)
      const jobContext = mock ? undefined : await prepareJobContext({ cfg, q: jobPool, sys: pool, log }, { clientId, keyword: job.keyword, assetType: job.assetType, mode: job.mode });
      const out = await runJob({ pool: jobPool, sysPool: pool, job, sample, windowFlags, onMockWindow, mockDelayMs, stream, log, budgetState, jobContext });
      log(`[worker] job ${id} ${out.status}${out.pauseReason ? " (" + out.pauseReason + ")" : ""}, scoring ${out.scoring}`);
      // Phase 3 part C: put the finished asset in the Approval Inbox. Not awaited and its errors only logged, so it can never fail or delay a job; opening the inbox syncs again anyway.
      void syncInbox(jobPool, pool, clientId).catch((e) => log(`[worker] inbox sync after ${id} failed: ${e?.message ?? e}`));
      const cost = Number((await pool.query("SELECT cost_usd::float AS c, asset_id FROM jobs WHERE id = $1", [id])).rows[0]?.c ?? 0);
      await audit(pool, { actorType: "job", actorId: id, action: out.status === "done" ? "job.done" : "job.paused." + (out.pauseReason ?? "error"), clientId, target: job.keyword ?? null, reason: out.pauseMessage ?? null, costUsd: cost, outputs: { mock, scoring: out.scoring } });
      if (alerter && out.status === "paused" && (out.pauseReason === "error" || out.pauseReason === "budget")) {
        await alerter.send(out.pauseReason === "budget" ? "budget" : "job_failed", out.pauseReason === "budget" ? `Job paused by a budget: ${job.keyword ?? id}` : `Job stopped with an error: ${job.keyword ?? id}`,
          `${out.pauseMessage ?? ""}\nClient: ${clientId}\nThe queue is paused; open the Run screen to resume or remove the job.`, { dedupeKey: `job:${id}:${out.pauseReason}`, quietHours: 12 });
      }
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
