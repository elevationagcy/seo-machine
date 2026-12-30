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
import { bigint, bigserial, boolean, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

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

/* ------------------------------------------------------------------ Phase 1b */

/** People who can sign in. Roles: owner (everything, incl. approvals), editor (draft, fact-check, run), viewer (read). */
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  role: text("role").notNull(), // owner | editor | viewer
  passwordHash: text("password_hash").notNull(),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  totpSecretEnc: text("totp_secret_enc"), // envelope-encrypted base32 secret; null until 2FA is set up
  totpLastCounter: bigint("totp_last_counter", { mode: "number" }).notNull().default(0), // last accepted TOTP time step (blocks code reuse)
  recoveryCodes: jsonb("recovery_codes").notNull().default([]), // sha256 hashes of unused codes
  disabled: boolean("disabled").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Which clients an editor or viewer may see. Owners see every client. */
export const userClientAccess = pgTable("user_client_access", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
}, (t) => ({ pk: uniqueIndex("uca_pk").on(t.userId, t.clientId) }));

/** Browser sessions. Only the SHA-256 of the cookie value is stored. */
export const sessions = pgTable("sessions", {
  id: text("id").primaryKey(), // sha256(token)
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  stage: text("stage").notNull(), // password (2FA still needed) | full
  twofaAt: ts("twofa_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  ip: text("ip"),
  userAgent: text("user_agent"),
}, (t) => ({ byUser: index("sessions_user_idx").on(t.userId) }));

/**
 * Append-only record of every action by every user, job and agent. The app's database role
 * may only INSERT and SELECT here, and a trigger rejects UPDATE, DELETE and TRUNCATE for
 * everyone (see migration 0002). Kept forever.
 */
export const auditLog = pgTable("audit_log", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: ts("at").notNull().defaultNow(),
  actorType: text("actor_type").notNull(), // user | job | agent | system
  actorId: text("actor_id"),
  action: text("action").notNull(),
  clientId: text("client_id"),
  target: text("target"),
  reason: text("reason"),
  inputs: jsonb("inputs"),
  outputs: jsonb("outputs"),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
  approvedBy: text("approved_by"),
  contentSha256: text("content_sha256"),
  ip: text("ip"),
}, (t) => ({ byTime: index("audit_time_idx").on(t.at), byClient: index("audit_client_idx").on(t.clientId, t.at) }));

/** Per-client credentials (WordPress app passwords, API tokens...), envelope-encrypted. Never returned by the API. */
export const clientCredentials = pgTable("client_credentials", {
  id: text("id").primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  label: text("label").notNull().default(""),
  sealed: jsonb("sealed").notNull(), // { v, kid, dek: {iv,ct,tag}, data: {iv,ct,tag} }
  createdAt: ts("created_at").notNull().defaultNow(),
  rotatedAt: ts("rotated_at"),
}, (t) => ({ byClient: index("credentials_client_idx").on(t.clientId, t.kind) }));

/** Alerts already sent, so one problem doesn't send a flood. */
export const alertsSent = pgTable("alerts_sent", {
  dedupeKey: text("dedupe_key").primaryKey(),
  type: text("type").notNull(),
  title: text("title").notNull(),
  channels: jsonb("channels").notNull().default({}),
  sentAt: ts("sent_at").notNull().defaultNow(),
});

/** Scheduled task runs (one row per task per time slot, so a task can't run twice for the same slot). */
export const schedulerRuns = pgTable("scheduler_runs", {
  task: text("task").notNull(),
  slot: text("slot").notNull(),
  status: text("status").notNull(), // running | ok | error
  detail: text("detail"),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
}, (t) => ({ pk: uniqueIndex("scheduler_runs_pk").on(t.task, t.slot) }));

