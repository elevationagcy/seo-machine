/** API process entry point (docker service "api"). */
import { Redis } from "ioredis";
import { buildApp } from "./app.js";
import { describeConfig, loadConfig } from "./config.js";
import { createDb, scoped } from "./db/client.js";
import { Alerter } from "./alerts.js";

const cfg = loadConfig();
console.log("[api] config", JSON.stringify(describeConfig(cfg)));
const { pool } = createDb(cfg.databaseUrl, 10);
const redis = new Redis(cfg.redisUrl, { maxRetriesPerRequest: 3 });
const app = await buildApp({ cfg, pool, redis, alerter: new Alerter(cfg, scoped(pool, "all")) });
await app.listen({ host: cfg.apiHost, port: cfg.apiPort });

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => { await app.close(); await pool.end().catch(() => {}); redis.disconnect(); process.exit(0); });
}
