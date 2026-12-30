/**
 * Phase 4 part S: the publish gate, the owner's authorization, caps, window, canary and circuit
 * breaker, on real Postgres with an in-memory site. The clock is fixed (T0) and moved by hand.
 */
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb, scoped } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { MasterKey } from "../src/crypto/envelope.js";
import { revokeApprovals } from "../src/inbox/approvals.js";
import { pickUrlsToInspect } from "../src/data/sync.js";
import { authorizationString, latestAuthorization, recordAuthorization, signatureOk } from "../src/publish/authorize.js";
import { nextOpenAt } from "../src/publish/limits.js";
import {
  adapterProblems, authorizePublish, cancelPublication, capsStatus, checkPublishGate, evaluateBreaker, getPublication, getPublishSettings, listPublications, preparePreview, PublishRefused, requestRollback,
  refreshPublication, resumeBreaker, runDuePublishes, setCaps, setFleetCap, verifyDue,
} from "../src/publish/service.js";
import type { Publication } from "../src/publish/types.js";
import { DAY, HOUR, makeWorld, readyAsset, T0, type World } from "./helpers/fake-connector.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { makeUser } from "./helpers/auth.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let w: World;
const clock = { t: T0 };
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

const session = (o: any = {}) => ({ userId: w.owner.id, twofaAt: new Date(clock.t - HOUR).toISOString(), via: "web" as const, ...o });
const prep = (assetId = "a1", clientId = "alpha") => preparePreview(w.d, w.q, { clientId, assetId, userId: w.owner.id });
const authorize = (p: Publication, o: any = {}) => authorizePublish(w.d, w.q, { clientId: p.clientId, publicationId: p.id, session: session(o) });
const pub = async (p: Publication | number, clientId = "alpha") => (await getPublication(w.q, clientId, typeof p === "number" ? p : p.id))!;
const code = async (x: Promise<unknown>) => { try { await x; } catch (e) { if (e instanceof PublishRefused) return e.code; throw e; } return "ok"; };
const audits = async (action: string) => (await admin.query("SELECT * FROM audit_log WHERE action = $1 ORDER BY id", [action])).rows;
const merges = () => w.site.merges + w.siteB.merges;
/** An authorized publication, ready for the publish task. */
async function authorized(assetId = "a1", o: Parameters<typeof readyAsset>[3] = {}): Promise<Publication> {
  await readyAsset(w, admin, assetId, o); const p = await prep(assetId, o.clientId ?? "alpha"); await authorize(p); return pub(p, p.clientId);
}
/** Runs the publish task and returns the codes for one publication. */
async function runCodes(p: Publication): Promise<string[]> {
  const r = await runDuePublishes(w.d); expect(r.errors).toEqual([]);
  if (r.published.includes(p.id)) return ["published"];
  return [...r.waiting, ...r.failed].find((x) => x.id === p.id)?.codes ?? ["nothing"];
}
/** Refused for good: failed, nothing live, authorization gone, owner told. */
async function expectFailed(p: Publication, ...codes: string[]) {
  const got = await runCodes(p); for (const c of codes) expect(got).toContain(c);
  expect(merges()).toBe(0); expect(w.connector.count("publish", "applyLiveEdit")).toBe(0);
  const now = await pub(p, p.clientId); expect(now.status).toBe("failed"); expect(now.error).toBeTruthy();
  const a = (await latestAuthorization(w.q, p.clientId, p.id)); if (a && !a.usedAt) { expect(a.revokedAt).not.toBeNull(); expect(a.signature).toBe("revoked"); }
  expect(w.sent.some((s) => s.title.startsWith("Not published"))).toBe(true);
  expect((await audits("publish.failed")).length).toBe(1);
}
/** A finished publication put straight into the table, for the counts. */
const past = (clientId: string, publishedAt: number, o: { status?: string; counts?: boolean; kind?: string } = {}) => admin.query(
  "INSERT INTO publications (client_id, asset_id, kind, counts_toward_caps, status, target_url, target_path, content_sha256, published_at) VALUES ($1, 'old', $2, $3, $4, 'https://x', 'x', 'x', $5)",
  [clientId, o.kind ?? "new", o.counts ?? true, o.status ?? "verified", new Date(publishedAt).toISOString()]);
const proven = (clientId = "alpha") => past(clientId, T0 - 30 * DAY);

