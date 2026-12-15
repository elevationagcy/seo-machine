/**
 * Postgres schema (Phase 1a).
 *
 * The v2 data model is document-shaped (one JSON document per client, asset, page snapshot,
 * metrics snapshot, audit and settings record), and the v2 screens and pipeline read it in
 * that shape. Phase 1a keeps each document whole in a JSONB `data` column and lifts the fields
 * that need indexing or isolation into real columns. Every client-owned row carries
 * `client_id`; the only global rows are `settings` and `runner_state`.
 *
 * Keywords stay inside the client document in Phase 1a (as in v2). Phase 3 moves them to
 * their own versioned table for the approved target list.
 */
import { bigint, bigserial, boolean, index, integer, jsonb, numeric, pgTable, text, timestamp } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const clients = pgTable("clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  data: jsonb("data").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const assets = pgTable("assets", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  keyword: text("keyword").notNull().default(""),
  assetType: text("asset_type").notNull().default(""),
  status: text("status").notNull().default(""),
  data: jsonb("data").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => ({ byClient: index("assets_client_idx").on(t.clientId, t.createdAt) }));

export const pages = pgTable("pages", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  url: text("url").notNull().default(""),
  data: jsonb("data").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => ({ byClient: index("pages_client_idx").on(t.clientId) }));

export const metrics = pgTable("metrics", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  kind: text("kind").notNull().default(""),
  date: text("date").notNull().default(""),
  data: jsonb("data").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => ({ byClient: index("metrics_client_idx").on(t.clientId, t.kind, t.date) }));

export const audits = pgTable("audits", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  data: jsonb("data").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => ({ byClient: index("audits_client_idx").on(t.clientId) }));

/** Global settings documents: "house" (v2 house settings) and "runner" (target, rounds). */
export const settings = pgTable("settings", {
  id: text("id").primaryKey(),
  data: jsonb("data").notNull(),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Deleted documents, so browsers polling for changes learn about deletions. */
export const tombstones = pgTable("tombstones", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  collection: text("collection").notNull(),
  docId: text("doc_id").notNull(),
  clientId: text("client_id"),
  deletedAt: ts("deleted_at").notNull().defaultNow(),
}, (t) => ({ byTime: index("tombstones_time_idx").on(t.deletedAt) }));

/**
 * Pipeline jobs. `job` holds the v2 job object, including its `ctx` (versions, round,
 * steps). It is saved after every Claude call, which is what lets a job resume mid-way
 * after a worker crash or a server reboot.
 */
export const jobs = pgTable("jobs", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  status: text("status").notNull(), // waiting | running | paused | done | removed
  mode: text("mode").notNull().default("new"),
  mock: boolean("mock").notNull().default(false),
  job: jsonb("job").notNull(),
  pauseReason: text("pause_reason"),
  error: text("error"),
  assetId: text("asset_id"),
  stopRequested: boolean("stop_requested").notNull().default(false),
  attempts: integer("attempts").notNull().default(0),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  createdAt: ts("created_at").notNull().defaultNow(),
  startedAt: ts("started_at"),
  finishedAt: ts("finished_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => ({ byStatus: index("jobs_status_idx").on(t.status, t.createdAt), byClient: index("jobs_client_idx").on(t.clientId) }));

/** One row: the queue's run state (v2's Start / Stop / Resume). */
export const runnerState = pgTable("runner_state", {
  id: text("id").primaryKey(), // always "main"
  state: text("state").notNull().default("idle"), // idle | running | paused
  pauseReason: text("pause_reason").notNull().default(""),
  pauseMessage: text("pause_message").notNull().default(""),
  /** Mock mode only: the v2 mock's test flags (window.__MOCK_*__), shared by all mock jobs like v2's one window. */
  mockWindow: jsonb("mock_window").notNull().default({}),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Every model call: tokens, cost, latency, outcome. Kept forever (no content). */
export const llmCalls = pgTable("llm_calls", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id"),
  jobId: text("job_id"),
  role: text("role").notNull(),
  model: text("model").notNull(),
  mock: boolean("mock").notNull().default(false),
  status: text("status").notNull(), // ok | error | cancelled | cache_hit
  errorCode: text("error_code"),
  finishReason: text("finish_reason"),
  truncated: boolean("truncated").notNull().default(false),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cachedTokens: integer("cached_tokens").notNull().default(0),
  reasoningTokens: integer("reasoning_tokens").notNull().default(0),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  latencyMs: integer("latency_ms").notNull().default(0),
  attempt: integer("attempt").notNull().default(1),
  promptSha256: text("prompt_sha256").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => ({ byJob: index("llm_calls_job_idx").on(t.jobId), byClientTime: index("llm_calls_client_time_idx").on(t.clientId, t.createdAt) }));

/** Prompt and raw output of each call. Retention: 90 days (purge job added in Phase 1b). */
export const llmPayloads = pgTable("llm_payloads", {
  callId: bigint("call_id", { mode: "number" }).primaryKey().references(() => llmCalls.id, { onDelete: "cascade" }),
  prompt: jsonb("prompt").notNull(),
  output: text("output").notNull().default(""),
  createdAt: ts("created_at").notNull().defaultNow(),
});
