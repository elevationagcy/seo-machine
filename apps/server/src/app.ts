/**
 * HTTP API (Fastify). Bound to 127.0.0.1; Caddy is the only way in from outside.
 * Interim protection in Phase 1a is Caddy basic_auth (owner only); real accounts, 2FA and
 * per-user client access arrive in Phase 1b.
 */
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Config } from "./config.js";
import { liveSample } from "./llm/factory.js";
import { DocError, deleteDoc, getRunnerSettings, getState, patchKeywords, putDoc } from "./repo/docs.js";
import { JobError, clearFinished, createJob, getRunnerState, listJobs, removeJob, startRunner, stopRunner } from "./repo/jobs.js";

export interface AppDeps { cfg: Config; pool: pg.Pool; redis: Redis | null; webDist?: string | null }

/** Browser-side AI calls the UI may make through the server (v2 80-app.js:396 and :640). */
export const SUPPORT_PROMPT_OPENINGS = [
  "You are filling in a client profile for an SEO agency",
  "You are the SEO strategist at a local-marketing agency",
];
const SETTABLE_KEYWORD_FIELDS = new Set(["status", "assetId", "bestScore", "assetType"]);
const KEYWORD_STATUSES = new Set(["new", "queued", "done"]);
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

export async function buildApp(d: AppDeps): Promise<FastifyInstance> {
  const { cfg, pool, redis } = d;
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.authorization", "req.headers.cookie"] }, bodyLimit: 4 * 1024 * 1024 });

  app.setErrorHandler((err: any, _req, reply) => {
    const status = err instanceof DocError || err instanceof JobError ? err.status : err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) app.log.error(err);
    reply.code(status).send({ error: { code: status >= 500 ? "server_error" : "bad_request", message: status >= 500 ? "Server error" : err.message } });
  });
  // No caching of API answers anywhere between the server and the browser.
  app.addHook("onSend", async (req, reply) => { if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store"); });

  app.get("/api/health", async () => {
    const db = await pool.query("SELECT 1").then(() => true, () => false);
    const rd = redis ? await redis.ping().then((x: string) => x === "PONG", () => false) : false;
    return { ok: db && rd, db, redis: rd };
  });

  app.get("/api/meta", async () => ({
    llm: { mode: cfg.llm.mode, available: cfg.llm.mode === "mock" || !!cfg.llm.openrouterKey, models: cfg.llm.models },
  }));

  app.get<{ Querystring: { since?: string } }>("/api/state", async (req) => {
    const since = typeof req.query.since === "string" && !Number.isNaN(Date.parse(req.query.since)) ? new Date(Date.parse(req.query.since) - 5000).toISOString() : undefined;
    const [state, jobs, runner, settings] = await Promise.all([getState(pool, since), listJobs(pool), getRunnerState(pool), getRunnerSettings(pool)]);
    const running = jobs.filter((j) => j.status === "running");
    const current = running[running.length - 1] ?? null;
    let stream = { jobId: current?.id ?? null, label: "", text: "" };
    if (current && redis) {
      const s = await redis.get(`stream:${current.id}`).catch(() => null);
      if (s) { try { const v = JSON.parse(s); stream = { jobId: current.id, label: String(v.label ?? ""), text: String(v.text ?? "") }; } catch { /* ignore */ } }
    }
    return { ...state, full: !since, jobs, runner: { ...runner, settings, current: current?.id ?? null, stream } };
  });

  app.put<{ Params: { col: string; id: string } }>("/api/docs/:col/:id", async (req) => {
    const r = await putDoc(pool, req.params.col, req.params.id, req.body);
    return { id: r.id, version: r.version, updatedAt: r.updatedAt };
  });
  app.delete<{ Params: { col: string; id: string } }>("/api/docs/:col/:id", async (req) => {
    await deleteDoc(pool, req.params.col, req.params.id);
    return { ok: true };
  });

  const nudge = () => { if (redis) void redis.publish("seo:dispatch", "1").catch(() => {}); };
  app.post<{ Body: { mockWindow?: Record<string, unknown> } }>("/api/runner/start", async (req) => {
    const r = await startRunner(pool, req.body?.mockWindow && typeof req.body.mockWindow === "object" ? req.body.mockWindow : undefined);
    nudge();
    return r;
  });
  app.post("/api/runner/stop", async () => stopRunner(pool));
  app.put<{ Body: { target?: number; maxRounds?: number } }>("/api/runner/settings", async (req) => {
    const cur = await getRunnerSettings(pool);
    const t = Number(req.body?.target), m = Number(req.body?.maxRounds);
    const next = { target: t >= 8 && t <= 10 ? t : cur.target, maxRounds: m >= 1 && m <= 5 ? Math.round(m) : cur.maxRounds };
    await pool.query("UPDATE settings SET data = $1, version = version + 1, updated_at = now() WHERE id = 'runner'", [next]);
    return next;
  });

  app.post<{ Body: any }>("/api/jobs", async (req) => {
    const body: any = req.body ?? {};
    const mock = body.mock === true || cfg.llm.mode === "mock";
    const spec = { ...body };
    delete spec.mock;
    if (!mock) delete spec.mockFlags;
    const job = await createJob(pool, spec, { mock });
    nudge();
    return job;
  });
  app.delete<{ Params: { id: string } }>("/api/jobs/:id", async (req) => { await removeJob(pool, req.params.id); return { ok: true }; });
  app.post("/api/jobs/clear-finished", async () => ({ removed: await clearFinished(pool) }));

  app.post<{ Params: { clientId: string; keywordId: string }; Body: { set?: Record<string, unknown> } }>("/api/clients/:clientId/keywords/:keywordId", async (req, reply) => {
    const set = req.body?.set;
    if (!set || typeof set !== "object") return reply.code(400).send({ error: { code: "bad_request", message: "set required" } });
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(set)) {
      if (!SETTABLE_KEYWORD_FIELDS.has(k)) return reply.code(400).send({ error: { code: "bad_request", message: `field ${k} can't be set here` } });
      if (k === "status" && !KEYWORD_STATUSES.has(String(v))) return reply.code(400).send({ error: { code: "bad_request", message: "unknown status" } });
      if (k === "bestScore" && v !== null && typeof v !== "number") return reply.code(400).send({ error: { code: "bad_request", message: "bestScore must be a number or null" } });
      if ((k === "assetId" || k === "assetType") && typeof v !== "string") return reply.code(400).send({ error: { code: "bad_request", message: `${k} must be a string` } });
      clean[k] = v;
    }
    const n = await patchKeywords(pool, req.params.clientId, [{ id: req.params.keywordId, set: clean }]);
    if (!n) return reply.code(404).send({ error: { code: "not_found", message: "keyword not found" } });
    return { ok: true };
  });

  /** The UI's two support calls (profile fill, keyword suggestions), on the support model. */
  app.post<{ Body: { input?: unknown; json?: boolean } }>("/api/ai/sample", async (req, reply) => {
    const input = req.body?.input;
    const first = typeof input === "string" ? input : Array.isArray(input) ? String((input.find((m: any) => m?.role === "user") as any)?.content ?? "") : "";
    if (!first || !SUPPORT_PROMPT_OPENINGS.some((p) => first.startsWith(p))) return reply.code(400).send({ error: { code: "invalid_request", message: "only the profile-fill and keyword-suggestion prompts run from the browser" } });
    const sample = liveSample(cfg, pool, redis, { clientId: null, jobId: null });
    if (!sample) return reply.code(503).send({ error: { code: "unavailable", message: "AI is unavailable: no OpenRouter API key is set on the server" } });
    const ac = new AbortController();
    req.raw.on("close", () => { if (!reply.sent) ac.abort(); });
    try {
      const opts = { modelTier: "default", signal: ac.signal, __role: "support" };
      if (req.body?.json) return { value: await sample.json(input as any, opts) };
      const r = await sample(input as any, opts);
      return { text: r.text, truncated: r.truncated };
    } catch (e: any) {
      const code = typeof e?.code === "string" ? e.code : "error";
      const status = code === "rate_limited" ? 429 : code === "invalid_json" ? 502 : code === "cancelled" ? 499 : 502;
      return reply.code(status).send({ error: { code, message: String(e?.message ?? "AI call failed") } });
    }
  });

  // The web UI (static files built by apps/web) from the same origin.
  const webDist = d.webDist ?? cfg.webDist;
  if (webDist && existsSync(webDist)) {
    app.get("/*", async (req, reply) => {
      const url = decodeURIComponent((req.url.split("?")[0] || "/"));
      const rel = normalize(url === "/" ? "/index.html" : url).replace(/^(\.\.[/\\])+/, "");
      const file = join(webDist, rel);
      if (!file.startsWith(webDist) || !existsSync(file)) return reply.code(404).send("Not found");
      reply.header("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
      reply.header("Cache-Control", extname(file) === ".html" ? "no-cache" : "public, max-age=300");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Referrer-Policy", "no-referrer");
      return readFileSync(file);
    });
  }
  return app;
}