describe("who may authorize", () => {
  it("nothing goes live without the owner: a finished preview alone is never published", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep();
    expect(p.status).toBe("preview_ready");
    expect((await runDuePublishes(w.d)).published).toEqual([]);
    expect(merges()).toBe(0);
    // even with the status changed in the database, there is no authorization
    await admin.query("UPDATE publications SET status = 'authorized', authorized_at = $1 WHERE id = $2", [new Date(T0), p.id]);
    await expectFailed(p, "no_authorization");
  });

  it("refuses and audits an editor, a job, a token, and a missing, old or future 2FA time", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep();
    expect(await code(authorize(p, { userId: w.editor.id }))).toBe("not_owner");
    expect(await code(authorize(p, { userId: "nobody" }))).toBe("not_owner");
    for (const via of ["job", "agent", "token", undefined]) expect(await code(authorize(p, { via }))).toBe("not_web");
    expect(await code(authorize(p, { twofaAt: null }))).toBe("stale_2fa");
    expect(await code(authorize(p, { twofaAt: new Date(T0 - 12 * HOUR - 1000) }))).toBe("stale_2fa");
    expect(await code(authorize(p, { twofaAt: new Date(T0 + HOUR) }))).toBe("stale_2fa");
    await admin.query("UPDATE users SET disabled = true WHERE id = $1", [w.owner.id]);
    expect(await code(authorize(p))).toBe("not_owner");
    expect((await admin.query("SELECT 1 FROM publish_authorizations")).rowCount).toBe(0);
    expect((await pub(p)).status).toBe("preview_ready");
    const refused = await audits("publish.refused");
    expect(refused.length).toBe(10); expect(refused[0]).toMatchObject({ client_id: "alpha", target: `publications/${p.id}` });
    await admin.query("UPDATE users SET disabled = false WHERE id = $1", [w.owner.id]);
    expect(await code(authorize(p, { twofaAt: new Date(T0 - 12 * HOUR + 1000) }))).toBe("ok");
    expect((await audits("publish.authorized"))[0]).toMatchObject({ actor_id: w.owner.id, approved_by: w.owner.id, content_sha256: p.contentSha256 });
  });

  it("an owner who is disabled or demoted after authorizing no longer counts", async () => {
    const p = await authorized(); await admin.query("UPDATE users SET role = 'editor' WHERE id = $1", [w.owner.id]);
    await expectFailed(p, "not_owner");
  });

  it("another client's publication is invisible and can't be authorized, cancelled, refreshed or rolled back", async () => {
    await readyAsset(w, admin, "b1", { clientId: "beta" }); const p = await prep("b1", "beta");
    for (const clientId of ["alpha", "beta"]) {
      const a = { clientId, publicationId: p.id };
      expect(await getPublication(w.alpha, clientId, p.id)).toBeNull();
      expect(await code(authorizePublish(w.d, w.alpha, { ...a, session: session() }))).toBe("not_found");
      expect(await code(cancelPublication(w.d, w.alpha, { ...a, userId: w.owner.id }))).toBe("not_found");
      expect(await code(requestRollback(w.d, w.alpha, { ...a, userId: w.owner.id }))).toBe("not_found");
      expect(await code(refreshPublication(w.d, w.alpha, a))).toBe("not_found");
    }
    // the right pool with the wrong client name doesn't help either
    expect(await code(authorizePublish(w.d, w.q, { clientId: "alpha", publicationId: p.id, session: session() }))).toBe("not_found");
    expect(await listPublications(w.alpha, "beta")).toEqual([]);
    for (const clientId of ["alpha", "beta"]) expect(await code(preparePreview(w.d, w.alpha, { clientId, assetId: "b1", userId: w.owner.id }))).toBe("not_found");
    expect(await code(getPublishSettings(w.alpha, w.cfg, "beta"))).toBe("not_found");
    expect((await pub(p, "beta")).status).toBe("preview_ready");
  });
});

