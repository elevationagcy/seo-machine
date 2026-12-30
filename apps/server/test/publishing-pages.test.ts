/**
 * Phase 4 part U: the Publishing page, the "Publish" panel in the Inbox, their actions and
 * `cli.js publish-check`, on real Postgres with the in-memory site of helpers/fake-connector.ts.
 */
import type pg from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { totpAt } from "../src/auth/totp.js";
import { createDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { publishCheck } from "../src/publish-check.js";
import { runDuePublishes, verifyDue } from "../src/publish/service.js";
import { startServices, TEST_APP_PASSWORD, type Services } from "./helpers/services.js";
import { as, makeUser, type TestUser } from "./helpers/auth.js";
import { makeWorld, readyAsset as put, type World } from "./helpers/fake-connector.js";

let svc: Services; let admin: pg.Pool; let appRaw: pg.Pool; let w: World; let app: FastifyInstance;
let owner: TestUser; let editor: TestUser; let viewer: TestUser; let editorB: TestUser;
const pages: string[] = []; // every page any test saw

beforeAll(async () => { svc = await startServices(); });
afterAll(async () => { await app?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {}); await svc?.stop(); });
beforeEach(async () => {
  await app?.close(); await admin?.end().catch(() => {}); await appRaw?.end().catch(() => {});
  await svc.resetDb(); await runMigrations(svc.databaseUrl, { appPassword: TEST_APP_PASSWORD });
  admin = createDb(svc.databaseUrl, 4).pool; appRaw = createDb(svc.appUrl, 8).pool;
  w = await makeWorld(admin, appRaw, { databaseUrl: svc.appUrl, redisUrl: svc.redisUrl }, { t: Date.now() });
  w.d.now = () => new Date(); // the sessions and the pages use the real clock
  ({ owner, editor } = w); viewer = await makeUser(appRaw, "viewer", { clients: ["alpha"] }); editorB = await makeUser(appRaw, "editor", { clients: ["beta"] });
  for (const c of ["alpha", "beta"]) await admin.query("INSERT INTO publish_settings (client_id, adapter, window_start_hour, window_end_hour) VALUES ($1, '{}', 0, 24)", [c]); // always open
  app = await buildApp({ cfg: w.cfg, pool: appRaw, redis: null, publish: w.d });
  pages.length = 0;
});
// Whatever happened: no token, no file contents and no bare code on any page or in any redirect.
afterEach(() => {
  for (const b of pages) {
    expect(b).not.toContain("ghp_secret"); expect(b).not.toContain("<nav>Menu</nav>"); expect(b).not.toContain("&lt;nav&gt;"); expect(b).not.toContain("seo-machine-asset"); expect(b).not.toContain("machine&quot;");
    const visible = b.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<[^>]*>/g, " ");
    expect(visible.match(/\b(preview_ready|rolled_back|outside_window|cap_day|cap_week|cap_too_high|fleet_cap|canary_pending|hash_changed|fact_check|not_on_list|mock_job|stale_2fa|not_[a-z]+|live_changed|draft_changed|undefined|NaN|\[object)\b/)?.[0]).toBeUndefined();
  }
});

