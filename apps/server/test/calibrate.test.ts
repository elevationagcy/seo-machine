/**
 * The calibration command (docs/SCORING-V3.md section 7), against a local stand-in for OpenRouter:
 * the plain run (spawned like the real command), --explain on a recorded run and on an older run
 * that stored only its model calls, a v3 run with repeats and the switch prompt, a budget stop,
 * and the pure statistics with exact expected numbers.
 */
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKernel, reviewHelpers } from "@seo/kernel";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { importLegacy } from "../src/import-legacy.js";
import { loadConfig } from "../src/config.js";
import { parseArgs, runCalibrate } from "../src/calibrate.js";
import { failedChecks, linkCalls, parseStoredOutput, promptDraft, promptKeyword, promptText, reviewKit } from "../src/calibration/records.js";
import {
  buildReport, chunkText, claimTotals, criterionMeans, fairBaseline, meanPairAbsDiff, noiseStats, overallWithoutAccuracyCap, sampleSd, topFailedChecks, v2Baseline, v2Spread,
  type AssetBaseline, type ReviewResult,
} from "../src/calibration/stats.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { TEST_MASTER_KEY } from "./helpers/auth.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const LEGACY = join(resolve(HERE, "..", "..", ".."), "legacy", "data");
const CRIT = ["grammar", "accuracy", "human", "seo", "aeo"];
const ACC_CAP = "overall capped at accuracy + 1 (accuracy below 8)";
let svc: Services; let admin: pg.Pool; let fake: Server; let base = ""; let calls = 0;
let keywords: string[] = [];
const hasV3 = (() => { try { return !!(createKernel({ scoring: "v3" } as any) as any).ScoringV3; } catch { return false; } })();
const V3_IDS: string[] = hasV3 ? ((createKernel({ scoring: "v3" } as any) as any).ScoringV3.CHECKS as any[]).map((c) => c.id) : [];

/** What the stand-in reviewer answers, given the prompt. Set per test. */
let respond: (prompt: string) => unknown = () => ({});
const v2Review = (scores: Record<string, number>, invented: string[] = []) => ({ scores, overall: 7, issues: [], inventedClaims: invented, missingFacts: [], clientFactsUsed: ["a", "b", "c"], verdict: "fine" });
const all = (n: number) => Object.fromEntries(CRIT.map((c) => [c, n]));
const CAPPED = { grammar: 7, accuracy: 5, human: 7, seo: 7, aeo: 7 };

beforeAll(async () => {
  svc = await startServices();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 2).pool;
  const app = createDb(svc.appUrl, 2).pool; await importLegacy(scoped(app, "all"), LEGACY); await app.end();
  keywords = (await admin.query("SELECT data->>'keyword' AS k FROM assets ORDER BY 1")).rows.map((r) => r.k);
  fake = createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      calls++;
      const prompt = String(JSON.parse(b).messages[0].content);
      const review = respond(prompt);
      const content = typeof review === "string" ? review : "```json\n" + JSON.stringify(review) + "\n```";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10000, completion_tokens: 1500, cost: 0.035 } })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
afterAll(async () => { fake?.close(); await admin?.end().catch(() => {}); await svc?.stop(); });
beforeEach(() => { calls = 0; });

const liveEnv = () => ({ ...process.env, DATABASE_URL: svc.appUrl, MASTER_KEY: TEST_MASTER_KEY, OPENROUTER_API_KEY: "test", OPENROUTER_BASE_URL: base, LLM_MODE: "live" });
/** Run calibrate in this process with scripted answers and a pretend terminal. */
async function calibrate(argv: string[], answers: { isTTY?: boolean; answer?: string } = {}) {
  const lines: string[] = []; const questions: string[] = [];
  const r = await runCalibrate(argv, {
    cfg: loadConfig(liveEnv()), isTTY: answers.isTTY ?? false, out: (l) => lines.push(l),
    ask: async (q) => { questions.push(q); return answers.answer ?? "y"; },
  });
  return { ...r, text: lines.join("\n"), questions };
}
const firstFour = () => new Set(keywords.slice(0, 4));

