/**
 * Calibration check (DECISIONS.md D-008, D-013): does the reviewer model on OpenRouter score
 * the way the v2 reviewer did? Each of the client's assets that has a stored final score is
 * reviewed again, cold, with the pipeline's own reviewer prompt, validator, normaliser and
 * scoring (all from the verbatim v2 kernel), and the new overall is compared with the stored
 * one. Nothing is written to the assets.
 *
 *   docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/calibrate.js [--client monetize-brands] [--yes]
 *
 * It prints the expected cost and asks before spending; every call counts against the
 * budgets like any other. A markdown report is printed at the end (and saved to the audit log
 * as a summary).
 */
import readline from "node:readline";
import { createKernel, reviewHelpers } from "@seo/kernel";
import { loadConfig } from "./config.js";
import { createDb, scoped } from "./db/client.js";
import { liveSample } from "./llm/factory.js";
import { audit } from "./repo/audit.js";
import { checkBudget, withBudget } from "./budgets.js";
import { Alerter } from "./alerts.js";

const ask = (q: string) => new Promise<string>((r) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); r(a); }); });

function stats(pairs: Array<[number, number]>) {
  const n = pairs.length;
  const d = pairs.map(([a, b]) => b - a);
  const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / (x.length || 1);
  const ma = mean(pairs.map((p) => p[0])), mb = mean(pairs.map((p) => p[1]));
  const cov = mean(pairs.map(([a, b]) => (a - ma) * (b - mb)));
  const sa = Math.sqrt(mean(pairs.map(([a]) => (a - ma) ** 2))), sb = Math.sqrt(mean(pairs.map(([, b]) => (b - mb) ** 2)));
  return { n, meanDiff: mean(d), meanAbsDiff: mean(d.map(Math.abs)), maxAbsDiff: Math.max(0, ...d.map(Math.abs)), r: sa && sb ? cov / (sa * sb) : NaN, legacyMean: ma, newMean: mb };
}

