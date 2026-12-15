/**
 * Import the Phase 0 export of the v2 artifact (legacy/data/*.json) into Postgres.
 *
 * - Document ids are kept, so links between documents (asset -> client, keyword -> asset,
 *   page snapshot -> client) stay valid.
 * - Each file's SHA-256 must match legacy/data/MANIFEST.json before anything is written.
 * - Keywords marked "queued" become "new": the v2 queue lived only in the browser, so no job
 *   exists for them (the two Phase 0 warnings).
 * - Runs in one transaction; refuses to run on a database that already holds documents
 *   unless --replace is given (which first deletes everything it would import).
 * - Afterwards the documents are read back and compared with the export, field for field
 *   apart from the queued -> new change, and the counts are checked against the manifest.
 *
 * Usage: node dist/import-legacy.js [--dir legacy/data] [--replace] [--dry-run]
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type pg from "pg";
import { loadConfig } from "./config.js";
import { createDb, withTx } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { COLLECTIONS, putDocTx, type Collection } from "./repo/docs.js";

export interface ImportReport { counts: Record<string, number>; expected: Record<string, number>; queuedReset: string[]; mismatches: string[]; ok: boolean }

const ORDER: Collection[] = ["clients", "settings", "assets", "pages", "metrics", "audits"];

function stable(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v as any).sort().map((k) => JSON.stringify(k) + ":" + stable((v as any)[k])).join(",") + "}";
  return JSON.stringify(v);
}

export function readExport(dir: string): { manifest: any; docs: Record<Collection, Array<{ id: string; data: any }>> } {
  const manifest = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8"));
  const docs = {} as Record<Collection, Array<{ id: string; data: any }>>;
  for (const col of COLLECTIONS) {
    const raw = readFileSync(join(dir, `${col}.json`));
    const sha = createHash("sha256").update(raw).digest("hex");
    const want = manifest.collections?.[col]?.sha256;
    if (sha !== want) throw new Error(`${col}.json checksum ${sha.slice(0, 12)}… does not match MANIFEST.json ${String(want).slice(0, 12)}…; the export was changed`);
    const file = JSON.parse(raw.toString("utf8"));
    if (file.collection !== col) throw new Error(`${col}.json says it holds "${file.collection}"`);
    const list = Array.isArray(file.documents) ? file.documents : [];
    if (list.length !== file.count || list.length !== manifest.collections[col].count) throw new Error(`${col}: ${list.length} documents but the file/manifest say ${file.count}/${manifest.collections[col].count}`);
    docs[col] = list.map((d: any) => ({ id: String(d.id), data: d.data }));
  }
  return { manifest, docs };
}

/** The one intended change on import. */
export function normaliseClient(data: any, queuedReset: string[]): any {
  if (!Array.isArray(data?.keywords)) return data;
  return { ...data, keywords: data.keywords.map((k: any) => { if (k && k.status === "queued") { queuedReset.push(String(k.keyword)); return { ...k, status: k.assetId ? "done" : "new" }; } return k; }) };
}

export async function importLegacy(pool: pg.Pool, dir: string, opts: { replace?: boolean; dryRun?: boolean } = {}): Promise<ImportReport> {
  const { manifest, docs } = readExport(dir);
  const expected = Object.fromEntries(COLLECTIONS.map((c) => [c, manifest.collections[c].count]));
  const queuedReset: string[] = [];
  const prepared = {} as Record<Collection, Array<{ id: string; data: any }>>;
  for (const col of COLLECTIONS) prepared[col] = docs[col].map((d) => ({ id: d.id, data: col === "clients" ? normaliseClient(d.data, queuedReset) : d.data }));

  const existing = await pool.query("SELECT (SELECT count(*) FROM clients) + (SELECT count(*) FROM assets) + (SELECT count(*) FROM pages) + (SELECT count(*) FROM metrics) + (SELECT count(*) FROM audits) + (SELECT count(*) FROM settings WHERE id = 'house') AS n");
  if (Number(existing.rows[0].n) > 0 && !opts.replace) throw new Error("the database already holds documents; run with --replace to delete them and import again");
  if (opts.dryRun) return { counts: Object.fromEntries(COLLECTIONS.map((c) => [c, prepared[c].length])), expected, queuedReset, mismatches: [], ok: true };

  // one transaction: a failure part-way leaves the database as it was
  await withTx(pool, async (c) => {
    if (opts.replace) {
      await c.query("DELETE FROM jobs"); await c.query("DELETE FROM clients"); await c.query("DELETE FROM settings WHERE id = 'house'"); await c.query("DELETE FROM tombstones");
    }
    for (const col of ORDER) for (const d of prepared[col]) await putDocTx(c, col, d.id, d.data);
  });

  // read back and compare
  const counts: Record<string, number> = {}; const mismatches: string[] = [];
  for (const col of COLLECTIONS) {
    const r = await pool.query(`SELECT id, data FROM ${col}${col === "settings" ? " WHERE id = 'house'" : ""}`);
    counts[col] = r.rowCount ?? 0;
    if (counts[col] !== expected[col]) mismatches.push(`${col}: imported ${counts[col]}, export has ${expected[col]}`);
    const got = new Map(r.rows.map((x) => [x.id, x.data]));
    for (const d of prepared[col]) {
      const g = got.get(d.id);
      const strip = (o: any) => { const { id, ...rest } = o ?? {}; return rest; };
      if (!g) mismatches.push(`${col}/${d.id}: missing after import`);
      else if (stable(strip(g)) !== stable(strip(d.data))) mismatches.push(`${col}/${d.id}: differs after import`);
    }
  }
  return { counts, expected, queuedReset, mismatches, ok: mismatches.length === 0 };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dirArg = args.includes("--dir") ? args[args.indexOf("--dir") + 1] : null;
  const dir = resolve(dirArg ?? (existsSync("legacy/data") ? "legacy/data" : "/app/legacy/data"));
  const cfg = loadConfig();
  await runMigrations(cfg.databaseUrl);
  const { pool } = createDb(cfg.databaseUrl, 2);
  try {
    const rep = await importLegacy(pool, dir, { replace: args.includes("--replace"), dryRun: args.includes("--dry-run") });
    console.log(JSON.stringify(rep, null, 2));
    if (!rep.ok) process.exitCode = 1;
  } catch (e: any) {
    console.error("[import] failed:", e.message);
    process.exitCode = 1;
  } finally { await pool.end(); }
}
