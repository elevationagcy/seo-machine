/**
 * For the publish tests: an in-memory site behind the Connector interface, a small deterministic
 * renderer, and a "world" (two clients with everything a publish needs). No network.
 */
import type pg from "pg";
import { seal } from "../../src/crypto/envelope.js";
import type { Config } from "../../src/config.js";
import { loadConfig } from "../../src/config.js";
import { scoped } from "../../src/db/client.js";
import { assetContentSha, recordApproval } from "../../src/inbox/approvals.js";
import { sha256 } from "../../src/repo/audit.js";
import type { PublishDeps, RenderFns } from "../../src/publish/service.js";
import type { Connector, ConnectorContext, ExpectedLive, FileChange, LiveState } from "../../src/publish/types.js";
import { makeUser, testMk, TEST_MASTER_KEY, type TestUser } from "./auth.js";

/* ------------------------------------------------------------------ the site and its connector */

interface Draft { n: number; files: FileChange[]; rev: number; open: boolean; merged: boolean; ready: boolean }

/** One client's site: files on the "production branch" and drafts beside it. */
export class FakeSite {
  main = new Map<string, string>(); drafts: Draft[] = []; merges = 0;
  constructor(public host: string, public credential: string) {}
  ref(x: Draft) { return sha256(JSON.stringify([x.n, x.rev, x.files])).slice(0, 40); }
  /** Somebody pushes to the draft after it was made. */
  changeDraft(n: number, files: FileChange[] = []) { const x = this.drafts[n - 1]; x.rev++; for (const f of files) { x.files = [...x.files.filter((y) => y.path !== f.path), f]; } }
  /** The platform has built the preview. */
  previewReady(n = this.drafts.length) { this.drafts[n - 1].ready = true; }
  html(path: string) { return this.main.get(path); }
}

export class FakeConnector implements Connector {
  platform = "netlify_git" as const;
  calls: Array<{ op: string; clientId: string }> = [];
  /** Previews are ready at once unless a test turns this off. */
  autoPreview = true;
  /** "before": the platform refuses and nothing changes. "after": it goes live but the answer is lost. */
  breakPublish: "before" | "after" | null = null;
  /** Every call fails, as when the platform is down. */
  down: string | null = null;
  constructor(public sites: Record<string, FakeSite>) {}
  count(...ops: string[]) { return this.calls.filter((c) => ops.includes(c.op)).length; }

  private site(ctx: ConnectorContext, op: string): FakeSite {
    this.calls.push({ op, clientId: ctx.clientId });
    if (this.down) throw new Error(this.down);
    const s = this.sites[String(ctx.adapter.repo)];
    if (!s) throw new Error("no such repository");
    if (ctx.credential !== s.credential) throw new Error("bad credentials");
    return s;
  }
  private state = (x: Draft) => ({ branch: `seo/draft-${x.n}`, prNumber: x.n, prUrl: `https://github.example/pull/${x.n}`, merged: x.merged });
  private draftRef(s: FakeSite, x: Draft) { return { state: this.state(x), ref: s.ref(x), previewUrl: x.ready ? `https://deploy-preview-${x.n}--${s.host}.netlify.app` : null }; }
  private find(s: FakeSite, state: Record<string, unknown>) { const x = s.drafts[Number(state.prNumber) - 1]; if (!x) throw new Error("no such draft"); return x; }
  private live(s: FakeSite, path: string): LiveState { const c = s.main.get(path); return c === undefined ? { exists: false, content: null, sha256: null, platformRef: null } : { exists: true, content: c, sha256: sha256(c), platformRef: "main" }; }

