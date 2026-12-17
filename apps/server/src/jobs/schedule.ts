/**
 * The scheduler's tasks (docker service "scheduler"). Every task run is recorded in
 * scheduler_runs under a time slot, so a task runs once per slot even if the scheduler
 * restarts, and a run missed while the server was down happens when it comes back that day.
 *
 *   heartbeat  every 5 minutes   ping Healthchecks.io, which alerts the owner if pings stop
 *                                (https://healthchecks.io/docs/http_api/)
 *   backup     daily 03:15       encrypted backup, offsite copy, then old copies pruned
 *   purge      daily 04:00       prompts/outputs older than 90 days, expired sessions
 * Times are in the owner's time zone (America/Los_Angeles).
 */
import type pg from "pg";
import type { Config } from "../config.js";
import type { MasterKey } from "../crypto/envelope.js";
import type { Alerter } from "../alerts.js";
import { pruneBackups, runBackup, s3For } from "../backup.js";
import { purgeExpiredSessions } from "../auth/users.js";
import { audit } from "../repo/audit.js";

export interface SchedulerDeps { cfg: Config; sys: pg.Pool; mk: MasterKey; backupUrl: string | null; alerter: Alerter | null; fetchImpl?: typeof fetch; log?: (m: string) => void }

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
  return out;
}
