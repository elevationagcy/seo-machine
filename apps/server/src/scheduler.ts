/** Scheduler process entry point (docker service "scheduler"). */
import { Redis } from "ioredis";
import { Alerter } from "./alerts.js";
import { describeConfig, loadConfig } from "./config.js";
import { MasterKey } from "./crypto/envelope.js";
import { createDb, scoped } from "./db/client.js";
import { runTask, tick } from "./jobs/schedule.js";

const cfg = loadConfig();
console.log("[scheduler] config", JSON.stringify(describeConfig(cfg)));
const mk = MasterKey.fromBase64(cfg.masterKey);
const { pool: raw } = createDb(cfg.databaseUrl, 4);
const sys = scoped(raw, "all");
const alerter = new Alerter(cfg, sys);
const deps = { cfg, sys, mk, backupUrl: process.env.BACKUP_DATABASE_URL || null, alerter };

let busy = false;
async function loop() {
  if (busy) return; busy = true;
  try { await tick(deps); } catch (e: any) { console.error("[scheduler] tick failed:", e.message); } finally { busy = false; }
}
setInterval(loop, 30_000);
void loop();

// "Back up now" from the Account page
const sub = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
sub.on("error", (e) => console.warn("[scheduler] redis:", e.message));
await sub.subscribe("seo:backup-now");
sub.on("message", (_ch, who) => { void runTask(deps, "backup", "manual-" + new Date().toISOString() + "-" + String(who).slice(0, 20)); });

console.log("[scheduler] ready");
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, async () => { sub.disconnect(); await raw.end().catch(() => {}); process.exit(0); });