  async check(ctx: ConnectorContext) { this.site(ctx, "check"); return []; }
  async readSite(ctx: ConnectorContext, paths: string[]) { const s = this.site(ctx, "readSite"); return Object.fromEntries(paths.map((p) => [p, this.live(s, p)])); }
  async getLive(ctx: ConnectorContext, path: string) { return this.live(this.site(ctx, "getLive"), path); }
  async createDraft(ctx: ConnectorContext, a: { files: FileChange[] }) {
    const s = this.site(ctx, "createDraft");
    const x: Draft = { n: s.drafts.length + 1, files: a.files, rev: 0, open: true, merged: false, ready: this.autoPreview };
    s.drafts.push(x); return this.draftRef(s, x);
  }
  async rollback(ctx: ConnectorContext, a: { title: string; body: string; branchHint: string; files: FileChange[] }) { return this.createDraft(ctx, a); }
  async updateDraft(ctx: ConnectorContext, state: Record<string, unknown>, a: { files: FileChange[] }) { const s = this.site(ctx, "updateDraft"); const x = this.find(s, state); x.files = a.files; x.rev++; return this.draftRef(s, x); }
  async getDraft(ctx: ConnectorContext, state: Record<string, unknown>) { const s = this.site(ctx, "getDraft"); const x = this.find(s, state); return { ...this.draftRef(s, x), open: x.open, changedPaths: x.files.map((f) => f.path) }; }
  async discardDraft(ctx: ConnectorContext, state: Record<string, unknown>) { this.find(this.site(ctx, "discardDraft"), state).open = false; }
  private merge(ctx: ConnectorContext, op: string, state: Record<string, unknown>, a: { expectRef: string }) {
    const s = this.site(ctx, op); const x = this.find(s, state);
    if (this.breakPublish === "before") throw new Error(`HTTP 502 for token ${ctx.credential}`);
    if (!x.open) throw new Error("the draft is closed");
    if (s.ref(x) !== a.expectRef) throw new Error("the draft's head changed");
    for (const f of x.files) { if (f.content === null) s.main.delete(f.path); else s.main.set(f.path, f.content); }
    x.open = false; x.merged = true; s.merges++;
    if (this.breakPublish === "after") throw new Error("connection reset");
    return { result: { mergeSha: `merge-${x.n}` } };
  }
  async publish(ctx: ConnectorContext, state: Record<string, unknown>, a: { expectRef: string; message: string }) { return this.merge(ctx, "publish", state, a); }
  async applyLiveEdit(ctx: ConnectorContext, state: Record<string, unknown>, a: { expectRef: string; message: string }) { return this.merge(ctx, "applyLiveEdit", state, a); }
}

/* ------------------------------------------------------------------ a small renderer */

export const TEMPLATE = "<html><head></head><body><nav>Menu</nav><main></main><footer>Footer</footer></body></html>";
const one = (re: RegExp, s: string) => re.exec(s)?.[1] ?? "";
const pathOfUrl = (u: string) => { const p = new URL(u).pathname.replace(/^\/|\/$/g, ""); return p ? `${p}.html` : "index.html"; };
const linksIn = (md: string) => [...md.matchAll(/\]\((\/[a-z0-9/-]+)\)/g)].map((m) => `${m[1].slice(1)}.html`);
const plan = (final: any, adapter: any, o: { currentUrl?: string }) => {
  const slug = String(final.slug ?? "").replace(/^\/+|\/+$/g, "").toLowerCase(); const targetPath = `${slug}.html`;
  const cur = o.currentUrl ? pathOfUrl(o.currentUrl) : null;
  return { targetPath, targetUrl: `${adapter.siteOrigin}/${slug}`, needs: Array.from(new Set([adapter.templatePage, adapter.redirectsFile, "index.html", targetPath, ...(cur ? [cur] : []), ...linksIn(final.markdown ?? "")])), blockers: slug ? [] : ["The page has no address."] };
};
export const stubRender: RenderFns = {
  planRender: (final, adapter, o) => plan(final, adapter, o),
  renderPage({ assetId, final, adapter, kind, currentUrl, files }) {
    const { targetPath, targetUrl } = plan(final, adapter, { currentUrl }); const blockers: string[] = []; const notes: string[] = []; const extraFiles: FileChange[] = [];
    if (kind === "new" && files[targetPath]?.exists) blockers.push("this address is already used by a page on the site");
    let md = String(final.markdown ?? "");
    md = md.replace(/\[([^\]]+)\]\((\/[a-z0-9/-]+)\)/g, (_m, t, u) => { if (files[`${u.slice(1)}.html`]?.exists) return `<a href="${u}">${t}</a>`; notes.push(`No page at ${u}: shown as plain text.`); return t; });
    const head = `<title>${final.titleTag}</title><meta name="description" content="${final.metaDescription}"><link rel="canonical" href="${targetUrl}"><meta name="seo-machine-asset" content="${assetId}">`;
    const html = String(files[adapter.templatePage!]?.content ?? "").replace("<head></head>", `<head>${head}</head>`).replace("<main></main>", `<main><h1>${final.h1}</h1>${md}</main>`);
    const cur = currentUrl ? pathOfUrl(currentUrl) : targetPath;
    if (kind === "improve" && cur !== targetPath) extraFiles.push({ path: cur, content: null }, { path: adapter.redirectsFile!, content: `${files[adapter.redirectsFile!]?.content ?? ""}/${cur.replace(".html", "")} /${targetPath.replace(".html", "")} 301\n` });
    return { targetUrl, targetPath, html, renderedSha256: sha256(html), expected: stubRender.expectedFrom(html, targetUrl), extraFiles, blockers, notes };
  },
  expectedFrom: (html, url): ExpectedLive => ({
    url, title: one(/<title>(.*?)<\/title>/, html), metaDescription: one(/name="description" content="(.*?)"/, html), h1: one(/<h1>(.*?)<\/h1>/, html), canonical: one(/rel="canonical" href="(.*?)"/, html),
    robots: one(/name="robots" content="(.*?)"/, html) || null, jsonLd: [], links: [...html.matchAll(/<a href="(.*?)"/g)].map((m) => m[1]), imageAlts: [],
  }),
  compareLive(expected, liveHtml, o) {
    const live: any = stubRender.expectedFrom(liveHtml, expected.url); const out = [];
    for (const f of ["title", "metaDescription", "h1", "canonical"] as const) if (live[f] !== expected[f]) out.push({ field: f, expected: String(expected[f]), found: String(live[f]) });
    if (JSON.stringify(live.links) !== JSON.stringify(expected.links)) out.push({ field: "links", expected: expected.links.join(" "), found: live.links.join(" ") });
    if (/noindex/.test(`${live.robots ?? ""} ${o?.xRobotsTag ?? ""}`)) out.push({ field: "robots", expected: "index", found: "noindex" });
    return out;
  },
};