describe("the authorization", () => {
  it("is bound to the owner, the hashes, the address and the draft, and lasts 72 hours", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); const r = await authorize(p);
    expect(Date.parse(r.expiresAt) - T0).toBe(72 * HOUR);
    const a = (await latestAuthorization(w.q, "alpha", p.id))!;
    expect(signatureOk(w.d.mk, a)).toBe(true); expect(signatureOk(MasterKey.fromBase64(MasterKey.generate()), a)).toBe(false);
    expect(JSON.parse(authorizationString(a))).toEqual(["seo-publish-auth-v1", "alpha", p.id, "a1", "publish", p.contentSha256, p.renderedSha256, "https://www.alpha.example/a1", w.site.ref(w.site.drafts[0]), w.owner.id, new Date(T0 - HOUR).toISOString(), new Date(T0).toISOString(), r.expiresAt]);
  });

  it("changing any signed field in the database makes it worthless", async () => {
    const p = await authorized(); const a = (await latestAuthorization(w.q, "alpha", p.id))!;
    const row = (await admin.query("SELECT * FROM publish_authorizations WHERE id = $1", [a.id])).rows[0];
    const other = (await makeUser(appRaw, "owner")).id;
    const changes: Array<[string, unknown]> = [["asset_id", "a2"], ["action", "rollback"], ["content_sha256", "b".repeat(64)], ["rendered_sha256", "b".repeat(64)], ["target_url", "https://www.alpha.example/other"], ["draft_ref", "0".repeat(40)],
      ["owner_id", other], ["twofa_at", new Date(T0)], ["created_at", new Date(T0 - 1)], ["expires_at", new Date(T0 + 1000 * DAY)], ["signature", "a".repeat(64)], ["signature", ""]];
    for (const [col, v] of changes) {
      await admin.query(`UPDATE publish_authorizations SET ${col} = $1 WHERE id = $2`, [v, a.id]);
      const g = await checkPublishGate(w.q, w.d, p, await latestAuthorization(w.q, "alpha", p.id), new Date(T0));
      expect([col, g.ok ? [] : g.refusals.map((x) => x.code)]).toEqual([col, expect.arrayContaining(["bad_signature"])]);
      await admin.query(`UPDATE publish_authorizations SET ${col} = $1 WHERE id = $2`, [row[col], a.id]);
    }
    // a microsecond more, another client, another publication
    for (const sql of ["expires_at = expires_at + interval '1 microsecond'", "client_id = 'beta'", "publication_id = 999"]) {
      await admin.query(`UPDATE publish_authorizations SET ${sql} WHERE id = $1`, [a.id]);
      const moved = (await latestAuthorization(w.q, sql.includes("beta") ? "beta" : "alpha", sql.includes("999") ? 999 : p.id))!;
      const g = await checkPublishGate(w.q, w.d, p, moved, new Date(T0));
      expect(g.ok ? [] : g.refusals.map((x) => x.code)).toContain("bad_signature");
      await admin.query("UPDATE publish_authorizations SET expires_at = $2, client_id = 'alpha', publication_id = $3 WHERE id = $1", [a.id, row.expires_at, p.id]);
    }
    expect((await checkPublishGate(w.q, w.d, p, await latestAuthorization(w.q, "alpha", p.id), new Date(T0))).ok).toBe(true);
    // and the other way round: the publication changed under a genuine authorization
    await admin.query("UPDATE publications SET target_url = 'https://www.alpha.example/other' WHERE id = $1", [p.id]);
    await expectFailed(p, "bad_signature");
  });

  it("runs out after 72 hours, also while waiting", async () => {
    const p = await authorized(); await admin.query("UPDATE publish_settings SET max_per_day = 0");
    expect(await runCodes(p)).toEqual(["cap_day"]); expect((await pub(p)).status).toBe("authorized");
    at(T0 + 72 * HOUR); await expectFailed(p, "authorization_expired");
  });

  it("is used once: neither a changed status nor a cleared used_at brings it back", async () => {
    const p = await authorized(); expect(await runCodes(p)).toEqual(["published"]); expect(merges()).toBe(1);
    await admin.query("UPDATE publications SET status = 'authorized' WHERE id = $1", [p.id]);
    expect(await runCodes(p)).toContain("authorization_used");
    await admin.query("UPDATE publications SET status = 'authorized' WHERE id = $1", [p.id]); await admin.query("UPDATE publish_authorizations SET used_at = NULL, revoked_at = NULL");
    expect(await runCodes(p)).toContain("bad_signature");
    expect(merges()).toBe(1);
  });

  it("can be withdrawn by cancelling, and stays withdrawn", async () => {
    const p = await authorized();
    expect(await code(cancelPublication(w.d, w.q, { clientId: "alpha", publicationId: p.id, userId: w.editor.id }))).toBe("not_owner");
    expect((await cancelPublication(w.d, w.q, { clientId: "alpha", publicationId: p.id, userId: w.owner.id })).status).toBe("cancelled");
    expect(w.site.drafts[0].open).toBe(false); expect((await runDuePublishes(w.d)).published).toEqual([]);
    await admin.query("UPDATE publications SET status = 'authorized' WHERE id = $1", [p.id]);
    await expectFailed(p, "authorization_revoked");
  });
});