/** Backups taken (local and offsite). */
export const backups = pgTable("backups", {
  id: text("id").primaryKey(),
  startedAt: ts("started_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
  status: text("status").notNull(), // running | ok | error
  bytes: integer("bytes"),
  sha256: text("sha256"),
  counts: jsonb("counts"),
  offsiteKey: text("offsite_key"),
  localPath: text("local_path"),
  error: text("error"),
});

/* ------------------------------------------------------------------ Phase 2: measurement */

/**
 * One row per client domain: where its data lives and how it is measured. Seeded from
 * config/owner.yaml on migrate (only for fields not yet set); the owner edits it on the Data page.
 */
export const domains = pgTable("domains", {
  clientId: text("client_id").primaryKey().references(() => clients.id, { onDelete: "cascade" }),
  domain: text("domain").notNull(),
  gscProperty: text("gsc_property"),        // sc-domain:example.com or https://example.com/
  ga4PropertyId: text("ga4_property_id"),   // numeric id
  sitemapUrl: text("sitemap_url"),          // null = discover from robots.txt, then /sitemap.xml
  locationCode: integer("location_code"),   // DataForSEO location code
  languageCode: text("language_code").notNull().default("en"),
  device: text("device").notNull().default("mobile"),
  authorityTier: text("authority_tier"),
  ymyl: boolean("ymyl").notNull().default(false),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Search Console performance, page x query x device per day. Kept forever. */
export const gscDaily = pgTable("gsc_daily", {
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  page: text("page").notNull(),
  query: text("query").notNull(),
  device: text("device").notNull(),
  clicks: integer("clicks").notNull(),
  impressions: integer("impressions").notNull(),
  ctr: numeric("ctr", { precision: 10, scale: 6 }).notNull(),
  position: numeric("position", { precision: 10, scale: 3 }).notNull(),
}, (t) => ({ pk: uniqueIndex("gsc_daily_pk").on(t.clientId, t.date, t.page, t.query, t.device), byQuery: index("gsc_daily_query_idx").on(t.clientId, t.query) }));

/** Site totals per day (includes anonymized queries, which page x query rows leave out). */
export const gscTotals = pgTable("gsc_totals", {
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  clicks: integer("clicks").notNull(),
  impressions: integer("impressions").notNull(),
  ctr: numeric("ctr", { precision: 10, scale: 6 }).notNull(),
  position: numeric("position", { precision: 10, scale: 3 }).notNull(),
}, (t) => ({ pk: uniqueIndex("gsc_totals_pk").on(t.clientId, t.date) }));

/** URLs we track for indexation: from the sitemap, or published by the machine. */
export const trackedUrls = pgTable("tracked_urls", {
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  source: text("source").notNull(), // sitemap | published | manual
  lastmod: text("lastmod"),
  firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
  publishedAt: ts("published_at"),
  inSitemap: boolean("in_sitemap").notNull().default(true),
  lastInspectedAt: ts("last_inspected_at"),
  coverageState: text("coverage_state"),
  verdict: text("verdict"),
}, (t) => ({ pk: uniqueIndex("tracked_urls_pk").on(t.clientId, t.url) }));

/** Every URL Inspection result. */
export const urlInspections = pgTable("url_inspections", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  inspectedAt: ts("inspected_at").notNull().defaultNow(),
  coverageState: text("coverage_state"),
  verdict: text("verdict"),
  indexingState: text("indexing_state"),
  robotsTxtState: text("robots_txt_state"),
  pageFetchState: text("page_fetch_state"),
  lastCrawlTime: text("last_crawl_time"),
  googleCanonical: text("google_canonical"),
  userCanonical: text("user_canonical"),
  raw: jsonb("raw"),
}, (t) => ({ byUrl: index("url_inspections_url_idx").on(t.clientId, t.url, t.inspectedAt) }));

/** URL Inspection calls used per property per day (Google's quota is per property). */
export const inspectionQuota = pgTable("inspection_quota", {
  property: text("property").notNull(),
  day: text("day").notNull(),           // Pacific date, when Google's daily quotas reset
  used: integer("used").notNull().default(0),
  usedNew: integer("used_new").notNull().default(0),
}, (t) => ({ pk: uniqueIndex("inspection_quota_pk").on(t.property, t.day) }));

/** GA4 per day x landing page x channel x key event. */
export const ga4Daily = pgTable("ga4_daily", {
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  date: text("date").notNull(),
  landingPage: text("landing_page").notNull(),
  channelGroup: text("channel_group").notNull(),
  eventName: text("event_name").notNull(),
  keyEvents: numeric("key_events", { precision: 14, scale: 2 }).notNull(),
  sessions: integer("sessions").notNull().default(0),
}, (t) => ({ pk: uniqueIndex("ga4_daily_pk").on(t.clientId, t.date, t.landingPage, t.channelGroup, t.eventName) }));

/** PageSpeed Insights results (field Core Web Vitals and lab scores). */
export const pagespeed = pgTable("pagespeed", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  strategy: text("strategy").notNull(),
  measuredAt: ts("measured_at").notNull().defaultNow(),
  lcpMs: integer("lcp_ms"), inpMs: integer("inp_ms"), cls: numeric("cls", { precision: 8, scale: 3 }),
  fieldCategory: text("field_category"),  // FAST | AVERAGE | SLOW, from real users (CrUX), when Google has enough data
  perfScore: integer("perf_score"),
  raw: jsonb("raw"),
}, (t) => ({ byUrl: index("pagespeed_url_idx").on(t.clientId, t.url, t.measuredAt) }));

/** Keywords whose rank is checked (provisional list in Phase 2: top GSC queries + profile keywords). */
export const rankKeywords = pgTable("rank_keywords", {
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  keyword: text("keyword").notNull(),
  source: text("source").notNull(), // gsc | profile | target
  addedAt: ts("added_at").notNull().defaultNow(),
  active: boolean("active").notNull().default(true),
}, (t) => ({ pk: uniqueIndex("rank_keywords_pk").on(t.clientId, t.keyword) }));

/** Rank checks (DataForSEO Google organic SERP). */
export const rankChecks = pgTable("rank_checks", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  keyword: text("keyword").notNull(),
  checkedAt: ts("checked_at").notNull().defaultNow(),
  day: text("day").notNull(),
  locationCode: integer("location_code").notNull(),
  device: text("device").notNull(),
  rankGroup: integer("rank_group"),     // null = not in the results checked
  rankAbsolute: integer("rank_absolute"),
  url: text("url"),
  localPack: boolean("local_pack").notNull().default(false),
  inLocalPack: boolean("in_local_pack").notNull().default(false),
  aiOverview: boolean("ai_overview").notNull().default(false),
  top: jsonb("top"),                    // the top 10 domains/urls, for SERP briefs later
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
}, (t) => ({ byKw: index("rank_checks_kw_idx").on(t.clientId, t.keyword, t.checkedAt), uniqDay: uniqueIndex("rank_checks_day_uq").on(t.clientId, t.keyword, t.day, t.device) }));

