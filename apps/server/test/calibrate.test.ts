/** The calibration command end to end, against a local stand-in for OpenRouter. */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createKernel, reviewHelpers } from "@seo/kernel";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { importLegacy } from "../src/import-legacy.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { TEST_MASTER_KEY } from "./helpers/auth.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const LEGACY = join(resolve(HERE, "..", "..", ".."), "legacy", "data");
let svc: Services; let admin: pg.Pool; let fake: Server; let base = ""; let calls = 0;

beforeAll(async () => {
  svc = await startServices();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 2).pool;
  const app = createDb(svc.appUrl, 2).pool; await importLegacy(scoped(app, "all"), LEGACY); await app.end();
  const K = createKernel({ store: {} as any, sample: null });
  const crit: string[] = (K.Runner as any).CRIT;
  fake = createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      calls++;
      const review = { scores: Object.fromEntries(crit.map((c) => [c, 7.5])), overall: 7.5, issues: [], inventedClaims: [], missingFacts: [], clientFactsUsed: ["x"], verdict: "fine" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "```json\n" + JSON.stringify(review) + "\n```" }, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10000, completion_tokens: 1500, cost: 0.035 } })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
afterAll(async () => { fake?.close(); await admin?.end().catch(() => {}); await svc?.stop(); });

describe("calibration", () => {
  it("uses the pipeline's own validator and normaliser, taken from the verbatim v2 source", () => {
    const K = createKernel({ store: {} as any, sample: null });
    const { validateReview, normReview } = reviewHelpers(K);
    expect(validateReview(["human"])({ scores: {} })).toBe("missing score human");
    expect(normReview({ scores: { human: 11.26 }, issues: [{ criterion: "HUMAN", severity: "x" }] }, ["human"])).toMatchObject({ scores: { human: 10 }, issues: [{ criterion: "human", severity: "medium" }] });
  });

  it("re-reviews every scored asset, compares with the stored scores, records cost, and changes no asset", async () => {
    const before = (await admin.query("SELECT md5(string_agg(data::text, '' ORDER BY id)) AS h FROM assets")).rows[0].h;
    const out = await new Promise<{ code: number; text: string }>((res) => {
      const ch = spawn(process.execPath, ["--import", "tsx", join(HERE, "..", "src", "calibrate.ts"), "--yes"], {
        env: { ...process.env, DATABASE_URL: svc.appUrl, MASTER_KEY: TEST_MASTER_KEY, OPENROUTER_API_KEY: "test", OPENROUTER_BASE_URL: base, LLM_MODE: "live" },
      });
      let text = ""; ch.stdout.on("data", (d) => (text += d)); ch.stderr.on("data", (d) => (text += d));
      ch.on("close", (code) => res({ code: code ?? 1, text }));
    });
    expect(out.code, out.text).toBe(0);
    expect(out.text).toContain("Calibration for monetize-brands: 12 assets");
    expect(out.text).toContain("## Calibration report");
    expect(out.text).toMatch(/Assets compared: 12 of 12/);
    expect(calls).toBe(12);
    const spent = (await admin.query("SELECT count(*)::int AS n, sum(cost_usd)::float AS s FROM llm_calls WHERE client_id = 'monetize-brands'")).rows[0];
    expect(spent.n).toBe(12); expect(spent.s).toBeCloseTo(0.42, 5);
    expect((await admin.query("SELECT md5(string_agg(data::text, '' ORDER BY id)) AS h FROM assets")).rows[0].h).toBe(before);
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'calibration.run'")).rows[0].n).toBe(1);
  }, 120000);
});
