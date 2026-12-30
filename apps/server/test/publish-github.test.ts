/** Part G: the GitHub and Netlify connector against a local stand-in. No request leaves this machine. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertSafePath, GitHubRepo } from "../src/publish/github.js";
import * as mod from "../src/publish/netlify-git.js";
import { assertPreviewUrl, createNetlifyGitConnector, netlifyGitConnector } from "../src/publish/netlify-git.js";
import { defaultPublishDeps } from "../src/publish/service.js";
import type { Connector, ConnectorContext, FileChange } from "../src/publish/types.js";
import { sha256 } from "../src/repo/audit.js";
import { startGitHubFake, type FakeRepo, type GitHubFake } from "./helpers/github-fake.js";

const TOKEN = "github_pat_SECRET+value/123"; const REPO = "agency/site"; const ID = "asset_1";
const page = (text: string, id: string | null = ID) => `<html><head><title>T</title>${id ? `<meta name="seo-machine-asset" content="${id}">` : ""}</head><body><main><h1>${text}</h1></main></body></html>`;
const NEW: FileChange = { path: "guides/adu-cost.html", content: page("ADU cost") };
const START = { "index.html": page("Home", null), "template.html": page("Template", null), "old.html": page("Old", null), "_redirects": "/a /b 301\n", "assets/css/main.css": "main{}", "netlify.toml": "[build]" };

let gh: GitHubFake; let repo: FakeRepo; let c: Connector; let ctx: ConnectorContext; let waits: number[]; let logs: string[]; let errors: Error[];
const T0 = 1_800_000_000_000;

beforeEach(async () => {
  gh = await startGitHubFake({ [REPO]: { files: START, siteName: "my-site" }, "other/site": { files: START } });
  gh.token(TOKEN, { repos: [REPO] }); repo = gh.repo(REPO); waits = []; logs = []; errors = [];
  c = createNetlifyGitConnector({ sleep: async (ms) => { waits.push(ms); }, now: () => T0, timeoutMs: 1000 });
  ctx = { clientId: "alpha", credential: TOKEN, fetchImpl: gh.fetch, log: (m) => logs.push(m), adapter: { platform: "netlify_git", siteOrigin: "https://www.example.com", repo: REPO, productionBranch: "main", netlifySiteName: "my-site", templatePage: "template.html", redirectsFile: "_redirects" } };
});
/** Every error and log line of every test is searched for the token, and the live branch may only ever move by a merge. */
afterEach(async () => {
  for (const s of [...logs, ...errors.flatMap((e) => [e.message, String(e.stack), JSON.stringify(e), String((e as any).cause ?? "")])]) expect(s).not.toMatch(/SECRET|U0VDUkVU/);
  for (const r of gh.writes()) { expect(r.path).not.toMatch(/refs\/heads\/main$/i); expect(JSON.stringify(r.body ?? "")).not.toContain("refs/heads/main"); expect(r.path).not.toMatch(/\/contents\//); }
  for (const r of gh.requests) if (r.host !== "api.github.com") expect(r.authorization).toBeUndefined();
  await gh.close();
});

const fails = async (p: Promise<unknown>): Promise<any> => { const e = await p.then(() => { throw new Error("it should have failed"); }, (x) => x); if (e.message === "it should have failed") throw e; errors.push(e); return e; };
const draft = (files: FileChange[] = [NEW], o: { path?: string; ctx?: ConnectorContext } = {}) => c.createDraft(o.ctx ?? ctx, { title: "Add page: ADU cost", body: "About it", branchHint: "guides/ADU cost", files, previewCheck: { path: o.path ?? files[0].path, marker: ID } });
const undo = (files: FileChange[], path = files[0].path) => c.rollback(ctx, { title: "Roll back", body: "", branchHint: "rollback-1", files, previewCheck: { path, marker: ID } });
const PREVIEW = "https://deploy-preview-1--my-site.netlify.app";

describe("the exported connector", () => {
  it("is found by the service the way the server looks for it", async () => {
    const d = await defaultPublishDeps({ cfg: {} as any, sys: {} as any, mk: {} as any, alerter: null as any });
    expect(d.connectorFor("netlify_git")).toBe(netlifyGitConnector);
    expect(Object.values(mod).filter((x: any) => typeof x === "object" && x?.platform).length).toBe(1);
  });
  it("talks to api.github.com with the documented headers", async () => {
    const seen: any[] = [];
    await fails(netlifyGitConnector.getLive({ ...ctx, fetchImpl: (async (u: any, i: any) => { seen.push([String(u), i]); throw new Error("stop"); }) as any }, "index.html"));
    expect(seen[0][0]).toBe(`https://api.github.com/repos/${REPO}/git/ref/heads/main`);
    expect(seen[0][1].headers).toMatchObject({ accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${TOKEN}` });
    expect(seen[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

describe("check", () => {
  it("finds nothing to fix, and leaves no branch, commit or pull request behind", async () => {
    const before = [new Map(repo.refs), repo.commits.size];
    expect(await c.check(ctx)).toEqual([]);
    expect([new Map(repo.refs), repo.commits.size]).toEqual(before); expect(repo.pulls).toEqual([]);
    expect(gh.writes().map((r) => r.path)).toEqual([`/repos/${REPO}/git/blobs`]);
  });
  it("says what is wrong with the token", async () => {
    expect((await c.check({ ...ctx, credential: "wrong" }))[0]).toMatch(/doesn't accept the token/);
    expect((await c.check({ ...ctx, credential: gh.token("t1", { repos: [] }) }))[0]).toMatch(/can't see agency\/site/);
    expect(await c.check({ ...ctx, credential: gh.token("t2", { contents: "read" }) })).toEqual([expect.stringMatching(/may not make a branch.*Contents: Read and write/)]);
    expect(await c.check({ ...ctx, credential: gh.token("t3", { statuses: "none" }) })).toEqual([expect.stringMatching(/Commit statuses: Read-only/)]);
  });
  it("says what is wrong with the settings", async () => {
    const with_ = (a: object) => c.check({ ...ctx, adapter: { ...ctx.adapter, ...a } });
    expect(await with_({ productionBranch: "live" })).toEqual([expect.stringMatching(/no branch "live"/)]);
    expect(await with_({ templatePage: "nope.html", redirectsFile: "nope" })).toEqual([expect.stringMatching(/template page "nope.html"/), expect.stringMatching(/redirects file "nope"/)]);
    expect(await with_({ netlifySiteName: "evil.com/x" })).toEqual([expect.stringMatching(/Netlify project name/)]);
    expect(await with_({ repo: "not a repo" })).toEqual([expect.stringMatching(/owner\/name/)]);
  });
  it("refuses a repository that GitHub knows under another name, and doesn't follow a move", async () => {
    gh.fail({ path: /\/repos\/agency\/site$/, status: 200, body: { full_name: "agency/renamed" } });
    expect(await c.check(ctx)).toEqual([expect.stringMatching(/"agency\/renamed"/)]);
    gh.fail({ path: /\/repos\/agency\/site$/, status: 301, headers: { location: "https://api.github.com/repositories/1" }, body: { message: "Moved Permanently" } });
    expect(await c.check(ctx)).toEqual([expect.stringMatching(/renamed or moved/)]);
  });
});

describe("reading the site", () => {
  it("gives content, its hash and GitHub's blob ID, and says plainly when a file isn't there", async () => {
    repo.push("main", [{ path: "umlaut.html", content: "Grüße, 日本 \u{1F600}\n" }]);
    const s = await c.readSite(ctx, ["umlaut.html", "missing.html", "assets", "index.html", "index.html"]);
    expect(s["umlaut.html"]).toEqual({ exists: true, content: "Grüße, 日本 \u{1F600}\n", sha256: sha256("Grüße, 日本 \u{1F600}\n"), platformRef: repo.tree(repo.refs.get("main")!)["umlaut.html"].sha });
    const gone = { exists: false, content: null, sha256: null, platformRef: null };
    expect(s["missing.html"]).toEqual(gone); expect(s["assets"]).toEqual(gone); // a folder isn't a file
    expect(await c.getLive(ctx, "nope.html")).toEqual(gone); expect((await c.getLive(ctx, "index.html")).content).toBe(START["index.html"]);
  });
  it("never takes an incomplete list for a missing file, and doesn't alter files that aren't text", async () => {
    gh.fail({ path: /\/git\/trees\//, status: 200, body: { truncated: true, tree: [] } });
    expect((await fails(c.getLive(ctx, "index.html"))).message).toMatch(/complete list/);
    repo.push("main", [{ path: "latin.html", content: Buffer.from([0x3c, 0xe9, 0x3e]) }]);
    expect((await fails(c.getLive(ctx, "latin.html"))).message).toMatch(/UTF-8/);
  });
  it("fails when the live branch isn't there", async () => {
    expect(await fails(c.readSite({ ...ctx, adapter: { ...ctx.adapter, productionBranch: "gone" } }, ["index.html"]))).toMatchObject({ status: 404 });
  });
});

describe("drafts", () => {
  it("puts all changes in one commit on a new branch and opens a pull request into the live branch", async () => {
    const main = repo.refs.get("main")!;
    const d = await draft([NEW, { path: "old.html", content: null }, { path: "_redirects", content: "/a /b 301\n/old /guides/adu-cost 301\n" }]);
    expect(d.previewUrl).toBeNull();
    expect(d.state).toMatchObject({ repo: REPO, prNumber: 1, prUrl: `https://github.com/${REPO}/pull/1`, baseSha: main, headSha: d.ref, merged: false });
    expect(d.state.branch).toMatch(/^seo\/guides-adu-cost-[0-9a-f]{8}$/);
    expect(repo.commits.get(d.ref)!.parents).toEqual([main]); expect(repo.refs.get("main")).toBe(main);
    expect(repo.pulls[0]).toMatchObject({ base: "main", head: d.state.branch, title: "Add page: ADU cost", body: "About it", state: "open" });
    const f = repo.files(String(d.state.branch)); expect(f["old.html"]).toBeUndefined(); expect(f[NEW.path]).toBe(NEW.content); expect(f["assets/css/main.css"]).toBe("main{}");
    const now = await c.getDraft(ctx, d.state);
    expect(now).toMatchObject({ open: true, ref: d.ref, previewUrl: null }); expect(now.changedPaths).toEqual(["_redirects", "guides/adu-cost.html", "old.html"]);
  });
  it("lists both paths of a page that moved without changing", async () => {
    const d = await undo([{ path: "new.html", content: START["old.html"] }, { path: "old.html", content: null }]);
    expect((await c.getDraft(ctx, d.state)).changedPaths).toEqual(["new.html", "old.html"]);
  });
  it("shows what somebody else pushed to it", async () => {
    const d = await draft(); repo.build(); const sha = repo.push(String(d.state.branch), [{ path: "netlify.toml", content: "[evil]" }]);
    expect(await c.getDraft(ctx, d.state)).toMatchObject({ ref: sha, open: true, previewUrl: null, changedPaths: ["guides/adu-cost.html", "netlify.toml"] });
  });
  it("updateDraft adds one commit that replaces the draft's content", async () => {
    const d = await draft([NEW, { path: "_redirects", content: "changed" }]);
    const u = await c.updateDraft(ctx, d.state, { files: [{ path: NEW.path, content: page("Second") }] });
    expect(repo.commits.get(u.ref)!.parents).toEqual([d.ref]); expect(u.state).toMatchObject({ headSha: u.ref, prNumber: 1 });
    expect(await c.getDraft(ctx, u.state)).toMatchObject({ ref: u.ref, changedPaths: [NEW.path] });
  });
  it("updateDraft doesn't build on somebody else's commit or a closed pull request", async () => {
    const d = await draft(); repo.push(String(d.state.branch), [{ path: "x.html", content: "x" }]);
    expect(await fails(c.updateDraft(ctx, d.state, { files: [NEW] }))).toMatchObject({ status: 409 });
    const e = await draft(); repo.pulls[1].state = "closed";
    expect(await fails(c.updateDraft(ctx, e.state, { files: [NEW] }))).toMatchObject({ status: 409 });
  });
  it("discardDraft closes the pull request and deletes the branch, and can be repeated", async () => {
    const d = await draft(); await c.discardDraft(ctx, d.state); await c.discardDraft(ctx, d.state);
    expect(repo.pulls[0]).toMatchObject({ state: "closed", merged: false }); expect([...repo.refs.keys()]).toEqual(["main"]);
    const s = await c.getDraft(ctx, d.state); expect(s.open).toBe(false); expect(s.state.merged).toBe(false);
  });
  it("leaves no branch behind when the pull request can't be opened", async () => {
    gh.fail({ method: "POST", path: /\/pulls$/, status: 422, body: { message: "Validation Failed" } });
    expect(await fails(draft())).toMatchObject({ status: 422, message: expect.stringContaining("Validation Failed") });
    gh.fail({ method: "POST", path: /\/git\/refs$/, after: true }); // made, but the answer was lost
    expect(await fails(draft())).toMatchObject({ status: 0 });
    expect([...repo.refs.keys()]).toEqual(["main"]);
  });
  it("refuses changes that make no sense, before writing anything", async () => {
    expect((await fails(undo([{ path: "nope.html", content: null }]))).message).toMatch(/isn't on the site any more/);
    expect((await fails(draft([], { path: "x.html" }))).message).toMatch(/no files/);
    expect((await fails(draft([NEW, NEW]))).message).toMatch(/twice/);
    expect((await fails(draft([{ path: "x.html", content: page("x", null) }]))).message).toMatch(/marker/);
    expect(gh.writes()).toEqual([]);
    expect((await fails(undo([{ path: "old.html", content: START["old.html"] }]))).message).toMatch(/already on the site/);
    expect([...repo.refs.keys()]).toEqual(["main"]);
  });
});

describe("the preview", () => {
  const preview = async (d: { state: Record<string, unknown> }, x = ctx) => (await c.getDraft(x, d.state)).previewUrl;

  it("is given out only once it serves the page, at the default address", async () => {
    const d = await draft(); expect(await preview(d)).toBeNull();
    repo.build(); expect(await preview(d)).toBe(`${PREVIEW}/guides/adu-cost`);
  });
  it("never becomes ready when the page isn't there, is another asset's, or the previews are protected", async () => {
    const d = await draft(); repo.build(); repo.protectedPreviews = true;
    expect(await preview(d)).toBeNull(); expect(logs.join()).toMatch(/protected/);
    repo.protectedPreviews = false;
    expect(await preview({ state: { ...d.state, previewCheck: { path: NEW.path, marker: "asset_2", show: "marker" } } })).toBeNull();
    repo.deployed.set(repo.previewHost(1), repo.refs.get("main")!); expect(await preview(d)).toBeNull();
    expect(await preview({ state: { ...d.state, previewCheck: null } })).toBeNull();
  });
  it("uses the address that Netlify reported on the head commit first", async () => {
    const d = await draft(); const host = "abc123--my-site.netlify.app"; repo.deployed.set(host, d.ref);
    repo.addStatus(d.ref, "success", "https://app.netlify.com/projects/my-site/deploys/1");
    expect(await preview(d)).toBeNull(); // that is no preview
    repo.addStatus(d.ref, "success", `https://${host}`); expect(await preview(d)).toBe(`https://${host}/guides/adu-cost`);
  });
  it("doesn't take another Netlify site or another host from a status", async () => {
    const d = await draft(); const asked = () => gh.requests.map((r) => r.host).filter((h) => h !== "api.github.com");
    for (const t of ["https://evil.netlify.app", "https://netlify.app", "https://x.netlify.app.evil.example", "http://deploy-preview-1--my-site.netlify.app", "https://u:p@deploy-preview-1--my-site.netlify.app", "nonsense"]) repo.addStatus(d.ref, "success", t);
    expect(await preview(d)).toBeNull(); expect(new Set(asked())).toEqual(new Set(["deploy-preview-1--my-site.netlify.app"]));
  });
  it("falls back to the default address when statuses can't be read", async () => {
    gh.token(TOKEN, { repos: [REPO], statuses: "none" }); const d = await draft(); repo.build();
    expect(await preview(d)).toBe(`${PREVIEW}/guides/adu-cost`); expect(logs.join()).toMatch(/statuses couldn't be read/);
  });
  it("follows a redirect on the same host only", async () => {
    const d = await draft(); repo.build(); const host = repo.previewHost(1);
    gh.fail({ path: new RegExp(`^${host}/guides`), status: 301, headers: { location: "/guides/adu-cost.html" } }); expect(await preview(d)).not.toBeNull();
    gh.serveHost("evil.example", (_p, res) => { res.end(NEW.content); });
    gh.fail({ path: new RegExp(`^${host}/guides`), status: 301, headers: { location: "https://evil.example/" } }); expect(await preview(d)).toBeNull();
    expect(gh.requests.some((r) => r.host === "evil.example")).toBe(false);
    repo.deployed.set("elsewhere.netlify.app", d.ref); // the right page, but not on this preview
    gh.fail({ path: new RegExp(`^${host}/guides`), status: 301, headers: { location: "https://elsewhere.netlify.app/guides/adu-cost" } }); expect(await preview(d)).toBeNull();
  });
  it("a preview that breaks or doesn't answer is only not ready", async () => {
    const d = await draft(); repo.build();
    gh.fail({ path: /netlify\.app/, drop: true }); expect(await preview(d)).toBeNull();
    gh.fail({ path: /netlify\.app/, hang: true }); expect(await preview(d)).toBeNull(); expect(logs.join()).toMatch(/no answer in time/);
  });
  it("after an update, waits for the new version", async () => {
    const d = await draft(); repo.build();
    const u = await c.updateDraft(ctx, d.state, { files: [{ path: NEW.path, content: page("Second") }] });
    expect(await preview(u)).toBeNull(); repo.build(); expect(await preview(u)).toBe(`${PREVIEW}/guides/adu-cost`);
  });
  it("of a rollback that removes the page is ready when the site answers without it", async () => {
    repo.push("main", [NEW]); const d = await undo([{ path: NEW.path, content: null }]);
    expect(await preview(d)).toBeNull(); // Not Found everywhere: nothing is built yet
    repo.deployed.set(repo.previewHost(1), repo.refs.get("main")!); expect(await preview(d)).toBeNull(); // still there
    repo.build(); expect(await preview(d)).toBe(`${PREVIEW}/guides/adu-cost`);
  });
  it("of a rollback to a page the machine didn't make is ready when the marker is gone", async () => {
    repo.push("main", [{ path: "old.html", content: page("Improved") }]); const d = await undo([{ path: "old.html", content: START["old.html"] }]);
    expect(await preview(d)).toBeNull(); repo.deployed.set(repo.previewHost(1), repo.refs.get("main")!); expect(await preview(d)).toBeNull();
    repo.build(); expect(await preview(d)).toBe(`${PREVIEW}/old`);
  });
  it("refuses an address that doesn't end in .netlify.app, before any request to it", async () => {
    for (const u of ["https://evil.example", "https://netlify.app.evil.example", "https://.netlify.app", "http://a.netlify.app", "https://a.netlify.app:8443", "https://evilnetlify.app"]) expect(() => assertPreviewUrl(u, ".netlify.app")).toThrow(/isn't a preview address/);
    const d = await draft();
    await fails(c.getDraft({ ...ctx, adapter: { ...ctx.adapter, netlifySiteName: "evil.example/#" } }, d.state));
    expect(gh.requests.every((r) => r.host === "api.github.com")).toBe(true);
  });
});

describe("publishing", () => {
  for (const op of ["publish", "applyLiveEdit"] as const) it(`${op} squashes the approved commit into the live branch`, async () => {
    const d = await draft(); const main = repo.refs.get("main")!;
    const { result } = await c[op](ctx, d.state, { expectRef: d.ref, message: "Publish it" });
    expect(result).toEqual({ mergeSha: repo.refs.get("main"), prNumber: 1, prUrl: `https://github.com/${REPO}/pull/1` });
    expect(repo.commits.get(String(result.mergeSha))).toMatchObject({ parents: [main], message: "Publish it" }); expect(repo.files()[NEW.path]).toBe(NEW.content);
    expect(gh.writes().at(-1)!.body).toMatchObject({ merge_method: "squash", sha: d.ref });
    const s = await c.getDraft(ctx, d.state); expect(s.open).toBe(false); expect(s.state.merged).toBe(true);
    expect((await c.getLive(ctx, NEW.path)).sha256).toBe(sha256(NEW.content!));
    expect((await fails(c[op](ctx, d.state, { expectRef: d.ref, message: "again" }))).message).toMatch(/already merged/);
  });
  it("doesn't merge when the draft changed after it was approved, however late", async () => {
    const d = await draft(); const main = repo.refs.get("main"); const go = () => c.publish(ctx, d.state, { expectRef: d.ref, message: "x" });
    repo.beforeMerge = () => { repo.push(String(d.state.branch), [{ path: "x.html", content: "x" }]); }; // after our look, before GitHub's
    expect(await fails(go())).toMatchObject({ status: 409, message: expect.stringContaining("Head branch was modified") });
    repo.beforeMerge = null; const n = gh.writes().length;
    expect(await fails(go())).toMatchObject({ status: 409, message: expect.stringContaining("changed after it was approved") });
    expect(gh.writes().length).toBe(n); expect(repo.refs.get("main")).toBe(main);
  });
  it("reports a conflict with the live site", async () => {
    const d = await undo([{ path: "old.html", content: page("Mine") }]); repo.push("main", [{ path: "old.html", content: "theirs" }]);
    expect(await fails(c.publish(ctx, d.state, { expectRef: d.ref, message: "x" }))).toMatchObject({ status: 405 }); expect(repo.files()["old.html"]).toBe("theirs");
  });
  it("asks for a merge once: a lost answer is an error, and getDraft tells what happened", async () => {
    const d = await draft(); gh.fail({ method: "PUT", path: /\/merge$/, after: true });
    expect(await fails(c.publish(ctx, d.state, { expectRef: d.ref, message: "x" }))).toMatchObject({ status: 0 });
    expect(gh.requests.filter((r) => r.method === "PUT").length).toBe(1);
    const s = await c.getDraft(ctx, d.state); expect([s.open, s.state.merged]).toEqual([false, true]);
  });
  it("puts an earlier version back through the same path", async () => {
    const d = await draft([{ path: "old.html", content: page("Improved") }]); await c.applyLiveEdit(ctx, d.state, { expectRef: d.ref, message: "x" });
    const r = await undo([{ path: "old.html", content: START["old.html"] }]); await c.publish(ctx, r.state, { expectRef: r.ref, message: "back" });
    expect(repo.files()).toEqual(START);
  });
});

describe("safety refusals", () => {
  const client = () => new GitHubRepo({ repo: REPO, productionBranch: "main", token: TOKEN, fetchImpl: gh.fetch });
  it("never creates, moves or deletes the live branch, or a branch that isn't the machine's", async () => {
    const g = client(); const sha = repo.refs.get("main")!;
    for (const b of ["main", "MAIN", "refs/heads/main", "heads/main", "/main", "feature", "seo/../main", "seo/", "seo/x?y", ""]) for (const f of [() => g.createBranch(b, sha), () => g.moveBranch(b, sha), () => g.deleteBranch(b), () => g.openPull({ title: "", body: "", head: b })]) expect((await fails(f())).name).toBe("SafetyError");
    const odd = new GitHubRepo({ repo: REPO, productionBranch: "seo/live", token: TOKEN, fetchImpl: gh.fetch }); expect((await fails(odd.moveBranch("seo/live", sha))).message).toMatch(/live branch/);
    expect(gh.requests).toEqual([]);
  });
  it("never works on a draft of another repository, another branch, or without a live branch", async () => {
    const d = await draft(); gh.requests.length = 0;
    const bad: Array<[Record<string, unknown>, Partial<ConnectorContext["adapter"]>]> = [[{ repo: "other/site" }, {}], [{ repo: undefined }, {}], [{ baseRef: "dev" }, {}], [{ branch: "main" }, {}], [{ prNumber: "1/../2" }, {}], [{}, { repo: "other/site" }], [{}, { productionBranch: "dev" }], [{}, { productionBranch: "" }], [{}, { repo: "agency/site/../../x" }], [{}, { platform: "none" }]];
    for (const [s, a] of bad) {
      const x = { ...ctx, adapter: { ...ctx.adapter, ...a } }; const st = { ...d.state, ...s };
      for (const f of [() => c.publish(x, st, { expectRef: d.ref, message: "x" }), () => c.updateDraft(x, st, { files: [NEW] }), () => c.discardDraft(x, st), () => c.getDraft(x, st)]) expect((await fails(f())).name).toBe("SafetyError");
    }
    expect(gh.requests).toEqual([]);
  });
  it("never merges without a full commit ID, which would switch GitHub's guard off", async () => {
    const d = await draft(); gh.requests.length = 0;
    for (const expectRef of ["", "abc", undefined as any]) expect((await fails(c.publish(ctx, d.state, { expectRef, message: "x" }))).name).toBe("SafetyError");
    expect((await fails(client().mergePull(1, { repo: "other/site", expectHead: d.ref, headRef: String(d.state.branch), title: "x" }))).message).toMatch(/other\/site/);
    expect(gh.requests).toEqual([]);
  });
  it("never merges a pull request that was pointed at another branch, belongs elsewhere or isn't the machine's", async () => {
    const d = await draft(); repo.refs.set("dev", repo.refs.get("main")!); const go = () => c.publish(ctx, d.state, { expectRef: d.ref, message: "x" }); const n = gh.writes().length;
    repo.pulls[0].base = "dev"; expect((await fails(go())).message).toMatch(/not into the live branch/);
    const s = await c.getDraft(ctx, d.state); expect(s.open).toBe(false);
    repo.pulls[0].merged = true; repo.pulls[0].state = "closed"; expect((await c.getDraft(ctx, d.state)).state.merged).toBe(false); // merged, but not live
    repo.pulls[0] = { ...repo.pulls[0], base: "main", state: "open", merged: false, head: "seo/other" }; expect((await fails(go())).message).toMatch(/isn't the one/);
    gh.fail({ path: /\/pulls\/1$/, status: 200, body: { number: 1, state: "open", merged: false, head: { ref: d.state.branch, sha: d.ref }, base: { ref: "main", repo: { full_name: "other/site" } } } });
    expect((await fails(go())).message).toMatch(/belongs to other\/site/);
    expect(gh.writes().length).toBe(n);
  });
  it("never touches a path outside the pages, or a file that runs code", async () => {
    const bad = ["/etc/passwd", "C:/x.html", "../x.html", "a/../../x.html", "a/..", "./x.html", "a//b.html", "a/", "a\\b.html", "a\nb.html", "", ".github/workflows/x.yml", ".GitHub/x", "a/.github/x", ".git/config", "netlify.toml", "Netlify.toml", "sub/netlify.toml", "netlify/functions/x.mjs", "netlify", "package.json", "package-lock.json", "sub/package.json", "scripts/x.mjs", "scripts"];
    for (const path of bad) {
      expect(() => assertSafePath(path), path).toThrow(/doesn't change/);
      for (const content of [page("x"), null]) expect((await fails(draft([{ path, content }]))).name, path).toBe("SafetyError");
      expect((await fails(client().createTree(repo.commits.get(repo.refs.get("main")!)!.tree, [{ path, mode: "100644", sha: null }]))).name, path).toBe("SafetyError");
    }
    expect(gh.requests).toEqual([]);
    for (const ok of ["a.html", "a/b/c.html", "_redirects", "case-scripts.html", "netlify.html"]) expect(() => assertSafePath(ok)).not.toThrow();
  });
  it("doesn't write through a link in the repository", async () => {
    const t = repo.tree(repo.refs.get("main")!); repo.setRef("main", repo.putCommit(repo.putTree({ ...t, "link.html": { mode: "120000", sha: t["index.html"].sha } }), [repo.refs.get("main")!], "link"));
    expect((await fails(draft([{ path: "link.html", content: page("x") }]))).message).toMatch(/ordinary file/); expect(gh.writes()).toEqual([]);
  });
});

describe("rate limits and errors", () => {
  const live = () => c.getLive(ctx, "index.html"); const ref = /\/git\/ref\//;
  it("waits as long as GitHub says, then goes on", async () => {
    gh.fail({ path: ref, status: 429, headers: { "retry-after": "7" }, body: { message: "slow down" } });
    gh.fail({ path: ref, status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(T0 / 1000 + 20) }, body: { message: "API rate limit exceeded" } });
    expect((await live()).exists).toBe(true); expect(waits).toEqual([7000, 20_000]);
  });
  it("waits a minute when it doesn't say", async () => {
    gh.fail({ path: ref, status: 429, body: { message: "Too many" } }); await live(); expect(waits).toEqual([60_000]);
  });
  it("gives up after two tries, or at once when the wait would be long", async () => {
    gh.fail({ path: ref, status: 429, headers: { "retry-after": "1" }, times: 9 });
    expect(await fails(live())).toMatchObject({ status: 429, rateLimited: true }); expect(waits).toEqual([1000, 1000]);
    waits.length = 0; gh.fail({ path: /\/git\/commits/, status: 403, headers: { "retry-after": "3600" } });
    const e = await fails(new GitHubRepo({ repo: REPO, productionBranch: "main", token: TOKEN, fetchImpl: gh.fetch, sleep: async (ms) => { waits.push(ms); } }).treeOf(repo.refs.get("main")!));
    expect(waits).toEqual([]); expect(e).toMatchObject({ status: 403, rateLimited: true, message: expect.stringMatching(/60 minute/) });
  });
  it("tries a rate-limited merge again, because GitHub refused it", async () => {
    const d = await draft(); gh.fail({ method: "PUT", path: /merge$/, status: 429, headers: { "retry-after": "2" } });
    await c.publish(ctx, d.state, { expectRef: d.ref, message: "x" }); expect(repo.pulls[0].merged).toBe(true); expect(waits).toEqual([2000]);
  });
  it("doesn't retry other errors, and passes on GitHub's words and the status", async () => {
    gh.fail({ path: ref, status: 502, body: "<html>bad gateway</html>" }); expect(await fails(live())).toMatchObject({ status: 502 });
    gh.token(TOKEN, { repos: [REPO], pulls: "read" });
    const e = await fails(draft()); expect(e).toMatchObject({ status: 403 }); expect(e.message).toMatch(/Resource not accessible by personal access token.*Pull requests: read and write/); expect(waits).toEqual([]);
    gh.fail({ path: ref, status: 200, body: "not json" }); expect((await fails(live())).message).toMatch(/couldn't be read/);
  });
  it("has status 0 when GitHub can't be reached or doesn't answer", async () => {
    gh.fail({ path: ref, drop: true }); expect(await fails(live())).toMatchObject({ status: 0, message: expect.stringMatching(/couldn't be reached/) });
    gh.fail({ path: ref, hang: true }); expect(await fails(live())).toMatchObject({ status: 0, message: expect.stringMatching(/didn't answer in time/) });
  });
  it("never repeats the token, whatever echoes it", async () => {
    const b64 = Buffer.from(TOKEN).toString("base64");
    for (const status of [401, 403, 422, 429, 500]) {
      gh.fail({ path: ref, status, headers: status === 429 ? { "retry-after": "9999" } : {}, body: { message: `no: Bearer ${TOKEN} ${encodeURIComponent(TOKEN)} ${b64}` } });
      expect((await fails(live())).message).toContain("[redacted]");
    }
    const broken = (e: Error) => ({ ...ctx, fetchImpl: (async () => { throw e; }) as any });
    expect((await fails(c.getLive(broken(new Error(`bad header Bearer ${TOKEN}`)), "x"))).message).toContain("[redacted]");
    expect((await fails(c.getLive(broken(new TypeError("fetch failed", { cause: new Error(`proxy said ${TOKEN}`) })), "x"))).message).toContain("[redacted]");
    expect((await fails(c.getLive({ ...ctx, credential: `${TOKEN}\nx` }, "x"))).message).toMatch(/characters/);
    expect((await c.getLive({ ...ctx, credential: `${TOKEN}\n` }, "index.html")).exists).toBe(true); // a line end from the terminal
    const d = await draft(); gh.fail({ path: /\/statuses$/, status: 500, body: { message: `log ${TOKEN}` } }); await c.getDraft(ctx, d.state); expect(logs.join()).toContain("log [redacted]");
    gh.fail({ method: "POST", path: /\/pulls$/, status: 500, body: { message: TOKEN } }); gh.fail({ method: "DELETE", path: /refs/, status: 500, body: { message: TOKEN } }); await fails(draft()); expect(logs.join()).toContain("may be left over");
  });
});