describe("calibration run", () => {
  it("uses the pipeline's own validator and normaliser, taken from the verbatim v2 source", () => {
    const K = createKernel({ store: {} as any, sample: null });
    const { validateReview, normReview } = reviewHelpers(K);
    expect(validateReview(["human"])({ scores: {} })).toBe("missing score human");
    expect(normReview({ scores: { human: 11.26 }, issues: [{ criterion: "HUMAN", severity: "x" }] }, ["human"])).toMatchObject({ scores: { human: 10 }, issues: [{ criterion: "human", severity: "medium" }] });
  });

  it("plain run: re-reviews every scored asset, prints both baselines and the target from the settings, records every review, changes no asset", async () => {
    const capped = firstFour();
    respond = (p) => (capped.has(promptKeyword(promptText([{ role: "user", content: p }])) ?? "") ? v2Review(CAPPED, ["Invented claim one about results", "A very long invented claim ".repeat(12)]) : v2Review(all(7.5)));
    const before = (await admin.query("SELECT md5(string_agg(data::text, '' ORDER BY id)) AS h FROM assets")).rows[0].h;
    const out = await new Promise<{ code: number; text: string }>((res) => {
      const ch = spawn(process.execPath, ["--import", "tsx", join(HERE, "..", "src", "calibrate.ts"), "--yes"], { env: liveEnv() });
      let text = ""; ch.stdout.on("data", (d) => (text += d)); ch.stderr.on("data", (d) => (text += d));
      ch.on("close", (code) => res({ code: code ?? 1, text }));
    });
    expect(out.code, out.text).toBe(0);
    expect(out.text).toContain("Calibration for monetize-brands: 12 assets, one review call each, scoring v2");
    expect(out.text).toContain("Estimated cost: about $0.78");
    expect(out.text).toContain("## Calibration report");
    expect(out.text).toMatch(/Assets compared: 12 of 12/);
    expect(out.text).toContain("- v2 kept (best of 4 reviews): 7.14");
    expect(out.text).toContain("- v2 all rounds: 6.56");
    expect(out.text).toContain("- New mean (v2, 12 reviews): 7.00");
    expect(out.text).toContain("a fresh single review of the same text is expected to come out lower");
    expect(out.text).toContain('Reviews that hit "overall capped at accuracy + 1": 4 of 12 (v2 stored rounds: 18 of 48)');
    expect(out.text).toContain("Noise is n/a");
    expect(out.text).toMatch(/Verdict: .*the 8\.0 target/);
    expect(out.text).not.toContain("9.0");
    expect(calls).toBe(12);
    const spent = (await admin.query("SELECT count(*)::int AS n, sum(cost_usd)::float AS s FROM llm_calls WHERE client_id = 'monetize-brands'")).rows[0];
    expect(spent.n).toBe(12); expect(spent.s).toBeCloseTo(0.42, 5);
    expect((await admin.query("SELECT md5(string_agg(data::text, '' ORDER BY id)) AS h FROM assets")).rows[0].h).toBe(before);
    const run = (await admin.query("SELECT actor_type, actor_id, cost_usd::float AS c, outputs FROM audit_log WHERE action = 'calibration.run'")).rows;
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ actor_type: "system", actor_id: "cli" });
    expect(run[0].c).toBeCloseTo(0.42, 5);
    expect(run[0].outputs).toMatchObject({ scoring: "v2", repeat: 1, complete: true, reviewsDone: 12, reviewsPlanned: 12, n: 12 });
    expect(run[0].outputs.report.join("")).toContain("### Fair baseline"); // the whole report, kept within the audit log's 500-character strings
    for (const chunk of run[0].outputs.report) expect(chunk.length).toBeLessThanOrEqual(500);
    const recs = (await admin.query("SELECT target, outputs FROM audit_log WHERE action = 'calibration.review' ORDER BY id")).rows;
    expect(recs).toHaveLength(12);
    expect(new Set(recs.map((r) => r.outputs.runId))).toEqual(new Set([run[0].outputs.runId]));
    const one = recs.find((r) => capped.has(r.outputs.keyword))!.outputs;
    expect(one.reviews).toHaveLength(1);
    expect(one.reviews[0]).toMatchObject({ repeat: 1, ok: true, overall: 6, accuracyCap: true, scores: CAPPED, costUsd: 0.035 });
    expect(one.reviews[0].callIds).toHaveLength(1);
    expect(one.legacy.rounds).toHaveLength(4);
  }, 120000);

  it("--explain on a run with the saved record: per asset scores, the cap, the invented claims; then the summary (no AI calls)", async () => {
    const r = await calibrate(["--explain"]);
    expect(calls).toBe(0);
    expect(r.code).toBe(0);
    expect(r.text).toMatch(/Source: the run's saved record \(run cal_\w+\)\. Scoring: v2\./);
    const kw = keywords[0];
    const sec = r.text.split("### ").find((s) => s.includes(`. ${kw}\n`))!;
    expect(sec).toContain("- New overall: 6.0  ·  grammar 7, accuracy 5, human 7, seo 7, aeo 7");
    expect(sec).toContain("Capped at accuracy + 1: yes");
    expect(sec).toContain("Invented claims listed (2):");
    expect(sec).toContain("1. Invented claim one about results");
    const long = sec.split("\n").find((l) => l.trim().startsWith("2. "))!;
    expect(long.trim().length).toBeLessThanOrEqual(163); expect(long.endsWith("…")).toBe(true);
    const other = r.text.split("### ").find((s) => s.includes(`. ${keywords[11]}\n`))!;
    expect(other).toContain("Capped at accuracy + 1: no");
    expect(other).toContain("Invented claims listed: none");
    expect(r.text).toContain("- Reviews with accuracy 5 or lower: 4 of 12");
    expect(r.text).toContain('- Reviews that hit "overall capped at accuracy + 1": 4 of 12');
    expect(r.text).toContain("| accuracy | 6.67 |");
    expect(r.text).toContain("Conclusion: 4 of 12 reviews were held at accuracy + 1 by the cap; without it the new mean would be 7.20 instead of 7.00, so the cap alone accounts for the whole 0.14-point gap to the legacy kept mean (7.14).");
  }, 60000);

  it("--explain on an older run that stored only its model calls: links by text, then keyword; reports unreadable and missing records", async () => {
    const sys = scoped(admin, "all");
    const assets = (await admin.query("SELECT id, data FROM assets WHERE client_id = 'monetize-brands'")).rows.map((r) => ({ ...r.data, id: r.id }))
      .sort((a, b) => a.keyword.localeCompare(b.keyword));
    const client = (await admin.query("SELECT data FROM clients WHERE id = 'monetize-brands'")).rows[0].data;
    const kit = reviewKit(createKernel({ sample: null }), { client, clientId: "monetize-brands", assets, settings: null });
    const insertCall = async (o: { prompt?: string; output?: string; status?: string; payload?: boolean }) => {
      const id = (await sys.query("INSERT INTO llm_calls (client_id, job_id, role, model, status, cost_usd, prompt_sha256) VALUES ('monetize-brands', NULL, 'reviewer', 'm', $1, 0, 'x') RETURNING id", [o.status ?? "ok"])).rows[0].id;
      if (o.payload !== false) await sys.query("INSERT INTO llm_payloads (call_id, prompt, output) VALUES ($1, $2, $3)", [id, JSON.stringify([{ role: "user", content: o.prompt ?? "" }]), o.output ?? ""]);
      return Number(id);
    };
    const fenced = (v: unknown) => "Here it is:\n```json\n" + JSON.stringify(v) + "\n```";
    // 0: a first reply that failed validation (calibrate retried), then the good one
    await insertCall({ prompt: kit.prompt(assets[0]), output: fenced({ nope: 1 }) });
    for (let i = 0; i < 8; i++) await insertCall({ prompt: kit.prompt(assets[i]), output: fenced(i < 3 ? v2Review({ grammar: 7, accuracy: 4, human: 7, seo: 7, aeo: 7 }, [`made-up fact ${i}`]) : v2Review(all(7.5))) });
    await insertCall({ prompt: kit.prompt(assets[8]), output: "Sorry, I can't do that {" });              // unparseable
    const lost = await insertCall({ prompt: kit.prompt(assets[9]), payload: false });                    // payload purged
    const changed = { ...assets[10], final: { ...assets[10].final, markdown: assets[10].final.markdown + "\n\nOne more closing line." } };
    await insertCall({ prompt: kit.prompt(changed), output: fenced(v2Review(all(7.5))) });              // text changed since: keyword only
    await insertCall({ prompt: kit.prompt(assets[11]), status: "error" });                               // a failed call
    await sys.query("INSERT INTO audit_log (actor_type, action, client_id, outputs) VALUES ('system', 'calibration.run', 'monetize-brands', $1)", [{ n: 12, verdict: "old-style entry" }]);

    const r = await calibrate(["--explain"]);
    expect(calls).toBe(0);
    expect(r.text).toContain("Source: the stored model calls (this run is older than the saved record). Linked by the exact text reviewed: 8; by keyword only: 1; not available: 3. Scoring: v2.");
    const sec = (kw: string) => r.text.split("### ").find((s) => s.includes(`. ${kw}\n`))!;
    expect(sec(assets[0].keyword)).toContain("- New overall: 5.0  ·  grammar 7, accuracy 4, human 7, seo 7, aeo 7");
    expect(sec(assets[0].keyword)).toContain("Capped at accuracy + 1: yes");
    expect(sec(assets[0].keyword)).toContain("1. made-up fact 0");
    expect(sec(assets[0].keyword).match(/New overall/g)).toHaveLength(1);
    expect(sec(assets[5].keyword)).toContain("- New overall: 7.5");
    expect(sec(assets[8].keyword)).toContain("record not available (1 stored reply could not be read)");
    expect(sec(assets[9].keyword)).toContain("record not available (no stored review found for this asset in that run)");
    expect(sec(assets[10].keyword)).toContain("(linked by keyword; the stored copy of the reviewed text was used for re-scoring)");
    expect(sec(assets[10].keyword)).toContain("- New overall: 7.5");
    expect(sec(assets[11].keyword)).toContain("record not available");
    expect(r.text).toContain("- Reviews with accuracy 5 or lower: 3 of 9");
    expect(r.text).toContain('- Reviews that hit "overall capped at accuracy + 1": 3 of 9');
    expect(r.text).toContain(`call ${lost} not linked to an asset: payload no longer stored`);
    expect(r.text).toContain("1 call in that run failed and stored no review.");
    expect(r.text).toMatch(/Conclusion: 3 of 9 reviews were held at accuracy \+ 1 by the cap; without it the new mean would be 7.13 instead of 6.67/);
  }, 60000);

  /**
   * A v3-shaped review that is also a valid v2 review, so these tests run whether or not the
   * kernel's v3 is present. h1 fails, s4 is partial; one claim quotes the first line of the page
   * (so it is found in the text), the other quotes nothing in the page.
   */
  const unionReview = (p: string) => {
    const draft = promptDraft(p) ?? "";
    // the first line of the page's markdown, without its heading mark: text that is in every draft
    const h1 = (draft.split("===FIELD:markdown===\n")[1] ?? "").split("\n").find((l) => l.trim())?.replace(/^#+\s*/, "").trim() ?? "";
    const flagged = (id: string) => id === "h1" || id === "s4";
    return {
      ...v2Review(all(7.5)),
      checks: V3_IDS.map((id) => ({ id, grade: id === "h1" ? "fail" : id === "s4" ? "partial" : "pass", quote: flagged(id) ? h1 : "the passage that earns this pass", fix: flagged(id) ? "fix it" : "" })),
      claims: [{ quote: h1, class: "fabricated", why: "not in the profile", fix: "cut it" }, { quote: "this sentence is nowhere in the page", class: "unsupported", why: "x", fix: "y" }],
      otherIssues: [],
    };
  };

  it("--scoring v3 with repeats: two reviews per text, noise figures, then the switch prompt merges the setting and audits it", async () => {
    respond = unionReview;
    await admin.query("UPDATE settings SET data = '{\"target\": 8.5, \"maxRounds\": 4}' WHERE id = 'runner'");
    const r = await calibrate(["--scoring", "v3"], { isTTY: true, answer: "y" });
    expect(r.code).toBe(0);
    expect(r.text).toContain("Calibration for monetize-brands: 12 assets, 2 review calls each, scoring v3");
    expect(r.text).toContain("Estimated cost: about $1.68 (2 × 12 reviews × $0.070).");
    expect(calls).toBe(24);
    expect(r.complete).toBe(true);
    expect(r.text).toContain("Reviews: 24 of 24 (2 per text)");
    expect(r.text).toContain("| Mean within-asset standard deviation | 0.00 |"); // the same answer twice: no noise
    expect(r.text).toContain("| Mean absolute difference between repeat reviews | 0.00 | n/a |");
    expect(r.text).toContain("### Checks failed most often");
    expect(r.text).toContain("the 8.5 target");
    expect(r.questions).toEqual(["Go ahead? (y/N) ", "\nSwitch the machine to v3 scoring now? (y/N) "]);
    expect(r.switched).toBe(true);
    expect(r.text).toContain("To switch back: Account page, Scoring method, choose v2, Save.");
    expect((await admin.query("SELECT data FROM settings WHERE id = 'runner'")).rows[0].data).toEqual({ target: 8.5, maxRounds: 4, scoring: "v3" });
    const a = (await admin.query("SELECT actor_type, actor_id, inputs FROM audit_log WHERE action = 'runner.scoring.changed'")).rows;
    expect(a).toEqual([{ actor_type: "system", actor_id: "cli", inputs: { from: { scoring: "v2" }, to: { scoring: "v3" } } }]);
    const run = (await admin.query("SELECT outputs FROM audit_log WHERE action = 'calibration.run' ORDER BY id DESC LIMIT 1")).rows[0].outputs;
    expect(run).toMatchObject({ scoring: "v3", repeat: 2, complete: true, reviewsDone: 24 });
    if (hasV3) {
      // with the kernel's v3: the ledger and the checklist come through into the report and the record
      expect(r.text).toContain("Verified fabricated claims: 24; verified unsupported claims: 0; stretches (low risk, not blocking): 0; unverified claims (quote not found in the text, not scored): 24");
      expect(r.text).toContain("Reviews with no open claims (openClaims = 0): 0 of 24");
      expect(r.text).toMatch(/\| h1 \| No AI tells: .* \| 24 \| 0 \| 24 \|/);
      expect(r.text).toMatch(/\| s4 \| Specific to this keyword: .* \| 0 \| 24 \| 24 \|/);
      const rec = (await admin.query("SELECT outputs FROM audit_log WHERE action = 'calibration.review' AND outputs->>'runId' = $1 LIMIT 1", [run.runId])).rows[0].outputs;
      expect(rec.reviews).toHaveLength(2);
      expect(rec.reviews[0].openClaims).toBe(1);
      expect(rec.reviews[0].claims.map((c: any) => [c.class, c.verified])).toEqual([["fabricated", true], ["unsupported", false]]);
      expect(rec.reviews[0].failedChecks.map((c: any) => [c.id, c.grade])).toEqual([["h1", "fail"], ["s4", "partial"]]);
      // and --explain reads it back, claims listed with their class
      const ex = await calibrate(["--explain"]);
      expect(ex.text).toContain("Scoring: v3.");
      expect(ex.text).toMatch(/1\. \[fabricated\] .*\(not in the profile\)/);
      expect(ex.text).toContain("[quote not found in the text]");
      expect(ex.text).toContain("open claims: 1");
      // the stored replies are scored again with the rules installed now, without any AI call
      expect(ex.text).toMatch(/With today's scoring rules: overall \d/);
      expect(ex.text).toContain("Claims: 1 fabricated, 0 unsupported, 0 stretch, 1 unverified");
      expect(ex.text).toContain("Checks not passed (2): h1 fail, s4 partial");
      expect(ex.text).toMatch(/With today's scoring rules, the same \d+ stored reviews? average/);
    }
  }, 120000);

  it("asks nothing about switching after --yes, when not at a terminal, or when the answer is no", async () => {
    await admin.query("UPDATE settings SET data = '{\"target\": 8, \"maxRounds\": 3}' WHERE id = 'runner'");
    const a = await calibrate(["--scoring", "v3", "--repeat", "1", "--yes"], { isTTY: true });
    expect(a.questions).toEqual([]);
    const b = await calibrate(["--scoring", "v3", "--repeat", "1"], { isTTY: false });
    expect(b.questions).toEqual(["Go ahead? (y/N) "]);
    const c = await calibrate(["--scoring", "v3", "--repeat", "1"], { isTTY: true, answer: "" });
    expect(c.questions).toEqual(["Go ahead? (y/N) "]); // an empty answer to "Go ahead?" cancels
    expect(c.text).toContain("Cancelled.");
    expect((await admin.query("SELECT data FROM settings WHERE id = 'runner'")).rows[0].data).toEqual({ target: 8, maxRounds: 3 });
  }, 120000);

  it("a budget reached mid-run stops cleanly: partial report, saved records, no switch prompt", async () => {
    respond = unionReview;
    await admin.query("UPDATE settings SET data = '{\"target\": 8, \"maxRounds\": 3}' WHERE id = 'runner'");
    const spent = Number((await admin.query("SELECT coalesce(sum(cost_usd), 0)::float AS s FROM llm_calls WHERE client_id = 'monetize-brands'")).rows[0].s);
    await admin.query("INSERT INTO settings (id, data) VALUES ('budgets', $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data", [{ llmTotalMonthUsd: 1000, llmPerClientMonthUsd: spent + 0.06, llmPerJobUsd: 1.5, dataTotalMonthUsd: 150, dataPerClientMonthUsd: 50 }]);
    const r = await calibrate(["--scoring", "v3", "--repeat", "2"], { isTTY: true, answer: "y" });
    expect(r.code).toBe(0);
    expect(calls).toBe(2); // the third call is refused by the budget before it is made
    expect(r.complete).toBe(false);
    expect(r.switched).toBe(false);
    expect(r.questions).toEqual(["Go ahead? (y/N) "]);
    expect(r.text).toContain("**Stopped early:** Paused: this client's monthly AI budget");
    expect(r.text).toContain("Reviews: 2 of 24 (2 per text). Assets compared: 1 of 12.");
    expect(r.text).toContain("so these figures are partial");
    const run = (await admin.query("SELECT outputs FROM audit_log WHERE action = 'calibration.run' ORDER BY id DESC LIMIT 1")).rows[0].outputs;
    expect(run).toMatchObject({ complete: false, reviewsDone: 2, reviewsPlanned: 24 });
    expect(run.stoppedBy).toMatch(/budget/);
    const recs = (await admin.query("SELECT outputs FROM audit_log WHERE action = 'calibration.review' AND outputs->>'runId' = $1 ORDER BY id", [run.runId])).rows.map((x) => x.outputs);
    expect(recs).toHaveLength(2);
    expect(recs[0].reviews.map((x: any) => x.ok)).toEqual([true, true]);
    expect(recs[1].reviews.map((x: any) => x.ok)).toEqual([false]);
    expect((await admin.query("SELECT data FROM settings WHERE id = 'runner'")).rows[0].data).toEqual({ target: 8, maxRounds: 3 });
    // --explain on the stopped run shows what was done
    const ex = await calibrate(["--explain"]);
    expect(ex.text).toContain("record not available (the run stopped before this asset)");
    expect(ex.text).toContain("no review completed for this asset in that run");
    await admin.query("DELETE FROM settings WHERE id = 'budgets'");
  }, 120000);
});

/* ---------------- pure functions, exact numbers ---------------- */

const baseA: AssetBaseline = { assetId: "A", keyword: "alpha", kept: 7.0, keptScores: { grammar: 8, accuracy: 7, human: 6.5, seo: 7, aeo: 6.5 }, rounds: [7, 6, 6.6, 6], roundCaps: 2 };
const baseB: AssetBaseline = { assetId: "B", keyword: "beta", kept: 7.6, keptScores: { grammar: 8, accuracy: 8, human: 7, seo: 7.5, aeo: 7.5 }, rounds: [7.3, 6, 7.6, 7.4], roundCaps: 1 };
const rv = (assetId: string, repeat: number, overall: number, scores: Record<string, number>, extra: Partial<ReviewResult> = {}): ReviewResult =>
  ({ assetId, keyword: assetId === "A" ? "alpha" : "beta", scoring: "v2", repeat, ok: true, overall, scores, caps: [], accuracyCap: false, ...extra });
const cappedA = rv("A", 1, 6.0, CAPPED, { caps: [ACC_CAP], accuracyCap: true });
const reportInput = (reviews: ReviewResult[], repeat: number) => ({
  date: "2026-12-17", clientId: "c", scoring: "v2" as const, repeat, model: "m", reasoning: "high", target: 8, criteria: CRIT, bases: [baseA, baseB], reviews, catalogue: [], costUsd: 0.26, stoppedBy: null,
});

describe("calibration statistics", () => {
  it("parses the options and refuses bad ones", () => {
    expect(parseArgs([])).toEqual({ clientId: "monetize-brands", yes: false, explain: false, scoring: null, repeat: null, limit: null });
    expect(parseArgs(["--client", "x", "--scoring", "v3", "--repeat", "5", "--yes"])).toEqual({ clientId: "x", yes: true, explain: false, scoring: "v3", repeat: 5, limit: null });
    expect(parseArgs(["--limit", "3"]).limit).toBe(3);
    expect(() => parseArgs(["--limit", "0"])).toThrow(/--limit/);
    expect(() => parseArgs(["--repeat", "6"])).toThrow(/1 to 5/);
    expect(() => parseArgs(["--repeat", "0"])).toThrow(/1 to 5/);
    expect(() => parseArgs(["--repeat", "1.5"])).toThrow(/1 to 5/);
    expect(() => parseArgs(["--scoring", "v4"])).toThrow(/v2 or v3/);
    expect(() => parseArgs(["--scoring"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--explian"])).toThrow(/unknown option/);
  });

  it("sample SD, pairwise differences, v2 baseline from an asset's history", () => {
    expect(sampleSd([6, 7])).toBeCloseTo(Math.SQRT1_2, 10);
    expect(sampleSd([7])).toBeNaN();
    expect(meanPairAbsDiff([6, 7, 9])).toBeCloseTo(2, 10); // (1 + 3 + 2) / 3
    const asset = { id: "A", keyword: "alpha", after: 7, bestRound: 0, history: [
      { round: 0, overall: 7, scores: { accuracy: 7 }, caps: [] }, { round: 1, overall: 6, caps: [ACC_CAP] },
      { kind: "original", overall: 4.4 }, { round: 2, overall: null },
    ] };
    expect(v2Baseline(asset)).toEqual({ assetId: "A", keyword: "alpha", kept: 7, keptScores: { accuracy: 7 }, rounds: [7, 6], roundCaps: 1 });
    expect(v2Baseline({ id: "X", after: 6.5, history: [] }).kept).toBe(6.5);
    expect(fairBaseline([baseA, baseB])).toEqual({ kept: 7.3, allRounds: 6.7375, rounds: 8, bestOf: "4", roundCaps: 3 });
    expect(fairBaseline([baseA, { ...baseB, rounds: [7, 7] }]).bestOf).toBe("2-4");
  });

  it("--repeat 2: noise, caps and the verdict, with exact numbers", () => {
    const reviews = [cappedA, rv("A", 2, 7.0, all(7)), rv("B", 1, 7.0, all(7)), rv("B", 2, 7.0, all(7))];
    const n = noiseStats(reviews);
    expect(n.assets).toBe(2);
    expect(n.meanSd).toBeCloseTo(Math.SQRT1_2 / 2, 10);
    expect(n.meanAbsDiff).toBeCloseTo(0.5, 10);
    expect(v2Spread([baseA, baseB]).meanSd).toBeCloseTo((Math.sqrt(0.24) + Math.sqrt(1.5875 / 3)) / 2, 10);
    expect(overallWithoutAccuracyCap(cappedA, CRIT)).toBe(6.6);
    expect(overallWithoutAccuracyCap({ ...cappedA, caps: [ACC_CAP, "overall capped at 8 (fewer than 3 client facts)"], scores: all(9), overall: 9 }, CRIT)).toBe(8);
    const r = buildReport(reportInput(reviews, 2));
    const md = r.markdown;
    expect(md).toContain("Scoring: v2. Reviewer: m, reasoning high. Reviews: 4 of 4 (2 per text). Assets compared: 2 of 2. Cost: $0.26.");
    expect(md).toContain("| Mean legacy score | 7.30 |");
    expect(md).toContain("| Mean new score | 6.75 |");
    expect(md).toContain("| Mean difference (new - legacy) | -0.55 |");
    expect(md).toContain("| Largest difference | 0.60 |");
    expect(md).toContain("| Correlation | 1.00 |");
    expect(md).toContain("- v2 kept (best of 4 reviews): 7.30");
    expect(md).toContain("- v2 all rounds: 6.74");
    expect(md).toContain("- New mean (v2, 4 reviews): 6.75");
    expect(md).toContain("| Mean within-asset standard deviation | 0.35 | 0.61 |");
    expect(md).toContain("| Mean absolute difference between repeat reviews | 0.50 | n/a |");
    expect(md).not.toContain("Noise is n/a");
    expect(md).toContain('- Reviews that hit "overall capped at accuracy + 1": 1 of 4 (v2 stored rounds: 3 of 8)');
    expect(md).toContain("- Reviews with accuracy 5 or lower: 1 of 4");
    expect(md).toContain("| accuracy | 6.50 | 7.50 |");
    expect(md).not.toContain("### Checks failed most often"); // v3 only
    expect(r.verdict).toBe(
      "The new mean is 6.75 (scoring v2, 4 reviews of 2 texts): +0.01 against the mean of all v2 rounds (6.74) and -0.55 against the v2 kept mean (7.30). " +
      "1 of 4 reviews were held at accuracy + 1 by the cap (v2 stored rounds: 3 of 8); without that cap the new mean would be 6.90. " +
      "Repeat reviews of the same text differed by 0.50 on average (mean standard deviation 0.35); v2's spread across its stored rounds was 0.61, an upper bound, so the noise measured here is below that upper bound. " +
      "0 of 2 texts averaged at or above the 8.0 target. Too few results to judge whether the reviewer scores like v2.");
    expect(r.complete).toBe(true);
    expect(r.summary).toMatchObject({ reviewsDone: 4, reviewsPlanned: 4, complete: true, newMean: 6.75, reachedTarget: 0 });
  });

  it("--repeat 1: noise is n/a, v2's upper bound is still shown", () => {
    const r = buildReport(reportInput([cappedA, rv("B", 1, 7.0, all(7))], 1));
    expect(r.markdown).toContain("| Mean within-asset standard deviation | n/a | 0.61 |");
    expect(r.markdown).toContain("| Mean absolute difference between repeat reviews | n/a | n/a |");
    expect(r.markdown).toContain("Noise is n/a: it needs at least two reviews of the same text");
    expect(r.verdict).not.toContain("Repeat reviews");
    expect(r.summary.noise.assets).toBe(0);
  });

  it("a failed review and a stopped run: incomplete, partial figures", () => {
    const failed: ReviewResult = { assetId: "B", keyword: "beta", scoring: "v2", repeat: 1, ok: false, error: "budget" };
    const r = buildReport({ ...reportInput([cappedA, failed], 1), stoppedBy: "Paused: budget reached." });
    expect(r.complete).toBe(false);
    expect(r.markdown).toContain("Reviews: 1 of 2 (1 per text). Assets compared: 1 of 2.");
    expect(r.markdown).toContain("**Stopped early:** Paused: budget reached.");
    expect(r.verdict).toContain("The run stopped early (1 of 2 reviews done), so these figures are partial.");
  });

  it("v3: claims ledger totals, most-failed checks, criterion means", () => {
    const claim = (cls: string, verified: boolean, duplicate = false) => ({ quote: "q", class: cls, why: "", fix: "", verified, ...(duplicate ? { duplicate } : {}) });
    const r1 = rv("A", 1, 6, all(6), { scoring: "v3", openClaims: 2, claims: [claim("fabricated", true), claim("unsupported", true), claim("fabricated", false), claim("fabricated", true, true)],
      failedChecks: [{ id: "h1", grade: "fail", quote: "", fix: "" }, { id: "s4", grade: "partial", quote: "", fix: "" }] });
    const r2 = rv("B", 1, 8, all(8), { scoring: "v3", openClaims: 0, claims: [], failedChecks: [{ id: "h1", grade: "fail", quote: "", fix: "" }, { id: "a3", grade: "fail", quote: "", fix: "" }] });
    const r3: ReviewResult = { assetId: "B", keyword: "beta", scoring: "v3", repeat: 2, ok: false, error: "x" };
    expect(claimTotals([r1, r2, r3])).toEqual({ fabricated: 1, unsupported: 1, stretch: 0, unverified: 1, zeroOpen: 1, reviewsWithLedger: 2 });
    const cat = [{ id: "h1", text: "No AI tells" }, { id: "s4", text: "Specific | to this keyword" }, { id: "a3", text: "Placeholders" }];
    expect(topFailedChecks([r1, r2, r3], cat)).toEqual([
      { id: "h1", text: "No AI tells", fail: 2, partial: 0, count: 2 },
      { id: "a3", text: "Placeholders", fail: 1, partial: 0, count: 1 },
      { id: "s4", text: "Specific | to this keyword", fail: 0, partial: 1, count: 1 },
    ]);
    expect(topFailedChecks([r1, r2], cat, 1)).toHaveLength(1);
    expect(criterionMeans([r1, r2, r3], ["grammar", "x"])).toEqual({ grammar: 7, x: NaN });
    const md = buildReport({ ...reportInput([r1, r2], 1), scoring: "v3", catalogue: cat }).markdown;
    expect(md).toContain("- Verified fabricated claims: 1; verified unsupported claims: 1; stretches (low risk, not blocking): 0; unverified claims (quote not found in the text, not scored): 1");
    expect(md).toContain("- Reviews with no open claims (openClaims = 0): 1 of 2");
    expect(md).toContain("| h1 | No AI tells | 2 | 0 | 2 |");
    expect(md).toContain("| s4 | Specific / to this keyword | 0 | 1 | 1 |"); // a pipe in the text can't break the table
    expect(md).toContain("1 of 2 reviews reached it with no open claims");
  });

  it("failed checks from a review: fail and partial kept, pass and na dropped, missing ids count as failed", () => {
    const got = failedChecks([{ id: "g1", grade: "pass" }, { id: "g2", grade: "partial", quote: "Q", fix: "F" }, { id: "g3", grade: "na" }, { id: "g4", grade: "fail" }, { id: "g5", grade: "bogus" }, { id: "g6", grade: "fail", missing: true }],
      [{ id: "g1" }, { id: "g2" }, { id: "g3" }, { id: "g4" }, { id: "g5" }, { id: "g6" }, { id: "g7" }]);
    expect(got).toEqual([
      { id: "g2", grade: "partial", quote: "Q", fix: "F" }, { id: "g4", grade: "fail", quote: "", fix: "" }, { id: "g5", grade: "fail", quote: "", fix: "" },
      { id: "g6", grade: "fail", quote: "", fix: "(check missing from the review)" }, { id: "g7", grade: "fail", quote: "", fix: "(check missing from the review)" },
    ]);
  });

  it("the report is split into audit-sized pieces that join back exactly", () => {
    const text = ["short line", "x".repeat(1200), "", "another"].join("\n");
    const parts = chunkText(text, 480);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(480);
    expect(parts.join("")).toBe(text + "\n");
  });

  it("links stored calls to assets: exact text, then a unique keyword; reads prompts and replies defensively", () => {
    const p = (kw: string, draft: string) => `Intro\n\n<brief>\n<keyword>${kw}</keyword>\n...\n</brief>\n\n<draft>\n${draft}\n</draft>\n\nReview the draft now.`;
    expect(promptText([{ role: "user", content: "hello" }])).toBe("hello");
    expect(promptText(JSON.stringify([{ role: "user", content: "hi" }]))).toBe("hi");
    expect(promptText({})).toBe("");
    expect(promptKeyword(p("Meta Ads ", "d"))).toBe("Meta Ads");
    expect(promptDraft(p("k", "line 1\nline 2"))).toBe("line 1\nline 2");
    expect(promptDraft("no draft")).toBeNull();
    const assets = [{ id: "a1", keyword: "meta ads", draft: "D1" }, { id: "a2", keyword: "seo", draft: "D2" }, { id: "a3", keyword: "seo", draft: "D3" }];
    const call = (id: number, prompt: unknown, hasPayload = true) => ({ id, status: "ok", prompt, output: "{}", hasPayload });
    const { linked, unlinked } = linkCalls([
      call(1, [{ role: "user", content: p("anything", "D2") }]),   // exact text wins over the keyword
      call(2, [{ role: "user", content: p("META  ads", "edited") }]), // keyword, case and spaces ignored
      call(3, [{ role: "user", content: p("seo", "edited") }]),       // keyword shared by two assets
      call(4, [{ role: "user", content: p("gone", "edited") }]),
      call(5, null, false),
      call(6, [{ role: "user", content: "no brief" }]),
    ], assets);
    expect(Array.from(linked.entries()).map(([k, v]) => [k, v.map((x) => [x.call.id, x.how])])).toEqual([["a2", [[1, "text"]]], ["a1", [[2, "keyword"]]]]);
    expect(unlinked.map((u) => [u.call.id, u.reason])).toEqual([
      [3, 'keyword "seo" is shared by 2 assets'], [4, 'no asset has the keyword "gone" any more'],
      [5, "payload no longer stored (prompts and replies are kept 90 days)"], [6, "the stored prompt has no keyword"],
    ]);
    expect(parseStoredOutput("```json\n{\"a\":1}\n```")).toEqual({ a: 1 });
    expect(parseStoredOutput("not json")).toBeNull();
    expect(parseStoredOutput(null)).toBeNull();
  });
});
