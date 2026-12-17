/**
 * Apply database migrations as the database owner, create or update the app's own role,
 * then seed the single-row tables. Safe to run repeatedly.
 *
 * The app (api, worker, scheduler) never connects as the owner: it uses the role seo_app,
 * which isn't a superuser and can't bypass row-level security, and which may only INSERT and
 * SELECT on the audit log. Only the one-shot "migrate" service holds the owner credentials.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfig } from "../config.js";
import { createDb } from "./client.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const APP_ROLE = "seo_app";
/** Read-only role for nightly backups: may read every row (BYPASSRLS, so pg_dump sees all clients) and write nothing. */
export const BACKUP_ROLE = "seo_backup";

export async function runMigrations(adminUrl: string, opts: { appPassword?: string | null; backupPassword?: string | null } = {}): Promise<void> {
  const { pool, db } = createDb(adminUrl, 2);
  try {
    await migrate(db, { migrationsFolder: join(HERE, "migrations") });
    const c = await pool.connect();
    try {
      await c.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
          CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
        END IF; END $$`);
      await c.query(`ALTER ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      if (opts.appPassword) await c.query(`ALTER ROLE ${APP_ROLE} PASSWORD ${c.escapeLiteral(opts.appPassword)}`);
      const dbName = (await c.query("SELECT current_database() AS d")).rows[0].d;
      await c.query(`GRANT CONNECT ON DATABASE ${c.escapeIdentifier(dbName)} TO ${APP_ROLE}`);
      await c.query(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
      await c.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`);
      await c.query(`REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM ${APP_ROLE}`);
      await c.query(`REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM ${APP_ROLE}`);
      await c.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`);
      await c.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${BACKUP_ROLE}') THEN
          CREATE ROLE ${BACKUP_ROLE} LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
        END IF; END $$`);
      await c.query(`ALTER ROLE ${BACKUP_ROLE} LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE`);
      await c.query(`ALTER ROLE ${BACKUP_ROLE} SET default_transaction_read_only = on`);
      if (opts.backupPassword) await c.query(`ALTER ROLE ${BACKUP_ROLE} PASSWORD ${c.escapeLiteral(opts.backupPassword)}`);
      await c.query(`GRANT CONNECT ON DATABASE ${c.escapeIdentifier(dbName)} TO ${BACKUP_ROLE}`);
      for (const schema of ["public", "drizzle"]) {
        await c.query(`GRANT USAGE ON SCHEMA ${schema} TO ${BACKUP_ROLE}`);
        await c.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${BACKUP_ROLE}`);
        await c.query(`GRANT SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${BACKUP_ROLE}`);
      }
      await c.query(`INSERT INTO runner_state (id, state) VALUES ('main', 'idle') ON CONFLICT (id) DO NOTHING`);
      await c.query(`INSERT INTO settings (id, data) VALUES ('runner', '{"target": 8.0, "maxRounds": 3}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    } finally { c.release(); }
  } finally {
    await pool.end();
  }
}

/** Seed the budgets document from owner.yaml once (later changes are made in Settings). */
export async function seedBudgets(adminUrl: string, owner: any): Promise<void> {
  const b = owner?.budgets ?? {};
  const doc = { llmTotalMonthUsd: Number(b.llm_total_month_usd ?? 150), llmPerClientMonthUsd: Number(b.llm_per_client_month_usd ?? 50), llmPerJobUsd: Number(b.llm_per_job_usd ?? 1.5),
    dataTotalMonthUsd: Number(b.dataforseo_total_month_usd ?? 150), dataPerClientMonthUsd: Number(b.dataforseo_per_domain_month_usd ?? 50) };
  const { pool } = createDb(adminUrl, 1);
  try {
    await pool.query("INSERT INTO settings (id, data) VALUES ('budgets', $1) ON CONFLICT (id) DO NOTHING", [doc]);
    // Phase 2 added the data budget: add its fields to an existing budgets document without touching the rest
    await pool.query(`UPDATE settings SET data = jsonb_build_object('dataTotalMonthUsd', $1::float, 'dataPerClientMonthUsd', $2::float) || data WHERE id = 'budgets' AND NOT (data ? 'dataTotalMonthUsd')`, [doc.dataTotalMonthUsd, doc.dataPerClientMonthUsd]);
  } finally { await pool.end(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = loadConfig();
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!adminUrl) { console.error("[migrate] DATABASE_ADMIN_URL is not set"); process.exit(1); }
  runMigrations(adminUrl, { appPassword: process.env.APP_DB_PASSWORD || null, backupPassword: process.env.BACKUP_DB_PASSWORD || null })
    .then(() => seedBudgets(adminUrl, cfg.owner))
    .then(() => { console.log("[migrate] done"); })
    .catch((e) => { console.error("[migrate] failed:", e.message); process.exit(1); });
}
