/**
 * Database-level guarantees (guardrails 6 and 8), tested against real Postgres 16 with the
 * app's own role. Nothing here relies on the API or the UI behaving.
 */
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, scoped, ScopedPool } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { audit } from "../src/repo/audit.js";
import { putDoc } from "../src/repo/docs.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool;

beforeAll(async () => { svc = await startServices(); });
afterAll(async () => { await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); await svc?.stop(); });
beforeEach(async () => {
  await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool;
  appRaw = createDb(svc.appUrl, 4).pool;
  // two clients, each with an asset, a page, a job and a credential
  for (const id of ["client-a", "client-b"]) {
    await admin.query("INSERT INTO clients (id, name, data) VALUES ($1, $1, $2)", [id, { name: id, keywords: [] }]);
    await admin.query("INSERT INTO assets (id, client_id, data) VALUES ($1, $2, $3)", [`${id}-asset`, id, { clientId: id, keyword: "secret " + id }]);
    await admin.query("INSERT INTO pages (id, client_id, data) VALUES ($1, $2, $3)", [`${id}-page`, id, { clientId: id }]);
    await admin.query("INSERT INTO jobs (id, client_id, status, job) VALUES ($1, $2, 'waiting', '{}')", [`job_${id.replace("-", "")}`, id]);
    await admin.query("INSERT INTO client_credentials (id, client_id, kind, sealed) VALUES ($1, $2, 'wordpress', '{}')", [`cred-${id}`, id]);
  }
});

const TABLES = ["clients", "assets", "pages", "jobs", "client_credentials"];

describe("client isolation is enforced by the database (guardrail 8)", () => {
  it("the app role is not a superuser and can't bypass row-level security", async () => {
    const r = await admin.query("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'seo_app'");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false });
  });

  it("client B's context can't read any of client A's rows", async () => {
    const b = scoped(appRaw, ["client-b"]);
    for (const t of TABLES) {
      const col = t === "clients" ? "id" : "client_id";
      const rows = (await b.query(`SELECT ${col} AS c FROM ${t}`)).rows.map((x) => x.c);
      expect(rows.length, t).toBeGreaterThan(0);
      expect(rows.every((c) => c === "client-b"), t).toBe(true);
    }
    expect((await b.query("SELECT * FROM assets WHERE id = 'client-a-asset'")).rowCount).toBe(0);
    expect((await b.query("SELECT * FROM assets WHERE data->>'keyword' LIKE 'secret client-a%'")).rowCount).toBe(0);
  });

  it("client B's context can't change or delete client A's rows", async () => {
    const b = scoped(appRaw, ["client-b"]);
    expect((await b.query("UPDATE assets SET data = '{}' WHERE id = 'client-a-asset'")).rowCount).toBe(0);
    expect((await b.query("DELETE FROM pages WHERE client_id = 'client-a'")).rowCount).toBe(0);
    expect((await b.query("DELETE FROM clients WHERE id = 'client-a'")).rowCount).toBe(0);
    expect((await admin.query("SELECT count(*)::int AS n FROM assets WHERE id = 'client-a-asset' AND data <> '{}'")).rows[0].n).toBe(1);
  });

  it("client B's context can't write a row for client A, or move its own row to client A", async () => {
    const b = scoped(appRaw, ["client-b"]);
    await expect(b.query("INSERT INTO assets (id, client_id, data) VALUES ('x', 'client-a', '{}')")).rejects.toThrow(/row-level security/);
    await expect(b.query("UPDATE assets SET client_id = 'client-a' WHERE id = 'client-b-asset'")).rejects.toThrow(/row-level security/);
    // and through the repository layer
    await expect(putDoc(b, "assets", "client-a-asset", { clientId: "client-a", keyword: "overwrite" })).rejects.toThrow();
  });

  it("with no client context at all, nothing is visible (fails closed)", async () => {
    for (const t of TABLES) expect((await appRaw.query(`SELECT 1 FROM ${t}`)).rowCount, t).toBe(0);
  });

  it("the all-clients context (owner, system tasks) sees both", async () => {
    const all = scoped(appRaw, "all");
    expect((await all.query("SELECT count(*)::int AS n FROM assets")).rows[0].n).toBe(2);
  });

  it("a scope never leaks to the next user of the same pooled connection", async () => {
    const one = createDb(svc.appUrl, 1).pool; // a single connection, reused
    try {
      const s = new ScopedPool(one, "all");
      expect((await s.query("SELECT count(*)::int AS n FROM assets")).rows[0].n).toBe(2);
      expect((await one.query("SELECT count(*)::int AS n FROM assets")).rows[0].n).toBe(0);
      const c = await s.connect(); c.release();
      await new Promise((r) => setTimeout(r, 50));
      const r = await one.query("SELECT current_setting('app.all_clients', true) AS a, current_setting('app.client_ids', true) AS b");
      expect(r.rows[0]).toEqual({ a: "", b: "" });
    } finally { await one.end(); }
  });

  it("refuses client ids that could break out of the scope list", () => {
    expect(() => new ScopedPool(appRaw, ["a,b"])).toThrow();
    expect(() => new ScopedPool(appRaw, ["a' OR '1'='1"])).toThrow();
  });
});

describe("the audit log is append-only (guardrail 6)", () => {
  it("accepts inserts and reads", async () => {
    const all = scoped(appRaw, "all");
    await audit(all, { actorType: "system", action: "test.insert", inputs: { password: "hunter2", note: "x" } });
    const r = await admin.query("SELECT action, inputs FROM audit_log");
    expect(r.rows[0].action).toBe("test.insert");
    expect(r.rows[0].inputs).toEqual({ password: "[redacted]", note: "x" }); // secrets never stored
  });

  it("an UPDATE fails at the database, for the app role and even for the database owner", async () => {
    await admin.query("INSERT INTO audit_log (actor_type, action) VALUES ('system', 'original')");
    const all = scoped(appRaw, "all");
    await expect(all.query("UPDATE audit_log SET action = 'tampered'")).rejects.toThrow(/permission denied|append-only/);
    await expect(admin.query("UPDATE audit_log SET action = 'tampered'")).rejects.toThrow(/append-only/);
    expect((await admin.query("SELECT action FROM audit_log")).rows).toEqual([{ action: "original" }]);
  });

  it("DELETE and TRUNCATE fail too", async () => {
    await admin.query("INSERT INTO audit_log (actor_type, action) VALUES ('system', 'keep')");
    const all = scoped(appRaw, "all");
    await expect(all.query("DELETE FROM audit_log")).rejects.toThrow(/permission denied|append-only/);
    await expect(all.query("TRUNCATE audit_log")).rejects.toThrow(/permission denied|append-only/);
    await expect(admin.query("DELETE FROM audit_log")).rejects.toThrow(/append-only/);
    await expect(admin.query("TRUNCATE audit_log")).rejects.toThrow(/append-only/);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n).toBe(1);
  });

  it("client B's context can't read audit entries about client A", async () => {
    await admin.query("INSERT INTO audit_log (actor_type, action, client_id) VALUES ('system', 'a-thing', 'client-a'), ('system', 'b-thing', 'client-b'), ('system', 'global', NULL)");
    const b = scoped(appRaw, ["client-b"]);
    expect((await b.query("SELECT action FROM audit_log ORDER BY id")).rows.map((x) => x.action)).toEqual(["b-thing"]);
  });
});
