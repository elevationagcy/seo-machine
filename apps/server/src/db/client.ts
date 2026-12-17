import pg from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";

export type DB = NodePgDatabase<typeof schema>;

export function createDb(databaseUrl: string, max = 10): { pool: pg.Pool; db: DB } {
  const pool = new pg.Pool({ connectionString: databaseUrl, max });
  pool.on("error", (e) => console.error("[db] idle client error:", e.message));
  return { pool, db: drizzle(pool, { schema }) };
}

/** Run fn inside one transaction on a dedicated connection. */
export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/**
 * Which clients' rows a database session may see (row-level security, migration 0003).
 * "all" is for the owner and for system tasks (the dispatcher, budgets, backups).
 */
export type ClientScope = "all" | readonly string[];

const ID_OK = /^[A-Za-z0-9_.:@+~/-]+$/;

/**
 * A pg.Pool look-alike whose every connection carries a client scope. Code written against
 * pg.Pool (pool.query, pool.connect + BEGIN/COMMIT) works unchanged; Postgres then filters
 * every read and checks every write against the scope. The scope is set on the connection
 * when it is checked out and cleared before it goes back to the pool, so it can't leak to
 * the next user of that connection. If clearing fails, the connection is destroyed.
 */
export class ScopedPool {
  constructor(readonly raw: pg.Pool, readonly scope: ClientScope) {
    if (scope !== "all") for (const id of scope) if (!ID_OK.test(id)) throw new Error("invalid client id in scope");
  }

  private async apply(c: pg.PoolClient): Promise<void> {
    const all = this.scope === "all";
    await c.query("SELECT set_config('app.all_clients', $1, false), set_config('app.client_ids', $2, false)", [all ? "on" : "", all ? "" : (this.scope as readonly string[]).join(",")]);
  }

  async connect(): Promise<pg.PoolClient> {
    const c = await this.raw.connect();
    try { await this.apply(c); } catch (e) { c.release(e as Error); throw e; }
    const release = c.release.bind(c);
    let released = false;
    (c as any).release = (err?: Error | boolean) => {
      if (released) return;
      released = true;
      (c as any).release = release;
      if (err) { release(err as any); return; }
      c.query("SELECT set_config('app.all_clients', '', false), set_config('app.client_ids', '', false)")
        .then(() => release(), (e) => release(e));
    };
    return c;
  }

  async query(text: string, params?: any[]): Promise<pg.QueryResult<any>> {
    const c = await this.connect();
    try { return await c.query(text, params); } finally { c.release(); }
  }

  /** Narrow to one client (used by the worker for a job). */
  forClient(clientId: string): ScopedPool { return new ScopedPool(this.raw, [clientId]); }

  /** Present as a pg.Pool to code typed against it. */
  asPool(): pg.Pool { return this as unknown as pg.Pool; }
}

export function scoped(raw: pg.Pool, scope: ClientScope): pg.Pool { return new ScopedPool(raw, scope).asPool(); }