describe("the content", () => {
  it("an edit after the approval stops it, both before and after Publish was pressed", async () => {
    const p = await authorized();
    await admin.query("UPDATE assets SET data = jsonb_set(data, '{final,markdown}', '\"Other text\"') WHERE id = 'a1'");
    await expectFailed(p, "hash_changed", "approval", "fact_check");
  });
  it("a stale hash is refused when authorizing too", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); await readyAsset(w, admin, "a1", { final: { h1: "New heading" } });
    expect(await code(authorize(p))).toBe("hash_changed");
  });

  const breaks: Array<[string, () => Promise<unknown>]> = [
    ["approval", () => revokeApprovals(w.q, { clientId: "alpha", itemType: "asset", itemId: "a1", reason: "rejected" })],
    ["approval", () => admin.query("UPDATE approvals SET signature = $1", ["a".repeat(64)])],
    ["fact_check", () => admin.query("DELETE FROM fact_checks")],
    ["ymyl", () => admin.query(`UPDATE assets SET data = jsonb_set(data, '{history}', '[{"issues":[{"fix":"[YMYL] cite a source"}]}]')`)],
    ["ymyl", () => admin.query("UPDATE domains SET ymyl = true")],
    ["not_on_list", () => admin.query("UPDATE target_keywords SET keep = false")],
    ["not_on_list", () => admin.query("UPDATE target_keywords SET action = 'skip'")],
    ["not_on_list", () => admin.query("UPDATE target_lists SET status = 'draft'")],
    ["mock_job", () => admin.query("INSERT INTO jobs (id, client_id, status, mock, job, asset_id) VALUES ('j1', 'alpha', 'done', true, '{}', 'a1')")],
    ["mock_job", () => admin.query("INSERT INTO inbox_items (client_id, kind, ref_id, data) VALUES ('alpha', 'asset', 'a1', '{\"mock\":true}')")],
    ["dormant", async () => { w.cfg.owner.clients[0].status = "dormant"; }],
    ["adapter", () => admin.query("UPDATE publish_settings SET adapter = adapter || '{\"siteOrigin\":\"https://www.beta.example\"}'")],
    ["wrong_client", () => admin.query("UPDATE assets SET client_id = 'beta'")],
    ["hash_changed", () => admin.query("DELETE FROM assets")],
  ];
  it.each(breaks)("%s is checked for the preview and again at the gate (%#)", async (want, breakIt) => {
    const p = await authorized(); await breakIt();
    if (!["wrong_client", "hash_changed"].includes(want)) { await admin.query("UPDATE publications SET status = 'cancelled'"); expect(await code(prep())).toBe(want); await admin.query("UPDATE publications SET status = 'authorized'"); }
    await expectFailed(p, want);
  });

  it("placeholders stop the preview and the gate", async () => {
    await readyAsset(w, admin, "a1", { final: { markdown: "Call [ADD: phone number]" } });
    expect(await code(prep())).toBe("placeholders");
    // approved and authorized anyway: the gate reads the text itself
    await readyAsset(w, admin, "a2"); const p = await prep("a2"); await authorize(p);
    const sha = await readyAsset(w, admin, "a2", { final: { markdown: "Call [ADD: phone number]" } });
    await admin.query("UPDATE publications SET content_sha256 = $1", [sha]);
    await expectFailed(p, "placeholders");
  });

  it("an address on another domain is refused", async () => {
    const p = await authorized();
    await admin.query("UPDATE publications SET target_url = 'https://www.beta.example/a1'");
    await expectFailed(p, "adapter");
    const s = await getPublishSettings(w.q, w.cfg, "alpha");
    expect(adapterProblems(s, "alpha.example")).toEqual([]);
    for (const siteOrigin of ["https://evil.example", "https://alpha.example.evil.com", "https://notalpha.example", "http://www.alpha.example", "https://blog.alpha.example", "https://www.alpha.example:8443", "https://www.alpha.example/x"]) expect([siteOrigin, adapterProblems({ adapter: { ...s.adapter, siteOrigin } }, "alpha.example").length]).toEqual([siteOrigin, 1]);
    expect(adapterProblems({ adapter: { platform: "netlify_git" } }, "alpha.example").length).toBe(5);
  });

  it("a value still to be filled in counts as missing, and is picked up once it is there", async () => {
    w.cfg.owner.clients[0].publishing.netlify_site_name = "TODO(owner)"; await readyAsset(w, admin, "a1");
    expect(await code(prep())).toBe("adapter");
    w.cfg.owner.clients[0].publishing.netlify_site_name = "alpha-site"; w.cfg.owner.clients[0].publishing.repo = "someone/else";
    expect((await prep()).status).toBe("preview_ready");
    expect((await getPublishSettings(w.q, w.cfg, "alpha")).adapter).toMatchObject({ netlifySiteName: "alpha-site", repo: "agency/alpha" });
  });
});

