/**
 * Phase 3 part C: approvals (signature, expiry, revocation, tampering), inbox sync, and the
 * Approval Inbox pages and actions, on real Postgres and Redis. No AI and no outside service.
 */
import { Redis } from "ioredis";
import type pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { MasterKey } from "../src/crypto/envelope.js";
import { approvalCanonicalString, assetContentSha, canonicalJson, recordApproval, revokeApprovals, verifyApproval } from "../src/inbox/approvals.js";
import { syncInbox } from "../src/inbox/sync.js";
import { startWorker } from "../src/jobs/queue.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, testMk, TEST_MASTER_KEY, type TestUser } from "./helpers/auth.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let sys: pg.Pool; let redis: Redis; let cfg: Config; let app: FastifyInstance;
let owner: TestUser; let editor: TestUser; let viewer: TestUser; let editorB: TestUser;
const mk = testMk();
const HOUR = 3600_000;

beforeAll(async () => {
  svc = await startServices();
  cfg = loadConfig({ ...process.env, DATABASE_URL: svc.appUrl, REDIS_URL: svc.redisUrl, LLM_MODE: "mock", OPENROUTER_API_KEY: "", MASTER_KEY: TEST_MASTER_KEY });
  redis = new Redis(svc.redisUrl, { maxRetriesPerRequest: 3 });
});
afterAll(async () => { await app?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); redis?.disconnect(); await svc?.stop(); });
beforeEach(async () => {
  await app?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await redis.flushall();
  await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool;
  appRaw = createDb(svc.appUrl, 6).pool;
  sys = scoped(appRaw, "all");
  app = await buildApp({ cfg, pool: appRaw, redis });
  for (const id of ["alpha", "beta"]) await admin.query("INSERT INTO clients (id, name, data) VALUES ($1, $2, $3)", [id, id === "alpha" ? "Alpha Remodeling" : "Beta Dental", { name: id === "alpha" ? "Alpha Remodeling" : "Beta Dental", website: `https://${id}.example`, keywords: [] }]);
  owner = await makeUser(appRaw, "owner");
  editor = await makeUser(appRaw, "editor", { clients: ["alpha"] });
  viewer = await makeUser(appRaw, "viewer", { clients: ["alpha"] });
  editorB = await makeUser(appRaw, "editor", { clients: ["beta"] });
});

const SHA = "a".repeat(64); const SHA2 = "b".repeat(64);
const ref = (o: any = {}) => ({ clientId: "alpha", itemType: "asset", itemId: "a1", contentSha256: SHA, ...o });
const record = (o: any = {}, pool: pg.Pool = sys) => recordApproval(pool, mk, { ...ref(), userId: owner.id, twofaAt: new Date().toISOString(), withEdits: false, ...o });
const reason = async (o: any = {}, key: MasterKey = mk, pool: pg.Pool = sys) => { const v = await verifyApproval(pool, key, ref(o)); return v.ok ? "ok" : v.reason; };

describe("assetContentSha", () => {
  it("is stable: key order, Unicode form and everything outside `final` don't matter", () => {
    const a = { final: { markdown: "Cafe\u0301 menu", h1: "Hi", images: [{ altText: "x", placement: "y" }] }, after: 7, status: "passed" };
    const b = { status: "needs facts", history: [1, 2], final: { images: [{ placement: "y", altText: "x" }], h1: "Hi", markdown: "Caf\u00e9 menu" } };
    expect(assetContentSha(a)).toBe(assetContentSha(b));
    expect(assetContentSha(a)).toMatch(/^[0-9a-f]{64}$/);
  });
  it("is sensitive: any text, field, or order of a list changes it", () => {
    const base = { final: { markdown: "Text", h1: "Hi", links: ["a", "b"] } };
    const s = assetContentSha(base);
    for (const f of [{ markdown: "Text.", h1: "Hi", links: ["a", "b"] }, { markdown: "text", h1: "Hi", links: ["a", "b"] }, { markdown: "Text", h1: "Hi", links: ["b", "a"] }, { markdown: "Text", h1: "Hi" }, { markdown: "Text", h1: "Hi", links: ["a", "b"], schemaNotes: "" }, { markdown: "Text ", h1: "Hi", links: ["a", "b"] }]) expect(assetContentSha({ final: f })).not.toBe(s);
  });
  it("survives a round trip through jsonb, and refuses an asset without content", async () => {
    const a = { clientId: "alpha", final: { z: "é — “q”", a: { c: [1, null, true, 1.5], b: "line\nline" } } };
    await admin.query("INSERT INTO assets (id, client_id, data) VALUES ('rt', 'alpha', $1)", [a]);
    expect(assetContentSha((await sys.query("SELECT data FROM assets WHERE id = 'rt'")).rows[0].data)).toBe(assetContentSha(a));
    expect(() => assetContentSha({})).toThrow(/no kept content/); expect(() => assetContentSha(null)).toThrow();
    expect(canonicalJson({ b: 1, a: undefined })).toBe('{"b":1}');
  });
});

