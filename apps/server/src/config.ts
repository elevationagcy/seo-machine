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
  /** MASTER_KEY: wraps every stored secret (envelope encryption). Required by the api and worker. */
  masterKey: string | null;
  alerts: {
    telegramToken: string | null; telegramChatId: string | null;
    resendKey: string | null; smtpUrl: string | null;
    emailFrom: string | null; emailTo: string | null;
    /** tests only */ telegramBase?: string; resendBase?: string;
  };
  backup: {
    endpoint: string | null; region: string; bucket: string | null; keyId: string | null; secret: string | null;
    prefix: string; localDir: string; keepDays: number; keepLocalDays: number;
  };
  healthchecksUrl: string | null;
  data: {
    /** Path of the Google service account JSON key inside the container (mounted read-only). */
    googleKeyFile: string | null;
    pagespeedKey: string | null;
    dataforseoLogin: string | null; dataforseoPassword: string | null;
    /** tests only */ dataforseoBase?: string; googleTokenUri?: string; googleBases?: { webmasters?: string; searchconsole?: string; analyticsdata?: string }; pagespeedBase?: string;
  };
  timezone: string;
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
    masterKey: env.MASTER_KEY || null,
    alerts: {
      telegramToken: env.TELEGRAM_BOT_TOKEN || null,
      telegramChatId: env.TELEGRAM_CHAT_ID || (isTodo(owner?.alerts?.telegram_chat_id) ? null : owner?.alerts?.telegram_chat_id ? String(owner.alerts.telegram_chat_id) : null),
      resendKey: env.RESEND_API_KEY || null,
      smtpUrl: env.SMTP_URL || null,
      emailFrom: env.ALERT_EMAIL_FROM || null,
      emailTo: env.ALERT_EMAIL_TO || (isTodo(owner?.alerts?.email_to) ? null : owner?.alerts?.email_to ?? null),
      telegramBase: env.TELEGRAM_API_BASE || undefined,
      resendBase: env.RESEND_API_BASE || undefined,
    },
    backup: {
      endpoint: env.BACKUP_S3_ENDPOINT || null,
      region: env.BACKUP_S3_REGION || "us-west-004",
      bucket: env.BACKUP_S3_BUCKET || (isTodo(owner?.backup_bucket?.bucket) ? null : owner?.backup_bucket?.bucket ?? null),
      keyId: env.BACKUP_S3_KEY_ID || null,
      secret: env.BACKUP_S3_SECRET || null,
      prefix: (env.BACKUP_S3_PREFIX || "seo-machine/").replace(/^\/+/, ""),
      localDir: env.BACKUP_LOCAL_DIR || "/backups",
      keepDays: 30,
      keepLocalDays: 7,
    },
    healthchecksUrl: env.HEALTHCHECKS_URL || null,
    data: {
      googleKeyFile: env.GOOGLE_SA_KEY_FILE || null,
      pagespeedKey: env.PAGESPEED_API_KEY || null,
      dataforseoLogin: env.DATAFORSEO_LOGIN || (isTodo(owner?.dataforseo?.login) ? null : owner?.dataforseo?.login ?? null),
      dataforseoPassword: env.DATAFORSEO_PASSWORD || null,
      dataforseoBase: env.DATAFORSEO_BASE || undefined,
      googleTokenUri: env.GOOGLE_TOKEN_URI || undefined,
      googleBases: env.GOOGLE_API_BASE ? { webmasters: env.GOOGLE_API_BASE + "/webmasters/v3", searchconsole: env.GOOGLE_API_BASE + "/v1", analyticsdata: env.GOOGLE_API_BASE + "/v1beta" } : undefined,
      pagespeedBase: env.GOOGLE_API_BASE ? env.GOOGLE_API_BASE + "/pagespeedonline/v5" : undefined,
    },
    timezone: owner?.timezone && !isTodo(owner.timezone) ? String(owner.timezone) : "America/Los_Angeles",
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
    masterKey: c.masterKey ? "set" : "missing",
    alerts: { telegram: c.alerts.telegramToken && c.alerts.telegramChatId ? "set" : "missing", email: (c.alerts.resendKey || c.alerts.smtpUrl) && c.alerts.emailTo ? "set" : "missing" },
    backupOffsite: c.backup.endpoint && c.backup.bucket && c.backup.keyId && c.backup.secret ? `${c.backup.bucket} @ ${c.backup.endpoint}` : "not configured",
    healthchecks: c.healthchecksUrl ? "set" : "missing",
    google: c.data.googleKeyFile ? "key file configured" : "missing", pagespeedKey: c.data.pagespeedKey ? "set" : "missing",
    dataforseo: c.data.dataforseoLogin && c.data.dataforseoPassword ? "set" : "missing",
  };
}
