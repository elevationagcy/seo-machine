/**
 * Calibration check (DECISIONS.md D-008, D-013, D-043; docs/SCORING-V3.md section 7): does the
 * reviewer on OpenRouter score the way v2 did, and how does v3 scoring compare? Each of the
 * client's assets that has a stored final score is reviewed again, cold, with the pipeline's own
 * reviewer prompt, validator, normaliser and scoring (all from the kernel), and the new overall is
 * compared with the stored one. Nothing is written to the assets.
 *
 *   docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/calibrate.js [options]
 *
 *   --client <id>        default monetize-brands
 *   --explain            free: no AI calls. Prints what the last calibration run saw, per asset.
 *   --scoring v2|v3      default: the machine's current scoring setting
 *   --repeat N           reviews per kept text, 1 to 5 (default 1 for v2, 2 for v3); caching off
 *   --yes                don't ask before spending (and never offer the scoring switch)
 *
 * It prints the expected cost and asks before spending; every call counts against the budgets
 * like any other, and a budget reached stops the run cleanly with a partial report. The markdown
 * report is printed and saved in the audit log (`calibration.run`), with every review in
 * `calibration.review` entries (one per asset) so --explain never has to guess.
 */
import { randomBytes } from "node:crypto";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import type pg from "pg";
import { createKernel } from "@seo/kernel";
import { loadConfig, type Config } from "./config.js";
import { createDb, scoped } from "./db/client.js";
import { liveSample } from "./llm/factory.js";
import { audit } from "./repo/audit.js";
import { getRunnerSettings, isScoringMethod, setRunnerScoring, type ScoringMethod } from "./repo/docs.js";
import { checkBudget, withBudget } from "./budgets.js";
import { Alerter } from "./alerts.js";
import { reviewKit, failedRecord, toReviewRecord, type ScoringWorld } from "./calibration/records.js";
import { buildReport, chunkText, v2Baseline, type ReviewResult } from "./calibration/stats.js";
import { findLatestRun, formatExplain, loadCallsRun, loadRecordedRun, rescoreRecordedRun } from "./calibration/explain.js";

/** Per-review estimates shown before spending. v2: measured 17 Dec 2026, $0.74 for 12 reviews (D-031). v3: the spec's estimate (longer output). */
export const EST_PER_REVIEW: Record<ScoringMethod, number> = { v2: 0.065, v3: 0.07 };
export const MAX_REPEAT = 5;

export interface CalibrateArgs { clientId: string; yes: boolean; explain: boolean; scoring: ScoringMethod | null; repeat: number | null; limit: number | null }

