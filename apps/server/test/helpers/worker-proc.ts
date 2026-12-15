/** A worker in its own process, for the kill -9 test. */
import { loadConfig } from "../../src/config.js";
import { createDb } from "../../src/db/client.js";
import { startWorker } from "../../src/jobs/queue.js";

const cfg = loadConfig();
const { pool } = createDb(cfg.databaseUrl, 8);
await startWorker(cfg, pool, { dispatchMs: 100, log: () => {} });