describe("the draft and the live site", () => {
  it("a draft changed after the owner looked is refused, and left alone", async () => {
    const p = await authorized(); w.site.changeDraft(1, [{ path: "a1.html", content: "hacked" }]);
    await expectFailed(p, "draft_changed"); expect(w.site.drafts[0].open).toBe(true);
  });
  it("a draft changed before Publish can't be authorized, and its new state is never taken over", async () => {
    await readyAsset(w, admin, "a1"); const p = await prep(); w.site.changeDraft(1);
    expect(await code(authorize(p))).toBe("draft_changed"); expect((await pub(p)).status).toBe("failed");
  });
  it("a closed draft, and one that changes other files, are refused", async () => {
    const p = await authorized(); w.site.drafts[0].open = false; w.site.changeDraft(1, [{ path: "netlify.toml", content: "x" }]);
    await expectFailed(p, "draft_changed", "unexpected_files");
  });
  it("live_changed: somebody made a page at the new address meanwhile", async () => {
    const p = await authorized(); w.site.main.set("a1.html", "<html>by hand</html>");
    await expectFailed(p, "live_changed"); expect(w.site.drafts[0].open).toBe(false);
  });
  it("live_changed: the page to improve was edited after the preview", async () => {
    w.site.main.set("old.html", "<html><main>old</main></html>");
    const p = await authorized("a1", { slug: "old", asset: { kind: "improve", original: { url: "https://alpha.example/old" } } });
    expect(p.kind).toBe("improve"); w.site.main.set("old.html", "<html><main>old, corrected</main></html>");
    await expectFailed(p, "live_changed");
  });
  it("a template edited since is fine (the draft is what the owner saw); a page that vanished since is not", async () => {
    const p = await authorized(); w.site.main.set("template.html", w.site.html("template.html")!.replace("Footer", "New footer"));
    expect((await checkPublishGate(w.q, w.d, p, await latestAuthorization(w.q, "alpha", p.id), new Date(T0)))).toEqual({ ok: true });
    w.site.main.delete("contact.html");
    await expectFailed(p, "rendered_changed");
  });
  it("rendered_changed: the same site now gives other bytes", async () => {
    const p = await authorized(); const R = w.d.render!;
    w.d.render = { ...R, renderPage: (a) => { const x = R.renderPage(a); return { ...x, html: x.html + "!", renderedSha256: "c".repeat(64) }; } };
    await expectFailed(p, "rendered_changed");
  });
  it("when the platform can't be reached nothing is decided, and the next run publishes", async () => {
    const p = await authorized(); w.connector.down = "HTTP 503 ghp_secret_alpha";
    const r = await runDuePublishes(w.d); expect(r.errors).toEqual([{ id: p.id, error: "HTTP 503 [redacted]" }]);
    expect(await pub(p)).toMatchObject({ status: "authorized", error: "HTTP 503 [redacted]" });
    w.connector.down = null; expect(await runCodes(p)).toEqual(["published"]);
    const all = JSON.stringify([(await admin.query("SELECT * FROM audit_log")).rows, (await admin.query("SELECT * FROM publications")).rows, w.sent, w.logs]);
    expect(all).not.toContain("ghp_secret");
  });
});

