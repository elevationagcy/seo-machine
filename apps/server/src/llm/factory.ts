/** Builds the "sample" function a job uses, and records every call in llm_calls / llm_payloads. */
import type pg from "pg";
import type { Redis } from "ioredis";
import type { Config } from "../config.js";
import { addJobCost } from "../repo/jobs.js";
import type { Alerter } from "../alerts.js";
import { budgetAlerts } from "../budgets.js";
import { createOpenRouterSample, type CallCache, type CallRecord } from "./openrouter.js";

export function redisCache(redis: Redis): CallCache {
  return {
    get: (k) => redis.get(k),
    set: async (k, v, ttl) => { await redis.set(k, v, "EX", Math.max(1, ttl)); },
  };
}

export async function recordCall(pool: pg.Pool, ctx: { clientId?: string | null; jobId?: string | null }, r: CallRecord): Promise<void> {
  const ins = await pool.query(
    `INSERT INTO llm_calls (client_id, job_id, role, model, mock, status, error_code, finish_reason, truncated, input_tokens, output_tokens,
       cached_tokens, reasoning_tokens, cost_usd, latency_ms, attempt, prompt_sha256)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [ctx.clientId ?? null, ctx.jobId ?? null, r.role, r.model, r.mock, r.status, r.errorCode ?? null, r.finishReason ?? null, r.truncated,
      r.inputTokens, r.outputTokens, r.cachedTokens, r.reasoningTokens, r.costUsd, r.latencyMs, r.attempt, r.promptSha256],
  );
  await pool.query("INSERT INTO llm_payloads (call_id, prompt, output) VALUES ($1, $2, $3)", [ins.rows[0].id, JSON.stringify(r.prompt), r.output ?? ""]);
  if (ctx.jobId && r.costUsd > 0) await addJobCost(pool, ctx.jobId, r.costUsd);
}

/**
 * Live OpenRouter sample for one job or request; null when no key is configured.
 * pool must have the system scope (calls are recorded against any client, or none).
 */
export function liveSample(cfg: Config, pool: pg.Pool, redis: Redis | null, ctx: { clientId?: string | null; jobId?: string | null }, alerter: Alerter | null = null) {
  if (!cfg.llm.openrouterKey) return null;
  return createOpenRouterSample({
    apiKey: cfg.llm.openrouterKey,
    models: cfg.llm.models,
    maxTokens: cfg.llm.maxTokens,
    reasoningEffort: cfg.llm.reasoningEffort,
    maxRetries: cfg.llm.maxRetries,
    cacheTtlSeconds: cfg.llm.cacheTtlSeconds,
    cache: redis ? redisCache(redis) : null,
    onCall: async (r) => {
      await recordCall(pool, ctx, r);
      if (r.costUsd > 0) await budgetAlerts(pool, alerter, ctx.clientId ?? null).catch((e) => console.warn("[budgets] alert check failed:", e.message));
      if (alerter && r.status === "error" && (r.errorCode === "auth_error" || r.errorCode === "insufficient_credits")) {
        await alerter.send("connector", r.errorCode === "auth_error" ? "OpenRouter rejected the API key" : "OpenRouter: out of credits or key limit reached",
          r.errorCode === "auth_error" ? "Jobs are paused. Create a new key on openrouter.ai and run install.sh --new-key on the server." : "Jobs are paused. Add credits or raise the key's limit on openrouter.ai, then press Resume.",
          { dedupeKey: "openrouter:" + r.errorCode, quietHours: 6 });
      }
    },
    baseUrl: cfg.llm.baseUrl,
  });
}
