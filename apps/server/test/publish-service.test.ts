/**
 * Phase 4 part S: the publish service from preview to live, verified and rolled back, crashes in
 * between, and the scheduler hooks, on real Postgres with an in-memory site and a fixed clock.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { advanceBaseline, startBaseline } from "../src/data/baseline.js";
import { getDomain } from "../src/data/domains.js";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { assetContentSha } from "../src/inbox/approvals.js";
import { runDataTask, settleDataTasks, tick } from "../src/jobs/schedule.js";
import { sha256 } from "../src/repo/audit.js";
import { latestAuthorization } from "../src/publish/authorize.js";
import { authorizePublish, cancelPublication, getPublication, getPublishSettings, listPublications, preparePreview, PublishRefused, refreshPublication, requestRollback, runDuePublishes, verifyDue } from "../src/publish/service.js";
import type { Publication } from "../src/publish/types.js";
import { fakeSitemapFetcher, json, urlset } from "./helpers/data-fakes.js";
import { testMk } from "./helpers/auth.js";
import { DAY, HOUR, makeWorld, readyAsset, T0, type World } from "./helpers/fake-connector.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let w: World;
const clock = { t: T0 }; const MIN = 60_000;
const at = (t: number) => { clock.t = t; vi.setSystemTime(t); };

beforeAll(async () => { svc = await startServices(); vi.useFakeTimers({ toFake: ["Date"] }); });
afterAll(async () => { vi.useRealTimers(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); await svc?.stop(); });
beforeEach(async () => {
  at(T0);
  await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool; appRaw = createDb(svc.appUrl, 8).pool;
  w = await makeWorld(admin, appRaw, { databaseUrl: svc.appUrl, redisUrl: svc.redisUrl }, clock);
});

const prep = (assetId = "a1", userId = w.owner.id) => preparePreview(w.d, w.alpha, { clientId: "alpha", assetId, userId });
const authorize = (p: Publication) => authorizePublish(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, session: { userId: w.owner.id, twofaAt: new Date(clock.t).toISOString(), via: "web" } });
const rollback = (p: Publication, userId = w.owner.id) => requestRollback(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, userId });
const pub = async (p: Publication) => (await getPublication(w.alpha, "alpha", p.id))!;
const code = async (x: Promise<unknown>) => { try { await x; } catch (e) { if (e instanceof PublishRefused) return e.code; throw e; } return "ok"; };
const audits = async (action: string) => (await admin.query("SELECT * FROM audit_log WHERE action = $1 ORDER BY id", [action])).rows;
const asset = async (id = "a1") => (await admin.query("SELECT data FROM assets WHERE id = $1", [id])).rows[0].data;
/** Preview, Publish, run, check: the whole way. */
async function goLive(p: Publication): Promise<Publication> {
  await authorize(p); expect(await runDuePublishes(w.d)).toMatchObject({ published: [p.id], errors: [], failed: [] });
  expect(await verifyDue(w.d)).toMatchObject({ verified: [p.id], errors: [] }); return pub(p);
}
const live = async (id = "a1", o: Parameters<typeof readyAsset>[3] = {}) => { await readyAsset(w, admin, id, o); return goLive(await prep(id)); };