/** DataForSEO tasks waiting in the Standard queue. */
export const dfsTasks = pgTable("dfs_tasks", {
  taskId: text("task_id").primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  keyword: text("keyword"),
  day: text("day").notNull(),
  device: text("device").notNull(),
  locationCode: integer("location_code").notNull(),
  postedAt: ts("posted_at").notNull().defaultNow(),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  status: text("status").notNull().default("posted"), // posted | done | error
  error: text("error"),
});

/** Spend on paid data APIs (DataForSEO), for the data budget. */
export const dataCosts = pgTable("data_costs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  provider: text("provider").notNull(),
  clientId: text("client_id"),
  endpoint: text("endpoint").notNull(),
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => ({ byTime: index("data_costs_time_idx").on(t.createdAt) }));

/** Each connector's state per client: last sync, last error, enabled. */
export const connectors = pgTable("connectors", {
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // gsc | inspection | ga4 | pagespeed | ranks | sitemap
  status: text("status").notNull().default("not_set_up"), // not_set_up | ok | error | paused
  lastSyncAt: ts("last_sync_at"),
  lastOkAt: ts("last_ok_at"),
  lastError: text("last_error"),
  detail: jsonb("detail"),
}, (t) => ({ pk: uniqueIndex("connectors_pk").on(t.clientId, t.kind) }));

/** Baseline snapshots (taken before a domain's first publish; provisional in Phase 2). */
export const baselines = pgTable("baselines", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // provisional | final
  status: text("status").notNull(), // collecting | complete | failed
  startedAt: ts("started_at").notNull().defaultNow(),
  completedAt: ts("completed_at"),
  missing: jsonb("missing").notNull().default([]),
  summary: jsonb("summary"),
}, (t) => ({ byClient: index("baselines_client_idx").on(t.clientId, t.startedAt) }));

/* ------------------------------------------------------------------ Phase 3: strategy, briefs, approvals */

/** A client's target keyword list (build prompt 8.2). Versioned; one approved version is current. */
export const targetLists = pgTable("target_lists", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  status: text("status").notNull().default("draft"), // draft | approved | superseded
  createdAt: ts("created_at").notNull().defaultNow(),
  createdBy: text("created_by"),
  approvedAt: ts("approved_at"),
  approvedBy: text("approved_by"),
  note: text("note"),
  summary: jsonb("summary"), // counts, cost, what was missing when it was built
}, (t) => ({ uq: uniqueIndex("target_lists_client_version_uq").on(t.clientId, t.version) }));

export const targetKeywords = pgTable("target_keywords", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  listId: bigint("list_id", { mode: "number" }).notNull().references(() => targetLists.id, { onDelete: "cascade" }),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  keyword: text("keyword").notNull(),
  source: text("source").notNull(), // profile | gsc | ai | manual
  intent: text("intent"), // informational | commercial | transactional | navigational | local
  volume: integer("volume"),
  difficulty: integer("difficulty"),
  position: numeric("position", { precision: 8, scale: 2 }),
  mappedUrl: text("mapped_url"),   // the URL on the domain that already serves this query, if any
  action: text("action").notNull().default("new"), // new | improve | skip
  assetType: text("asset_type"),
  money: boolean("money").notNull().default(false), // in the committed subset of 6-12 money keywords
  keep: boolean("keep").notNull().default(true),    // false = the owner removed it from the list
  reason: text("reason"),
  data: jsonb("data"), // evidence: GSC pages x impressions, AI rationale
}, (t) => ({ uq: uniqueIndex("target_keywords_list_kw_uq").on(t.listId, t.keyword), byClient: index("target_keywords_client_idx").on(t.clientId) }));

