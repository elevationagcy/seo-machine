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