/* ------------------------------------------------------------------ the world */

export const HOUR = 3600_000; export const DAY = 24 * HOUR;
/** A Wednesday, 10:00 in Los Angeles: inside the window, with days before and after it in the same ISO week. */
export const T0 = Date.parse("2027-01-13T18:00:00Z");
export const credentialContext = (id: string) => `credential:${id}`;

export interface World {
  d: PublishDeps; cfg: Config; connector: FakeConnector; site: FakeSite; siteB: FakeSite; owner: TestUser; editor: TestUser; sent: any[]; logs: string[];
  /** The owner's own scope (all clients), alpha's and beta's. */
  q: pg.Pool; alpha: pg.Pool; beta: pg.Pool;
  clock: { t: number }; edge: { status?: number; html?: string; xRobotsTag?: string; error?: string };
}

/** `now` is shared with the faked Date in the tests, so verifyApproval() and the service agree on the time. */
export async function makeWorld(admin: pg.Pool, appRaw: pg.Pool, urls: { databaseUrl: string; redisUrl: string }, clock: { t: number }): Promise<World> {
  const cfg = loadConfig({ DATABASE_URL: urls.databaseUrl, REDIS_URL: urls.redisUrl, LLM_MODE: "mock", MASTER_KEY: TEST_MASTER_KEY });
  const pub = (id: string) => ({ id, domain: `${id}.example`, status: "active", publishing: { platform: "netlify_git", site_origin: `https://www.${id}.example`, repo: `agency/${id}`, production_branch: "main", netlify_site_name: `${id}-site`, template_page: "template.html", redirects_file: "_redirects" } });
  cfg.owner = { ...cfg.owner, clients: [pub("alpha"), pub("beta")], fleet_cap_per_day: 8 };
  for (const id of ["alpha", "beta"]) {
    await admin.query("INSERT INTO clients (id, name, data) VALUES ($1, $1, $2)", [id, { name: id, website: `https://${id}.example`, keywords: [] }]);
    await admin.query("INSERT INTO client_credentials (id, client_id, kind, sealed, created_at) VALUES ($1, $2, 'github', $3, now() - interval '1 day'), ($4, $2, 'github', $5, now())",
      [`old_${id}`, id, seal(testMk(), credentialContext(`old_${id}`), "replaced"), `cred_${id}`, seal(testMk(), credentialContext(`cred_${id}`), `ghp_secret_${id}`)]);
    const l = (await admin.query("INSERT INTO target_lists (client_id, version, status) VALUES ($1, 1, 'approved') RETURNING id", [id])).rows[0].id;
    for (const k of ["kitchen remodeling", "bath remodeling", "adu cost", "roofing", "windows"]) await admin.query("INSERT INTO target_keywords (list_id, client_id, keyword, source) VALUES ($1, $2, $3, 'manual')", [l, id, k]);
    await admin.query("INSERT INTO baselines (client_id, kind, status, completed_at) VALUES ($1, 'final', 'complete', now())", [id]);
  }
  const site = new FakeSite("alpha", "ghp_secret_alpha"); const siteB = new FakeSite("beta", "ghp_secret_beta");
  for (const s of [site, siteB]) for (const [p, c] of [["template.html", TEMPLATE], ["index.html", "<html>home</html>"], ["contact.html", "<html>contact</html>"], ["_redirects", "/a /b 301\n"]]) s.main.set(p, c);
  const connector = new FakeConnector({ "agency/alpha": site, "agency/beta": siteB });
  const owner = await makeUser(appRaw, "owner"); const editor = await makeUser(appRaw, "editor", { clients: ["alpha"] });
  const sent: any[] = []; const logs: string[] = []; const edge: World["edge"] = {}; const sys = scoped(appRaw, "all");
  const d: PublishDeps = {
    cfg, sys, mk: testMk(), alerter: { send: async (type: string, title: string, body: string, o: any) => { sent.push({ type, title, body, ...o }); return { sent: true, channels: {} }; } } as any,
    connectorFor: () => connector, render: stubRender, now: () => new Date(clock.t), log: (m) => logs.push(m), data: { google: null, dfs: null, fetcher: null as any },
    // The live site serves whatever is on the production branch, unless a test puts something in front of it.
    fetchPage: async (url) => {
      if (edge.error) throw new Error(edge.error);
      const html = edge.html ?? (url.includes("beta") ? siteB : site).main.get(pathOfUrl(url));
      return { status: edge.status ?? (html === undefined ? 404 : 200), html: html ?? "Not found", xRobotsTag: edge.xRobotsTag ?? null };
    },
  };
  return { d, cfg, connector, site, siteB, owner, editor, sent, logs, q: sys, alpha: scoped(appRaw, ["alpha"]), beta: scoped(appRaw, ["beta"]), clock, edge };
}