export function parseArgs(argv: string[]): CalibrateArgs {
  const val = (flag: string) => { const i = argv.indexOf(flag); if (i < 0) return null; const v = argv[i + 1]; if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`); return v; };
  const known = new Set(["--client", "--yes", "--explain", "--scoring", "--repeat", "--limit"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { if (i > 0 && ["--client", "--scoring", "--repeat", "--limit"].includes(argv[i - 1])) continue; throw new Error(`unexpected argument: ${a}`); }
    if (!known.has(a)) throw new Error(`unknown option: ${a}`);
  }
  const scoring = val("--scoring");
  if (scoring !== null && !isScoringMethod(scoring)) throw new Error("--scoring must be v2 or v3");
  const rep = val("--repeat");
  let repeat: number | null = null;
  if (rep !== null) {
    repeat = Number(rep);
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) throw new Error(`--repeat must be a whole number from 1 to ${MAX_REPEAT}`);
  }
  const lim = val("--limit");
  let limit: number | null = null;
  if (lim !== null) { limit = Number(lim); if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a whole number, 1 or more"); }
  return { clientId: val("--client") ?? "monetize-brands", yes: argv.includes("--yes"), explain: argv.includes("--explain"), scoring, repeat, limit };
}

export interface CalibrateDeps {
  cfg?: Config;
  /** asks a question and returns the answer (default: readline on the terminal) */
  ask?: (q: string) => Promise<string>;
  /** whether a person is at a terminal (default: process.stdin.isTTY && process.stdout.isTTY) */
  isTTY?: boolean;
  out?: (line: string) => void;
}
export interface CalibrateResult { code: number; runId?: string; complete?: boolean; switched?: boolean; report?: string }

const terminalAsk = (q: string) => new Promise<string>((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a); }); });

async function loadWorld(db: pg.Pool, sys: pg.Pool, clientId: string) {
  const client = (await db.query("SELECT id, data FROM clients WHERE id = $1", [clientId])).rows[0];
  if (!client) throw new Error("no such client: " + clientId);
  const assets = (await db.query("SELECT id, data FROM assets WHERE client_id = $1", [clientId])).rows.map((r) => ({ ...r.data, id: r.id }));
  const settingsRow = (await sys.query("SELECT data FROM settings WHERE id = 'house'")).rows[0];
  const settings = settingsRow ? { ...settingsRow.data, id: "house" } : null;
  // assets with a kept, scored final version (the same filter calibrate has always used)
  const scored = assets.filter((a) => a.final && a.final.markdown && a.history && a.history.length && typeof a.after === "number");
  return { client: client.data, assets, settings, scored };
}

const readOnlyStore = (w: { client: any; assets: any[]; settings: any }): any => ({ getSettings: () => w.settings, listAssets: () => w.assets, getClient: () => w.client, getAsset: (id: string) => w.assets.find((a) => a.id === id) ?? null, getPage: () => null, listPages: () => [], saveAsset: (o: any) => o, saveClient: (o: any) => o });

export async function runCalibrate(argv: string[], deps: CalibrateDeps = {}): Promise<CalibrateResult> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const ask = deps.ask ?? terminalAsk;
  const isTTY = deps.isTTY ?? !!(process.stdin.isTTY && process.stdout.isTTY);
  const args = parseArgs(argv);
  const cfg = deps.cfg ?? loadConfig();
  const { pool: raw } = createDb(cfg.databaseUrl, 3);
  const sys = scoped(raw, "all");
  const db = scoped(raw, [args.clientId]);
  try {
    const world = await loadWorld(db, sys, args.clientId);
    const run = await getRunnerSettings(sys);
    const sw: ScoringWorld = { client: world.client, clientId: args.clientId, assets: world.assets, settings: world.settings };
    const kits = new Map<ScoringMethod, ReturnType<typeof reviewKit>>();
    // AI-free kernels, for re-scoring stored replies (--explain) and naming the criteria
    const kitFor = (scoring: ScoringMethod) => {
      if (!kits.has(scoring)) kits.set(scoring, reviewKit(createKernel({ store: readOnlyStore(world), sample: null, runSettings: { target: run.target, maxRounds: run.maxRounds }, scoring }), sw));
      return kits.get(scoring)!;
    };

    /* ---- --explain: free, read-only ---- */
    if (args.explain) {
      const latest = await findLatestRun(sys, db, args.clientId);
      if (!latest) { out(`No calibration run found for ${args.clientId}.`); return { code: 0 }; }
      const r = latest.kind === "record"
        ? await loadRecordedRun(sys, args.clientId, latest.runId, world.assets)
        : await loadCallsRun(db, args.clientId, latest.from, latest.to, world.scored, kitFor);
      if (latest.kind === "record") await rescoreRecordedRun(db, r, world.assets, kitFor);
      if (latest.kind === "calls" && !latest.fromAudit) r.notes.unshift(`No calibration.run entry found; used calibrate's reviewer calls from the 6 hours up to the last one.`);
      out(formatExplain(r, kitFor(r.scoring).criteria, args.clientId));
      return { code: 0 };
    }

    /* ---- a review run ---- */
    const scoring: ScoringMethod = args.scoring ?? run.scoring;
    const repeat = args.repeat ?? (scoring === "v3" ? 2 : 1);
    // --limit N: only the first N assets (a cheap trial of a scoring change before a full run)
    const scored = args.limit ? world.scored.slice(0, args.limit) : world.scored;
    if (!scored.length) { out("No scored assets to compare."); return { code: 0 }; }
    const est = EST_PER_REVIEW[scoring];
    out(`Calibration for ${args.clientId}: ${scored.length} assets, ${repeat === 1 ? "one review call" : `${repeat} review calls`} each, scoring ${scoring} (model ${cfg.llm.models.reviewer}).`);
    out(`Estimated cost: about $${(repeat * scored.length * est).toFixed(2)} (${repeat} × ${scored.length} reviews × $${est.toFixed(3)}).`);
    const b = await checkBudget(sys, args.clientId);
    if (!b.ok) throw new Error(b.message);
    if (!args.yes && !/^y/i.test((await ask("Go ahead? (y/N) ")).trim())) { out("Cancelled."); return { code: 0 }; }

    const alerter = new Alerter(cfg, sys);
    const live = liveSample(cfg, sys, null, { clientId: args.clientId, jobId: null }, alerter);
    if (!live) throw new Error("no OpenRouter key is set (OPENROUTER_API_KEY)");
    const state = { hit: null as string | null };
    const sample = withBudget(live, sys, args.clientId, null, state);
    const K = createKernel({ store: readOnlyStore(world), sample, runSettings: { target: run.target, maxRounds: run.maxRounds }, scoring });
    const kit = reviewKit(K, sw);
    const runId = "cal_" + new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14) + "_" + randomBytes(3).toString("hex");

    // Each review's cost and call ids: calibrate's calls are the only client calls made outside a job.
    let marker = Number((await db.query("SELECT coalesce(max(id), 0)::bigint AS m FROM llm_calls WHERE client_id = $1 AND job_id IS NULL", [args.clientId])).rows[0].m);
    const costSince = async () => {
      const r = await db.query("SELECT id, cost_usd::float AS c FROM llm_calls WHERE client_id = $1 AND job_id IS NULL AND id > $2 ORDER BY id", [args.clientId, marker]);
      if (r.rowCount) marker = Number(r.rows[r.rows.length - 1].id);
      return { usd: r.rows.reduce((s, x) => s + Number(x.c), 0), callIds: r.rows.map((x) => Number(x.id)) };
    };

    const reviews: ReviewResult[] = [];
    let spent = 0;
    outer: for (const a of scored) {
      const base = v2Baseline(a);
      const mine: ReviewResult[] = [];
      for (let n = 1; n <= repeat; n++) {
        try {
          const v = await K.AI.json(kit.prompt(a), { modelTier: "complex", cache: false }, kit.validate);
          const { review, scored: s } = kit.score(a, v);
          const cost = await costSince(); spent += cost.usd;
          mine.push(toReviewRecord(a, n, scoring, review, s, kit.catalogue, cost));
        } catch (e: any) {
          const cost = await costSince(); spent += cost.usd;
          const m = String(e?.message ?? e);
          mine.push(failedRecord(a, n, scoring, m, cost));
          out(`  failed: ${a.keyword}${repeat > 1 ? ` (review ${n})` : ""}: ${m.slice(0, 120)}`);
          if (state.hit) break;
        }
      }
      reviews.push(...mine);
      const okOnes = mine.filter((r) => r.ok);
      if (okOnes.length) out(`  ${String(a.after).padStart(4)} -> ${okOnes.map((r) => String(r.overall).padStart(4)).join(", ")}  ${a.keyword}`);
      await audit(sys, {
        actorType: "system", actorId: "cli", action: "calibration.review", clientId: args.clientId, target: a.id, costUsd: mine.reduce((s, r) => s + (r.costUsd ?? 0), 0),
        outputs: { runId, scoring, assetId: a.id, keyword: a.keyword, legacy: { kept: base.kept, keptScores: base.keptScores, rounds: base.rounds, roundCaps: base.roundCaps },
          reviews: mine.map(({ assetId: _a, keyword: _k, scoring: _s, ...r }) => r) },
      });
      if (state.hit) break outer;
    }

    const rep = buildReport({
      date: new Date().toISOString().slice(0, 10), clientId: args.clientId, scoring, repeat, model: cfg.llm.models.reviewer, reasoning: String(cfg.llm.reasoningEffort ?? "off"),
      target: run.target, criteria: kit.criteria, bases: scored.map(v2Baseline), reviews, catalogue: kit.catalogue, costUsd: spent, stoppedBy: state.hit,
    });
    out("\n" + rep.markdown);
    await audit(sys, {
      actorType: "system", actorId: "cli", action: "calibration.run", clientId: args.clientId, costUsd: spent,
      outputs: { runId, model: cfg.llm.models.reviewer, verdict: rep.verdict, assetIds: scored.map((a) => a.id), ...rep.summary, report: chunkText(rep.markdown) },
    });

    /* ---- offer the switch after a complete v3 run, only to a person at a terminal ---- */
    let switched = false;
    if (scoring === "v3" && rep.complete && isTTY && !args.yes) {
      const now = (await getRunnerSettings(sys)).scoring;
      if (now === "v3") out("\nThe machine already uses v3 scoring.");
      else if (/^y/i.test((await ask("\nSwitch the machine to v3 scoring now? (y/N) ")).trim())) {
        const r = await setRunnerScoring(sys, "v3");
        await audit(sys, { actorType: "system", actorId: "cli", action: "runner.scoring.changed", reason: `after calibration run ${runId}`, inputs: { from: { scoring: r.from }, to: { scoring: r.to } } });
        switched = true;
        out("Switched: jobs that start from now on use v3 scoring (jobs already started keep theirs).");
        out("To switch back: Account page, Scoring method, choose v2, Save.");
      } else out("Not switched. You can switch later on the Account page (Scoring method).");
    }
    return { code: 0, runId, complete: rep.complete, switched, report: rep.markdown };
  } finally { await raw.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCalibrate(process.argv.slice(2))
    .then((r) => process.exit(r.code))
    .catch((e) => { console.error("Calibration failed:", e?.message ?? e); process.exit(1); });
}