it("the owner's rule: publish() and applyLiveEdit() are called on one line of the whole server, in goLive(), which one place calls", () => {
  const src = join(import.meta.dirname, "..", "src"); const lines: string[] = []; const callers: string[] = [];
  for (const f of readdirSync(src, { recursive: true }) as string[]) {
    if (!f.endsWith(".ts")) continue;
    for (const l of readFileSync(join(src, f), "utf8").split("\n")) { if (/connector\??\.(publish|applyLiveEdit)\b/.test(l) && !/^\s*(\*|\/\/)/.test(l)) lines.push(f); if (/await goLive\(/.test(l)) callers.push(f); }
  }
  expect(lines).toEqual(["publish/service.ts"]); expect(callers).toEqual(["publish/service.ts"]);
});

describe("a new page", () => {
  it("goes from preview to live and verified, with revisions, tracking, display fields and an audit trail", async () => {
    const sha = await readyAsset(w, admin, "a1"); w.connector.autoPreview = false;
    let p = await prep("a1", w.editor.id); // an editor may make a preview
    expect(p).toMatchObject({ status: "preparing", kind: "new", countsTowardCaps: true, targetUrl: "https://www.alpha.example/a1", targetPath: "a1.html", contentSha256: sha, previewUrl: null, liveBeforeSha256: null, createdBy: w.editor.id });
    expect(p.draft).toMatchObject({ prUrl: "https://github.example/pull/1", renderer: { notes: ["No page at /no-such-page: shown as plain text."], files: [{ path: "a1.html", change: "added" }] } });
    expect(p.draft).not.toHaveProperty("machine");
    expect(await code(authorize(p))).toBe("not_ready"); // nothing to look at yet
    expect((await prep()).id).toBe(p.id);               // one open publication per asset
    w.site.previewReady(); await runDuePublishes(w.d);  // the publish task notices
    p = await pub(p); expect(p).toMatchObject({ status: "preview_ready", previewUrl: "https://deploy-preview-1--alpha.netlify.app" });
    expect(w.site.html("a1.html")).toBeUndefined();

    await authorize(p); const r = await runDuePublishes(w.d); expect(r).toMatchObject({ ran: true, published: [p.id] });
    expect(w.connector.count("publish")).toBe(1);
    p = await pub(p); expect(p).toMatchObject({ status: "published", publishedAt: new Date(T0).toISOString(), result: { mergeSha: "merge-1" }, canary: true });
    const html = w.site.html("a1.html")!; expect(html).toContain("<h1>Heading a1</h1>");
    expect((await admin.query("SELECT client_id, publication_id::int, url, path, before, after, after_sha256 FROM revisions")).rows).toEqual([{ client_id: "alpha", publication_id: p.id, url: p.targetUrl, path: "a1.html", before: null, after: html, after_sha256: sha256(html) }]);
    expect((await admin.query("SELECT url, source, published_at FROM tracked_urls")).rows).toEqual([{ url: p.targetUrl, source: "published", published_at: new Date(T0) }]);
    expect(await asset()).toMatchObject({ published: true, publishedUrl: p.targetUrl, publishedAt: new Date(T0).toISOString() }); expect(assetContentSha(await asset())).toBe(sha);
    expect((await getPublishSettings(w.alpha, w.cfg, "alpha")).firstPublishAt).toBe(new Date(T0).toISOString());

    expect((await verifyDue(w.d)).verified).toEqual([p.id]);
    expect(await pub(p)).toMatchObject({ status: "verified", verifiedAt: new Date(T0).toISOString() });
    expect((await admin.query("SELECT ok, mismatches, url FROM live_checks")).rows).toEqual([{ ok: true, mismatches: [], url: p.targetUrl }]);
    for (const a of ["publish.preview", "publish.authorized", "publish.started", "publish.live", "publish.verified"]) { const x = await audits(a); expect([a, x.length, x[0].content_sha256, x[0].client_id]).toEqual([a, 1, sha, "alpha"]); }
    expect((await audits("publish.started"))[0].approved_by).toBe(w.owner.id);
    expect(await code(prep())).toBe("already_live"); expect(w.sent).toEqual([]);
    expect((await listPublications(w.alpha, "alpha", { assetId: "a1" })).map((x) => x.id)).toEqual([p.id]); expect(await listPublications(w.alpha, "alpha", { assetId: "zzz" })).toEqual([]);
  });

  it("viewers and unknown people can't make a preview; blockers are listed; a taken address is a blocker", async () => {
    await readyAsset(w, admin, "a1", { slug: "contact" });
    expect(await code(prep("a1", "job"))).toBe("not_allowed");
    await expect(prep()).rejects.toMatchObject({ code: "blockers", details: ["this address is already used by a page on the site"] });
    expect(await listPublications(w.alpha, "alpha")).toEqual([]);
    await admin.query("DELETE FROM client_credentials WHERE client_id = 'alpha'"); expect(await code(prep())).toBe("credential");
  });

  it("two clicks at once make one publication and one draft", async () => {
    await readyAsset(w, admin, "a1"); const [x, y] = await Promise.all([prep(), prep()]);
    expect(x.id).toBe(y.id); expect(w.site.drafts.length).toBe(1);
  });

  it("an edited text ends the old preview and its authorization, and gets a new one", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p);
    await readyAsset(w, admin, "a1", { final: { h1: "Better" } }); const p2 = await prep();
    expect(p2.id).not.toBe(p.id); expect((await pub(p)).status).toBe("cancelled"); expect(w.site.drafts.map((x) => x.open)).toEqual([false, true]);
    expect((await latestAuthorization(w.alpha, "alpha", p.id))!.revokedAt).not.toBeNull();
    // also when the new text can't go further yet
    await authorize(p2); await readyAsset(w, admin, "a1", { final: { h1: "Even better" }, approve: false });
    expect(await code(prep())).toBe("approval"); expect((await pub(p2)).status).toBe("cancelled");
  });

  it("a draft that can't be made fails with the reason; one interrupted half-way is given up after 10 minutes", async () => {
    await readyAsset(w, admin, "a1"); const c = w.connector as any; const real = c.createDraft;
    c.createDraft = async () => { throw new Error("HTTP 403 for ghp_secret_alpha"); };
    await expect(prep()).rejects.toMatchObject({ code: "connector", message: "The preview couldn't be made: HTTP 403 for [redacted]" });
    expect((await listPublications(w.alpha, "alpha"))[0]).toMatchObject({ status: "failed", error: "HTTP 403 for [redacted]" });
    c.createDraft = real; const p = await prep(); expect(p.status).toBe("preview_ready");
    await admin.query("UPDATE publications SET status = 'preparing', draft = '{\"renderer\":{}}' WHERE id = $1", [p.id]);
    const refresh = () => refreshPublication(w.d, w.alpha, { clientId: "alpha", publicationId: p.id });
    expect((await refresh()).status).toBe("preparing"); at(T0 + 11 * MIN); expect((await refresh()).status).toBe("failed");
  });

  it("cancelling is for unfinished publishes only", async () => {
    const p = await live(); expect(await code(cancelPublication(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, userId: w.owner.id }))).toBe("busy");
    expect(w.site.html("a1.html")).toBeTruthy();
  });
});

