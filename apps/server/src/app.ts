/**
 * HTTP API (Fastify). Bound to 127.0.0.1; Caddy is the only way in from outside.
 *
 * Every request except the health check and the sign-in pages needs a full session
 * (password + 2FA). Each request then talks to the database through a connection scoped to
 * the clients that user may see (owners: all), so Postgres itself filters every read and
 * checks every write (row-level security, migration 0003). Roles: owner (everything),
 * editor (draft and run, on assigned clients), viewer (read only).
 */
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Config } from "./config.js";
import { MasterKey } from "./crypto/envelope.js";
import { scoped } from "./db/client.js";
import { liveSample } from "./llm/factory.js";
import { audit, docSha256 } from "./repo/audit.js";
import { DocError, deleteDoc, getRunnerSettings, getState, patchKeywords, putDoc } from "./repo/docs.js";
import { JobError, clearFinished, createJob, getJob, getRunnerState, listJobs, removeJob, startRunner, stopRunner } from "./repo/jobs.js";
import { clientIp, Limiter, loadAuth, registerAuthRoutes } from "./routes/auth.js";
import { registerAccountRoutes } from "./routes/account.js";
import { registerDataRoutes } from "./routes/data.js";
import { registerStrategyRoutes } from "./routes/strategy.js";
import { registerInboxRoutes } from "./routes/inbox.js";
import { registerPublishingRoutes } from "./routes/publishing.js";
import { defaultPublishDeps, PublishRefused, type PublishDeps } from "./publish/service.js";
import { checkJobGate } from "./serp/gate.js";
import type { SampleFn } from "@seo/kernel";
import { dataClients, type DataClients } from "./data/factory.js";
import { clientStatus } from "./clients.js";
import { checkBudget, type BudgetCheck } from "./budgets.js";
import type { Alerter } from "./alerts.js";

export interface AppDeps { cfg: Config; pool: pg.Pool; redis: Redis | null; webDist?: string | null; mk?: MasterKey; alerter?: Alerter | null; data?: DataClients; /** tests: a scripted AI for the strategy and inbox pages */ sample?: SampleFn | null; /** tests: an in-memory site behind the publishing pages */ publish?: PublishDeps }

declare module "fastify" { interface FastifyRequest { db: pg.Pool } }

/** Browser-side AI calls the UI may make through the server (v2 80-app.js:396 and :640). */
export const SUPPORT_PROMPT_OPENINGS = [
  "You are filling in a client profile for an SEO agency",
  "You are the SEO strategist at a local-marketing agency",
];
const SETTABLE_KEYWORD_FIELDS = new Set(["status", "assetId", "bestScore", "assetType"]);
const KEYWORD_STATUSES = new Set(["new", "queued", "done"]);
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

/** Paths anyone may reach (they check the session themselves where needed). */
const PUBLIC = new Set(["/api/health", "/login", "/login/2fa", "/setup/2fa", "/logout", "/favicon.ico"]);

/** The publish service for the pages. Without the site connector everything else must still run, so the pages then say that publishing is off. */
async function publishDeps(b: Parameters<typeof defaultPublishDeps>[0]): Promise<{ publish: PublishDeps; publishOff?: string }> {
  try { return { publish: await defaultPublishDeps(b) }; }
  catch (e: any) {
    b.log?.(`[publish] publishing is off: ${e?.message ?? e}`);
    const publishOff = "The part of the machine that talks to GitHub and Netlify isn't available on this server, so nothing can be published.";
    return { publish: { ...b, connectorFor: () => { throw new PublishRefused("connector_missing", publishOff); } }, publishOff };
  }
}

