/** Worker process entry point (docker service "worker"). */
import { describeConfig, loadConfig } from "./config.js";
import { createDb, scoped } from "./db/client.js";
import { Alerter } from "./alerts.js";
import { startWorker } from "./jobs/queue.js";
import { checkModels } from "./llm/openrouter.js";

const cfg = loadConfig();
console.log("[worker] config", JSON.stringify(describeConfig(cfg)));
const { pool } = createDb(cfg.databaseUrl, cfg.worker.concurrency * 2 + 4);

if (cfg.llm.mode === "live") {
  const ids = Object.values(cfg.llm.models).filter((x): x is string => typeof x === "string");
  checkModels(ids).then((r) => {
    if (r.missing.length) console.warn(`[worker] WARNING: OpenRouter does not know these model IDs: ${r.missing.join(", ")}. Fix models in config/owner.yaml.`);
    for (const [id, p] of Object.entries(r.prices)) console.log(`[worker] model ${id}: $${(p.prompt * 1e6).toFixed(2)}/M in, $${(p.completion * 1e6).toFixed(2)}/M out`);
    if (r.unreachable) console.warn("[worker] could not reach the OpenRouter models API to check model IDs");
  }).catch(() => {});
}

const handle = await startWorker(cfg, pool, { alerter: new Alerter(cfg, scoped(pool, "all")) });
console.log(`[worker] ready, concurrency ${cfg.worker.concurrency}`);

// On shutdown, exit without pausing anything: running jobs keep their checkpoints and the
// next worker resumes them (that is how a reboot is survived).
let closing = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    if (closing) return; closing = true;
    console.log(`[worker] ${sig}: exiting; ${handle.active.size} running job(s) will resume on next start`);
    await Promise.race([handle.close(), new Promise((r) => setTimeout(r, 3000))]);
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