describe("approvals", () => {
  it("records and verifies, with every time read back from Postgres exactly as signed", async () => {
    const twofaAt = new Date(Date.now() - 3 * HOUR - 7).toISOString();
    const a = await record({ twofaAt, withEdits: true });
    expect(a).toMatchObject({ clientId: "alpha", itemType: "asset", itemId: "a1", contentSha256: SHA, approvedBy: owner.id, twofaAt, withEdits: true, revokedAt: null });
    expect(Date.parse(a.expiresAt) - Date.parse(a.approvedAt)).toBe(72 * HOUR);
    const v = await verifyApproval(sys, mk, ref());
    expect(v).toEqual({ ok: true, approval: a });
    expect(await reason()).toBe("ok");
    // the session time zone of the connection doesn't matter
    const c = await admin.connect();
    try { await c.query("SET TIME ZONE 'America/Los_Angeles'"); expect((await verifyApproval(c, mk, ref())).ok).toBe(true); } finally { c.release(true); }
  });

  it("the signed string can't be confused by ids that contain separators", () => {
    const f = { clientId: "a", itemType: "b", itemId: "c", contentSha256: SHA, approvedBy: "u", approvedAt: "t1", twofaAt: "t2", expiresAt: "t3", withEdits: false };
    const s = new Set([approvalCanonicalString(f), approvalCanonicalString({ ...f, clientId: 'a","b', itemType: "c" }), approvalCanonicalString({ ...f, clientId: "a|b", itemType: "" }), approvalCanonicalString({ ...f, clientId: "a", itemType: "|b" })]);
    expect(s.size).toBe(4);
  });

  it("needs 2FA within 12 hours, a real hash and an active owner", async () => {
    await expect(record({ twofaAt: new Date(Date.now() - 12 * HOUR - 1000).toISOString() })).rejects.toThrow(/last 12 hours/);
    await expect(record({ twofaAt: null })).rejects.toThrow(/last 12 hours/);
    await expect(record({ twofaAt: "nonsense" })).rejects.toThrow(/last 12 hours/);
    await expect(record({ twofaAt: new Date(Date.now() + HOUR).toISOString() })).rejects.toThrow(/last 12 hours/);
    await expect(record({ contentSha256: "abc" })).rejects.toThrow(/SHA-256/);
    await expect(record({ userId: editor.id })).rejects.toThrow(/owner/);
    await admin.query("UPDATE users SET disabled = true WHERE id = $1", [owner.id]);
    await expect(record()).rejects.toThrow(/owner/);
    expect((await admin.query("SELECT 1 FROM approvals")).rowCount).toBe(0);
    await admin.query("UPDATE users SET disabled = false WHERE id = $1", [owner.id]);
    expect((await record({ twofaAt: new Date(Date.now() - 12 * HOUR + 60_000).toISOString() })).id).toBeGreaterThan(0);
  });

  it("gives the right reason: none, hash_changed, revoked, expired", async () => {
    expect(await reason()).toBe("none");
    const old = await record();
    expect(await reason({ contentSha256: SHA2 })).toBe("hash_changed");
    expect(await reason({ itemId: "a2" })).toBe("none"); expect(await reason({ itemType: "target_list" })).toBe("none");
    expect(await revokeApprovals(sys, { ...ref(), reason: "rejected" })).toBe(1);
    expect(await reason()).toBe("revoked");
    expect(await revokeApprovals(sys, { ...ref(), reason: "again" })).toBe(0);
    // clearing the revocation in the database doesn't bring it back
    await admin.query("UPDATE approvals SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1", [old.id]);
    expect(await reason()).toBe("bad_signature");
    expect((await record()).id).toBeGreaterThan(old.id);
    expect(await reason()).toBe("ok"); // a new approval of the same content counts
  });

  it("expires after 72 hours", async () => {
    const real = Date.now;
    try { Date.now = () => real() - 73 * HOUR; await record({ twofaAt: new Date(real() - 73 * HOUR).toISOString() }); } finally { Date.now = real; }
    expect(await reason()).toBe("expired");
    await record(); expect(await reason()).toBe("ok");
  });

  it("tampering in the database makes verification fail every time", async () => {
    const a = await record(); const good = (await admin.query("SELECT * FROM approvals WHERE id = $1", [a.id])).rows[0];
    const tamper = async (sql: string, params: any[] = []) => { await admin.query(`UPDATE approvals SET ${sql} WHERE id = ${a.id}`, params); };
    const restore = () => admin.query("UPDATE approvals SET client_id=$2, item_type=$3, item_id=$4, content_sha256=$5, approved_by=$6, approved_at=$7, twofa_at=$8, expires_at=$9, with_edits=$10, signature=$11 WHERE id=$1",
      [a.id, good.client_id, good.item_type, good.item_id, good.content_sha256, good.approved_by, good.approved_at, good.twofa_at, good.expires_at, good.with_edits, good.signature]);
    await tamper("content_sha256 = $1", [SHA2]);
    expect(await reason({ contentSha256: SHA2 })).toBe("bad_signature"); expect(await reason()).toBe("hash_changed"); await restore();
    await tamper("expires_at = expires_at + interval '1 year'"); expect(await reason()).toBe("bad_signature"); await restore();
    await tamper("expires_at = expires_at + interval '1 microsecond'"); expect(await reason()).toBe("bad_signature"); await restore();
    await tamper("expires_at = 'infinity'"); expect(await reason()).toBe("bad_signature"); await restore();
    await tamper("item_id = 'a2'"); expect(await reason({ itemId: "a2" })).toBe("bad_signature"); expect(await reason()).toBe("none"); await restore();
    await tamper("item_type = 'target_list'"); expect(await reason({ itemType: "target_list" })).toBe("bad_signature"); await restore();
    await tamper("client_id = 'beta'"); expect(await reason({ clientId: "beta" })).toBe("bad_signature"); await restore();
    await tamper("approved_by = $1", [editor.id]); expect(await reason()).toBe("bad_signature"); await restore();
    await tamper("twofa_at = now() + interval '1 second'"); expect(await reason()).toBe("bad_signature"); await restore();
    await tamper("approved_at = approved_at - interval '1 hour'"); expect(await reason()).toBe("bad_signature"); await restore();
    await tamper("with_edits = NOT with_edits"); expect(await reason()).toBe("bad_signature"); await restore();
    // a signature copied from another, valid row
    const other = await record({ itemId: "a2", contentSha256: SHA2 });
    await tamper("signature = $1", [other.signature]); expect(await reason()).toBe("bad_signature"); await restore();
    for (const s of ["", "zz", good.signature.slice(0, 63), good.signature + "00", good.signature.toUpperCase()]) { await tamper("signature = $1", [s]); expect(await reason()).toBe("bad_signature"); }
    await restore(); expect(await reason()).toBe("ok");
    expect(await reason({}, MasterKey.fromBase64(MasterKey.generate()))).toBe("bad_signature"); // another master key
    // a forged newer row doesn't hide the genuine one, and never verifies by itself
    await admin.query("INSERT INTO approvals (client_id, item_type, item_id, content_sha256, approved_by, twofa_at, expires_at, signature) VALUES ('alpha','asset','a1',$1,$2,now(),now() + interval '3 days',$3)", [SHA, owner.id, good.signature]);
    const v = await verifyApproval(sys, mk, ref()); expect(v.ok && v.approval.id).toBe(a.id);
  });

  it("works with a client-scoped pool, and one client's approval never verifies for another", async () => {
    const alpha = scoped(appRaw, ["alpha"]); const beta = scoped(appRaw, ["beta"]);
    await record({}, alpha);
    expect(await reason({}, mk, alpha)).toBe("ok"); expect(await reason()).toBe("ok");
    expect(await reason({ clientId: "beta" })).toBe("none"); // same item id and hash, other client
    expect(await reason({}, mk, beta)).toBe("none");         // row-level security hides the row
    await expect(record({}, beta)).rejects.toThrow(/row-level security/);
    expect(await revokeApprovals(beta, { ...ref(), reason: "x" })).toBe(0);
    expect(await reason()).toBe("ok");
  });
});

/* ------------------------------------------------------------------ inbox */