async function main() {
  const args = process.argv.slice(2);
  const clientId = args[args.indexOf("--client") + 1] && args.includes("--client") ? args[args.indexOf("--client") + 1] : "monetize-brands";
  const cfg = loadConfig();
  const { pool: raw } = createDb(cfg.databaseUrl, 3);
  const sys = scoped(raw, "all");
  const db = scoped(raw, [clientId]);
  try {
    const client = (await db.query("SELECT id, data FROM clients WHERE id = $1", [clientId])).rows[0];
    if (!client) throw new Error("no such client: " + clientId);
    const assets = (await db.query("SELECT id, data FROM assets WHERE client_id = $1", [clientId])).rows.map((r) => ({ ...r.data, id: r.id }));
    const settingsRow = (await sys.query("SELECT data FROM settings WHERE id = 'house'")).rows[0];
    const settings = settingsRow ? { ...settingsRow.data, id: "house" } : null;
    const scored = assets.filter((a) => a.final && a.final.markdown && a.history && a.history.length && typeof a.after === "number");
    if (!scored.length) { console.log("No scored assets to compare."); return; }
    const estPerCall = 0.045; // ~12k tokens in, ~2k out at $2/$10 per million (owner.yaml); shown before spending
    console.log(`Calibration for ${clientId}: ${scored.length} assets, one review call each (model ${cfg.llm.models.reviewer}).`);
    console.log(`Estimated cost: about $${(scored.length * estPerCall).toFixed(2)}.`);
    const b = await checkBudget(sys, clientId); if (!b.ok) throw new Error(b.message);
    if (!args.includes("--yes") && !/^y/i.test(await ask("Go ahead? (y/N) "))) { console.log("Cancelled."); return; }

    const alerter = new Alerter(cfg, sys);
    const live = liveSample(cfg, sys, null, { clientId, jobId: null }, alerter);
    if (!live) throw new Error("no OpenRouter key is set (OPENROUTER_API_KEY)");
    const state = { hit: null as string | null };
    const sample = withBudget(live, sys, clientId, null, state);
    const store: any = { getSettings: () => settings, listAssets: () => assets, getClient: () => client.data, getAsset: (id: string) => assets.find((a) => a.id === id) ?? null, getPage: () => null, listPages: () => [] };
    const K = createKernel({ store, sample, runSettings: { target: 9, maxRounds: 3 } });
    const { validateReview, normReview } = reviewHelpers(K);
    const H = K.House.get(settings);
    const criteria = (K.Runner as any).CRIT.concat((H.extraCriteria ?? []).map((x: any) => x.key));
    const rows: Array<{ keyword: string; type: string; legacy: number; now: number; status: string }> = [];
    for (const a of scored) {
      const typeRec = K.Types.get(a.assetType, settings);
      const kwMeta = (client.data.keywords ?? []).find((k: any) => k.id === a.keywordId) ?? null;
      const others = assets.filter((x) => x.id !== a.id && x.final);
      const sourcePage = a.kind === "improve" && a.original ? a.original : null;
      const ctx = { client: { ...client.data, id: clientId }, keyword: a.keyword, type: a.assetType, typeRec, kwMeta, others, instructions: a.instructions || "", sourcePage };
      const prompt = K.Prompts.reviewer(ctx, K.Prompts.serialize(a.final), settings);
      try {
        const v = await K.AI.json(prompt, { modelTier: "complex", cache: false }, validateReview(criteria));
        const review = normReview(v, criteria);
        const env = {
          keyword: a.keyword, type: a.assetType, typeRec, banned: K.Prompts.banList(client.data, settings), brand: client.data.name || "", criteria, keepSlug: !!sourcePage,
          sameType: others.filter((x) => x.assetType === a.assetType).map((x) => ({ id: x.id, keyword: x.keyword, markdown: x.final.markdown || "" })),
        };
        const s = (K.Runner as any)._scoreVersion({ asset: a.final, review }, env);
        rows.push({ keyword: a.keyword, type: a.assetType, legacy: a.after, now: s.overall, status: "ok" });
        console.log(`  ${String(a.after).padStart(4)} -> ${String(s.overall).padStart(4)}  ${a.keyword}`);
      } catch (e: any) {
        rows.push({ keyword: a.keyword, type: a.assetType, legacy: a.after, now: NaN, status: String(e?.message ?? e).slice(0, 80) });
        console.log(`  failed: ${a.keyword}: ${String(e?.message ?? e).slice(0, 120)}`);
        if (state.hit) break;
      }
    }
    const ok = rows.filter((r) => Number.isFinite(r.now));
    const st = stats(ok.map((r) => [r.legacy, r.now]));
    const spent = Number((await sys.query("SELECT coalesce(sum(cost_usd),0)::float AS s FROM llm_calls WHERE client_id = $1 AND job_id IS NULL AND created_at > now() - interval '1 hour'", [clientId])).rows[0].s);
    const verdict = st.n < 5 ? "Too few results to judge." : st.meanAbsDiff <= 0.5 && Math.abs(st.meanDiff) <= 0.3 ? "Close to v2: the 9.0 target means the same thing as before." : `Different from v2 by ${st.meanDiff >= 0 ? "+" : ""}${st.meanDiff.toFixed(2)} on average: share this report in the build chat before relying on the 9.0 target.`;
    console.log(`\n## Calibration report (${new Date().toISOString().slice(0, 10)})\n`);
    console.log(`Reviewer: ${cfg.llm.models.reviewer}, reasoning ${cfg.llm.reasoningEffort ?? "off"}. Assets compared: ${st.n} of ${rows.length}. Cost: $${spent.toFixed(2)}.\n`);
    console.log(`| Measure | Value |\n|---|---|\n| Mean legacy score | ${st.legacyMean.toFixed(2)} |\n| Mean new score | ${st.newMean.toFixed(2)} |\n| Mean difference (new - legacy) | ${st.meanDiff.toFixed(2)} |\n| Mean absolute difference | ${st.meanAbsDiff.toFixed(2)} |\n| Largest difference | ${st.maxAbsDiff.toFixed(2)} |\n| Correlation | ${Number.isFinite(st.r) ? st.r.toFixed(2) : "n/a"} |\n`);
    console.log(`Verdict: ${verdict}`);
    await audit(sys, { actorType: "system", action: "calibration.run", clientId, costUsd: spent, outputs: { ...st, verdict, model: cfg.llm.models.reviewer } });
  } finally { await raw.end(); }
}

main().catch((e) => { console.error("Calibration failed:", e.message); process.exit(1); });