describe("improving a page", () => {
  const OLD = "<html><head><title>Old</title></head><body><main><h1>Old heading</h1>Old text</main></body></html>";
  const improve = (slug: string) => ({ slug, asset: { kind: "improve", original: { url: "http://alpha.example/services/old" } } });
  beforeEach(() => { w.site.main.set("services/old.html", OLD); });

  it("keeps the address, checks the live version by hash, and goes through applyLiveEdit", async () => {
    const p = await live("a1", improve("services/old"));
    expect(p).toMatchObject({ kind: "improve", countsTowardCaps: true, status: "verified", liveBeforeSha256: sha256(OLD) });
    expect(w.connector.count("publish")).toBe(0); expect(w.connector.count("applyLiveEdit")).toBe(1);
    expect((await admin.query("SELECT before, path FROM revisions")).rows).toEqual([{ before: OLD, path: "services/old.html" }]);
  });

  it("a page that isn't on the client's domain, or isn't on the site, is refused", async () => {
    await readyAsset(w, admin, "a1", { ...improve("x"), asset: { kind: "improve", original: { url: "https://beta.example/old" } } }); expect(await code(prep())).toBe("adapter");
    await readyAsset(w, admin, "a2", { slug: "gone", asset: { kind: "improve", original: { url: "https://alpha.example/gone" } } }); expect(await code(prep("a2"))).toBe("no_live_page");
  });

  it("a new address leaves a redirect, and rolling back restores every file", async () => {
    const before = new Map(w.site.main);
    const p = await live("a1", improve("services/new"));
    expect(p).toMatchObject({ targetUrl: "https://www.alpha.example/services/new", liveBeforeSha256: sha256(OLD) });
    expect(w.site.html("services/old.html")).toBeUndefined(); expect(w.site.html("_redirects")).toBe("/a /b 301\n/services/old /services/new 301\n");
    expect((await admin.query("SELECT path, url FROM revisions ORDER BY id")).rows).toEqual([{ path: "services/new.html", url: p.targetUrl }, { path: "services/old.html", url: "https://www.alpha.example/services/old" }, { path: "_redirects", url: p.targetUrl }]);

    const b = await rollback(p); expect(b).toMatchObject({ kind: "rollback", rollbackOf: p.id, countsTowardCaps: false, targetUrl: "https://www.alpha.example/services/old", targetPath: "services/old.html" });
    expect(w.site.html("services/new.html")).toBeTruthy(); // nothing happens before the owner authorizes it
    expect((await runDuePublishes(w.d)).published).toEqual([]);
    expect((await goLive(b)).status).toBe("verified");
    expect(w.site.main).toEqual(before); expect((await pub(p)).status).toBe("rolled_back");
    expect(await asset()).toMatchObject({ published: false }); expect(await asset()).not.toHaveProperty("publishedUrl");
    expect((await admin.query("SELECT 1 FROM tracked_urls WHERE url = $1", [p.targetUrl])).rowCount).toBe(0);
  });

  it("an improve that leaves the body as it is doesn't count toward the caps", async () => {
    const p = await live(); await readyAsset(w, admin, "a1", { final: { titleTag: "Only the title" } });
    const p2 = await prep(); expect(p2).toMatchObject({ kind: "improve", countsTowardCaps: false, targetUrl: p.targetUrl });
    // republished: the newest one is rolled back first, and then the page is as the first one left it
    const first = w.site.html("a1.html"); await goLive(p2); expect(w.site.html("a1.html")).toContain("Only the title");
    expect(await code(rollback(p))).toBe("live_changed");
    await goLive(await rollback(p2)); expect(w.site.html("a1.html")).toBe(first);
    expect(await asset()).toMatchObject({ published: true, publishedUrl: p.targetUrl }); expect((await pub(p)).status).toBe("verified");
  });
});