const review = (o: any = {}) => ({ round: 0, kind: "draft", at: "2026-12-28T00:00:00Z", scores: { grammar: 8, accuracy: 7, human: 7, seo: 7, aeo: 7 }, rawScores: { grammar: 8, accuracy: 7, human: 7, seo: 7, aeo: 7 }, overall: 7.2, modelOverall: 7, caps: [], issues: [], lintIssues: [], inventedClaims: [], missingFacts: [], clientFactsUsed: [], verdict: "Fine.", words: 10, ...o });
const MD_OK = "# Kitchen remodeling\n\nAlpha Remodeling remodels kitchens in Glendale. We finished 120 kitchens since 2019.\n\n## Cost\n\nA kitchen takes about 6 weeks.";
const mkAsset = (o: any = {}, final: any = {}) => ({
  clientId: "alpha", keyword: "kitchen remodeling", assetType: "landing", status: "below target", after: 7.2, rounds: 1, bestRound: 0, history: [review()], lint: [], similarity: { score: 0, id: null, keyword: null },
  final: { titleTag: "Kitchen Remodeling | Alpha", metaDescription: "Kitchen remodeling in Glendale.", slug: "/kitchen-remodeling", h1: "Kitchen remodeling", primaryKeyword: "kitchen remodeling", secondaryKeywords: ["kitchens"], markdown: MD_OK, images: [{ placement: "top", description: "a kitchen", altText: "Kitchen", extra: "kept" }], internalLinks: [{ anchor: "Contact", targetUrlOrPageIdea: "https://alpha.example/contact" }], schema: ['{"@type":"Service"}'], schemaNotes: "", ...final }, ...o,
});
const put = (id: string, data: any) => as(app, owner.token).inject({ method: "PUT", url: `/api/docs/assets/${id}`, payload: data });
const get = (u: TestUser, url: string) => as(app, u.token).inject({ method: "GET", url });
const post = (u: TestUser, url: string, body: Record<string, string> = {}) => as(app, u.token).inject({ method: "POST", url, payload: new URLSearchParams(body).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } });
const item = async (ref: string) => (await admin.query("SELECT * FROM inbox_items WHERE ref_id = $1", [ref])).rows[0];
const asset = async (id: string) => (await admin.query("SELECT data FROM assets WHERE id = $1", [id])).rows[0]?.data;
const shaOf = async (id: string) => assetContentSha(await asset(id));
const audits = async (action: string) => (await admin.query("SELECT * FROM audit_log WHERE action = $1 ORDER BY id", [action])).rows;
const loc = (r: any) => decodeURIComponent(String(r.headers.location));
/** Puts an asset in the inbox and returns its item id. */
async function seed(id = "a1", data: any = mkAsset()) { expect((await put(id, data)).statusCode).toBe(200); await syncInbox(sys, sys, data.clientId); return Number((await item(id)).id); }
async function approveFully(id: number, ref = "a1") {
  const sha = await shaOf(ref);
  expect(loc(await post(owner, `/inbox/${id}/facts`, { sha }))).toContain("done=facts");
  expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toContain("done=approved");
  return sha;
}
const verify = async (id = "a1") => verifyApproval(sys, mk, { clientId: "alpha", itemType: "asset", itemId: id, contentSha256: await shaOf(id) });