/** As in real life: the text is in the Inbox before it is approved (an asset approved elsewhere never gets an item). */
const readyAsset = async (_w: World, a: pg.Pool, id: string, o: Parameters<typeof put>[3] = {}) => {
  if (!(await a.query("SELECT 1 FROM inbox_items WHERE ref_id = $1", [id])).rowCount) { await put(w, a, id, { ...o, approve: false }); await get(owner, "/inbox"); }
  return put(w, a, id, o);
};
const get = async (u: TestUser, url: string) => { const r = await as(app, u.token).inject({ url }); pages.push(r.body); return r; };
const post = async (u: TestUser, url: string, body: Record<string, string> = {}) => {
  const r = await as(app, u.token).inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(body).toString() });
  pages.push(r.body + decodeURIComponent(loc(r))); return r;
};
const loc = (r: any) => String(r.headers.location ?? "");
const words = (r: any) => new URL(loc(r), "http://x").searchParams.get("perr") ?? "";
const itemId = async (asset = "a1") => { await get(owner, "/inbox"); return (await admin.query("SELECT id FROM inbox_items WHERE ref_id = $1", [asset])).rows[0].id as string; };
const pubs = async () => (await admin.query("SELECT * FROM publications ORDER BY id")).rows;
const last = async () => (await pubs()).at(-1);
const refused = async () => (await admin.query("SELECT actor_id, client_id, target, reason, inputs FROM audit_log WHERE action = 'publish.refused' ORDER BY id")).rows;
const stale2fa = () => admin.query("UPDATE sessions SET twofa_at = now() - interval '13 hours'");
const P = (id: number | string, what = "", client = "alpha") => `/publishing/${client}/p/${id}${what && "/" + what}`;
/** The fields of the form that posts to `action`, as the browser would send them. */
function form(html: string, action: string): Record<string, string> {
  const f = html.split("<form").find((x) => x.includes(`action="${action}"`)); if (!f) throw new Error("no form for " + action);
  return Object.fromEntries([...f.split("</form>")[0].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}
const preview = async (u: TestUser = owner, asset = "a1") => {
  const url = `/inbox/${await itemId(asset)}`; const r = await post(u, "/publishing/alpha/preview", form((await get(u, url)).body, "/publishing/alpha/preview"));
  return { url, r, p: await last() };
};
const publish = async (p: any, url = P(p.id)) => post(owner, P(p.id, "authorize"), { ...form((await get(owner, url)).body, P(p.id, "authorize")), looked: "yes" });

describe("the whole way through the pages", () => {
  it("preview, Publish, live and verified, roll back", async () => {
    await readyAsset(w, admin, "a1"); const id = await itemId(); const url = `/inbox/${id}`;
    let b = (await get(owner, url)).body;
    expect(b).toContain("Step 1: make a preview"); expect(b).toContain('href="/publishing"');
    w.connector.autoPreview = false;
    let r = await post(editor, "/publishing/alpha/preview", form((await get(editor, url)).body, "/publishing/alpha/preview"));
    expect(loc(r)).toBe(`${url}?pdone=preview#publish`); let p = await last(); expect(p).toMatchObject({ status: "preparing", created_by: editor.id });
    b = (await get(owner, loc(r))).body; expect(b).toContain("The live website doesn"); expect(b).toContain("Preview is being built"); expect(b).not.toContain('name="looked"');
    w.site.previewReady(); r = await post(editor, P(p.id, "refresh"), { back: url }); expect(loc(r)).toBe(`${url}?pdone=refreshed#publish`); w.connector.autoPreview = true;

    b = (await get(owner, url)).body;
    expect(b).toContain('href="https://deploy-preview-1--alpha.netlify.app" target="_blank" rel="noopener noreferrer"'); expect(b).toContain("New file: <span class=\"mono small\">a1.html</span>");
    expect(b).toContain("No page at /no-such-page: shown as plain text."); expect(b).toContain("the proposed change on GitHub"); expect(b).toContain("Pressing Publish makes this page public"); expect(b).toContain("Nothing is public before that");
    expect(b).toMatch(/<input type="checkbox" name="looked" value="yes" required> I looked at the preview/);
    r = await publish(p, url); expect(loc(r)).toBe(`${url}?pdone=authorized#publish`); expect((await last()).status).toBe("authorized");
    const auth = (await admin.query("SELECT owner_id, action FROM publish_authorizations")).rows; expect(auth).toEqual([{ owner_id: owner.id, action: "publish" }]);
    b = (await get(owner, loc(r))).body; expect(b).toContain("is approved and waiting"); expect(b).toContain("next in line"); expect(w.site.html("a1.html")).toBeUndefined();

    expect((await runDuePublishes(w.d)).published).toEqual([Number(p.id)]);
    b = (await get(owner, url)).body; expect(b).toContain("Live, being checked"); expect(b).not.toContain("Make a new preview");
    expect((await verifyDue(w.d)).verified).toEqual([Number(p.id)]);
    b = (await get(owner, url)).body; expect(b).toContain("Live and checked"); expect(b).toContain('href="https://www.alpha.example/a1"'); expect(b).not.toContain("Make a new preview");
    b = (await get(viewer, "/publishing?client=alpha")).body; expect(b).toContain("Live and checked"); expect(b).toContain("Today: 1 of 2"); expect(b).toContain(`href="/inbox/${id}#publish"`); expect(b).not.toContain("<form method=\"post\" action=\"/publishing");

    r = await post(owner, P(p.id, "rollback"), form((await get(owner, url)).body, P(p.id, "rollback"))); expect(loc(r)).toBe(`${url}?pdone=rollback#publish`);
    const back = await last(); expect(back).toMatchObject({ kind: "rollback", status: "preview_ready" }); expect(w.site.html("a1.html")).toBeDefined();
    b = (await get(owner, url)).body; expect(b).toContain("Publish the rollback"); expect(b).toContain("Removed: "); expect(b).toContain("A rollback of this page was started");
    await publish(back, url); await runDuePublishes(w.d); expect(w.site.html("a1.html")).toBeUndefined(); await verifyDue(w.d);
    expect((await pubs()).map((x) => x.status)).toEqual(["rolled_back", "verified"]);
    b = (await get(owner, url)).body; expect(b).toContain("Rolled back and checked"); expect(b).toContain("Make a new preview");
    b = (await get(owner, P(p.id))).body; expect(b).toContain("This version was taken off the site again");
  });

  it("the panel appears only once the text is approved; a new text needs a new preview", async () => {
    await readyAsset(w, admin, "a1", { approve: false }); const url = `/inbox/${await itemId()}`;
    expect((await get(owner, url)).body).not.toContain('id="publish"');
    await readyAsset(w, admin, "a1"); expect((await get(viewer, url)).body).toContain('id="publish"'); expect((await get(viewer, url)).body).not.toContain('action="/publishing/alpha/preview"');
    const { p } = await preview(); const old = form((await get(owner, url)).body, P(p.id, "authorize"));
    await readyAsset(w, admin, "a1", { final: { h1: "Better" }, approve: false });
    let b = (await get(owner, url)).body; expect(b).toContain("The text changed after this preview was made"); expect(b).not.toContain(`action="${P(p.id, "authorize")}"`); expect(b).toContain("Approve the text in the Inbox");
    expect(words(await post(owner, P(p.id, "authorize"), { ...old, looked: "yes" }))).toContain("edited after this preview was made");
    // a preview form from before the change does nothing
    expect(words(await post(owner, "/publishing/alpha/preview", { assetId: "a1", sha: old.sha, back: url }))).toContain("changed since you opened this page");
    await readyAsset(w, admin, "a1", { final: { h1: "Better" } }); const again = await preview(); expect(again.p.id).not.toBe(p.id);
    expect((await pubs()).map((x) => x.status)).toEqual(["cancelled", "preview_ready"]);
  });
});

describe("who may do what", () => {
  it("editors and viewers can't publish, cancel, roll back, change limits or resume; each try is in the audit log", async () => {
    await readyAsset(w, admin, "a1"); const { p, url } = await preview(editor);
    const b = (await get(editor, url)).body; for (const x of ["authorize", "cancel", "rollback"]) expect(b).not.toContain(P(p.id, x)); expect(b).toContain("Only the owner can publish");
    const owners = [P(p.id, "authorize"), P(p.id, "cancel"), P(p.id, "rollback"), "/publishing/alpha/caps", "/publishing/alpha/resume", "/publishing/fleet-cap"];
    for (const u of [editor, viewer]) for (const x of owners) { const r = await post(u, x, { sha: p.content_sha256, looked: "yes", maxPerDay: "1", maxPerWeek: "1", windowStartHour: "1", windowEndHour: "2", max: "1" }); expect([x, r.statusCode]).toEqual([x, 403]); }
    for (const x of [P(p.id, "refresh"), "/publishing/alpha/preview"]) expect((await post(viewer, x)).statusCode).toBe(403);
    const log = await refused(); expect(log.length).toBe(14); expect(log[0]).toMatchObject({ actor_id: editor.id, client_id: "alpha", target: `publications/${p.id}`, inputs: { what: "authorize", role: "editor" } });
    expect((await last()).status).toBe("preview_ready"); expect((await admin.query("SELECT 1 FROM publish_authorizations")).rowCount).toBe(0);
    expect((await admin.query("SELECT max_per_day FROM publish_settings WHERE client_id = 'alpha'")).rows[0].max_per_day).toBe(2);
    expect((await as(app, null).inject({ url: "/publishing" })).statusCode).toBe(302);
    expect((await as(app, owner.token).inject({ method: "POST", url: P(p.id, "authorize"), headers: { origin: "https://evil.example" } })).statusCode).toBe(403);
  });

  it("Publish needs the tick box, a fresh code, and nothing about the session in the form", async () => {
    await readyAsset(w, admin, "a1"); const { p, url } = await preview(); const f = form((await get(owner, url)).body, P(p.id, "authorize"));
    expect(f).toEqual({ back: url, sha: p.content_sha256 });
    let r = await post(owner, P(p.id, "authorize"), f); expect(words(r)).toContain("tick \"I looked at the preview\""); expect((await get(owner, loc(r))).body).toContain("I looked at the preview&quot;");
    for (const x of [{ via: "web" }, { twofaAt: new Date().toISOString() }, { userId: owner.id }] as Array<Record<string, string>>) expect((await post(owner, P(p.id, "authorize"), { ...f, looked: "yes", ...x })).statusCode).toBe(400);
    await stale2fa();
    expect((await post(owner, P(p.id, "authorize"), { ...f, looked: "yes", twofaAt: new Date().toISOString() })).statusCode).toBe(400);
    expect((await get(owner, url)).body).toContain("asked for a code from your authenticator app");
    r = await post(owner, P(p.id, "authorize"), { ...f, looked: "yes" }); expect(loc(r)).toBe("/account/verify?next=" + encodeURIComponent(url));
    expect((await last()).status).toBe("preview_ready"); expect((await refused()).map((x) => x.reason.split(":")[0])).toEqual(["not_looked", "bad_input", "bad_input", "bad_input", "bad_input", "stale_2fa"]);
    // the same from the publish's own page and from the client's page: the code page comes back to where it was asked
    const verify = async (to: string) => { await admin.query("UPDATE users SET totp_last_counter = 0"); const x = await post(owner, "/account/verify", { next: new URL(to, "http://x").searchParams.get("next")!, code: totpAt(owner.totpSecret, Date.now() / 1000) }); return loc(loc(x).startsWith("/account/") ? await get(owner, loc(x)) : x); };
    expect(await verify(loc(await post(owner, P(p.id, "authorize"), { sha: f.sha, looked: "yes" })))).toBe(`${P(p.id)}?done=verified`);
    await stale2fa(); expect(await verify(loc(await post(owner, "/publishing/alpha/resume")))).toBe("/publishing?client=alpha&done=verified");
    expect((await get(owner, "/publishing?client=alpha&done=verified")).body).toContain("Now press the button again");
    expect(loc(await publish(p))).toBe(`${P(p.id)}?pdone=authorized#publish`); expect((await last()).status).toBe("authorized");
    expect(loc(await as(app, owner.token).inject({ url: "/account/publishing?client=//evil.example&p=1" }))).toBe("/publishing");
    expect(loc(await post(owner, P(p.id, "cancel"), { back: "//evil.example" }))).toBe(`${P(p.id)}?pdone=cancelled#publish`); expect((await last()).status).toBe("cancelled");
    expect((await get(owner, P(p.id))).body).toContain("Cancelled by the owner.");
  });

  it("another client's publication doesn't exist: 404 for the page and every action", async () => {
    await readyAsset(w, admin, "a1"); const { p } = await preview();
    expect((await get(editorB, "/publishing?client=alpha")).statusCode).toBe(404); const mine = (await get(editorB, "/publishing")).body; expect(mine).toContain("beta"); expect(mine).not.toContain("alpha");
    for (const [u, client] of [[editorB, "alpha"], [editorB, "beta"], [owner, "beta"]] as const) {
      expect((await get(u, P(p.id, "", client))).statusCode).toBe(404);
      for (const x of ["refresh", "authorize", "cancel", "rollback"]) expect([client, x, (await post(u, P(p.id, x, client), { sha: p.content_sha256, looked: "yes" })).statusCode]).toEqual([client, x, 404]);
    }
    for (const x of ["preview", "caps", "resume"]) expect((await post(editorB, `/publishing/alpha/${x}`, { assetId: "a1", sha: p.content_sha256 })).statusCode).toBe(404);
    expect(words(await post(editorB, "/publishing/beta/preview", { assetId: "a1", sha: p.content_sha256 }))).toContain("isn't in the machine any more");
    for (const x of ["0", "abc", "999", "99999999999999999999"]) expect((await get(owner, P(x))).statusCode).toBe(404);
    expect((await last()).status).toBe("preview_ready"); expect(w.site.merges).toBe(0);
  });
});

describe("said in words", () => {
  it("what stops a preview: blockers, a missing token, a failing platform", async () => {
    await readyAsset(w, admin, "a1", { slug: "contact" }); let { r, url } = await preview();
    expect(words(r)).toBe("this address is already used by a page on the site\nFix this in the text, check and approve it again, then make a preview."); expect((await get(owner, loc(r))).body).toContain("<li>this address is already used by a page on the site</li>"); expect(await pubs()).toEqual([]);
    await readyAsset(w, admin, "a1"); w.connector.down = "HTTP 503 for ghp_secret_alpha"; ({ r } = await preview());
    expect(words(r)).toContain("HTTP 503 for [redacted]"); expect(words(r)).toContain("Nothing on the live site changed"); w.connector.down = null;
    await admin.query("DELETE FROM client_credentials"); expect(words((await preview()).r)).toContain("access token for this site isn't stored yet");
    expect((await get(owner, "/publishing?client=alpha")).body).toContain("GitHub access token for this site isn&#39;t stored");
    await admin.query("UPDATE target_lists SET status = 'draft'"); const b = (await get(owner, url)).body; expect(b).toContain("isn&#39;t on the approved keyword list"); expect(b).toMatch(/<button disabled>Make a( new)? preview<\/button>/);
  });

  it("what an approved publish waits for: the window, a limit, the baseline, a failing platform", async () => {
    await readyAsset(w, admin, "a1"); const { p, url } = await preview(); await publish(p);
    const both = async () => [(await get(owner, url)).body, (await get(owner, "/publishing?client=alpha")).body];
    const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: w.cfg.timezone, hour: "2-digit", hourCycle: "h23" }).format(new Date())); const [s, e] = h < 12 ? [20, 22] : [2, 4];
    await admin.query("UPDATE publish_settings SET window_start_hour = $1, window_end_hour = $2", [s, e]);
    for (let i = 0; i < 2; i++) { // before and after the task has looked
      for (const b of await both()) { expect(b).toContain(h < 12 ? "between 8 PM and 10 PM" : "between 2 AM and 4 AM"); expect(b).toContain("The window opens"); }
      expect((await runDuePublishes(w.d)).waiting).toEqual([{ id: Number(p.id), codes: ["outside_window"] }]);
    }
    await admin.query("UPDATE publish_settings SET window_start_hour = 0, window_end_hour = 24, max_per_day = 0"); await runDuePublishes(w.d); for (const b of await both()) expect(b).toContain("limit of 0 a day is reached");
    await admin.query("UPDATE publish_settings SET max_per_day = 2"); await admin.query("DELETE FROM baselines"); await runDuePublishes(w.d); for (const b of await both()) expect(b).toContain("records where the site stands now");
    await admin.query("INSERT INTO baselines (client_id, kind, status, completed_at) VALUES ('alpha', 'final', 'complete', now())");
    w.connector.down = "HTTP 500 ghp_secret_alpha"; await runDuePublishes(w.d); expect((await both())[0]).toContain("It is tried again every 5 minutes"); w.connector.down = null;
    // a second page while the first of this site isn't checked yet
    await readyAsset(w, admin, "a2", { keyword: "adu cost" }); const two = await preview(owner, "a2");
    const b = (await get(owner, two.url)).body; expect(b).toContain("first publish has to be live and checked"); expect(b).toContain("<button disabled>Publish</button>");
    expect(words(await post(owner, P(two.p.id, "authorize"), { sha: two.p.content_sha256, looked: "yes" }))).toContain("has to be live and checked");
  });

  it("a refused publish, a difference on the live page, and a platform that is down while a page is open", async () => {
    await readyAsset(w, admin, "a1"); let { p, url } = await preview(); await publish(p); w.site.changeDraft(1); await runDuePublishes(w.d);
    let b = (await get(owner, url)).body; expect(b).toContain("Not published"); expect(b).toContain("preview was changed after the owner looked at it"); expect(b).toContain("Make a new preview and look at it again");
    ({ p } = await preview()); w.connector.down = "timeout"; b = (await get(owner, url)).body; expect(b).toContain("may be a few minutes old"); expect(b).toContain("Open the preview");
    const r = await post(owner, P(p.id, "authorize"), { sha: p.content_sha256, looked: "yes" }); expect(words(r)).toContain("didn't answer as expected: timeout"); w.connector.down = null;
    await publish(p); await runDuePublishes(w.d); w.edge.html = w.site.html("a1.html")!.replace("<title>Title a1", "<title>Other <b>x</b>"); w.edge.xRobotsTag = "noindex"; await verifyDue(w.d);
    b = (await get(owner, url)).body; expect(b).toContain("differs from what you approved"); expect(b).toContain("<strong>Page title</strong>"); expect(b).toContain("On the site: Other &lt;b&gt;x"); expect(b).toContain("Whether Google may list it"); expect(b).toContain(P(p.id, "rollback"));
    expect((await get(owner, "/publishing?client=alpha")).body).toContain("Needs the owner");
  });

  it("the publishing page works without the connector and lists what is missing in the setup", async () => {
    await readyAsset(w, admin, "a1"); const off = "The part that talks to GitHub isn't there."; await app.close();
    w.cfg.owner.clients[0].publishing.netlify_site_name = "TODO(owner)";
    app = await buildApp({ cfg: w.cfg, pool: appRaw, redis: null, publish: { ...w.d, connectorFor: () => { throw new Error(off); } } });
    const b = (await get(owner, "/publishing?client=alpha")).body; expect(b).toContain("Netlify project name is missing"); expect(b).toContain("Nothing yet.");
    expect(words((await preview()).r)).toContain("Netlify project name is missing");
  });
});