describe("rollback", () => {
  it("removes a new page; it is owner-only, signed, and not held up by caps, window, canary or breaker", async () => {
    const p = await live(); expect(await code(rollback(p, w.editor.id))).toBe("not_owner");
    await readyAsset(w, admin, "a1", { final: { h1: "Edited since" }, approve: false }); // the text may have moved on
    await admin.query("UPDATE publish_settings SET breaker = 'tripped', max_per_day = 0, max_per_week = 0"); at(T0 + 14 * HOUR); // midnight
    const b = await rollback(p); expect((await rollback(p)).id).toBe(b.id); expect(b.draft).toMatchObject({ renderer: { files: [{ path: "a1.html", change: "removed" }] } });
    expect(await code(prep())).toBe("busy");
    await authorize(b); expect((await latestAuthorization(w.alpha, "alpha", b.id))).toMatchObject({ action: "rollback", ownerId: w.owner.id });
    expect((await runDuePublishes(w.d)).published).toEqual([b.id]); expect(w.site.html("a1.html")).toBeUndefined();
    expect((await verifyDue(w.d)).verified).toEqual([b.id]); expect((await pub(p)).status).toBe("rolled_back");
    expect(await code(rollback(p))).toBe("not_live"); expect(await code(rollback(b))).toBe("not_live");
  });

  it("is refused when the page changed since, both when asked for and at the gate", async () => {
    const p = await live(); const mine = w.site.html("a1.html")!;
    w.site.main.set("a1.html", mine + "<!-- fixed by hand -->"); expect(await code(rollback(p))).toBe("live_changed");
    w.site.main.set("a1.html", mine); const b = await rollback(p); await authorize(b); w.site.main.set("a1.html", mine + "x");
    expect((await runDuePublishes(w.d)).failed).toEqual([{ id: b.id, codes: ["live_changed"] }]); expect(w.site.html("a1.html")).toBe(mine + "x");
  });

  it("only restores what was stored: a changed revision is refused", async () => {
    const p = await live(); const b = await rollback(p); await authorize(b);
    await admin.query("UPDATE revisions SET before = 'something else' WHERE publication_id = $1", [p.id]);
    expect((await runDuePublishes(w.d)).failed).toEqual([{ id: b.id, codes: ["rendered_changed"] }]);
  });

  it("works before the live check of the page itself, which then no longer matters", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p); await runDuePublishes(w.d);
    const b = await rollback(p); await authorize(b); await runDuePublishes(w.d);
    expect(await verifyDue(w.d)).toMatchObject({ verified: [b.id], mismatch: [], waiting: [] }); expect((await pub(p)).status).toBe("rolled_back");
  });
});

