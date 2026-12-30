/**
 * The scheduler's tasks (docker service "scheduler"). Every task run is recorded in
 * scheduler_runs under a time slot, so a task runs once per slot even if the scheduler
 * restarts, and a run missed while the server was down happens when it comes back that day.
 *
 *   heartbeat  every 5 minutes   ping Healthchecks.io, which alerts the owner if pings stop
 *                                (https://healthchecks.io/docs/http_api/)
 *   backup     daily 03:15       encrypted backup, offsite copy, then old copies pruned
 *   purge      daily 04:00       prompts/outputs older than 90 days, expired sessions
 *   data       daily 05:00       per active client: sitemap, Search Console, GA4, URL Inspection
 *                                (within the 2,000/day quota, new pages first), rank checks posted
 *   ranks      every 15 minutes  collect finished DataForSEO rank tasks; advance baselines
 *   speed      Mondays 06:00     PageSpeed / Core Web Vitals
 *   publish    every 5 minutes   (Phase 4) publish what the owner authorized, through the publish gate
 *   verify     every 5 minutes   (Phase 4) compare newly published pages with what was approved
 * Times are in the owner's time zone (America/Los_Angeles). Data tasks run in the background so
 * a long inspection run never delays the heartbeat. Dormant clients are skipped.
 */
import type pg from "pg";
import type { Config } from "../config.js";
import type { MasterKey } from "../crypto/envelope.js";
import type { Alerter } from "../alerts.js";
import { pruneBackups, runBackup, s3For } from "../backup.js";
import { purgeExpiredSessions } from "../auth/users.js";
import { audit } from "../repo/audit.js";
import { scoped } from "../db/client.js";
import { clientStatus } from "../clients.js";
import { dataClients, dataDeps, type DataClients } from "../data/factory.js";
import { collectRankChecks, postRankChecks, runConnector, syncGa4, syncGsc, syncInspection, syncPagespeed, syncSitemap } from "../data/sync.js";
import { advanceBaseline, latestBaseline } from "../data/baseline.js";
import { evaluateBreaker } from "../publish/breaker.js";
import { runDuePublishes, verifyDue, type PublishDeps } from "../publish/service.js";

export interface SchedulerDeps {
  cfg: Config; sys: pg.Pool; mk: MasterKey; backupUrl: string | null; alerter: Alerter | null; fetchImpl?: typeof fetch; log?: (m: string) => void;
  /** The raw app-role pool, for per-client scoped connections in data tasks. */
  raw?: pg.Pool;
  data?: DataClients;
  /** Phase 4. Without it the publish and verify tasks don't run. */
  publish?: PublishDeps;
}

export type DataTask = "data" | "ranks" | "speed";
export type PublishTask = "publish" | "verify";
const running = new Map<string, Promise<void>>();

/** Active (not dormant) clients that have a domain. */
export async function activeClients(d: SchedulerDeps): Promise<string[]> {
  const r = await d.sys.query("SELECT id FROM clients ORDER BY id");
  return r.rows.map((x) => x.id as string).filter((id) => clientStatus(d.cfg, id) === "active");
}