/** Live top-10 for a keyword, captured before drafting (8.3). Competitor data is untrusted. */
export const serpSnapshots = pgTable("serp_snapshots", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  keyword: text("keyword").notNull(),
  fetchedAt: ts("fetched_at").notNull().defaultNow(),
  locationCode: integer("location_code"),
  device: text("device"),
  features: jsonb("features"),  // { localPack, aiOverview, itemTypes[] }
  results: jsonb("results"),    // [{ rank, domain, url, title, pageType, h1, h2: [], words, fetched: bool, note }]
  summary: text("summary"),     // the text added to the brief
  costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
}, (t) => ({ byKw: index("serp_snapshots_kw_idx").on(t.clientId, t.keyword, t.fetchedAt) }));

/** What waits for a decision in the Approval Inbox (section 11). */
export const inboxItems = pgTable("inbox_items", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),   // asset | target_list  (later: link_insertion, tech_fix, report, velocity, disavow, refresh)
  refId: text("ref_id").notNull(), // asset id, target list id, ...
  status: text("status").notNull().default("open"), // open | approved | rejected | snoozed
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  snoozeUntil: ts("snooze_until"),
  rejectReason: text("reject_reason"),
  decidedBy: text("decided_by"),
  decidedAt: ts("decided_at"),
  contentSha256: text("content_sha256"), // the content the item showed when it was last put in the inbox
  data: jsonb("data"), // display summary: title, keyword, score, placeholders, cost, review minutes
}, (t) => ({ uq: uniqueIndex("inbox_items_ref_uq").on(t.clientId, t.kind, t.refId), byStatus: index("inbox_items_status_idx").on(t.status, t.createdAt) }));

/**
 * An owner's approval, bound to the exact content (guardrail 3). The publish gate (Phase 4)
 * accepts an approval only if its hash still matches, its signature verifies, it has not been
 * revoked and it has not expired (72 hours).
 */
export const approvals = pgTable("approvals", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  itemType: text("item_type").notNull(), // asset | target_list
  itemId: text("item_id").notNull(),
  contentSha256: text("content_sha256").notNull(),
  approvedBy: text("approved_by").notNull(),
  approvedAt: ts("approved_at").notNull().defaultNow(),
  twofaAt: ts("twofa_at").notNull(),   // when the approver last passed 2FA (must be within 12 hours)
  expiresAt: ts("expires_at").notNull(),
  withEdits: boolean("with_edits").notNull().default(false),
  revokedAt: ts("revoked_at"),
  revokedReason: text("revoked_reason"),
  signature: text("signature").notNull(), // HMAC over the fields above, key derived from MASTER_KEY
}, (t) => ({ byItem: index("approvals_item_idx").on(t.clientId, t.itemType, t.itemId, t.approvedAt) }));

/** "I checked the facts on this exact content." Owner or editor. Bound to the content hash. */
export const factChecks = pgTable("fact_checks", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  assetId: text("asset_id").notNull(),
  contentSha256: text("content_sha256").notNull(),
  checkedBy: text("checked_by").notNull(),
  checkedAt: ts("checked_at").notNull().defaultNow(),
}, (t) => ({ uq: uniqueIndex("fact_checks_uq").on(t.clientId, t.assetId, t.contentSha256) }));

/* ------------------------------------------------------------------ Phase 4: publishing */

/**
 * Per-domain publishing settings and health (build prompt section 7): the site adapter, velocity
 * caps, the publish window and the circuit breaker. One row per client; created on first use from
 * config/owner.yaml (clients[].publishing) and the defaults in src/publish/limits.ts.
 */