describe("the live check", () => {
  it("waits up to 15 minutes for the page, then reports what it found", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p); await runDuePublishes(w.d);
    w.edge.status = 404; expect((await verifyDue(w.d)).waiting).toEqual([p.id]);
    w.edge.error = "connect timeout"; at(T0 + 14 * MIN); expect((await verifyDue(w.d)).waiting).toEqual([p.id]);
    w.edge.error = undefined; at(T0 + 15 * MIN); expect((await verifyDue(w.d)).mismatch).toEqual([{ id: p.id, fields: ["page"] }]);
    expect(await pub(p)).toMatchObject({ status: "mismatch", result: { mismatches: [{ field: "page", found: "HTTP 404" }] } }); expect(w.sent[0]).toMatchObject({ type: "publish_mismatch" });
  });

  it("alerts at once with the fields when the new page is there but wrong", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p); await runDuePublishes(w.d);
    w.edge.html = w.site.html("a1.html")!.replace("Heading a1", "Heading <b>x</b>"); w.edge.xRobotsTag = "noindex";
    expect((await verifyDue(w.d)).mismatch).toEqual([{ id: p.id, fields: ["h1", "robots"] }]);
    expect(w.sent.length).toBe(1); expect(w.sent[0].body).toContain('expected "Heading a1"');
    expect((await admin.query("SELECT ok, mismatches FROM live_checks")).rows[0]).toMatchObject({ ok: false, mismatches: [{ field: "h1" }, { field: "robots" }] });
    expect((await verifyDue(w.d)).mismatch).toEqual([]); // once
    w.edge.html = undefined; w.edge.xRobotsTag = undefined; await goLive(await rollback(p)); expect((await pub(p)).status).toBe("rolled_back");
  });

  it("an old version still being served isn't taken for the new one, even if only the body text changed", async () => {
    await live(); const old = w.site.html("a1.html");
    await readyAsset(w, admin, "a1", { final: { markdown: "Other text. [Contact](/contact) or [gone](/no-such-page)." } }); const p = await prep(); await authorize(p); await runDuePublishes(w.d);
    w.edge.html = old; expect((await verifyDue(w.d)).waiting).toEqual([p.id]);
    w.edge.html = undefined; expect((await verifyDue(w.d)).verified).toEqual([p.id]);
  });
});

describe("crashes", () => {
  it("live, but the answer was lost: settled on the next run, never published twice", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p); w.connector.breakPublish = "after";
    expect((await runDuePublishes(w.d)).errors).toEqual([{ id: p.id, error: "connection reset" }]);
    expect((await pub(p)).status).toBe("publishing"); expect((await latestAuthorization(w.alpha, "alpha", p.id))!.usedAt).not.toBeNull();
    // meanwhile it holds its place: nothing else of this site goes out, and it can't be cancelled
    expect(await code(cancelPublication(w.d, w.alpha, { clientId: "alpha", publicationId: p.id, userId: w.owner.id }))).toBe("busy");
    w.connector.breakPublish = null; expect(await runDuePublishes(w.d)).toMatchObject({ reconciled: [p.id], published: [], errors: [] });
    expect(await pub(p)).toMatchObject({ status: "published", result: { reconciled: true } });
    expect(w.connector.count("publish")).toBe(1); expect(w.site.merges).toBe(1); expect((await admin.query("SELECT 1 FROM revisions")).rowCount).toBe(1);
    expect((await verifyDue(w.d)).verified).toEqual([p.id]);
  });

  it("not live: back to the preview, and it takes a new authorization", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p); w.connector.breakPublish = "before";
    expect((await runDuePublishes(w.d)).errors).toEqual([{ id: p.id, error: "HTTP 502 for token [redacted]" }]);
    w.connector.breakPublish = null; expect((await runDuePublishes(w.d)).reconciled).toEqual([p.id]);
    expect(await pub(p)).toMatchObject({ status: "preview_ready", authorizedAt: null }); expect(w.site.merges).toBe(0);
    expect((await runDuePublishes(w.d)).published).toEqual([]); expect(w.connector.count("publish")).toBe(1);
    await goLive(p); expect(w.site.merges).toBe(1);
  });

  it("while the platform can't say, it stays put; a closed or changed draft fails", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await admin.query("UPDATE publications SET status = 'publishing'");
    w.connector.down = "HTTP 503"; expect(await runDuePublishes(w.d)).toMatchObject({ reconciled: [], errors: [{ id: p.id }] }); expect((await pub(p)).status).toBe("publishing");
    w.connector.down = null; w.site.drafts[0].open = false; await runDuePublishes(w.d); expect((await pub(p)).status).toBe("failed");
  });

  it("two publish tasks at once: one works, the other stands back", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p);
    const r = await Promise.all([runDuePublishes(w.d), runDuePublishes(w.d)]);
    expect(r.flatMap((x) => x.published)).toEqual([p.id]); expect(r.filter((x) => !x.ran).length).toBeLessThanOrEqual(1); expect(w.site.merges).toBe(1);
    expect((await runDuePublishes(w.d)).ran).toBe(true); // the lock is free again
  });
});