describe("waiting: window, caps, canary, baseline", () => {
  it("publishes only from 08:00 to 18:00 local time", async () => {
    const p = await authorized();
    at(Date.parse("2027-01-14T02:00:00Z")); expect(await runCodes(p)).toEqual(["outside_window"]); // 18:00
    expect((await pub(p)).result).toMatchObject({ waiting: [{ code: "outside_window" }] });
    expect(await capsStatus(w.q, w.d.sys, w.cfg, "alpha", new Date(clock.t))).toMatchObject({ windowOpen: false, nextOpenAt: "2027-01-14T16:00:00.000Z" });
    at(Date.parse("2027-01-14T15:59:00Z")); expect(await runCodes(p)).toEqual(["outside_window"]); // 07:59
    at(Date.parse("2027-01-14T16:00:00Z")); expect(await runCodes(p)).toEqual(["published"]);
    // the night the clocks go forward (14 March 2027)
    expect(nextOpenAt({ windowStartHour: 8, windowEndHour: 18 }, new Date("2027-03-14T05:00:00Z"), "America/Los_Angeles")).toBe("2027-03-14T15:00:00.000Z");
  });

  it("day cap: 2 a day by the local day", async () => {
    await proven(); const p = await authorized();
    await past("alpha", T0 - HOUR); await past("alpha", Date.parse("2027-01-13T08:30:00Z")); // 00:30 today, local
    await past("alpha", T0, { counts: false });
    expect(await runCodes(p)).toEqual(["cap_day"]); expect((await pub(p)).status).toBe("authorized");
    await admin.query("UPDATE publications SET published_at = '2027-01-13T07:30:00Z' WHERE published_at = '2027-01-13T08:30:00Z'"); // 23:30 yesterday
    expect(await runCodes(p)).toEqual(["published"]);
  });

  it("week cap: 8 a week by the ISO week, starting Monday", async () => {
    await proven(); const p = await authorized();
    for (let i = 0; i < 8; i++) await past("alpha", Date.parse("2027-01-11T09:00:00Z") + i * HOUR); // Monday, local
    expect(await runCodes(p)).toEqual(["cap_week"]);
    await admin.query("UPDATE publications SET published_at = '2027-01-11T07:00:00Z' WHERE published_at = '2027-01-11T09:00:00Z'"); // Sunday 23:00, local
    expect(await runCodes(p)).toEqual(["published"]);
  });

  it("fleet cap: 8 a day across all clients, which the owner can raise with 6 proven domains, to 20 at most", async () => {
    await proven(); const p = await authorized();
    for (let i = 0; i < 8; i++) await past("beta", T0 - HOUR);
    expect(await runCodes(p)).toEqual(["fleet_cap"]);
    expect(await code(setFleetCap(w.d, { session: session(), max: 9 }))).toBe("cap_too_high");
    for (let i = 0; i < 4; i++) { await admin.query("INSERT INTO clients (id, name, data) VALUES ($1, 'x', '{}')", [`c${i}`]); await proven(`c${i}`); }
    expect(await code(setFleetCap(w.d, { session: session(), max: 21 }))).toBe("bad_input");
    expect(await code(setFleetCap(w.d, { session: session({ userId: w.editor.id }), max: 9 }))).toBe("not_owner");
    expect(await setFleetCap(w.d, { session: session(), max: 9 })).toBe(9);
    expect((await capsStatus(w.q, w.d.sys, w.cfg, "alpha", new Date(clock.t))).fleet).toEqual({ used: 8, max: 9 });
    expect(await runCodes(p)).toEqual(["published"]);
  });

  it("caps: 2 and 8 at first; after 14 days 4 a day while green; more only with an audited override", async () => {
    const set = (o: any, s: any = {}) => code(setCaps(w.d, w.q, { clientId: "alpha", session: session(s), maxPerDay: 2, maxPerWeek: 8, windowStartHour: 8, windowEndHour: 18, ...o }));
    expect(await set({ maxPerDay: 3 })).toBe("cap_too_high"); expect(await set({ maxPerDay: 1, windowStartHour: 9 })).toBe("ok");
    expect(await set({}, { userId: w.editor.id })).toBe("not_owner"); expect(await set({}, { twofaAt: null })).toBe("stale_2fa"); expect(await set({}, { via: "job" })).toBe("not_web");
    for (const o of [{ windowStartHour: 18 }, { maxPerDay: 1.5 }, { maxPerDay: -1 }, { windowEndHour: 25 }, { maxPerDay: 1000, override: true }]) expect(await set(o)).toBe("bad_input");
    await admin.query("UPDATE publish_settings SET first_publish_at = $1", [new Date(T0 - 14 * DAY + 1000)]); expect(await set({ maxPerDay: 3 })).toBe("cap_too_high");
    await admin.query("UPDATE publish_settings SET first_publish_at = $1", [new Date(T0 - 14 * DAY)]); expect(await set({ maxPerDay: 4 })).toBe("ok");
    expect(await set({ maxPerDay: 5 })).toBe("cap_too_high"); expect(await set({ maxPerDay: 4, maxPerWeek: 9 })).toBe("cap_too_high");
    await set({}); await admin.query("UPDATE publish_settings SET breaker = 'tripped'"); expect(await set({ maxPerDay: 3 })).toBe("cap_too_high");
    expect(await set({ maxPerDay: 6, maxPerWeek: 20, override: true })).toBe("ok");
    expect((await audits("publish.caps")).at(-1)).toMatchObject({ approved_by: w.owner.id, inputs: { maxPerDay: 6, override: true } });
    expect(await getPublishSettings(w.q, w.cfg, "alpha")).toMatchObject({ maxPerDay: 6, maxPerWeek: 20 });
  });

  it("canary: one at a time until a page is live and checked", async () => {
    const p = await authorized(); expect(p.canary).toBe(true);
    await readyAsset(w, admin, "a2"); const p2 = await prep("a2");
    expect(await code(authorize(p2))).toBe("canary_pending");
    expect((await capsStatus(w.q, w.d.sys, w.cfg, "alpha", new Date(T0))).canaryPending).toBe(true);
    expect(await runCodes(p)).toEqual(["published"]); expect(await code(authorize(p2))).toBe("canary_pending"); // live, not checked yet
    expect((await verifyDue(w.d)).verified).toEqual([p.id]);
    expect(await code(authorize(p2))).toBe("ok"); expect((await pub(p2)).canary).toBe(false);
    expect(await runCodes(p2)).toEqual(["published"]);
  });
  it("canary at the gate: the second of two authorized pages waits", async () => {
    await proven(); const p = await authorized(); clock.t += 1000; const p2 = await authorized("a2");
    await admin.query("DELETE FROM publications WHERE asset_id = 'old'"); // the domain is no longer proven
    const r = await runDuePublishes(w.d);
    expect(r).toMatchObject({ published: [p.id], waiting: [{ id: p2.id, codes: ["canary_pending"] }] });
  });

  it("baseline: the first publish waits for a complete final baseline, and says what is missing once", async () => {
    await admin.query("UPDATE baselines SET kind = 'provisional'"); const p = await authorized();
    expect(await runCodes(p)).toEqual(["baseline"]); expect(await runCodes(p)).toEqual(["baseline"]);
    expect((await pub(p)).status).toBe("authorized"); expect((await admin.query("SELECT 1 FROM baselines WHERE kind = 'final'")).rowCount).toBe(0);
    expect(w.sent.every((s) => s.dedupeKey === "publish-baseline:alpha")).toBe(true); expect(w.sent[0].body).toContain("Search Console");
    // with everything set up it is started, once
    await admin.query("UPDATE domains SET gsc_property = 'sc-domain:alpha.example', ga4_property_id = '1', location_code = 1"); w.d.data = { google: {} as any, dfs: {} as any, fetcher: {} as any };
    await runCodes(p); await runCodes(p);
    expect((await admin.query("SELECT status FROM baselines WHERE kind = 'final' AND client_id = 'alpha'")).rows).toEqual([{ status: "collecting" }]);
    await admin.query("UPDATE baselines SET status = 'complete' WHERE kind = 'final'"); expect(await runCodes(p)).toEqual(["published"]);
  });
});

