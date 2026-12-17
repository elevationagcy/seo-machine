/**
 * Nightly encrypted backups, copied offsite, and a tested restore (build prompt section 4).
 *
 * Backup: pg_dump (custom format) as the read-only role seo_backup -> encrypted on the fly
 * -> a local file in /backups (kept 7 days) -> uploaded to the S3-compatible bucket (Backblaze
 * B2 or Amazon S3; kept 30 days). Row counts of the main tables are recorded with it.
 *
 * Encryption: AES-256-GCM in 1 MiB chunks, with a key derived (HKDF-SHA256) from MASTER_KEY
 * and a random salt per file. Each chunk's nonce and associated data include its position and
 * whether it is the last chunk, so a reordered, altered or cut-short file fails to decrypt.
 * Restoring needs MASTER_KEY: that's why the owner keeps an offline copy of it (RUNBOOK).
 *
 * S3: the AWS SDK's newer automatic checksums are turned off (WHEN_REQUIRED), because
 * S3-compatible services such as Backblaze B2 reject the extra headers:
 *   https://docs.aws.amazon.com/sdkref/latest/guide/feature-dataintegrity.html
 *   https://www.backblaze.com/docs/cloud-storage-s3-compatible-api
 * Objects are deleted one at a time (DeleteObject), since DeleteObjects still adds a checksum.
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import pg from "pg";
import type { Config } from "./config.js";
import type { MasterKey } from "./crypto/envelope.js";
import { audit } from "./repo/audit.js";
import type { Alerter } from "./alerts.js";

const MAGIC = "SEOBK1\n";
const CHUNK = 1024 * 1024;
export const COUNT_TABLES = ["clients", "assets", "pages", "metrics", "audits", "jobs", "users", "audit_log", "llm_calls", "client_credentials"];

/** Connection for pg_dump/pg_restore with the password in the child's environment, not on its command line (visible in ps). */
function pgConn(url: string): { dbUrl: string; env: NodeJS.ProcessEnv } {
  const u = new URL(url); const pw = decodeURIComponent(u.password); u.password = "";
  return { dbUrl: u.toString(), env: { ...process.env, PGPASSWORD: pw } };
}
const pgBin = (name: string) => join(process.env.PG_BIN ?? (existsSync("/usr/lib/postgresql/16/bin") ? "/usr/lib/postgresql/16/bin" : "/usr/bin"), name);

function fileKey(mk: MasterKey, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", mk._raw(), salt, Buffer.from("seo-machine backup v1"), 32));
}
function nonce(prefix: Buffer, i: number): Buffer { const n = Buffer.alloc(12); prefix.copy(n, 0); n.writeUInt32BE(i, 8); return n; }
function aad(header: Buffer, i: number, last: boolean): Buffer { const b = Buffer.alloc(5); b.writeUInt32BE(i, 0); b[4] = last ? 1 : 0; return Buffer.concat([header, b]); }

/** Stream that encrypts everything written to it. */
export class EncryptStream extends Transform {
  private buf: Buffer[] = []; private len = 0; private i = 0; private header: Buffer; private key: Buffer; private prefix: Buffer;
  constructor(mk: MasterKey) {
    super();
    const salt = randomBytes(16); this.prefix = randomBytes(8);
    this.key = fileKey(mk, salt);
    const meta = JSON.stringify({ v: 1, kid: mk.id, salt: salt.toString("base64"), prefix: this.prefix.toString("base64"), chunk: CHUNK, createdAt: new Date().toISOString() });
    this.header = Buffer.from(MAGIC + meta + "\n", "utf8");
    this.push(this.header);
  }
  private emit1(chunk: Buffer, last: boolean) {
    const c = createCipheriv("aes-256-gcm", this.key, nonce(this.prefix, this.i));
    c.setAAD(aad(this.header, this.i, last));
    const ct = Buffer.concat([c.update(chunk), c.final()]);
    const len = Buffer.alloc(4); len.writeUInt32BE(ct.length, 0);
    this.push(Buffer.concat([len, ct, c.getAuthTag()]));
    this.i++;
  }
  _transform(data: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    this.buf.push(data); this.len += data.length;
    while (this.len > CHUNK) { // keep at least one byte back, so the last chunk is known at the end
      const all = Buffer.concat(this.buf); this.emit1(all.subarray(0, CHUNK), false);
      const rest = all.subarray(CHUNK); this.buf = [rest]; this.len = rest.length;
    }
    cb();
  }
  _flush(cb: TransformCallback) { this.emit1(Buffer.concat(this.buf), true); this.key.fill(0); cb(); }
}

