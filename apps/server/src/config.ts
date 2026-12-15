/**
 * Configuration: non-secret values from config/owner.yaml, secrets and wiring from the
 * environment (on the VPS, /opt/seo/secrets.env is loaded by docker compose).
 * Nothing here is ever logged except through describeConfig(), which redacts secrets.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));

export type Role = "writer" | "reviewer" | "reviser" | "support";

export interface Config {
  databaseUrl: string;
  redisUrl: string;
  apiHost: string;
  apiPort: number;
  webDist: string | null;
  llm: {
    mode: "live" | "mock";
    openrouterKey: string | null;
    /** Tests only (a local fake); production always uses https://openrouter.ai/api/v1 */
    baseUrl?: string;
    models: Record<Role, string> & { premium_optional?: string };
    maxTokens: Record<Role, number>;
    reasoningEffort: "low" | "medium" | "high" | null;
    cacheTtlSeconds: number;
    maxRetries: number;
  };
  worker: { concurrency: number };
  owner: any;
}

function findOwnerYaml(): string | null {
  const candidates = [process.env.OWNER_CONFIG, join(process.cwd(), "config", "owner.yaml"), resolve(HERE, "..", "..", "..", "config", "owner.yaml"), resolve(HERE, "..", "..", "..", "..", "config", "owner.yaml")];
  for (const c of candidates) if (c && existsSync(c)) return c;
  return null;
}

const DEFAULT_MODELS: Record<Role, string> = {
  writer: "anthropic/claude-sonnet-5.5",
  reviewer: "anthropic/claude-sonnet-5.5",
  reviser: "anthropic/claude-sonnet-5.5",
  support: "anthropic/claude-sonnet-5.5",
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const path = findOwnerYaml();
  const owner = path ? YAML.parse(readFileSync(path, "utf8")) ?? {} : {};
  const isTodo = (v: unknown) => typeof v === "string" && v.startsWith("TODO");
  const models = { ...DEFAULT_MODELS } as Config["llm"]["models"];
  for (const r of ["writer", "reviewer", "reviser", "support", "premium_optional"] as const) {
    const v = owner?.models?.[r];
    if (typeof v === "string" && v && !isTodo(v)) (models as any)[r] = v;
  }
  const llmOwner = owner?.llm ?? {};
  const mode = (env.LLM_MODE === "mock" ? "mock" : "live") as "live" | "mock";
  return {
    databaseUrl: env.DATABASE_URL ?? "postgres://seo:seo@127.0.0.1:5432/seo",
    redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:6379",
    apiHost: env.API_HOST ?? "127.0.0.1",
    apiPort: Number(env.API_PORT ?? 3411),
    webDist: env.WEB_DIST ?? null,
    llm: {
      mode,
      openrouterKey: env.OPENROUTER_API_KEY || null,
      baseUrl: env.OPENROUTER_BASE_URL || undefined,
      models,
      maxTokens: { writer: 32000, reviser: 32000, reviewer: 16000, support: 12000, ...(llmOwner.max_tokens ?? {}) },
      reasoningEffort: llmOwner.reasoning_effort === null ? null : (llmOwner.reasoning_effort ?? "medium"),
      cacheTtlSeconds: Number(llmOwner.cache_ttl_seconds ?? 300),
      maxRetries: 3,
    },
    worker: { concurrency: Number(env.WORKER_CONCURRENCY ?? owner?.worker?.concurrency ?? 2) },
    owner,
  };
}

/** Safe to log: secrets are reduced to "set" / "missing". */
export function describeConfig(c: Config): Record<string, unknown> {
  const redactUrl = (u: string) => u.replace(/\/\/([^:@/]*):([^@/]+)@/, "//$1:***@");
  return {
    databaseUrl: redactUrl(c.databaseUrl), redisUrl: redactUrl(c.redisUrl), api: `${c.apiHost}:${c.apiPort}`,
    llmMode: c.llm.mode, openrouterKey: c.llm.openrouterKey ? "set" : "missing", models: c.llm.models,
    reasoningEffort: c.llm.reasoningEffort, workerConcurrency: c.worker.concurrency,
  };
}