describe("the circuit breaker", () => {
  const NOT = ["Crawled - currently not indexed", "Discovered - currently not indexed", "URL is unknown to Google"];
  const url = (i: number) => `https://www.alpha.example/p${i}`;
  const track = (i: number, state: string | null, days = 21) => admin.query("INSERT INTO tracked_urls (client_id, url, source, published_at, coverage_state) VALUES ('alpha', $1, 'published', $2, $3) ON CONFLICT (client_id, url) DO UPDATE SET coverage_state = EXCLUDED.coverage_state", [url(i), new Date(T0 - days * DAY), state]);
  const evaluate = () => evaluateBreaker(w.d.sys, "alpha", new Date(clock.t), { alerter: w.d.alerter });

  it("trips at 33% of pages at least 21 days old, looks at the last 20 only, and stays green without any", async () => {
    await getPublishSettings(w.q, w.cfg, "alpha");
    expect(await evaluate()).toMatchObject({ breaker: "green", checked: 0 });
    for (let i = 0; i < 3; i++) await track(i, NOT[i], 20); // too new to say
    expect(await evaluate()).toMatchObject({ breaker: "green", checked: 0 });
    await admin.query("DELETE FROM tracked_urls");
    for (let i = 0; i < 5; i++) await track(100 + i, NOT[0], 60); // older than the last 20
    for (let i = 0; i < 20; i++) await track(i, i < 6 ? NOT[i % 3] : "Submitted and indexed", 30); // 30%
    expect(await evaluate()).toMatchObject({ breaker: "green", checked: 20, notIndexed: 6 });
    await track(6, NOT[1]); // 35%
    expect(await evaluate()).toMatchObject({ breaker: "tripped", trippedNow: true, notIndexed: 7 });
    expect((await evaluate()).trippedNow).toBe(false);
    expect(w.sent.length).toBe(1); expect(w.sent[0]).toMatchObject({ type: "circuit_breaker" }); expect(w.sent[0].body).toContain(url(6));
    expect((await audits("publish.breaker_tripped")).length).toBe(1);
    // better numbers don't reset it
    await admin.query("UPDATE tracked_urls SET coverage_state = 'Submitted and indexed'"); expect((await evaluate()).breaker).toBe("tripped");
  });

  it("stops the queue at the gate, and only the owner resumes", async () => {
    const p = await authorized(); await readyAsset(w, admin, "a2"); const p2 = await prep("a2");
    await track(1, NOT[0]); await track(2, NOT[1]); await track(3, "Submitted and indexed");
    await expectFailed(p, "breaker"); expect(w.sent.some((s) => s.type === "circuit_breaker")).toBe(true);
    expect(await code(authorize(p2))).toBe("breaker");
    for (const [o, c] of [[{ userId: w.editor.id }, "not_owner"], [{ via: "agent" }, "not_web"], [{ twofaAt: new Date(T0 - DAY) }, "stale_2fa"]] as const) expect(await code(resumeBreaker(w.d, w.q, { clientId: "alpha", session: session(o) }))).toBe(c);
    expect((await resumeBreaker(w.d, w.q, { clientId: "alpha", session: session() })).breaker).toBe("green");
    expect((await audits("publish.breaker_resumed"))[0].approved_by).toBe(w.owner.id);
    // the same pages don't trip it again at once; one more does
    expect((await evaluate()).breaker).toBe("green");
    expect(await code(authorize(p2))).toBe("ok"); expect(await runCodes(p2)).toEqual(["published"]);
    await track(3, NOT[2]); expect((await evaluate()).breaker).toBe("tripped");
    expect(await code(resumeBreaker(w.d, w.beta, { clientId: "alpha", session: session() }))).toBe("not_found");
  });
});

