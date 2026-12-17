/**
 * Real Postgres 16 and Redis for tests: a throw-away cluster and server on free ports,
 * started once per test run. Set TEST_DATABASE_URL / TEST_REDIS_URL to use existing ones.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

const PG_BIN = "/usr/lib/postgresql/16/bin";
export const TEST_APP_PASSWORD = "test-app-password";
export const TEST_BACKUP_PASSWORD = "test-backup-password";
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

async function freePort(): Promise<number> {
  return new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => res(p)); }); s.on("error", rej); });
}
const asPg = (cmd: string, args: string[]) => (isRoot ? ["runuser", ["-u", "postgres", "--", cmd, ...args]] as const : [cmd, args] as const);

export interface Services {
  /** owner (superuser) connection: migrations and test assertions only */
  databaseUrl: string;
  /** the app's own role (seo_app, row-level security applies); valid after runMigrations */
  appUrl: string;
  redisUrl: string; stop(): Promise<void>; resetDb(): Promise<void>;
  /** Simulated power loss: Postgres stopped in immediate mode (no clean shutdown), Redis killed (its data is lost: no persistence), both started again. */
  crashAndRestart(): Promise<void>;
}

export async function startServices(): Promise<Services> {
  if (process.env.TEST_DATABASE_URL && process.env.TEST_REDIS_URL) {
    return { databaseUrl: process.env.TEST_DATABASE_URL, appUrl: process.env.TEST_APP_DATABASE_URL ?? "", redisUrl: process.env.TEST_REDIS_URL, stop: async () => {}, resetDb: () => resetDb(process.env.TEST_DATABASE_URL!), crashAndRestart: async () => { throw new Error("not supported with external services"); } };
  }
  const dir = mkdtempSync(join(tmpdir(), "seo-pg-"));
  chmodSync(dir, 0o777);
  const data = join(dir, "data");
  const [c1, a1] = asPg(join(PG_BIN, "initdb"), ["-D", data, "-U", "seo", "--auth=trust", "-E", "UTF8", "--no-instructions"]);
  execFileSync(c1, a1 as string[], { stdio: "ignore" });
  const pgPort = await freePort();
  const [c2, a2] = asPg(join(PG_BIN, "postgres"), ["-D", data, "-p", String(pgPort), "-k", dir, "-c", "listen_addresses=127.0.0.1", "-c", "fsync=off"]);
  let pgProc = spawn(c2, a2 as string[], { stdio: "ignore" });
  const databaseUrl = `postgres://seo@127.0.0.1:${pgPort}/postgres`;
  const waitPg = async () => {
    for (let i = 0; i < 150; i++) {
      try { const c = new pg.Client({ connectionString: databaseUrl }); await c.connect(); await c.query("SELECT 1"); await c.end(); return; }
      catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    throw new Error("postgres did not start");
  };
  await waitPg();
  const rPort = await freePort();
  const startRedis = () => spawn("redis-server", ["--port", String(rPort), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  let redisProc: ChildProcess = startRedis();
  await new Promise((r) => setTimeout(r, 300));
  return {
    databaseUrl, appUrl: `postgres://seo_app:${TEST_APP_PASSWORD}@127.0.0.1:${pgPort}/postgres`, redisUrl: `redis://127.0.0.1:${rPort}`,
    resetDb: () => resetDb(databaseUrl),
    async crashAndRestart() {
      redisProc.kill("SIGKILL");
      // immediate shutdown (no checkpoint): crash recovery runs on the next start
      const [c3, a3] = asPg(join(PG_BIN, "pg_ctl"), ["-D", data, "stop", "-m", "immediate"]);
      execFileSync(c3, a3 as string[], { stdio: "ignore" });
      await Promise.all([
        redisProc.exitCode !== null ? null : new Promise((r) => redisProc.once("exit", r)),
        pgProc.exitCode !== null ? null : new Promise((r) => pgProc.once("exit", r)),
      ]);
      pgProc = spawn(c2, a2 as string[], { stdio: "ignore" });
      redisProc = startRedis();
      await waitPg();
      await new Promise((r) => setTimeout(r, 300));
    },
    async stop() {
      redisProc.kill("SIGTERM"); pgProc.kill("SIGINT");
      await new Promise((r) => setTimeout(r, 500));
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function resetDb(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query("DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;");
    await c.query("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seo_app') THEN EXECUTE 'DROP OWNED BY seo_app'; END IF; END $$;");
    await c.query("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'seo_backup') THEN EXECUTE 'DROP OWNED BY seo_backup'; END IF; END $$;");
  } finally { await c.end(); }
}