describe("hooks in the scheduler and the data tasks", () => {
  const sched = (o: any = {}) => ({ cfg: w.cfg, sys: w.d.sys, raw: appRaw, mk: testMk(), backupUrl: null, alerter: w.d.alerter, data: w.d.data, publish: w.d, log: () => {}, ...o }) as any;

  it("publishes and checks every 5 minutes, once per slot", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await authorize(p);
    const run = async (t: number) => { at(t); const o = await tick(sched(), new Date(t)); await settleDataTasks(); return [o.publish, o.verify]; };
    expect(await run(T0)).toEqual(["started", "started"]); expect((await pub(p)).status).toMatch(/published|verified/);
    await run(T0 + MIN); await run(T0 + 5 * MIN); expect((await pub(p)).status).toBe("verified");
    expect((await admin.query("SELECT slot, status FROM scheduler_runs WHERE task = 'publish' ORDER BY slot")).rows).toEqual([{ slot: "2027-01-13T10:00", status: "ok" }, { slot: "2027-01-13T10:05", status: "ok" }]);
    const off = await tick(sched({ publish: undefined }), new Date(T0 + 10 * MIN)); await settleDataTasks(); expect(off).not.toHaveProperty("publish");
  });

  it("evaluates the breaker after the day's inspections", async () => {
    await getPublishSettings(w.alpha, w.cfg, "alpha");
    await admin.query("INSERT INTO tracked_urls (client_id, url, source, published_at, coverage_state) VALUES ('alpha', 'https://www.alpha.example/x', 'published', $1, 'URL is unknown to Google')", [new Date(T0 - 30 * DAY)]);
    await runDataTask(sched({ data: { google: null, dfs: null, fetcher: fakeSitemapFetcher({}) } }), "data", "s1");
    expect((await getPublishSettings(w.alpha, w.cfg, "alpha")).breaker).toBe("tripped"); expect(w.sent.filter((s) => s.type === "circuit_breaker").length).toBe(1);
  });

  it("the final baseline isn't complete until every approved keyword has a rank", async () => {
    await getDomain(w.alpha, w.cfg, "alpha"); await admin.query("UPDATE domains SET gsc_property = 'sc-domain:alpha.example', ga4_property_id = '1', location_code = 1 WHERE client_id = 'alpha'");
    const posted: string[] = []; let skip: string | null = "windows";
    const google: any = { email: "x", bases: { webmasters: "w", searchconsole: "s", analyticsdata: "a" }, post: async (url: string) => (url.includes("inspect") ? { inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" } } } : { rows: [] }) };
    const dfs: any = {
      postSerpTasks: async (t: any[]) => t.map((x) => ({ ok: x.keyword !== skip, id: `t-${x.keyword}`, keyword: x.keyword, cost: 0.006, message: "no" })).map((x) => { if (x.ok) posted.push(x.keyword); return x; }),
      tasksReady: async () => posted.map((k) => `t-${k}`), serpResult: async () => ({ items: [], itemTypes: [] }),
    };
    const dd: any = { cfg: w.cfg, q: w.alpha, sys: w.d.sys, google, dfs, fetcher: fakeSitemapFetcher({ "https://alpha.example/sitemap.xml": [200, urlset([["https://www.alpha.example/"]])] }), limits: { inspectionSpacingMs: 0 }, fetchImpl: async () => json({ lighthouseResult: { categories: { performance: { score: 0.9 } } } }), log: () => {} };
    let b = await startBaseline(dd, "alpha", {}, { kind: "final", defer: true });
    expect(b).toMatchObject({ kind: "final", status: "collecting" }); expect(posted).toEqual([]); // left to the scheduler
    b.startedAt = new Date(T0).toISOString(); // the database's clock isn't the faked one
    b = await advanceBaseline(dd, b); expect(b.status).toBe("collecting"); expect(b.summary.steps.ranks_collect.result.unranked).toBe(1);
    await admin.query("UPDATE baselines SET started_at = $1 WHERE id = $2", [new Date(T0), b.id]);
    b = await advanceBaseline(dd, { ...b, startedAt: new Date(T0).toISOString() }); expect(b.status).toBe("collecting");
    skip = null; b = await advanceBaseline(dd, b); expect(b.status).toBe("complete"); expect(posted.sort()).toEqual(["adu cost", "bath remodeling", "kitchen remodeling", "roofing", "windows"]);
    await admin.query("UPDATE target_lists SET status = 'draft'"); expect((await startBaseline(dd, "alpha", {}, { kind: "final" })).missing).toEqual(["an approved keyword list (Strategy page)"]);
  });
});