describe("inbox sync", () => {
  it("adds one item per finished asset with the display summary, and repeating it changes nothing", async () => {
    await put("draft", { clientId: "alpha", keyword: "no text yet" });
    await admin.query("INSERT INTO target_lists (client_id, version, status) VALUES ('alpha', 1, 'approved')");
    await admin.query("INSERT INTO target_keywords (list_id, client_id, keyword, source) SELECT id, 'alpha', 'kitchen  Remodeling', 'manual' FROM target_lists");
    await admin.query("INSERT INTO serp_snapshots (client_id, keyword, summary) VALUES ('alpha', 'Kitchen remodeling', E'Local pack: yes\\n1. a.com\\n2. b.com\\n3. c.com')");
    await admin.query("INSERT INTO jobs (id, client_id, status, job, asset_id) VALUES ('job_1', 'alpha', 'done', '{}', 'a1')");
    await admin.query("INSERT INTO llm_calls (client_id, job_id, role, model, status, cost_usd, prompt_sha256) VALUES ('alpha','job_1','writer','m','ok',0.05,'x'),('alpha','job_1','reviewer','m','ok',0.02,'x'),('beta','job_1','writer','m','ok',9,'x')");
    const words = "word ".repeat(1000);
    await seed("a1", mkAsset({ history: [review({ inventedClaims: ["one", "two"], competitorSimilarity: [{ url: "https://c.example/x", score: 0.12 }] })], lint: [{ severity: "high", message: "x" }, { severity: "info", message: "y" }] }, { markdown: `# T\n\n${words}\n\n[ADD: phone number]` }));
    const i = await item("a1");
    expect(i).toMatchObject({ client_id: "alpha", kind: "asset", status: "open", content_sha256: await shaOf("a1") });
    expect(i.data).toMatchObject({ title: "Kitchen remodeling", keyword: "kitchen remodeling", assetType: "landing", status: "below target", overall: 7.2, scores: { accuracy: 7 }, placeholders: 1, claims: 2, checks: 1, checksHigh: 1, competitorSimilarity: [{ url: "https://c.example/x", score: 0.12 }], serp: "Local pack: yes\n1. a.com\n2. b.com", onApprovedList: true, costUsd: 0.07 });
    expect(i.data.reviewMinutes).toBe(Math.ceil(i.data.words / 200 + 3));
    expect(await item("draft")).toBeUndefined();
    expect(await syncInbox(sys, sys, "alpha")).toEqual({ added: 0, reopened: 0, updated: 0, removed: 0 });
    // the cost survives "Clear finished", which deletes the job row
    await admin.query("DELETE FROM jobs"); await put("a1", { ...(await asset("a1")), notes: "touched" }); await syncInbox(sys, sys, "alpha");
    expect((await item("a1")).data.costUsd).toBe(0.07);
    // deleted assets leave
    await as(app, owner.token).inject({ method: "DELETE", url: "/api/docs/assets/a1" });
    expect((await syncInbox(sys, sys, "alpha")).removed).toBe(1);
  });

  it("odd data in one asset never hides the others", async () => {
    await put("weird", { clientId: "alpha", final: { markdown: 5, h1: ["x"], images: "no", schema: { a: 1 } }, history: "nope", bestRound: 9, lint: [null, 3], similarity: 4 });
    const id = await seed();
    expect(id).toBeGreaterThan(0); expect((await item("weird")).status).toBe("open");
    expect((await get(owner, "/inbox")).statusCode).toBe(200);
    expect((await get(owner, `/inbox/${(await item("weird")).id}`)).statusCode).toBe(200);
    expect((await get(owner, `/inbox/${(await item("weird")).id}/edit`)).statusCode).toBe(200);
  });

  it("a job that ends puts its asset in the inbox (worker hook)", async () => {
    const w = await startWorker(cfg, appRaw, { dispatchMs: 100, log: () => {} });
    try {
      const a = as(app, owner.token);
      expect((await a.inject({ method: "POST", url: "/api/jobs", payload: { id: "job_hook1", clientId: "alpha", keyword: "bathroom remodeling", assetType: "landing", mode: "new" } })).statusCode).toBe(200);
      await a.inject({ method: "POST", url: "/api/runner/start", payload: {} });
      const t = Date.now(); let r: any;
      while (Date.now() - t < 45_000 && !(r = (await admin.query("SELECT * FROM inbox_items")).rows[0])) await new Promise((x) => setTimeout(x, 100));
      expect(r).toMatchObject({ client_id: "alpha", kind: "asset", status: "open" });
      expect(r.data).toMatchObject({ keyword: "bathroom remodeling", mock: true });
      const id = (await admin.query("SELECT asset_id FROM jobs WHERE id = 'job_hook1'")).rows[0].asset_id;
      expect(r.ref_id).toBe(id);
    } finally { await w.close(); }
  });

  it("an edit through the normal API after approval: verification says hash_changed, and the item reopens on the next sync", async () => {
    const id = await seed(); await approveFully(id);
    expect((await verify()).ok).toBe(true); expect((await item("a1")).status).toBe("approved");
    await syncInbox(sys, sys, "alpha", { mk }); expect((await item("a1")).status).toBe("approved");
    // a change outside the content doesn't matter
    const d1 = await asset("a1"); await put("a1", { ...d1, notes: "hello" }); await syncInbox(sys, sys, "alpha");
    expect((await verify()).ok).toBe(true); expect((await item("a1")).status).toBe("approved");
    await put("a1", { ...d1, final: { ...d1.final, titleTag: "Other title" } });
    expect(await verify()).toEqual({ ok: false, reason: "hash_changed" });
    expect((await syncInbox(sys, sys, "alpha")).reopened).toBe(1);
    expect(await item("a1")).toMatchObject({ status: "open", decided_by: null, data: { stale: "hash_changed" } });
    expect((await get(owner, "/inbox")).body).toContain("Changed since approval");
    expect((await get(owner, `/inbox/${id}`)).body).toContain("changed after it was approved");
  });

  it("an expired or tampered approval reopens the item", async () => {
    const id = await seed(); await approveFully(id);
    await admin.query("UPDATE approvals SET expires_at = expires_at + interval '1 year'");
    await get(owner, "/inbox");
    expect(await item("a1")).toMatchObject({ status: "open", data: { stale: "bad_signature" } });
    expect((await get(owner, `/inbox/${id}`)).body).toContain("failed its signature check");
    await admin.query("UPDATE approvals SET expires_at = now() - interval '1 second'"); await admin.query("UPDATE inbox_items SET status = 'approved'");
    await syncInbox(sys, sys, "alpha"); expect(await item("a1")).toMatchObject({ status: "open", data: { stale: "expired" } });
    // marking the item approved in the database doesn't approve anything
    await admin.query("DELETE FROM approvals"); await admin.query("UPDATE inbox_items SET status = 'approved'");
    await get(owner, "/inbox"); expect((await item("a1")).status).toBe("open");
  });
});

describe("inbox list", () => {
  it("orders by concrete findings, shows the review time, filters, and hides snoozed items until they are due", async () => {
    const h = (n: number) => [review({ inventedClaims: Array.from({ length: n }, (_, i) => "claim " + i) })];
    await seed("low", mkAsset({ keyword: "low score", after: 3 }, { h1: "Low score" })); await seed("high", mkAsset({ after: 9 }, { h1: "High score" }));
    await seed("lint", mkAsset({ after: 9, lint: [{ severity: "high", message: "m" }] }, { h1: "Lint" })); await seed("ph", mkAsset({ after: 9 }, { h1: "Placeholder", markdown: "[ADD: a]" }));
    await seed("claim", mkAsset({ after: 9.5, history: h(1) }, { h1: "Claims" }));
    await seed("beta1", mkAsset({ clientId: "beta" }, { h1: "Beta page" }));
    await admin.query("INSERT INTO target_lists (client_id, version) VALUES ('alpha', 1)");
    await admin.query("INSERT INTO inbox_items (client_id, kind, ref_id, data) SELECT 'alpha', 'target_list', id::text, '{\"title\":\"Keyword list v1\",\"reviewMinutes\":4,\"counts\":{\"kept\":31},\"moneyKeywords\":[\"kitchen <b>\"]}' FROM target_lists");
    const titles = (b: string) => [...b.matchAll(/class="panel item"[^>]*><h2>([^<]*)</g)].map((m) => m[1]);
    const r = await get(owner, "/inbox");
    expect(titles(r.body)).toEqual(["Claims", "Placeholder", "Lint", "Low score", "Beta page", "High score", "Keyword list v1"]);
    const sum = (await admin.query("SELECT sum((data->>'reviewMinutes')::int)::int AS s FROM inbox_items")).rows[0].s;
    expect(r.body).toContain(`Estimated review time today: ${sum} minutes`);
    expect(titles((await get(owner, "/inbox?client=beta")).body)).toEqual(["Beta page"]);
    expect(titles((await get(owner, "/inbox?kind=target_list")).body)).toEqual(["Keyword list v1"]);
    expect(titles((await get(editor, "/inbox")).body)).not.toContain("Beta page");
    expect(titles((await get(editorB, "/inbox")).body)).toEqual(["Beta page"]);
    expect(titles((await get(editorB, "/inbox?client=alpha")).body)).toEqual(["Beta page"]); // an unseen client is no filter
    // the keyword list opens, shows its summary and points to the Strategy page
    const li = Number((await item((await admin.query("SELECT id::text AS i FROM target_lists")).rows[0].i)).id);
    const lp = (await get(owner, `/inbox/${li}`)).body;
    expect(lp).toContain('href="/strategy?client=alpha"'); expect(lp).toContain("31"); expect(lp).toContain("kitchen &lt;b&gt;"); expect(lp).not.toContain(`/inbox/${li}/approve`);
    expect(loc(await post(owner, `/inbox/${li}/approve`, { sha: SHA }))).toContain("Strategy page"); expect((await admin.query("SELECT 1 FROM approvals")).rowCount).toBe(0);
    // snooze
    const id = Number((await item("claim")).id);
    expect(loc(await post(owner, `/inbox/${id}/snooze`, { days: "9" }))).toContain("Choose 1 day"); expect(loc(await post(owner, `/inbox/${id}/snooze`, { days: "3" }))).toContain("done=snoozed");
    const until = (await item("claim")).snooze_until.getTime(); expect(Math.abs(until - Date.now() - 72 * HOUR)).toBeLessThan(60_000);
    expect(titles((await get(owner, "/inbox")).body)).not.toContain("Claims"); expect(titles((await get(owner, "/inbox?show=snoozed")).body)).toEqual(["Claims"]);
    await admin.query("UPDATE inbox_items SET snooze_until = now() - interval '1 minute' WHERE id = $1", [id]);
    expect(titles((await get(owner, "/inbox")).body)[0]).toBe("Claims");
    expect(await audits("inbox.snoozed")).toHaveLength(1);
  });
});

