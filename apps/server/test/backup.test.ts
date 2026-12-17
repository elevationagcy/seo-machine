/**
 * Phase 1b acceptance: "a restore from offsite backup into a scratch database works".
 * Real pg_dump / pg_restore (Postgres 16) and the real AWS SDK, against a local stand-in for
 * the S3-compatible bucket (path-style PUT/GET/LIST/DELETE, as Backblaze B2 and S3 speak it).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decryptBackup, EncryptStream, fetchOffsite, latestOffsite, pruneBackups, restoreToScratch, runBackup, s3For } from "../src/backup.js";
import { loadConfig, type Config } from "../src/config.js";
import { MasterKey } from "../src/crypto/envelope.js";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { importLegacy } from "../src/import-legacy.js";
import { runTask, tick, zonedParts, settleDataTasks } from "../src/jobs/schedule.js";
import { startServices, TEST_APP_PASSWORD, TEST_BACKUP_PASSWORD, type Services } from "./helpers/services.js";
import { makeUser, TEST_MASTER_KEY, testMk } from "./helpers/auth.js";

const LEGACY = join(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), "legacy", "data");
let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let sys: pg.Pool; let cfg: Config; let localDir: string;
let s3srv: Server; let s3base = ""; const objects = new Map<string, { body: Buffer; meta: Record<string, string>; modified: Date }>();
let backupUrl = "";

beforeAll(async () => {
  svc = await startServices();
  s3srv = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    const [, bucket, ...rest] = u.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    const chunks: Buffer[] = []; req.on("data", (d) => chunks.push(d)); req.on("end", () => {
      if (bucket !== "seo-backups") { res.writeHead(404); res.end("<Error><Code>NoSuchBucket</Code></Error>"); return; }
      if (req.method === "PUT" && key) {
        const meta: Record<string, string> = {};
        for (const [h, v] of Object.entries(req.headers)) if (h.startsWith("x-amz-meta-")) meta[h.slice(11)] = String(v);
        if (req.headers["content-encoding"]?.includes("aws-chunked")) { res.writeHead(400); res.end("<Error><Code>NotImplemented</Code><Message>aws-chunked not supported (like B2)</Message></Error>"); return; }
        if (Object.keys(req.headers).some((h) => h.startsWith("x-amz-checksum") || h === "x-amz-sdk-checksum-algorithm")) { res.writeHead(400); res.end("<Error><Code>InvalidArgument</Code><Message>Unsupported header x-amz-checksum (like B2)</Message></Error>"); return; }
        objects.set(key, { body: Buffer.concat(chunks), meta, modified: new Date() }); res.writeHead(200, { ETag: '"x"' }); res.end(); return;
      }
      if (req.method === "GET" && key) {
        const o = objects.get(key); if (!o) { res.writeHead(404); res.end("<Error><Code>NoSuchKey</Code></Error>"); return; }
        const h: Record<string, string> = { "Content-Length": String(o.body.length), "Last-Modified": o.modified.toUTCString(), ETag: '"x"' };
        for (const [k, v] of Object.entries(o.meta)) h["x-amz-meta-" + k] = v;
        res.writeHead(200, h); res.end(o.body); return;
      }
      if (req.method === "DELETE" && key) { objects.delete(key); res.writeHead(204); res.end(); return; }
      if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const items = [...objects.entries()].filter(([k]) => k.startsWith(prefix));
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>seo-backups</Name><Prefix>${prefix}</Prefix><KeyCount>${items.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items.map(([k, o]) => `<Contents><Key>${k}</Key><LastModified>${o.modified.toISOString()}</LastModified><ETag>"x"</ETag><Size>${o.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join("")}</ListBucketResult>`;
        res.writeHead(200, { "Content-Type": "application/xml" }); res.end(xml); return;
      }
      res.writeHead(400); res.end();
    });
  });
  await new Promise<void>((r) => s3srv.listen(0, "127.0.0.1", r));
  s3base = `http://127.0.0.1:${(s3srv.address() as AddressInfo).port}`;
});
afterAll(async () => { await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); s3srv?.close(); await svc?.stop(); });
beforeEach(async () => {
  await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); objects.clear();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD, backupPassword: TEST_BACKUP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool;
  appRaw = createDb(svc.appUrl, 6).pool;
  sys = scoped(appRaw, "all");
  localDir = mkdtempSync(join(tmpdir(), "seo-bk-"));
  cfg = loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, MASTER_KEY: TEST_MASTER_KEY, BACKUP_S3_ENDPOINT: s3base, BACKUP_S3_REGION: "us-west-004", BACKUP_S3_BUCKET: "seo-backups", BACKUP_S3_KEY_ID: "keyid", BACKUP_S3_SECRET: "secret", BACKUP_LOCAL_DIR: localDir });
  backupUrl = svc.appUrl.replace(/seo_app:[^@]*@/, `seo_backup:${TEST_BACKUP_PASSWORD}@`);
  await importLegacy(sys, LEGACY);
  await makeUser(appRaw, "owner");
  await admin.query("INSERT INTO audit_log (actor_type, action) VALUES ('system', 'before-backup')");
});

describe("encryption of backup files", () => {
  const enc = async (mk: MasterKey, data: Buffer) => {
    const s = new EncryptStream(mk); const out: Buffer[] = [];
    s.on("data", (d) => out.push(d)); const done = new Promise((r) => s.on("end", r));
    s.end(data); await done; return Buffer.concat(out);
  };
  it("round-trips across many chunks and detects tampering, truncation and the wrong key", async () => {
    const mk = testMk();
    const data = Buffer.alloc(3 * 1024 * 1024 + 123, 0).map((_, i) => i % 251);
    const e = await enc(mk, data);
    expect(decryptBackup(mk, e).equals(data)).toBe(true);
    const t = Buffer.from(e); t[t.length - 100] ^= 1;
    expect(() => decryptBackup(mk, t)).toThrow(/integrity/);
    const cut = e.subarray(0, e.length - (1024 * 1024 + 123 + 20)); // drop the final chunk
    expect(() => decryptBackup(mk, cut)).toThrow();
    expect(() => decryptBackup(MasterKey.fromBase64(MasterKey.generate()), e)).toThrow(/master key/);
    expect(e.includes(Buffer.from("monetize"))).toBe(false);
  });
});

describe("offsite backup and restore (Phase 1b acceptance)", () => {
  it("backs up as the read-only role, uploads offsite, and restores from offsite into a scratch database with matching counts", async () => {
    const r = await runBackup(cfg, testMk(), backupUrl, sys, null);
    expect(r.offsiteKey).toMatch(/^seo-machine\/\d{4}-\d{2}\/seo-.*\.dump\.enc$/);
    expect(r.counts).toMatchObject({ clients: 1, assets: 12, pages: 4, users: 1 });
    expect(r.counts.audit_log).toBeGreaterThan(0);
    const plain = readFileSync(r.localPath);
    expect(plain.subarray(0, 7).toString()).toBe("SEOBK1\n");
    expect(plain.includes(Buffer.from("Monetize Brands"))).toBe(false); // encrypted
    const row = (await admin.query("SELECT status, bytes, offsite_key FROM backups WHERE id = $1", [r.id])).rows[0];
    expect(row.status).toBe("ok"); expect(row.offsite_key).toBe(r.offsiteKey);

    // restore: newest offsite object -> download -> decrypt -> pg_restore into a scratch DB -> compare counts
    const s3 = s3For(cfg)!;
    const key = await latestOffsite(cfg, s3);
    expect(key).toBe(r.offsiteKey);
    const { data, counts } = await fetchOffsite(cfg, s3, key!);
    expect(counts).toEqual(r.counts);
    const res = await restoreToScratch(testMk(), data, svc.databaseUrl, counts, "seo_restore_test", true);
    expect(res.matches).toBe(true);
    expect(res.counts).toEqual(r.counts);
    // the restored database really holds the data, the isolation policies and the append-only trigger
    const scratch = createDb(res.scratchUrl, 1).pool;
    try {
      expect((await scratch.query("SELECT name FROM clients")).rows).toEqual([{ name: "Monetize Brands" }]);
      expect((await scratch.query("SELECT count(*)::int AS n FROM pg_policies WHERE policyname = 'assets_isolation'")).rows[0].n).toBe(1);
      await expect(scratch.query("UPDATE audit_log SET action = 'x'")).rejects.toThrow(/append-only/);
    } finally { await scratch.end(); }
    await admin.query("DROP DATABASE seo_restore_test");
  });

  it("the backup role can read everything but change nothing", async () => {
    const b = createDb(backupUrl, 1).pool;
    try {
      expect((await b.query("SELECT count(*)::int AS n FROM assets")).rows[0].n).toBe(12); // all clients, no scope needed
      await expect(b.query("DELETE FROM assets")).rejects.toThrow(/read-only|permission denied/);
      await expect(b.query("INSERT INTO audit_log (actor_type, action) VALUES ('x', 'y')")).rejects.toThrow(/read-only|permission denied/);
    } finally { await b.end(); }
  });

  it("works without an offsite bucket (local copy only) and says so", async () => {
    const local = loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, MASTER_KEY: TEST_MASTER_KEY, BACKUP_LOCAL_DIR: localDir });
    const r = await runBackup(local, testMk(), backupUrl, sys, null);
    expect(r.offsiteKey).toBeNull();
    const res = await restoreToScratch(testMk(), readFileSync(r.localPath), svc.databaseUrl, r.counts);
    expect(res.matches).toBe(true);
  });

  it("a failed backup is recorded and raised, and never leaves a password in the message", async () => {
    const bad = backupUrl.replace(TEST_BACKUP_PASSWORD, "wrong-password").replace(/@127\.0\.0\.1:\d+/, "@127.0.0.1:1");
    await expect(runBackup(cfg, testMk(), bad, sys, null)).rejects.toThrow();
    const row = (await admin.query("SELECT status, error FROM backups ORDER BY started_at DESC LIMIT 1")).rows[0];
    expect(row.status).toBe("error");
    expect(String(row.error)).not.toContain("wrong-password");
  });

  it("prunes offsite copies older than 30 days and local copies older than 7", async () => {
    objects.set("seo-machine/2026-10/old.dump.enc", { body: Buffer.from("x"), meta: {}, modified: new Date(Date.now() - 40 * 86400_000) });
    objects.set("seo-machine/2026-12/new.dump.enc", { body: Buffer.from("x"), meta: {}, modified: new Date() });
    writeFileSync(join(localDir, "seo-old.dump.enc"), "x");
    utimesSync(join(localDir, "seo-old.dump.enc"), new Date(Date.now() - 9 * 86400_000), new Date(Date.now() - 9 * 86400_000));
    writeFileSync(join(localDir, "seo-new.dump.enc"), "x");
    const p = await pruneBackups(cfg, s3For(cfg));
    expect(p).toEqual({ offsite: 1, local: 1 });
    expect([...objects.keys()]).toEqual(["seo-machine/2026-12/new.dump.enc"]);
    rmSync(localDir, { recursive: true, force: true });
  });
});

describe("scheduler", () => {
  it("runs each task once per slot, at the right local time, and records it", async () => {
    let pings = 0;
    const deps = { cfg: { ...cfg, healthchecksUrl: "https://hc-ping.com/test-uuid" }, sys, mk: testMk(), backupUrl, alerter: null,
      fetchImpl: (async () => { pings++; return new Response("OK"); }) as any, log: () => {} };
    // data tasks (Phase 2) start in the background and are covered in data.test.ts; here only the core tasks
    const core = async (p: Promise<Record<string, string>>) => { const { ranks: _r, data: _d, speed: _s, ...rest } = await p; await settleDataTasks(); return rest; };
    // 02:00 in Los Angeles: heartbeat only
    const early = new Date("2026-12-17T10:00:00Z");
    expect(zonedParts(early, "America/Los_Angeles")).toMatchObject({ date: "2026-12-17", hour: 2, minute: 0 });
    expect(await core(tick(deps, early))).toEqual({ heartbeat: "ran" });
    expect(await core(tick(deps, early))).toEqual({ heartbeat: "skipped" });
    // 04:30: heartbeat, backup and purge are all due
    const late = new Date("2026-12-17T12:30:00Z");
    const r = await core(tick(deps, late));
    expect(r).toEqual({ heartbeat: "ran", backup: "ran", purge: "ran" });
    expect(await core(tick(deps, new Date("2026-12-17T12:31:00Z")))).toEqual({ heartbeat: "skipped", backup: "skipped", purge: "skipped" });
    expect(pings).toBe(2);
    expect(Object.keys(Object.fromEntries(objects))).toHaveLength(1);
    const runs = (await admin.query("SELECT task, status FROM scheduler_runs WHERE task IN ('heartbeat','backup','purge') ORDER BY started_at")).rows;
    expect(runs.filter((x) => x.task === "backup")).toEqual([{ task: "backup", status: "ok" }]);
  });

  it("purges prompts and outputs older than 90 days", async () => {
    await admin.query("INSERT INTO llm_calls (id, role, model, status, prompt_sha256) VALUES (1, 'writer', 'm', 'ok', 'x'), (2, 'writer', 'm', 'ok', 'y')");
    await admin.query("INSERT INTO llm_payloads (call_id, prompt, output, created_at) VALUES (1, '[]', 'old', now() - interval '91 days'), (2, '[]', 'new', now())");
    expect(await runTask({ cfg, sys, mk: testMk(), backupUrl, alerter: null, log: () => {} }, "purge", "test")).toBe("ran");
    expect((await admin.query("SELECT output FROM llm_payloads")).rows).toEqual([{ output: "new" }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM llm_calls")).rows[0].n).toBe(2); // the cost records stay
  });
});