describe("limits and the safety stop", () => {
  const caps = { maxPerDay: "2", maxPerWeek: "8", windowStartHour: "9", windowEndHour: "17" };
  it("the owner changes limits, with an override for more, and the limit across sites", async () => {
    expect(loc(await post(owner, "/publishing/alpha/caps", caps))).toBe("/publishing?client=alpha&pdone=caps");
    let b = (await get(owner, "/publishing?client=alpha&pdone=caps")).body; expect(b).toContain("Limits saved."); expect(b).toContain("Publish window: 9 AM to 5 PM");
    expect(words(await post(owner, "/publishing/alpha/caps", { ...caps, maxPerDay: "3" }))).toContain("Without an override the limits are 2 a day");
    expect(loc(await post(owner, "/publishing/alpha/caps", { ...caps, maxPerDay: "3", override: "yes" }))).toContain("pdone=caps");
    for (const bad of [{ maxPerDay: "two" }, { maxPerWeek: "" }, { windowEndHour: "8" }, { maxPerDay: "-1" }] as Array<Record<string, string>>) expect(words(await post(owner, "/publishing/alpha/caps", { ...caps, ...bad }))).toContain("Nothing was changed.");
    expect((await admin.query("SELECT max_per_day, max_per_week, window_start_hour, window_end_hour FROM publish_settings WHERE client_id = 'alpha'")).rows[0]).toEqual({ max_per_day: 3, max_per_week: 8, window_start_hour: 9, window_end_hour: 17 });
    expect(words(await post(owner, "/publishing/fleet-cap", { client: "alpha", max: "12" }))).toContain("until 6 sites have a page");
    expect(loc(await post(owner, "/publishing/fleet-cap", { client: "alpha", max: "5" }))).toBe("/publishing?client=alpha&pdone=fleet"); expect((await get(editor, "/publishing")).body).toContain("at most 5");
    await stale2fa(); for (const x of ["/publishing/alpha/caps", "/publishing/alpha/resume", "/publishing/fleet-cap"]) expect(loc(await post(owner, x, { ...caps, client: "alpha", max: "1" }))).toBe("/account/verify?next=" + encodeURIComponent("/account/publishing?client=alpha"));
  });

  it("a triggered stop lists its pages and only the owner can resume", async () => {
    expect(words(await post(owner, "/publishing/alpha/resume"))).toContain("isn't paused");
    await admin.query("UPDATE publish_settings SET breaker = 'tripped', breaker_at = now(), breaker_detail = $1 WHERE client_id = 'alpha'", [{ checked: 3, notIndexed: 2, urls: ["https://www.alpha.example/x", "javascript:alert(1)"] }]);
    await readyAsset(w, admin, "a1"); const { p, url } = await preview(); expect((await get(owner, url)).body).toContain("paused on this site by the safety stop");
    expect(words(await post(owner, P(p.id, "authorize"), { sha: p.content_sha256, looked: "yes" }))).toContain("press Resume there");
    const seen = (await get(editor, "/publishing?client=alpha")).body; expect(seen).toContain("2 of the last 3 pages checked aren&#39;t in Google"); expect(seen).toContain('href="https://www.alpha.example/x"'); expect(seen).not.toContain('href="javascript'); expect(seen).toContain("Only the owner can resume");
    expect((await get(owner, "/publishing?client=alpha")).body).toContain("Resume publishing</button>");
    expect(loc(await post(owner, "/publishing/alpha/resume"))).toContain("pdone=resumed"); expect((await get(owner, "/publishing?client=alpha")).body).toContain("Not triggered");
  });
});