/** Decrypts a whole backup file in memory (backups here are megabytes, not gigabytes). */
export function decryptBackup(mk: MasterKey, data: Buffer): Buffer {
  if (data.subarray(0, MAGIC.length).toString("utf8") !== MAGIC) throw new Error("not a SEO Machine backup file");
  const nl = data.indexOf(0x0a, MAGIC.length);
  const header = data.subarray(0, nl + 1);
  const meta = JSON.parse(data.subarray(MAGIC.length, nl).toString("utf8"));
  if (meta.v !== 1) throw new Error("unknown backup version");
  if (meta.kid !== mk.id) throw new Error(`this backup was made with master key ${meta.kid}; the key given is ${mk.id}`);
  const key = fileKey(mk, Buffer.from(meta.salt, "base64"));
  const prefix = Buffer.from(meta.prefix, "base64");
  const out: Buffer[] = []; let off = nl + 1; let i = 0; let sawLast = false;
  while (off < data.length) {
    if (sawLast) throw new Error("data after the final chunk");
    const len = data.readUInt32BE(off); off += 4;
    const ct = data.subarray(off, off + len); off += len;
    const tag = data.subarray(off, off + 16); off += 16;
    if (ct.length !== len || tag.length !== 16) throw new Error("backup is truncated");
    const last = off >= data.length;
    const d = createDecipheriv("aes-256-gcm", key, nonce(prefix, i), { authTagLength: 16 });
    d.setAAD(aad(header, i, last)); d.setAuthTag(tag);
    try { out.push(Buffer.concat([d.update(ct), d.final()])); } catch { throw new Error(`backup chunk ${i} failed its integrity check (altered, truncated or wrong key)`); }
    sawLast = last; i++;
  }
  if (!sawLast) throw new Error("backup is truncated");
  key.fill(0);
  return Buffer.concat(out);
}