export async function runDataTask(d: SchedulerDeps, task: DataTask, slot: string): Promise<"ran" | "skipped" | "failed"> {
  if (!(await claim(d.sys, task, slot))) return "skipped";
  const log = d.log ?? console.log;
  const clients = d.data ?? dataClients(d.cfg, { fetchImpl: d.fetchImpl });
  const lines: string[] = []; let failures = 0;
  try {
    for (const id of await activeClients(d)) {
      const q = d.raw ? scoped(d.raw, [id]) : d.sys;
      const dd = dataDeps(d.cfg, q, d.sys, clients, d.alerter, { log, fetchImpl: d.fetchImpl });
      const one = async (kind: Parameters<typeof runConnector>[2], fn: () => Promise<any>) => {
        const r = await runConnector(dd, id, kind, fn);
        if (!r.ok && !r.notSetUp) failures++;
        lines.push(`${id}/${kind}: ${r.ok ? "ok" : r.notSetUp ? "not set up" : "error"}`);
      };
      if (task === "data") {
        await one("sitemap", () => syncSitemap(dd, id));
        await one("gsc", () => syncGsc(dd, id));
        await one("ga4", () => syncGa4(dd, id));
        await one("inspection", () => syncInspection(dd, id));
        // Phase 4: the circuit breaker reads the index statuses that were just collected
        try { const b = await evaluateBreaker(d.sys, id, new Date(), { alerter: d.alerter }); if (b.breaker === "tripped") lines.push(`${id}/publishing: paused by the circuit breaker`); }
        catch (e: any) { failures++; lines.push(`${id}/breaker: error (${e?.message ?? e})`); }
        await one("ranks", () => postRankChecks(dd, id));
      } else if (task === "ranks") {
        const open = Number((await q.query("SELECT count(*)::int AS n FROM dfs_tasks WHERE client_id = $1 AND status = 'posted'", [id])).rows[0].n);
        if (open) await one("ranks", () => collectRankChecks(dd, id));
        const b = await latestBaseline(q, id);
        if (b?.status === "collecting") { const nb = await advanceBaseline(dd, b); lines.push(`${id}/baseline: ${nb.status}`); }
      } else if (task === "speed") {
        await one("pagespeed", () => syncPagespeed(dd, id));
      }
    }
    await finish(d.sys, task, slot, failures ? "error" : "ok", lines.join("; ") || "no active clients");
    if (task !== "ranks" || lines.length) log(`[scheduler] ${task} ${slot}: ${lines.join("; ") || "no active clients"}`);
    return failures ? "failed" : "ran";
  } catch (e: any) {
    await finish(d.sys, task, slot, "error", String(e?.message ?? e)).catch(() => {});
    log(`[scheduler] ${task} ${slot} failed: ${e?.message ?? e}`);
    return "failed";
  }
}

/** Phase 4: one pass over the authorized publishes, or over the pages waiting for their live check. */
export async function runPublishTask(d: SchedulerDeps, task: PublishTask, slot: string): Promise<"ran" | "skipped" | "failed"> {
  if (!d.publish || !(await claim(d.sys, task, slot))) return "skipped";
  const log = d.log ?? console.log;
  try {
    const r = task === "publish" ? await runDuePublishes(d.publish) : await verifyDue(d.publish);
    const { errors, ran, ...rest } = r;
    const lines = Object.entries(rest).filter(([, v]) => (v as unknown[]).length).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).concat(errors.map((e) => `error ${e.id}: ${e.error}`));
    await finish(d.sys, task, slot, errors.length ? "error" : "ok", ran ? lines.join("; ") || "nothing due" : "another run was still busy");
    if (lines.length) log(`[scheduler] ${task} ${slot}: ${lines.join("; ")}`);
    return errors.length ? "failed" : "ran";
  } catch (e: any) {
    await finish(d.sys, task, slot, "error", String(e?.message ?? e)).catch(() => {});
    log(`[scheduler] ${task} ${slot} failed: ${e?.message ?? e}`);
    return "failed";
  }
}

/** Starts a data or publish task in the background (one at a time per task kind). */
function startTask(d: SchedulerDeps, task: DataTask | PublishTask, slot: string): string {
  if (running.has(task)) return "busy";
  const p = (task === "publish" || task === "verify" ? runPublishTask(d, task, slot) : runDataTask(d, task, slot)).then(() => {}, () => {}).finally(() => running.delete(task));
  running.set(task, p);
  return "started";
}
/** Tests: wait for background tasks. */
export async function settleDataTasks(): Promise<void> { await Promise.all([...running.values()]); }

export function zonedParts(d: Date, tz: string): { date: string; hour: number; minute: number } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
}

