/**
 * restore: download (or read) a backup, decrypt it, restore it into a scratch database and
 * check every table count against the backup's own record. The live database is never touched.
 *
 *   restore.sh                      newest offsite backup
 *   restore.sh <offsite key>        a specific offsite backup
 *   restore.sh --file <path>        a local backup file (/backups/...)
 *   add --keep to leave the scratch database "seo_restore_test" in place for inspection
 *
 * Needs DATABASE_ADMIN_URL (creates the scratch database) and MASTER_KEY (decrypts).
 */
import { readFileSync } from "node:fs";
import { loadConfig } from "./config.js";
import { MasterKey } from "./crypto/envelope.js";
import { fetchOffsite, latestOffsite, restoreToScratch, s3For } from "./backup.js";

async function main() {
  const args = process.argv.slice(2);
  const cfg = loadConfig();
  const mk = MasterKey.fromBase64(cfg.masterKey);
  const adminUrl = process.env.DATABASE_ADMIN_URL;
  if (!adminUrl) throw new Error("DATABASE_ADMIN_URL is not set");
  let data: Buffer; let expected: Record<string, number> | null = null; let source: string;
  const fi = args.indexOf("--file");
  if (fi >= 0) { source = args[fi + 1]; data = readFileSync(source); }
  else {
    const s3 = s3For(cfg);
    if (!s3) throw new Error("no offsite bucket is configured; use --file /backups/<file>");
    const key = args.find((a) => !a.startsWith("--")) ?? await latestOffsite(cfg, s3);
    if (!key) throw new Error("no backups found in the bucket");
    source = `${cfg.backup.bucket}/${key}`;
    ({ data, counts: expected } = await fetchOffsite(cfg, s3, key));
  }
  console.log(`Restoring ${source} (${(data.length / 1024 / 1024).toFixed(1)} MB) into a scratch database...`);
  const r = await restoreToScratch(mk, data, adminUrl, expected, "seo_restore_test", args.includes("--keep"));
  for (const [t, n] of Object.entries(r.counts)) console.log(`  ${t.padEnd(20)} ${String(n).padStart(8)}${expected && expected[t] !== undefined ? (expected[t] === n ? "  ok" : `  EXPECTED ${expected[t]}`) : ""}`);
  console.log(r.matches ? "Restore OK: every table count matches the backup's record." : "Restore finished, but some counts don't match (see above).");
  if (args.includes("--keep")) console.log("The scratch database seo_restore_test was kept for inspection.");
  if (!r.matches) process.exitCode = 1;
}

main().catch((e) => { console.error("Restore failed:", e.message); process.exit(1); });