export function s3For(cfg: Config): S3Client | null {
  const b = cfg.backup;
  if (!b.endpoint || !b.bucket || !b.keyId || !b.secret) return null;
  return new S3Client({
    endpoint: b.endpoint, region: b.region, forcePathStyle: true,
    credentials: { accessKeyId: b.keyId, secretAccessKey: b.secret },
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
}

async function tableCounts(url: string): Promise<Record<string, number>> {
  const c = new pg.Client({ connectionString: url }); await c.connect();
  try {
    const out: Record<string, number> = {};
    for (const t of COUNT_TABLES) out[t] = Number((await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);
    return out;
  } finally { await c.end(); }
}

export interface BackupResult { id: string; bytes: number; sha256: string; counts: Record<string, number>; localPath: string; offsiteKey: string | null }

/**
 * Take one backup. backupUrl: the seo_backup role's connection. sys: the app's system pool,
 * for the backups table and the audit log.
 */
export async function runBackup(cfg: Config, mk: MasterKey, backupUrl: string, sys: pg.Pool, alerter: Alerter | null, opts: { s3?: S3Client | null; now?: Date } = {}): Promise<BackupResult> {
  const now = opts.now ?? new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  const id = "bk_" + stamp;
  mkdirSync(cfg.backup.localDir, { recursive: true });
  const localPath = join(cfg.backup.localDir, `seo-${stamp}.dump.enc`);
  await sys.query("INSERT INTO backups (id, status, local_path) VALUES ($1, 'running', $2) ON CONFLICT (id) DO NOTHING", [id, localPath]);
  try {
    const counts = await tableCounts(backupUrl);
    const bc = pgConn(backupUrl);
    const dump = spawn(pgBin("pg_dump"), ["--format=custom", "--no-owner", "--no-acl", "--dbname", bc.dbUrl], { stdio: ["ignore", "pipe", "pipe"], env: bc.env });
    let stderr = ""; dump.stderr.on("data", (d) => (stderr += d));
    const exit = new Promise<number>((r) => dump.on("close", (c) => r(c ?? 1)));
    await pipeline(dump.stdout, new EncryptStream(mk), createWriteStream(localPath, { mode: 0o600 }));
    const code = await exit;
    if (code !== 0) throw new Error("pg_dump failed: " + stderr.trim().split("\n").slice(-2).join(" ").replace(/postgres(ql)?:\/\/[^@\s]*@/g, "postgres://***@"));
    const data = readFileSync(localPath);
    const sha256 = createHash("sha256").update(data).digest("hex");
    let offsiteKey: string | null = null;
    const s3 = opts.s3 === undefined ? s3For(cfg) : opts.s3;
    if (s3) {
      const key = `${cfg.backup.prefix}${now.toISOString().slice(0, 7)}/seo-${stamp}.dump.enc`;
      await s3.send(new PutObjectCommand({
        Bucket: cfg.backup.bucket!, Key: key, Body: data, ContentLength: data.length, ContentType: "application/octet-stream",
        Metadata: { sha256, counts: JSON.stringify(counts), kid: mk.id },
      }));
      offsiteKey = key;
    }
    await sys.query("UPDATE backups SET status = 'ok', finished_at = now(), bytes = $2, sha256 = $3, counts = $4, offsite_key = $5 WHERE id = $1", [id, data.length, sha256, counts, offsiteKey]);
    await audit(sys, { actorType: "system", action: "backup.done", target: id, outputs: { bytes: data.length, offsite: !!offsiteKey, counts }, contentSha256: sha256 });
    if (!s3 && alerter) await alerter.send("backup", "Backups are local only", "The nightly backup worked, but no offsite bucket is set up, so the only copy is on the server itself. Set up the bucket (RUNBOOK, Backups).", { dedupeKey: "backup:no-offsite", quietHours: 24 * 7 });
    return { id, bytes: data.length, sha256, counts, localPath, offsiteKey };
  } catch (e: any) {
    const m = String(e?.message ?? e).slice(0, 500);
    await sys.query("UPDATE backups SET status = 'error', finished_at = now(), error = $2 WHERE id = $1", [id, m]).catch(() => {});
    await audit(sys, { actorType: "system", action: "backup.failed", target: id, reason: m }).catch(() => {});
    if (alerter) await alerter.send("backup", "Backup failed", `The backup didn't complete: ${m}`, { dedupeKey: "backup:failed:" + now.toISOString().slice(0, 10), quietHours: 12 });
    throw e;
  }
}

/** Delete offsite copies older than keepDays and local copies older than keepLocalDays. */
export async function pruneBackups(cfg: Config, s3: S3Client | null, now = new Date()): Promise<{ offsite: number; local: number }> {
  let offsite = 0, local = 0;
  if (s3) {
    let token: string | undefined;
    do {
      const r = await s3.send(new ListObjectsV2Command({ Bucket: cfg.backup.bucket!, Prefix: cfg.backup.prefix, ContinuationToken: token }));
      for (const o of r.Contents ?? []) {
        if (o.Key && o.LastModified && now.getTime() - o.LastModified.getTime() > cfg.backup.keepDays * 86400_000) {
          await s3.send(new DeleteObjectCommand({ Bucket: cfg.backup.bucket!, Key: o.Key })); offsite++;
        }
      }
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
  }
  if (existsSync(cfg.backup.localDir)) {
    for (const f of readdirSync(cfg.backup.localDir)) {
      if (!/^seo-.*\.dump\.enc$/.test(f)) continue;
      const p = join(cfg.backup.localDir, f);
      if (now.getTime() - statSync(p).mtimeMs > cfg.backup.keepLocalDays * 86400_000) { unlinkSync(p); local++; }
    }
  }
  return { offsite, local };
}

/** The newest offsite backup's key (or null). */
export async function latestOffsite(cfg: Config, s3: S3Client): Promise<string | null> {
  let best: { key: string; t: number } | null = null; let token: string | undefined;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: cfg.backup.bucket!, Prefix: cfg.backup.prefix, ContinuationToken: token }));
    for (const o of r.Contents ?? []) if (o.Key?.endsWith(".dump.enc") && o.LastModified && (!best || o.LastModified.getTime() > best.t)) best = { key: o.Key, t: o.LastModified.getTime() };
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return best?.key ?? null;
}

export async function fetchOffsite(cfg: Config, s3: S3Client, key: string): Promise<{ data: Buffer; counts: Record<string, number> | null }> {
  const r = await s3.send(new GetObjectCommand({ Bucket: cfg.backup.bucket!, Key: key }));
  const data = Buffer.from(await r.Body!.transformToByteArray());
  const counts = r.Metadata?.counts ? JSON.parse(r.Metadata.counts) : null;
  if (r.Metadata?.sha256 && createHash("sha256").update(data).digest("hex") !== r.Metadata.sha256) throw new Error("downloaded backup doesn't match its recorded SHA-256");
  return { data, counts };
}

/**
 * Restore a backup into a scratch database and check every table count against the backup's
 * record. adminUrl: the database owner's connection (creates and drops the scratch database).
 * Never touches the live database.
 */
export async function restoreToScratch(mk: MasterKey, encrypted: Buffer, adminUrl: string, expected: Record<string, number> | null, scratchName = "seo_restore_test", keep = false): Promise<{ counts: Record<string, number>; matches: boolean; scratchUrl: string }> {
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(scratchName)) throw new Error("bad scratch database name");
  const plain = decryptBackup(mk, encrypted);
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  const u = new URL(adminUrl);
  if (u.pathname.replace("/", "") === scratchName) throw new Error("refusing to restore over the database in DATABASE_ADMIN_URL");
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${scratchName}`);
    await admin.query(`CREATE DATABASE ${scratchName}`);
  } finally { await admin.end(); }
  u.pathname = "/" + scratchName;
  const scratchUrl = u.toString();
  const rc = pgConn(scratchUrl);
  const r = spawn(pgBin("pg_restore"), ["--no-owner", "--no-acl", "--exit-on-error", "--dbname", rc.dbUrl], { stdio: ["pipe", "ignore", "pipe"], env: rc.env });
  let stderr = ""; r.stderr.on("data", (d) => (stderr += d));
  const exit = new Promise<number>((res) => r.on("close", (c) => res(c ?? 1)));
  r.stdin.end(plain);
  if ((await exit) !== 0) throw new Error("pg_restore failed: " + stderr.trim().split("\n").slice(-3).join(" "));
  const counts = await tableCounts(scratchUrl);
  const matches = !expected || COUNT_TABLES.every((t) => expected[t] === undefined || expected[t] === counts[t]);
  if (!keep) {
    const a2 = new pg.Client({ connectionString: adminUrl }); await a2.connect();
    try { await a2.query(`DROP DATABASE IF EXISTS ${scratchName}`); } finally { await a2.end(); }
  }
  return { counts, matches, scratchUrl };
}

export function readLocalBackup(path: string): Buffer { return readFileSync(path); }