describe("index tracking", () => {
  it("inspects a published page daily for 30 days, then weekly until day 90, indexed or not", async () => {
    const add = (name: string, published: number, inspected: number, verdict: string) => admin.query("INSERT INTO tracked_urls (client_id, url, source, first_seen_at, published_at, last_inspected_at, verdict, in_sitemap) VALUES ('alpha', $1, 'published', $2, $2, $3, $4, false)", [name, new Date(T0 - published * DAY), new Date(T0 - inspected * DAY), verdict]);
    for (const v of ["PASS", "NEUTRAL"]) { await add(`d29-1-${v}`, 29, 1, v); await add(`d29-0-${v}`, 29, 0.5, v); await add(`d31-1-${v}`, 31, 1, v); await add(`d31-7-${v}`, 31, 7, v); await add(`d89-6-${v}`, 89, 6, v); }
    const got = (await pickUrlsToInspect(scoped(appRaw, ["alpha"]), "alpha", 100, new Date(T0))).map((x) => x.url).sort();
    expect(got).toEqual(["d29-1-NEUTRAL", "d29-1-PASS", "d31-7-NEUTRAL", "d31-7-PASS"]);
  });
});

it("recordAuthorization refuses incomplete input", async () => {
  await expect(recordAuthorization(w.q, w.d.mk, { clientId: "alpha", publicationId: 1, assetId: "a", action: "publish", contentSha256: "x", renderedSha256: "y", targetUrl: "u", draftRef: "r", ownerId: "o", twofaAt: "t" }, new Date(T0))).rejects.toThrow();
});