export const finalText = (slug: string, o: any = {}) => ({ titleTag: `Title ${slug}`, metaDescription: `About ${slug}`, slug: `/${slug}`, h1: `Heading ${slug}`, markdown: `Text about ${slug}. [Contact](/contact) or [gone](/no-such-page).`, ...o });

/** An asset that is ready to go: on the list, fact-checked and approved by the owner now. */
export async function readyAsset(w: World, admin: pg.Pool, id: string, o: { clientId?: string; slug?: string; keyword?: string; asset?: any; final?: any; approve?: boolean; facts?: boolean } = {}): Promise<string> {
  const clientId = o.clientId ?? "alpha"; const keyword = o.keyword ?? "kitchen remodeling";
  const data = { clientId, keyword, assetType: "landing", status: "passed", history: [{ issues: [] }], bestRound: 0, final: finalText(o.slug ?? id, o.final), ...o.asset };
  await admin.query("INSERT INTO assets (id, client_id, keyword, asset_type, data) VALUES ($1,$2,$3,'landing',$4) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data", [id, clientId, keyword, data]);
  const sha = assetContentSha(data);
  if (o.facts !== false) await admin.query("INSERT INTO fact_checks (client_id, asset_id, content_sha256, checked_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [clientId, id, sha, w.owner.id]);
  if (o.approve !== false) await recordApproval(w.d.sys, w.d.mk, { clientId, itemType: "asset", itemId: id, contentSha256: sha, userId: w.owner.id, twofaAt: new Date(w.clock.t) });
  return sha;
}
