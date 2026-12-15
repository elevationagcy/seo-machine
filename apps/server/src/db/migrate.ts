/** Apply database migrations, then seed the single-row tables. Safe to run repeatedly. */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfig } from "../config.js";
import { createDb } from "./client.js";

const HERE = dirname(fileURLToPath(import.meta.url));

export async function runMigrations(databaseUrl: string): Promise<void> {
  const { pool, db } = createDb(databaseUrl, 2);
  try {
    await migrate(db, { migrationsFolder: join(HERE, "migrations") });
    await pool.query(`INSERT INTO runner_state (id, state) VALUES ('main', 'idle') ON CONFLICT (id) DO NOTHING`);
    await pool.query(`INSERT INTO settings (id, data) VALUES ('runner', '{"target": 9.0, "maxRounds": 3}'::jsonb) ON CONFLICT (id) DO NOTHING`);
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMigrations(loadConfig().databaseUrl)
    .then(() => { console.log("[migrate] done"); })
    .catch((e) => { console.error("[migrate] failed:", e.message); process.exit(1); });
}