export async function buildApp(d: AppDeps): Promise<FastifyInstance> {
  const { cfg, redis } = d;
  const raw = d.pool;
  const sys = scoped(raw, "all");
  const mk = d.mk ?? MasterKey.fromBase64(cfg.masterKey);
  const limiter = new Limiter(redis);
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info", redact: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'] },
    bodyLimit: 4 * 1024 * 1024, trustProxy: "127.0.0.1",
  });
  app.decorateRequest("auth", null as any);
  app.decorateRequest("db", null as any);
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, body, done) => {
    try {
      // repeated fields (checkbox groups) become arrays
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of new URLSearchParams(String(body))) out[k] = k in out ? ([] as string[]).concat(out[k], v) : v;
      done(null, out);
    } catch (e) { done(e as Error, undefined); }
  });

  app.setErrorHandler((err: any, req, reply) => {
    const status = err instanceof DocError || err instanceof JobError ? err.status : err.statusCode && err.statusCode < 500 ? err.statusCode : err.code === "42501" ? 403 : 500;
    if (status >= 500) app.log.error(err);
    const message = status >= 500 ? "Server error" : err.code === "42501" ? "Not allowed for your account" : err.message;
    if (!req.url.startsWith("/api/") && req.method !== "GET") return reply.code(status).type("text/html").send(`<p>${String(message).replace(/[<>&]/g, "")}</p><p><a href="/account">Back</a></p>`);
    reply.code(status).send({ error: { code: status >= 500 ? "server_error" : err.code === "42501" ? "forbidden" : "bad_request", message } });
  });

  app.addHook("onSend", async (req, reply) => {
    if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "same-origin"); // "no-referrer" would make browsers send "Origin: null" on form posts, which the origin check refuses
    reply.header("X-Frame-Options", "DENY");
  });

  /* ---- authentication and access control for every request ---- */
  app.addHook("onRequest", async (req, reply) => {
    // Access checks use the path the router matched, not the raw URL: the router decodes
    // percent-escapes, so "/%61pi/jobs" reaches "/api/jobs" and must be treated as API.
    let path: string;
    try { path = decodeURIComponent(req.url.split("?")[0]); } catch { return reply.code(400).send({ error: { code: "bad_request", message: "Bad URL" } }); }
    const route = (req as any).routeOptions?.url as string | undefined;
    const isApi = path.startsWith("/api/") || (route ?? "").startsWith("/api/");
    // State-changing requests must come from this site's own pages (on top of SameSite=Strict cookies).
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      let host = ""; try { host = new URL(`http://${String(req.headers.host ?? "")}`).host; } catch { host = ""; } // normalises default ports
      const origin = String(req.headers.origin ?? "");
      const referer = String(req.headers.referer ?? "");
      let fromHost = "";
      try { fromHost = origin && origin !== "null" ? new URL(origin).host : referer ? new URL(referer).host : ""; } catch { fromHost = ""; }
      if (fromHost && origin.startsWith("https://") && fromHost.endsWith(":443")) fromHost = fromHost.slice(0, -4);
      if (!fromHost || fromHost !== host) return reply.code(403).send({ error: { code: "bad_origin", message: "Request didn't come from this site" } });
    }
    req.auth = await loadAuth(sys, req);
    if (PUBLIC.has(path)) return;
    const { session, user } = req.auth;
    if (!session || !user || session.stage !== "full") {
      if (isApi) return reply.code(401).send({ error: { code: "unauthenticated", message: "Sign in again" } });
      return reply.redirect("/login?next=" + encodeURIComponent(req.url.startsWith("/") ? req.url : "/"));
    }
    if (user.mustChangePassword && path !== "/account/password") {
      if (isApi) return reply.code(403).send({ error: { code: "password_change_required", message: "Choose a new password first" } });
      return reply.redirect("/account/password");
    }
    if (user.role === "viewer" && isApi && req.method !== "GET") return reply.code(403).send({ error: { code: "forbidden", message: "Your account can only view" } });
    req.db = scoped(raw, user.clients === "all" ? "all" : user.clients);
  });

  const owner = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.auth.user?.role !== "owner") return reply.code(403).send({ error: { code: "forbidden", message: "Only the owner can do this" } });
  };
  const who = (req: FastifyRequest) => ({ actorType: "user" as const, actorId: req.auth.user?.id ?? null, ip: clientIp(req) });

  registerAuthRoutes(app, { sys, redis, mk, limiter });
  registerAccountRoutes(app, { cfg, sys, raw, redis, mk, alerter: d.alerter ?? null, owner, who, limiter });
  const dataClientsForPages = d.data ?? dataClients(cfg);
  registerDataRoutes(app, { cfg, sys, redis, alerter: d.alerter ?? null, data: dataClientsForPages, who });
  const pageDeps = { cfg, sys, redis, mk, alerter: d.alerter ?? null, data: dataClientsForPages, who, sample: d.sample };
  registerStrategyRoutes(app, pageDeps);
  const publishing = d.publish ? { publish: d.publish } : await publishDeps({ cfg, sys, mk, alerter: d.alerter ?? null, data: dataClientsForPages, log: (m) => app.log.info(m) });
  registerInboxRoutes(app, { ...pageDeps, ...publishing });
  registerPublishingRoutes(app, { ...pageDeps, ...publishing });

  /* ---- API ---- */
  app.get("/api/health", async () => {
    const db = await sys.query("SELECT 1").then(() => true, () => false);
    const rd = redis ? await redis.ping().then((x: string) => x === "PONG", () => false) : false;
    return { ok: db && rd, db, redis: rd };
  });

  app.get("/api/meta", async (req) => ({
    llm: { mode: cfg.llm.mode, available: cfg.llm.mode === "mock" || !!cfg.llm.openrouterKey, models: cfg.llm.models },
    user: { email: req.auth.user!.email, role: req.auth.user!.role },
  }));

  app.get<{ Querystring: { since?: string } }>("/api/state", async (req) => {
    const since = typeof req.query.since === "string" && !Number.isNaN(Date.parse(req.query.since)) ? new Date(Date.parse(req.query.since) - 5000).toISOString() : undefined;
    const [state, jobs, runner, settings] = await Promise.all([getState(req.db, since), listJobs(req.db), getRunnerState(sys), getRunnerSettings(sys)]);
    const running = jobs.filter((j) => j.status === "running");
    const current = running[running.length - 1] ?? null;
    let stream = { jobId: current?.id ?? null, label: "", text: "" };
    if (current && redis) {
      const s = await redis.get(`stream:${current.id}`).catch(() => null);
      if (s) { try { const v = JSON.parse(s); stream = { jobId: current.id, label: String(v.label ?? ""), text: String(v.text ?? "") }; } catch { /* ignore */ } }
    }
    // The pause message can name a client; show it only if the paused job is visible to this user.
    let shown = runner;
    if (req.auth.user!.role !== "owner" && runner.state === "paused" && !jobs.some((j) => j.status === "paused")) shown = { ...runner, pauseMessage: "The queue is paused for another client's job." };
    // settings: { target, maxRounds, scoring }. scoring is for display only; it is changed on the Account page.
    return { ...state, full: !since, jobs, runner: { ...shown, settings, current: current?.id ?? null, stream } };
  });

  app.put<{ Params: { col: string; id: string } }>("/api/docs/:col/:id", async (req, reply) => {
    const { col, id } = req.params;
    if (col === "settings" && req.auth.user!.role !== "owner") return reply.code(403).send({ error: { code: "forbidden", message: "Only the owner can change house settings" } });
    if (col === "clients" && req.auth.user!.role !== "owner") {
      const exists = (await req.db.query("SELECT 1 FROM clients WHERE id = $1", [id])).rowCount;
      if (!exists) return reply.code(403).send({ error: { code: "forbidden", message: "Only the owner can add clients" } });
    }
    // The review record (history, scores of record, which version was kept) is written by the pipeline and the
    // inbox. Only the owner may change it through this route: an editor's save keeps what is stored, so findings
    // such as listed claims or YMYL issues can't be edited away before an approval.
    let body: any = req.body;
    if (col === "assets" && req.auth.user!.role !== "owner" && body && typeof body === "object") {
      const cur = (await req.db.query("SELECT data FROM assets WHERE id = $1", [id])).rows[0]?.data;
      if (cur) { body = { ...body }; for (const f of ["history", "bestRound", "before", "after", "ymyl"]) { if (f in cur) body[f] = cur[f]; else delete body[f]; } }
    }
    const r = await putDoc(req.db, col, id, body);
    const clientId = col === "clients" ? id : col === "settings" ? null : (r.data?.clientId ?? (col === "audits" ? id : null));
    await audit(sys, { ...who(req), action: `doc.save.${col}`, clientId, target: `${col}/${id}`, contentSha256: docSha256(r.data), outputs: { version: r.version } });
    return { id: r.id, version: r.version, updatedAt: r.updatedAt };
  });
  app.delete<{ Params: { col: string; id: string } }>("/api/docs/:col/:id", async (req, reply) => {
    const { col, id } = req.params;
    if (col === "clients" && req.auth.user!.role !== "owner") return reply.code(403).send({ error: { code: "forbidden", message: "Only the owner can delete a client" } });
    let clientId: string | null = null;
    if (["assets", "pages", "metrics", "audits"].includes(col)) clientId = (await req.db.query(`SELECT client_id FROM ${col} WHERE id = $1`, [id])).rows[0]?.client_id ?? null;
    if (col === "clients") clientId = id;
    await deleteDoc(req.db, col, id);
    await audit(sys, { ...who(req), action: `doc.delete.${col}`, clientId, target: `${col}/${id}` });
    return { ok: true };
  });

  const nudge = () => { if (redis) void redis.publish("seo:dispatch", "1").catch(() => {}); };
  /** The queue is shared by all clients: an editor may start or stop it only while every unfinished job is one of theirs. */
  const queueControl = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.auth.user?.role === "owner") return;
    const all = (await sys.query("SELECT count(*)::int AS n FROM jobs WHERE status <> 'done'")).rows[0].n;
    const mine = (await req.db.query("SELECT count(*)::int AS n FROM jobs WHERE status <> 'done'")).rows[0].n;
    if (all !== mine) return reply.code(403).send({ error: { code: "forbidden", message: "Other clients' jobs are in the queue, so only the owner can start or stop it right now" } });
  };
  app.post<{ Body: { mockWindow?: Record<string, unknown> } }>("/api/runner/start", { preHandler: queueControl }, async (req) => {
    const r = await startRunner(sys, req.body?.mockWindow && typeof req.body.mockWindow === "object" ? req.body.mockWindow : undefined);
    nudge();
    await audit(sys, { ...who(req), action: "queue.start" });
    return r;
  });
  app.post("/api/runner/stop", { preHandler: queueControl }, async (req) => {
    const r = await stopRunner(sys);
    await audit(sys, { ...who(req), action: "queue.stop" });
    return r;
  });
  // The Run screen's target and rounds. It knows nothing of the scoring method, so only these two
  // fields are merged into the document: `scoring` (and anything else) is never reset here,
  // even if a browser sends it back. The scoring method changes only on the Account page or at
  // the end of a calibration run (docs/SCORING-V3.md section 8).
  app.put<{ Body: { target?: number; maxRounds?: number } }>("/api/runner/settings", { preHandler: owner }, async (req) => {
    const cur = await getRunnerSettings(sys);
    const t = Number(req.body?.target), m = Number(req.body?.maxRounds);
    const next = { target: t >= 8 && t <= 10 ? t : cur.target, maxRounds: m >= 1 && m <= 5 ? Math.round(m) : cur.maxRounds };
    await sys.query(
      `INSERT INTO settings (id, data) VALUES ('runner', $1::jsonb)
         ON CONFLICT (id) DO UPDATE SET data = settings.data || EXCLUDED.data, version = settings.version + 1, updated_at = now()`,
      [JSON.stringify(next)],
    );
    await audit(sys, { ...who(req), action: "queue.settings", inputs: { from: { target: cur.target, maxRounds: cur.maxRounds }, to: next } });
    return next;
  });

  app.post<{ Body: any }>("/api/jobs", async (req, reply) => {
    const body: any = req.body ?? {};
    const mock = body.mock === true || cfg.llm.mode === "mock";
    const spec = { ...body };
    delete spec.mock;
    if (!mock) delete spec.mockFlags;
    if (!(await req.db.query("SELECT 1 FROM clients WHERE id = $1", [String(spec.clientId ?? "")])).rowCount) {
      return reply.code(404).send({ error: { code: "not_found", message: "No such client" } });
    }
    if (clientStatus(cfg, String(spec.clientId ?? "")) === "dormant") {
      return reply.code(409).send({ error: { code: "client_dormant", message: "This client is dormant. The owner switches it to active in config/owner.yaml once its previous vendor is offboarded." } });
    }
    if (!mock) {
      const b: BudgetCheck = await checkBudget(sys, String(spec.clientId ?? ""));
      if (!b.ok) return reply.code(409).send({ error: { code: "budget_reached", message: b.message } });
    }
    let gate: Awaited<ReturnType<typeof checkJobGate>> | null = null;
    if (!mock) {
      // Intent and cannibalisation gate (8.4): docs/PHASE-3-SPEC.md part B
      const g = gate = await checkJobGate(req.db, sys, cfg, spec);
      if (!g.ok) return reply.code(409).send({ error: { code: g.code ?? "overlap", message: g.message ?? "This keyword overlaps an existing page.", evidence: g.evidence ?? null, overridable: g.overridable === true } });
    }
    delete spec.notOnApprovedList; // set from the gate's result only, never from the request
    if (gate?.notOnApprovedList) spec.notOnApprovedList = true;
    const job = await createJob(req.db, spec, { mock });
    nudge();
    await audit(sys, { ...who(req), action: "job.create", clientId: job.clientId, target: job.id, inputs: { keyword: job.keyword, assetType: job.assetType, mode: job.mode, mock, ...(gate?.notOnApprovedList ? { notOnApprovedList: true } : {}), ...((gate as any)?.overlapOverride ? { overlapOverride: (gate as any).overlapOverride } : {}) } });
    return job;
  });
  app.delete<{ Params: { id: string } }>("/api/jobs/:id", async (req, reply) => {
    const visible = await getJob(req.db, req.params.id);
    if (!visible) return reply.code(404).send({ error: { code: "not_found", message: "No such job" } });
    await removeJob(sys, req.params.id);
    await audit(sys, { ...who(req), action: "job.remove", clientId: visible.job.clientId, target: req.params.id });
    return { ok: true };
  });
  app.post("/api/jobs/clear-finished", async (req) => {
    const removed = await clearFinished(req.db);
    await audit(sys, { ...who(req), action: "job.clear_finished", outputs: { removed } });
    return { removed };
  });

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
    const n = await patchKeywords(req.db, req.params.clientId, [{ id: req.params.keywordId, set: clean }]);
    if (!n) return reply.code(404).send({ error: { code: "not_found", message: "keyword not found" } });
    await audit(sys, { ...who(req), action: "keyword.status", clientId: req.params.clientId, target: req.params.keywordId, inputs: clean });
    return { ok: true };
  });

  /** The UI's two support calls (profile fill, keyword suggestions), on the support model. */
  app.post<{ Body: { input?: unknown; json?: boolean } }>("/api/ai/sample", async (req, reply) => {
    const input = req.body?.input;
    // Only the plain prompt string the two v2 calls send: no message lists, so nothing can be added around it.
    const first = typeof input === "string" && input.length <= 120_000 ? input : "";
    if (!first || !SUPPORT_PROMPT_OPENINGS.some((p) => first.startsWith(p))) return reply.code(400).send({ error: { code: "invalid_request", message: "only the profile-fill and keyword-suggestion prompts run from the browser" } });
    const sample = liveSample(cfg, sys, redis, { clientId: null, jobId: null }, d.alerter ?? null);
    if (!sample) return reply.code(503).send({ error: { code: "unavailable", message: "AI is unavailable: no OpenRouter API key is set on the server" } });
    const b = await checkBudget(sys, null);
    if (!b.ok) return reply.code(409).send({ error: { code: "budget_reached", message: b.message } });
    const ac = new AbortController();
    req.raw.on("close", () => { if (!reply.sent) ac.abort(); });
    await audit(sys, { ...who(req), action: "ai.support_call", reason: first.slice(0, 60) });
    try {
      const opts = { modelTier: "default", signal: ac.signal, __role: "support" };
      if (req.body?.json) return { value: await sample.json(input as any, opts) };
      const r = await sample(input as any, opts);
      return { text: r.text, truncated: r.truncated };
    } catch (e: any) {
      const code = typeof e?.code === "string" ? e.code : "error";
      const status = code === "rate_limited" ? 429 : code === "budget_reached" ? 409 : code === "cancelled" ? 499 : 502;
      return reply.code(status).send({ error: { code, message: String(e?.message ?? "AI call failed") } });
    }
  });

  // The web UI (static files built by apps/web), only for signed-in users (the hook above).
  const webDist = d.webDist ?? cfg.webDist;
  if (webDist && existsSync(webDist)) {
    app.get("/*", async (req, reply) => {
      const url = decodeURIComponent((req.url.split("?")[0] || "/"));
      const rel = normalize(url === "/" ? "/index.html" : url).replace(/^(\.\.[/\\])+/, "");
      const file = join(webDist, rel);
      if (!file.startsWith(webDist) || !existsSync(file) || rel.endsWith("build-manifest.json")) return reply.code(404).send("Not found");
      reply.header("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
      reply.header("Cache-Control", "no-cache");
      return readFileSync(file);
    });
  }
  return app;
}