/** Claim a slot for a task; false if it already ran (or is running) for that slot. */
async function claim(sys: pg.Pool, task: string, slot: string): Promise<boolean> {
  const r = await sys.query("INSERT INTO scheduler_runs (task, slot, status) VALUES ($1, $2, 'running') ON CONFLICT (task, slot) DO NOTHING RETURNING task", [task, slot]);
  return !!r.rowCount;
}
async function finish(sys: pg.Pool, task: string, slot: string, status: "ok" | "error", detail: string) {
  await sys.query("UPDATE scheduler_runs SET status = $3, detail = $4, finished_at = now() WHERE task = $1 AND slot = $2", [task, slot, status, detail.slice(0, 1000)]);
}

export async function runTask(d: SchedulerDeps, task: "heartbeat" | "backup" | "purge", slot: string): Promise<"ran" | "skipped" | "failed"> {
  if (!(await claim(d.sys, task, slot))) return "skipped";
  const log = d.log ?? console.log;
  try {
    let detail = "";
    if (task === "heartbeat") {
      if (!d.cfg.healthchecksUrl) detail = "no Healthchecks URL configured";
      else {
        const r = await (d.fetchImpl ?? fetch)(d.cfg.healthchecksUrl, { method: "GET", signal: AbortSignal.timeout(10_000) });
        if (!r.ok) throw new Error(`Healthchecks answered HTTP ${r.status}`);
        detail = "pinged";
      }
    } else if (task === "backup") {
      if (!d.backupUrl) throw new Error("BACKUP_DATABASE_URL is not set");
      const b = await runBackup(d.cfg, d.mk, d.backupUrl, d.sys, d.alerter);
      const p = await pruneBackups(d.cfg, s3For(d.cfg));
      detail = `${b.id}: ${(b.bytes / 1024 / 1024).toFixed(1)} MB, offsite ${b.offsiteKey ? "yes" : "no"}; pruned ${p.offsite} offsite, ${p.local} local`;
    } else if (task === "purge") {
      const r = await d.sys.query("DELETE FROM llm_payloads WHERE created_at < now() - interval '90 days'");
      const s = await purgeExpiredSessions(d.sys);
      detail = `deleted ${r.rowCount ?? 0} prompt/output records older than 90 days, ${s} expired sessions`;
      await audit(d.sys, { actorType: "system", action: "retention.purge", outputs: { llmPayloads: r.rowCount ?? 0, sessions: s } });
    }
    await finish(d.sys, task, slot, "ok", detail);
    if (task !== "heartbeat") log(`[scheduler] ${task} ${slot}: ${detail}`);
    return "ran";
  } catch (e: any) {
    const m = String(e?.message ?? e);
    await finish(d.sys, task, slot, "error", m).catch(() => {});
    log(`[scheduler] ${task} ${slot} failed: ${m}`);
    return "failed";
  }
}

/** One tick: run whatever is due now. Called every 30 seconds. */
export async function tick(d: SchedulerDeps, now = new Date()): Promise<Record<string, string>> {
  const tz = d.cfg.timezone;
  const z = zonedParts(now, tz);
  const out: Record<string, string> = {};
  out.heartbeat = await runTask(d, "heartbeat", `${z.date}T${String(z.hour).padStart(2, "0")}:${String(Math.floor(z.minute / 5) * 5).padStart(2, "0")}`);
  if (z.hour * 60 + z.minute >= 3 * 60 + 15) out.backup = await runTask(d, "backup", z.date);
  if (z.hour * 60 + z.minute >= 4 * 60) out.purge = await runTask(d, "purge", z.date);
  if (z.hour >= 5) out.data = startTask(d, "data", z.date);
  out.ranks = startTask(d, "ranks", `${z.date}T${String(z.hour).padStart(2, "0")}:${String(Math.floor(z.minute / 15) * 15).padStart(2, "0")}`);
  const weekday = new Date(z.date + "T12:00:00Z").getUTCDay();
  if (weekday === 1 && z.hour >= 6) out.speed = startTask(d, "speed", z.date);
  if (d.publish) {
    const five = `${z.date}T${String(z.hour).padStart(2, "0")}:${String(Math.floor(z.minute / 5) * 5).padStart(2, "0")}`;
    out.publish = startTask(d, "publish", five);
    out.verify = startTask(d, "verify", five);
  }
  return out;
}
