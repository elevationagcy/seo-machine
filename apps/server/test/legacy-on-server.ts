/**
 * Runs the legacy v2 Python suites, unchanged, against the server: the server-built page
 * served by the real API over HTTP, with a real worker (MockLLM), Postgres and Redis.
 * Each suite starts from an empty database, as each v2 suite started from an empty browser.
 *
 * Since Phase 1b every page needs a signed-in session. The suites can't sign in (they are
 * unchanged v2 files), so they reach the API through a small local proxy that adds a session
 * cookie for an owner account to each request. The proxy is test code only; the API itself
 * runs unchanged, with all of its checks (session, origin, row-level security).
 *
 * Usage: node --import tsx apps/server/test/legacy-on-server.ts [suite.py[:args]] ...
 * Writes docs/parity/run-<suite>-<args>.log per run and prints a summary line per run.
 */
import { execFileSync, fork, spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { makeUser, TEST_MASTER_KEY } from "./helpers/auth.js";
import { runMigrations } from "../src/db/migrate.js";
import { startServices, TEST_APP_PASSWORD } from "./helpers/services.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..");
const OUT = join(ROOT, "docs", "parity");
mkdirSync(OUT, { recursive: true });
execFileSync("node", [join(ROOT, "apps", "web", "build.mjs")], { stdio: "ignore" });

const runs = process.argv.slice(2).length ? process.argv.slice(2) : [
  "test_units.py", "test_units_v2.py", "test_null_caps.py", "test_fake_caps.py", "test_compat_v1.py",
  "test_e2e_mock.py:1280,light", "test_e2e_mock.py:375,light", "test_e2e_mock.py:1280,dark", "test_e2e_mock.py:375,dark",
  "test_e2e_v2.py:1280,light", "test_e2e_v2.py:375,light", "test_e2e_v2.py:1280,dark", "test_e2e_v2.py:375,dark",
];

const svc = await startServices();
const cfg = loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: "live", OPENROUTER_API_KEY: "", MASTER_KEY: TEST_MASTER_KEY });
let worker: ChildProcess | null = null;
const results: string[] = [];
try {
  for (const run of runs) {
    const [suite, argStr] = run.split(":");
    const args = argStr ? argStr.split(",") : [];
    await svc.resetDb(); await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
    // Parity is measured against v2 as it was, whose score target was 9.0. The owner's 8.0 (D-031)
    // is a setting, not a code change; with it, v2's scripted mock jobs stop a round earlier.
    { const a = createDb(svc.databaseUrl, 1); await a.pool.query("UPDATE settings SET data = jsonb_set(data, '{target}', '9') WHERE id = 'runner'"); await a.pool.end(); }
    const r0 = new Redis(svc.redisUrl); await r0.flushall(); r0.disconnect();
    const { pool } = createDb(svc.appUrl, 10);
    const redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 }); redis.on("error", () => {});
    const app = await buildApp({ cfg, pool, redis, webDist: join(ROOT, "apps", "web", "dist") });
    app.log.level = "warn";
    await app.listen({ host: "127.0.0.1", port: 0 });
    const apiPort = (app.server.address() as any).port;
    const owner = await makeUser(pool, "owner");
    // test-only proxy: adds the owner's session cookie, forwards everything else unchanged
    const proxy = createServer((req, res) => {
      const headers = { ...req.headers, cookie: [req.headers.cookie, `seo_session=${owner.token}`].filter(Boolean).join("; ") };
      const up = httpRequest({ host: "127.0.0.1", port: apiPort, method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
      up.on("error", () => { res.writeHead(502); res.end(); });
      req.pipe(up);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const port = (proxy.address() as any).port;
    worker = fork(join(HERE, "helpers", "worker-proc.ts"), [], { env: { ...process.env, DATABASE_URL: svc.appUrl, MASTER_KEY: TEST_MASTER_KEY, REDIS_URL: svc.redisUrl, LLM_MODE: "mock", OPENROUTER_API_KEY: "" }, execArgv: ["--import", "tsx"], stdio: "ignore" });
    // async: the API runs in this process and must keep serving while the suite runs
    const p = await new Promise<{ status: number | null; stdout: string; stderr: string }>((res) => {
      const ch = spawn("python3", [join(ROOT, "scripts", "run_legacy_suite.py"), "--page", `http://127.0.0.1:${port}/`, suite, ...args], { env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: "/opt/pw-browsers" } });
      let stdout = "", stderr = "";
      ch.stdout.on("data", (d) => (stdout += d)); ch.stderr.on("data", (d) => (stderr += d));
      const t = setTimeout(() => ch.kill("SIGKILL"), 600000);
      ch.on("close", (status) => { clearTimeout(t); res({ status, stdout, stderr }); });
    });
    const log = p.stdout + (p.stderr ? "\n--- stderr ---\n" + p.stderr : "");
    const name = `run-${suite.replace(/\.py$/, "")}${args.length ? "-" + args.join("-") : ""}.log`;
    writeFileSync(join(OUT, name), log.replaceAll(`127.0.0.1:${port}`, "127.0.0.1:PORT"));
    const pass = (log.match(/^PASS /gm) ?? []).length, fail = (log.match(/^FAIL /gm) ?? []).length;
    const line = `${run}: exit=${p.status} pass=${pass} fail=${fail}`;
    results.push(line); console.log(line);
    worker.kill("SIGKILL"); worker = null;
    proxy.close(); await app.close(); await pool.end(); redis.disconnect();
  }
} finally {
  worker?.kill("SIGKILL");
  await svc.stop();
}
writeFileSync(join(OUT, "summary-server.txt"), results.join("\n") + "\n");