export const publishSettings = pgTable("publish_settings", {
  clientId: text("client_id").primaryKey().references(() => clients.id, { onDelete: "cascade" }),
  adapter: jsonb("adapter").notNull().default({}),            // SiteAdapterConfig (src/publish/types.ts)
  maxPerDay: integer("max_per_day").notNull().default(2),
  maxPerWeek: integer("max_per_week").notNull().default(8),
  windowStartHour: integer("window_start_hour").notNull().default(8),  // local time of the machine's timezone (owner.yaml timezone)
  windowEndHour: integer("window_end_hour").notNull().default(18),     // exclusive
  breaker: text("breaker").notNull().default("green"),        // green | tripped
  breakerAt: ts("breaker_at"),
  breakerDetail: jsonb("breaker_detail"),                     // { checked, notIndexed, urls: [...] } when tripped; { resumedBy } after a resume
  firstPublishAt: ts("first_publish_at"),                     // start of "weeks 1-2"
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/**
 * One attempt to put one approved asset on its site: from preview to live, verified, or rolled back.
 * Status: preparing | preview_ready | authorized | publishing | published | verified | mismatch |
 *         failed | cancelled | rolled_back.
 */
export const publications = pgTable("publications", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  assetId: text("asset_id").notNull(),
  kind: text("kind").notNull(),                 // new | improve | rollback
  countsTowardCaps: boolean("counts_toward_caps").notNull().default(true), // new URLs and improve publishes that change body content
  status: text("status").notNull().default("preparing"),
  targetUrl: text("target_url").notNull(),      // the live URL this will have
  targetPath: text("target_path").notNull(),    // where it lives on the platform (repo file path, post id...)
  contentSha256: text("content_sha256").notNull(),   // assetContentSha at preview time: the approved text
  renderedSha256: text("rendered_sha256"),           // SHA-256 of the exact bytes sent to the site
  draft: jsonb("draft"),                        // connector state: { branch, prNumber, prUrl, headSha, baseSha, files: [...] }
  previewUrl: text("preview_url"),
  liveBeforeSha256: text("live_before_sha256"), // hash of what was live when captured (improve); null for a new URL
  rollbackOf: bigint("rollback_of", { mode: "number" }), // publication this one undoes (kind rollback)
  canary: boolean("canary").notNull().default(false),
  error: text("error"),
  createdBy: text("created_by"),
  createdAt: ts("created_at").notNull().defaultNow(),
  authorizedAt: ts("authorized_at"),
  publishedAt: ts("published_at"),
  verifiedAt: ts("verified_at"),
  result: jsonb("result"),                      // connector result: { mergeSha, ... }
}, (t) => ({ byClient: index("publications_client_idx").on(t.clientId, t.createdAt), byAsset: index("publications_asset_idx").on(t.clientId, t.assetId), byStatus: index("publications_status_idx").on(t.status) }));

/**
 * The signed publish authorization of guardrail 3(d): owner, content hash, target URL, 72 hours.
 * Created only from a human web session with 2FA in the last 12 hours. Used once.
 */
export const publishAuthorizations = pgTable("publish_authorizations", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  publicationId: bigint("publication_id", { mode: "number" }).notNull(),
  assetId: text("asset_id").notNull(),
  action: text("action").notNull(),             // publish | rollback
  contentSha256: text("content_sha256").notNull(),
  renderedSha256: text("rendered_sha256").notNull(),
  targetUrl: text("target_url").notNull(),
  draftRef: text("draft_ref").notNull(),        // what the owner looked at (for git: the branch head commit)
  ownerId: text("owner_id").notNull(),
  twofaAt: ts("twofa_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  revokedAt: ts("revoked_at"),
  revokedReason: text("revoked_reason"),
  signature: text("signature").notNull(),
}, (t) => ({ byPublication: index("publish_auth_publication_idx").on(t.clientId, t.publicationId) }));

/** The full before and after of every publish, live edit and rollback (build prompt 8.11). Kept forever. */
export const revisions = pgTable("revisions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  publicationId: bigint("publication_id", { mode: "number" }).notNull(),
  url: text("url").notNull(),
  path: text("path").notNull(),
  before: text("before"),                       // null: the file did not exist
  after: text("after"),                         // null: the file was removed
  beforeSha256: text("before_sha256"),
  afterSha256: text("after_sha256"),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => ({ byPublication: index("revisions_publication_idx").on(t.clientId, t.publicationId), byUrl: index("revisions_url_idx").on(t.clientId, t.url, t.createdAt) }));

/** Each check of a published URL against its approved version (build prompt 9.5). */
export const liveChecks = pgTable("live_checks", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  clientId: text("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
  publicationId: bigint("publication_id", { mode: "number" }).notNull(),
  url: text("url").notNull(),
  checkedAt: ts("checked_at").notNull().defaultNow(),
  ok: boolean("ok").notNull(),
  mismatches: jsonb("mismatches").notNull().default([]), // [{ field, expected, found }]
}, (t) => ({ byPublication: index("live_checks_publication_idx").on(t.clientId, t.publicationId, t.checkedAt) }));