describe("cli.js publish-check", () => {
  const run = async (deps = async () => w.d, client = "alpha") => { const l: string[] = []; const ok = await publishCheck(w.cfg, w.q, client, deps, (x) => l.push(x)); const text = l.join("\n"); expect(text).not.toContain("ghp_secret"); return { ok, text }; };
  it("says what to fix, never the token, and changes nothing on the site", async () => {
    expect(await run()).toMatchObject({ ok: true, text: expect.stringContaining("All good") });
    w.connector.check = async (ctx) => { throw new Error(`HTTP 401 for ${ctx.credential}`); }; let r = await run(); expect(r.ok).toBe(false); expect(r.text).toContain("HTTP 401 for [redacted]");
    w.connector.check = async () => ["The token can't write to the repository."]; expect((await run()).text).toContain("- The token can't write to the repository.");
    r = await run(async () => { throw Object.assign(new Error("Cannot find module"), { code: "ERR_MODULE_NOT_FOUND" }); }); expect(r.ok).toBe(false); expect(r.text).toContain("isn't installed on this server yet");
    await admin.query("DELETE FROM client_credentials"); expect((await run()).text).toContain("cli.js credential-set alpha github");
    expect(await run(undefined, "nobody")).toMatchObject({ ok: false, text: 'There is no client "nobody".' }); expect(w.site.drafts).toEqual([]);
  });

  it("the owner enters the Netlify project name; nobody else can, and it never changes where pages are published", async () => {
    await get(owner, "/publishing?client=alpha"); // fills the row from the settings file
    await admin.query("UPDATE publish_settings SET adapter = adapter - 'netlifySiteName' WHERE client_id = 'alpha'");
    w.cfg.owner.clients[0].publishing.netlify_site_name = "TODO(owner)";
    let b = (await get(owner, "/publishing?client=alpha")).body; expect(b).toContain("The Netlify project name is missing"); expect(b).toContain("Enter the Netlify project name");
    expect((await get(editor, "/publishing?client=alpha")).body).not.toContain('action="/publishing/alpha/netlify-name"');
    expect((await post(editor, "/publishing/alpha/netlify-name", { name: "x" })).statusCode).toBe(403);
    expect((await post(editorB, "/publishing/alpha/netlify-name", { name: "x" })).statusCode).toBe(404);
    for (const bad of ["", "My Site", "a--b", "-a", "evil.example/x", "a".repeat(64)]) { const r = await post(owner, "/publishing/alpha/netlify-name", { name: bad }); expect(words(r)).toContain("doesn't look like a Netlify project name"); }
    const before = (await admin.query("SELECT adapter FROM publish_settings WHERE client_id = 'alpha'")).rows[0].adapter;
    const r = await post(owner, "/publishing/alpha/netlify-name", { name: " https://Monetize-Brands.netlify.app/ " }); expect(loc(r)).toContain("pdone=netlifyname");
    const after = (await admin.query("SELECT adapter FROM publish_settings WHERE client_id = 'alpha'")).rows[0].adapter;
    expect(after).toEqual({ ...before, netlifySiteName: "monetize-brands" }); // repository, branch and site address untouched
    expect((await admin.query("SELECT inputs, actor_id FROM audit_log WHERE action = 'publish.netlify_site_name'")).rows).toEqual([{ inputs: { name: "monetize-brands" }, actor_id: owner.id }]);
    b = (await get(owner, "/publishing?client=alpha")).body; expect(b).not.toContain("The Netlify project name is missing"); expect(b).toContain("Change the Netlify project name");
    await stale2fa(); expect(loc(await post(owner, "/publishing/alpha/netlify-name", { name: "other" }))).toContain("/account/verify");
    expect((await admin.query("SELECT adapter->>'netlifySiteName' AS n FROM publish_settings WHERE client_id = 'alpha'")).rows[0].n).toBe("monetize-brands");
  });
});