describe("inbox item page", () => {
  it("escapes hostile content everywhere and renders Markdown as readable text", async () => {
    const X = `<script>alert(1)</script><img src=x onerror=alert(2)>"'`;
    const id = await seed("a1", mkAsset({ keyword: X, status: X, notes: X, history: [review({ issues: [{ severity: X, criterion: X, quote: X, fix: X }], inventedClaims: [X], clientFactsUsed: [X], missingFacts: [X], verdict: X, caps: [X], scores: { [X]: 5, grammar: 1 }, criteria: [{ key: X, name: X }], competitorSimilarity: [{ url: X, score: 0.2 }] })], lint: [{ severity: X, message: X, quote: X }], similarity: { id: "z", score: 0.4, keyword: X } },
      { h1: X, titleTag: X, metaDescription: X, slug: X, schemaNotes: X, schema: [X, { a: X }], secondaryKeywords: [X], images: [{ placement: X, description: X, altText: X }], internalLinks: [{ anchor: X, targetUrlOrPageIdea: "javascript:alert(3)" }],
        markdown: `# ${X}\n\n${X} **bold text** [bad](javascript:alert(4)) [quote](https://e.example/"onmouseover=alert(5)) [good](https://good.example/a?b=1&c=2)\n\n| A | ${X} |\n|---|---|\n| 1 | ${X} |\n\n\`\`\`\n${X}\n\`\`\`\n\n[ADD: ${X}]` }));
    await admin.query("INSERT INTO serp_snapshots (client_id, keyword, summary) VALUES ('alpha', $1, $2)", [X, X]);
    await admin.query("UPDATE inbox_items SET reject_reason = $1", [X]);
    for (const url of ["/inbox", `/inbox/${id}`, `/inbox/${id}?err=${encodeURIComponent(X)}&done=${encodeURIComponent(X)}`, `/inbox/${id}/edit`, `/inbox?client=${encodeURIComponent(X)}&show=${encodeURIComponent(X)}`]) {
      const r = await get(owner, url); expect(r.statusCode).toBe(200);
      expect(r.body, url).not.toMatch(/<script|<img|onerror=alert\(2\)>(?!&)|href="javascript:|"onmouseover/i);
    }
    const b = (await get(owner, `/inbox/${id}`)).body;
    expect(b).toContain('<strong><mark class="claim">bold text</mark></strong>'); expect(b).toContain('<a href="https://good.example/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer nofollow">');
    expect(b).not.toMatch(/<a [^>]*>(?:(?!<\/a>).)*<a /s); // no link inside a link
    expect(b).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("shows scorecard, findings, SERP, cost and highlights, and says highlighting is no guarantee", async () => {
    const id = await seed("a1", mkAsset({ history: [review({ clientFactsUsed: ["Remodels kitchens in Glendale", "120 kitchens finished since 2019", "Free estimates by phone"], inventedClaims: ["Timeline: 'A kitchen takes about 6 weeks' (not in the profile)", "Something about awards nobody can find"], issues: [{ severity: "high", criterion: "accuracy", quote: "about 6 weeks", fix: "Remove it" }] })] }, { markdown: MD_OK + "\n\nWe did 120 kitchens and 45 baths. Call [ADD: phone number] today." }));
    await admin.query("INSERT INTO serp_snapshots (client_id, keyword, summary) VALUES ('alpha', 'kitchen remodeling', 'Local pack: yes')");
    const b = (await get(viewer, `/inbox/${id}`)).body;
    expect(b).toMatch(/<mark class="fact">Alpha Remodeling remodels kitchens in Glendale\.<\/mark><sup class="refs"><a class="rf" href="#fact-1">F1<\/a>/);
    expect(b).toMatch(/<mark class="fact">We finished 120 kitchens since 2019\.<\/mark><sup class="refs"><a class="rf" href="#fact-2">F2/);
    expect(b).toMatch(/<mark class="claim">A kitchen takes about 6 weeks\.<\/mark><sup class="refs"><a class="rc" href="#claim-1">C1/);
    expect(b).toMatch(/<mark class="fact">We did 120 kitchens and 45 baths\.<\/mark><sup class="refs">.*?check 45<\/span>/); // a figure the fact doesn't have
    expect(b).toContain('<mark class="ph">[ADD: phone number]</mark>');
    expect(b).toMatch(/Something about awards nobody can find <span class="muted small">\(not located in the text/); expect(b).toMatch(/Free estimates by phone <span/);
    expect(b).toContain("best-effort aid, not a guarantee"); expect(b).toContain("Local pack: yes"); expect(b).toContain("Remove it"); expect(b).toContain("AI cost not recorded");
    expect((await get(owner, `/inbox/${id}`)).body).not.toMatch(/<(button|a)[^>]*>\s*Publish\b/i);
    expect(b).toContain("Your account can only view."); expect(b).not.toContain(`action="/inbox/${id}/`);
    const e = (await get(editor, `/inbox/${id}`)).body; expect(e).toContain(`/inbox/${id}/facts`); expect(e).not.toContain(`/inbox/${id}/approve`); expect(e).not.toContain(`/inbox/${id}/reject`);
  });

  it("another client's item is a 404 for every page and action", async () => {
    const id = await seed(); const sha = await shaOf("a1");
    for (const u of [`/inbox/${id}`, `/inbox/${id}/edit`]) expect((await get(editorB, u)).statusCode).toBe(404);
    for (const a of ["facts", "approve", "reject", "snooze", "edit"]) expect((await post(editorB, `/inbox/${id}/${a}`, { sha, reason: "x", days: "1" })).statusCode).toBe(404);
    for (const bad of ["0", "999999", "abc", "1%20OR%201=1", "9".repeat(30)]) expect((await get(owner, `/inbox/${bad}`)).statusCode).toBe(404);
    expect((await get(editor, `/inbox/${id}`)).statusCode).toBe(200);
  });
});

describe("decisions", () => {
  it("a viewer can't act; an editor can fact-check but not approve, edit, reject or snooze", async () => {
    const id = await seed(); const sha = await shaOf("a1"); const body = { sha, reason: "x", days: "1", markdown: "new" };
    for (const a of ["facts", "approve", "reject", "snooze", "edit"]) expect((await post(viewer, `/inbox/${id}/${a}`, body)).statusCode, a).toBe(403);
    for (const a of ["approve", "reject", "snooze", "edit"]) expect((await post(editor, `/inbox/${id}/${a}`, body)).statusCode, a).toBe(403);
    expect((await get(editor, `/inbox/${id}/edit`)).statusCode).toBe(403); expect((await get(viewer, `/inbox/${id}/edit`)).statusCode).toBe(403);
    expect((await admin.query("SELECT 1 FROM fact_checks")).rowCount).toBe(0); expect((await item("a1")).status).toBe("open"); expect(await shaOf("a1")).toBe(sha);
    expect(loc(await post(editor, `/inbox/${id}/facts`, { sha }))).toBe(`/inbox/${id}?done=facts#decide`);
    await post(editor, `/inbox/${id}/facts`, { sha }); // twice is once
    expect((await admin.query("SELECT client_id, asset_id, content_sha256, checked_by FROM fact_checks")).rows).toEqual([{ client_id: "alpha", asset_id: "a1", content_sha256: sha, checked_by: editor.id }]);
    expect((await audits("inbox.facts_checked"))[0]).toMatchObject({ actor_id: editor.id, client_id: "alpha", target: "assets/a1", content_sha256: sha });
    expect(await audits("inbox.facts_checked")).toHaveLength(1);
  });

  it("approve needs fresh 2FA, a fact check of this exact text and no placeholder anywhere", async () => {
    const id = await seed(); let sha = await shaOf("a1");
    expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toContain("nobody has checked the facts");
    await post(editor, `/inbox/${id}/facts`, { sha });
    await admin.query("UPDATE sessions SET twofa_at = now() - interval '12 hours 1 minute' WHERE user_id = $1", [owner.id]);
    expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toBe(`/account/verify?next=/inbox/${id}`);
    expect((await get(owner, `/inbox/${id}`)).body).toContain("asked for a code");
    await admin.query("UPDATE sessions SET twofa_at = now() WHERE user_id = $1", [owner.id]);
    expect((await admin.query("SELECT 1 FROM approvals")).rowCount).toBe(0);
    // each kind of placeholder blocks, wherever it is, even with a fact check
    const base = await asset("a1");
    for (const f of [{ markdown: MD_OK + " [ADD: phone]" }, { images: [{ altText: "[ADD: what]" }] }, { schema: ['{"telephone":"[ADD: phone]"}'] }, { internalLinks: [{ anchor: "x", targetUrlOrPageIdea: "[ADD: url]" }] }, { titleTag: "[ADD phone" }, { schemaNotes: "[ADD: broken\nover lines]" }, { deep: { er: ["[add: x]"] } }]) {
      await put("a1", { ...base, final: { ...base.final, ...f } }); sha = await shaOf("a1");
      await post(owner, `/inbox/${id}/facts`, { sha });
      expect(loc(await post(owner, `/inbox/${id}/approve`, { sha })), JSON.stringify(f)).toMatch(/1 missing fact still to fill in/);
    }
    expect((await admin.query("SELECT 1 FROM approvals")).rowCount).toBe(0);
    // a link whose text starts with "ADD" isn't a placeholder
    await put("a1", { ...base, final: { ...base.final, markdown: MD_OK + " [ADD A ROOM](https://alpha.example/rooms) or [Add a bath](https://alpha.example/b)." } });
    sha = await approveFully(id);
    const v = await verify(); expect(v.ok && v.approval).toMatchObject({ approvedBy: owner.id, contentSha256: sha, withEdits: false });
    expect(await item("a1")).toMatchObject({ status: "approved", decided_by: owner.id });
    expect((await audits("inbox.approved"))[0]).toMatchObject({ actor_id: owner.id, approved_by: owner.id, content_sha256: sha, client_id: "alpha", target: "assets/a1" });
    const b = (await get(owner, `/inbox/${id}`)).body; expect(b).toContain("Approved by you"); expect(b).not.toContain(`/inbox/${id}/approve`);
    await post(owner, `/inbox/${id}/approve`, { sha }); expect((await admin.query("SELECT 1 FROM approvals")).rowCount).toBe(1);
  });

  it("a decision about text that changed meanwhile does nothing", async () => {
    const id = await seed(); const seen = await shaOf("a1"); const base = await asset("a1");
    await post(owner, `/inbox/${id}/facts`, { sha: seen });
    await put("a1", { ...base, final: { ...base.final, h1: "Swapped" } });
    for (const a of ["facts", "approve", "reject"]) expect(loc(await post(owner, `/inbox/${id}/${a}`, { sha: seen, reason: "r" }))).toContain("changed since you opened");
    expect(loc(await post(owner, `/inbox/${id}/approve`, {}))).toContain("changed since you opened");
    expect((await admin.query("SELECT 1 FROM approvals")).rowCount).toBe(0); expect((await admin.query("SELECT 1 FROM fact_checks")).rowCount).toBe(1);
    const e = await post(owner, `/inbox/${id}/edit`, { sha: seen, markdown: "my long edit" }); expect(e.statusCode).toBe(409); expect(e.body).toContain("my long edit"); expect((await asset("a1")).final.markdown).toBe(MD_OK);
  });

  it("YMYL: findings come first and block approval; a page reviewed without the YMYL rules on a YMYL site is blocked too", async () => {
    const issues = [{ severity: "low", criterion: "seo", quote: "", fix: "Minor" }, { severity: "high", criterion: "accuracy", quote: "A permit costs $300", fix: "[YMYL uncited] Cite the city" }];
    const id = await seed("a1", mkAsset({ history: [review({ ymyl: true, issues })] })); let sha = await shaOf("a1");
    await post(owner, `/inbox/${id}/facts`, { sha });
    const b = (await get(owner, `/inbox/${id}`)).body; expect(b.indexOf("Must be fixed first (YMYL)")).toBeGreaterThan(0); expect(b.indexOf("Must be fixed first (YMYL)")).toBeLessThan(b.indexOf("<h2>The text</h2>"));
    expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toContain("1 YMYL finding open");
    // editing doesn't clear a finding: only a new review does
    await post(owner, `/inbox/${id}/edit`, { sha, markdown: MD_OK + " More." }); sha = await shaOf("a1"); await post(owner, `/inbox/${id}/facts`, { sha });
    expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toContain("1 YMYL finding open");
    await admin.query("INSERT INTO domains (client_id, domain, ymyl) VALUES ('alpha', 'alpha.example', true)");
    await put("a1", { ...(await asset("a1")), history: [review()], bestRound: 0 });
    expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toContain("wasn't reviewed with the YMYL rules");
    await put("a1", { ...(await asset("a1")), history: [review({ ymyl: true })], bestRound: 0 });
    expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toContain("done=approved");
  });

  it("reject needs a reason, stores and shows it, and withdraws an approval", async () => {
    const id = await seed(); const sha = await approveFully(id);
    expect(loc(await post(owner, `/inbox/${id}/reject`, { sha, reason: "  " }))).toContain("Say why"); expect((await verify()).ok).toBe(true);
    expect(loc(await post(owner, `/inbox/${id}/reject`, { sha, reason: "Wrong <b>tone</b>" }))).toContain("done=rejected");
    expect(await item("a1")).toMatchObject({ status: "rejected", reject_reason: "Wrong <b>tone</b>", decided_by: owner.id });
    expect(await verify()).toEqual({ ok: false, reason: "revoked" });
    expect((await get(owner, `/inbox/${id}`)).body).toContain("Wrong &lt;b&gt;tone&lt;/b&gt;"); expect((await item("a1")).status).toBe("rejected"); // the page's own sync leaves it rejected
    expect((await get(owner, "/inbox")).body).toContain("Nothing is waiting"); expect((await get(owner, "/inbox?show=rejected")).body).toContain("Kitchen remodeling");
    expect((await audits("inbox.rejected"))[0]).toMatchObject({ reason: "Wrong <b>tone</b>", content_sha256: sha });
    expect(loc(await post(owner, `/inbox/${id}/snooze`, { days: "1" }))).toContain("Only waiting items");
    // new content brings it back, with the old reason still visible
    const d1 = await asset("a1"); await put("a1", { ...d1, final: { ...d1.final, h1: "New" } });
    const b = (await get(owner, `/inbox/${id}`)).body; expect((await item("a1")).status).toBe("open"); expect(b).toContain("Last time it was rejected");
  });

  it("batch approval is refused", async () => {
    const id = await seed(); await post(owner, `/inbox/${id}/facts`, { sha: await shaOf("a1") });
    const r = await post(owner, "/inbox/batch", { action: "approve", ids: String(id) });
    expect(r.statusCode).toBe(409); expect(r.body).toContain("one at a time"); expect((await post(viewer, "/inbox/batch")).statusCode).toBe(403); expect((await post(editor, "/inbox/batch")).statusCode).toBe(403);
    expect((await admin.query("SELECT 1 FROM approvals")).rowCount).toBe(0); expect((await item("a1")).status).toBe("open"); expect(await audits("inbox.batch_refused")).toHaveLength(1);
  });
});

describe("approve with edits", () => {
  const formOf = (body: string) => {
    const un = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" } as any)[e]);
    const main = body.slice(body.indexOf('class="acts">'));
    return Object.fromEntries([...main.matchAll(/<input type="(?:text|hidden)"[^>]*?name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], un(m[2])]).concat([...main.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>\n([\s\S]*?)<\/textarea>/g)].map((m) => [m[1], un(m[2]).replace(/\n/g, "\r\n")])));
  };

  it("after an owner edit, findings that quote words no longer in the page are folded away, and the rest stay", async () => {
    const iss = (quote: string, fix: string, severity = "medium") => ({ criterion: "accuracy", severity, quote, fix });
    const start = mkAsset({ history: [review({ inventedClaims: ["120 kitchens since 2019"], issues: [
      iss("We finished 120 kitchens since 2019.", "FIX-GONE no source for the count", "high"), iss("A kitchen takes about 6 weeks.", "FIX-STAYS give a range"),
      iss("Alpha Remodeling remodels **kitchens**\nin Glendale", "FIX-FORMATTING quoted with other spacing and Markdown"), iss("remodels kitchens ... about 6 weeks", "FIX-ELLIPSIS-STAYS"), iss("remodels kitchens ... nine bathrooms a month", "FIX-ELLIPSIS-GONE"), iss("", "FIX-NOQUOTE general note")] })] });
    const id = await seed("a1", start);
    const fresh = (await get(owner, `/inbox/${id}`)).body;
    expect(fresh).toContain("Other findings (6)"); expect(fresh).not.toContain("No longer in the text"); expect(fresh).not.toContain("before your edit");
    const f = formOf((await get(owner, `/inbox/${id}/edit`)).body);
    f.markdown = MD_OK.replace(" We finished 120 kitchens since 2019.", "").replace(/\n/g, "\r\n");
    expect(loc(await post(owner, `/inbox/${id}/edit`, f))).toBe(`/inbox/${id}?done=edited`);
    const b = (await get(owner, `/inbox/${id}`)).body;
    expect(b).toContain("What the reviewer found (before your edit)"); expect(b).toContain("Other findings (4)"); expect(b).toContain("No longer in the text (2)");
    const [now, folded] = [b.slice(b.indexOf("Other findings (4)"), b.indexOf('<details id="gone">')), b.slice(b.indexOf('<details id="gone">'))];
    for (const t of ["FIX-STAYS", "FIX-FORMATTING", "FIX-ELLIPSIS-STAYS", "FIX-NOQUOTE"]) { expect(now).toContain(t); }
    for (const t of ["FIX-GONE", "FIX-ELLIPSIS-GONE"]) { expect(now).not.toContain(t); expect(folded.slice(0, folded.indexOf("</details>"))).toContain(t); }
    expect(b).toContain("your edit may have removed it");
  });

  it("saving without a change keeps the hash, the fact check and the approval", async () => {
    const tricky = { markdown: "\n\n# T\n\n  indented \n\ttab & <b> \"q\" 'a'\n", titleTag: " spaced  title ", schema: ['{"b":1,\n "a":2}', { "@type": "Thing", n: 1 }], images: [{ altText: "a|b", odd: 1 }, "not an object"] };
    const id = await seed("a1", mkAsset({}, tricky)); const sha = await approveFully(id); const before = await asset("a1");
    const f = formOf((await get(owner, `/inbox/${id}/edit`)).body); expect(f.sha).toBe(sha); expect(f.markdown).toContain("\r\n");
    expect(loc(await post(owner, `/inbox/${id}/edit`, f))).toContain("done=same");
    expect(await asset("a1")).toEqual(before); expect((await verify()).ok).toBe(true);
  });

  it("stores the edit as the new kept text, re-runs the checks, adds an unscored history entry, and clears fact check and approval", async () => {
    const other = MD_OK.replace("Glendale", "Burbank");
    await seed("a2", mkAsset({ keyword: "kitchens burbank" }, { markdown: other }));
    const start = mkAsset({ factChecked: true, approved: true, bestRound: 0, history: [review({ clientFactsUsed: ["f"], inventedClaims: ["c"] }), review({ round: 1, kind: "revise", overall: 6 })] });
    const id = await seed("a1", start); const old = await approveFully(id); const before = await asset("a1");
    const f = formOf((await get(owner, `/inbox/${id}/edit`)).body);
    Object.assign(f, { markdown: MD_OK.replace(/\n/g, "\r\n") + "\r\n\r\nWe deliver a robust result — always.", titleTag: "New title\r\nline", img0_altText: "New alt", link0_anchor: "", link0_targetUrlOrPageIdea: "", link1_anchor: "Kitchens", link1_targetUrlOrPageIdea: "https://alpha.example/k", schema0: '{"@type":"Service","name":"K"}' });
    expect(loc(await post(owner, `/inbox/${id}/edit`, f))).toBe(`/inbox/${id}?done=edited`);
    const a = await asset("a1");
    expect(a.final).toEqual({ ...before.final, markdown: MD_OK + "\n\nWe deliver a robust result — always.", titleTag: "New title line", images: [{ placement: "top", description: "a kitchen", altText: "New alt", extra: "kept" }], internalLinks: [{ anchor: "Kitchens", targetUrlOrPageIdea: "https://alpha.example/k" }], schema: ['{\n  "@type": "Service",\n  "name": "K"\n}'] });
    expect(a).toMatchObject({ edited: true, factChecked: false, approved: false, after: 7.2, bestRound: 0, rounds: 1 });
    expect(a.lint.some((i: any) => i.rule === "dash")).toBe(true); expect(a.lint.some((i: any) => i.rule === "title-brand")).toBe(true); expect(a.similarity.id).toBe("a2"); expect(a.lint.some((i: any) => i.rule === "distinct")).toBe(a.similarity.score >= 0.35);
    expect(a.history).toHaveLength(3); expect(a.history.slice(0, 2)).toEqual(before.history);
    expect(a.history[2]).toMatchObject({ kind: "owner edit", by: owner.id, reviewed: false, overall: null, scores: {}, issues: [], changedFields: ["titleTag", "markdown", "images", "internalLinks", "schema"] });
    const sha = await shaOf("a1"); expect(sha).not.toBe(old);
    expect(await verify()).toEqual({ ok: false, reason: "hash_changed" });
    expect(await verifyApproval(sys, mk, { clientId: "alpha", itemType: "asset", itemId: "a1", contentSha256: old })).toEqual({ ok: false, reason: "revoked" }); // withdrawn, not just outdated
    expect(await item("a1")).toMatchObject({ status: "open", content_sha256: sha, data: { claims: 1, edited: true } });
    expect((await audits("inbox.edited"))[0]).toMatchObject({ content_sha256: sha, actor_id: owner.id, target: "assets/a1" });
    const b = (await get(owner, `/inbox/${id}?done=edited`)).body; expect(b).toContain("nobody has checked the facts"); expect(b).toContain("has not been scored again");
    expect(loc(await post(owner, `/inbox/${id}/approve`, { sha }))).toContain("nobody has checked");
    await approveFully(id); const v = await verify(); expect(v.ok && v.approval.withEdits).toBe(true);
  });

  it("fills placeholders in a page longer than the 64 KB form limit; an existing page keeps its URL", async () => {
    const long = "# T\n\n" + "A sentence about kitchens, floors & walls.\n\n".repeat(3000);
    const id = await seed("a1", mkAsset({ kind: "improve", original: { url: "https://alpha.example/kitchen-remodeling", title: "Old", h1: "Old", text: "Old text", headings: [], internalLinks: [] }, changes: [{ area: "body", before: "a", after: "b", why: "w" }] }, { markdown: long + "[ADD: phone]" }));
    const f = formOf((await get(owner, `/inbox/${id}/edit`)).body); expect(f.slug).toBeUndefined();
    expect(loc(await post(owner, `/inbox/${id}/edit`, { ...f, slug: "/hacked", markdown: long + "Call 818-555-0100." }))).toContain("done=edited");
    const a = await asset("a1"); expect(a.final.slug).toBe("/kitchen-remodeling"); expect(a.placeholders).toEqual([]); expect(a.changes[0]).toEqual({ area: "body", before: "a", after: "b", why: "w" }); expect(a.changes.some((c: any) => c.area === "title" && c.computed)).toBe(true);
    await approveFully(id);
  });

  it("refuses broken schema JSON, an empty page and a page a job is working on, and keeps what was typed", async () => {
    const id = await seed(); const sha = await shaOf("a1"); const f = formOf((await get(owner, `/inbox/${id}/edit`)).body);
    const bad = await post(owner, `/inbox/${id}/edit`, { ...f, h1: "Typed <heading>", schema0: "{oops" });
    expect(bad.statusCode).toBe(400); expect(bad.body).toContain("isn&#39;t valid JSON"); expect(bad.body).toContain("Typed &lt;heading&gt;"); expect(bad.body).toContain("{oops");
    expect((await post(owner, `/inbox/${id}/edit`, { ...f, markdown: " \r\n " })).body).toContain("can&#39;t be empty");
    await admin.query("INSERT INTO jobs (id, client_id, status, job) VALUES ('job_x', 'alpha', 'running', '{\"assetId\":\"a1\"}')");
    expect((await post(owner, `/inbox/${id}/edit`, { ...f, markdown: "# New" })).body).toContain("working on this page right now");
    expect(await shaOf("a1")).toBe(sha); expect((await asset("a1")).history).toHaveLength(1);
    await admin.query("DELETE FROM jobs"); expect((await post(owner, `/inbox/${id}/edit`, { ...f, h1: "ok\u0000 \u0007then" })).statusCode).toBe(302); expect((await asset("a1")).final.h1).toBe("ok then");
  });
});
