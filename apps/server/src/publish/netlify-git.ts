/**
 * The connector for a static site in a GitHub repository that Netlify deploys
 * (docs/PHASE-4-SPEC.md, Part G). A draft is a branch with one commit and a pull request into the
 * production branch; Netlify builds a Deploy Preview for it; publishing merges it. The refusals
 * that protect the production branch are in github.ts.
 */
import { randomBytes } from "node:crypto";
import { sha256 } from "../repo/audit.js";
import { assertSafePath, GitHubError, GitHubRepo, isRepoName, SafetyError, WORK_PREFIX, type TreeChange, type TreeEntry } from "./github.js";
import type { Connector, ConnectorContext, DraftRef, FileChange, LiveState, PreviewCheck } from "./types.js";

export interface NetlifyGitOptions {
  apiBase?: string;
  /** What every preview host has to end with. */
  previewSuffix?: string;
  /** Used when the context has none. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number;
}

/** publications.draft, the connector's part. */
interface DraftState {
  repo: string; branch: string; baseRef: string; prNumber: number; prUrl: string;
  /** The commit on the production branch the draft starts from, and the draft's own last commit. */
  baseSha: string; headSha: string; files: string[]; merged: boolean;
  previewCheck: Expected | null;
}
/**
 * What the preview has to show at `path` before its address is given out. "marker": the page with
 * this asset's marker. "page": a page without it (a rollback to a version the machine didn't
 * make). "gone": no such page. After updateDraft, textSha256 tells the new version from the old one.
 */
interface Expected extends PreviewCheck { show: "marker" | "page" | "gone"; textSha256?: string }

const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
const SITE_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

/* ------------------------------------------------------------------ reading HTML as text */

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** The contents of every <meta name="seo-machine-asset">, whatever the order or quoting of its attributes. */
function markersIn(html: string): string[] {
  const attr = (tag: string, name: string) => { const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag); return m ? decode(m[1] ?? m[2] ?? m[3]) : null; };
  return [...html.matchAll(/<meta\s[^>]*>/gi)].filter((m) => attr(m[0], "name") === "seo-machine-asset").map((m) => attr(m[0], "content") ?? "");
}
/** Hash of the words inside <main>. Netlify may add scripts or rewrite links, but not change the text. */
function textHash(html: string): string {
  const main = /<main\b[^>]*>([\s\S]*)<\/main\s*>/i.exec(html)?.[1] ?? html;
  return sha256(main.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}

/** Only a rollback may put back a page without the marker: whatever the machine renders has it. */
function expectedOf(check: PreviewCheck | undefined, files: FileChange[], rollback: boolean): Expected | null {
  if (!check) return null;
  const f = files.find((x) => x.path === check.path);
  if (!f) throw new SafetyError(`The changed files don't include the page itself (${check.path}).`);
  const show = f.content === null ? "gone" : markersIn(f.content).includes(check.marker) ? "marker" : "page";
  if (show !== "marker" && !rollback) throw new SafetyError(`${check.path} doesn't carry the machine's marker for ${check.marker}, so its preview could never be confirmed.`);
  return { path: check.path, marker: check.marker, show };
}

/* ------------------------------------------------------------------ the preview */

/** a/b.html is served at /a/b, index.html at / (the renderer's own rule for addresses). */
const pagePath = (file: string) => "/" + file.replace(/(^|\/)index\.html$/, "$1").replace(/\.html$/, "").replace(/\/$/, "").split("/").map(encodeURIComponent).join("/");

/** Throws unless it is https on a host that ends with the suffix and has something before it. */
export function assertPreviewUrl(url: string, suffix: string): URL {
  let u: URL | null = null; try { u = new URL(url); } catch { /* below */ }
  if (!u || u.protocol !== "https:" || u.username || u.password || u.port || !u.hostname.endsWith(suffix) || u.hostname.length <= suffix.length) throw new SafetyError(`"${url.slice(0, 200)}" isn't a preview address (https, ending in ${suffix}).`);
  return u;
}

interface Seen { status: number; html: string }
/** One page of the preview. No credential is ever sent here. Redirects are followed on the same host only. */
async function seePreview(f: typeof fetch, url: URL, suffix: string, timeoutMs: number): Promise<Seen> {
  let at = url;
  for (let hop = 0; hop < 4; hop++) {
    assertPreviewUrl(at.href, suffix);
    const r = await f(at.href, { redirect: "manual", headers: { accept: "text/html" }, signal: AbortSignal.timeout(timeoutMs) });
    const to = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (to) {
      await r.body?.cancel().catch(() => {});
      const next = new URL(to, at);
      if (next.host !== at.host) throw new Error(`it redirects to another host (${next.host})`);
      at = next; continue;
    }
    const chunks: Uint8Array[] = []; let size = 0;
    if (r.body) for await (const c of r.body as any as AsyncIterable<Uint8Array>) { size += c.length; if (size > MAX_PREVIEW_BYTES) throw new Error("the page is too large"); chunks.push(c); }
    return { status: r.status, html: Buffer.concat(chunks).toString("utf8") };
  }
  throw new Error("too many redirects");
}

/* ------------------------------------------------------------------ the connector */

export function createNetlifyGitConnector(o: NetlifyGitOptions = {}): Connector {
  const suffix = o.previewSuffix ?? ".netlify.app";
  const fetchOf = (ctx: ConnectorContext) => ctx.fetchImpl ?? o.fetchImpl ?? fetch;
  const client = (ctx: ConnectorContext) => {
    if (ctx.adapter.platform !== "netlify_git") throw new SafetyError(`This connector doesn't publish to "${ctx.adapter.platform}".`);
    return new GitHubRepo({ repo: ctx.adapter.repo ?? "", productionBranch: ctx.adapter.productionBranch ?? "", token: ctx.credential, apiBase: o.apiBase, fetchImpl: fetchOf(ctx), log: ctx.log, timeoutMs: o.timeoutMs, sleep: o.sleep, now: o.now });
  };

  /** The stored draft, only if it belongs to this client's repository and live branch. Checked before any request. */
  function own(gh: GitHubRepo, state: DraftRef["state"]): DraftState {
    const s = state as unknown as DraftState;
    if (s?.repo !== gh.repo) throw new SafetyError(`This preview belongs to the repository ${String(s?.repo ?? "(unknown)").slice(0, 200)}, not to ${gh.repo}.`);
    if (s.baseRef !== gh.productionBranch) throw new SafetyError(`This preview was made for the branch "${String(s.baseRef).slice(0, 200)}", not for the live branch (${gh.productionBranch}).`);
    gh.assertWorkBranch(s.branch);
    if (!Number.isSafeInteger(s.prNumber) || s.prNumber <= 0) throw new SafetyError("This preview has no pull request.");
    return s;
  }

  async function productionHead(gh: GitHubRepo): Promise<string> {
    const head = await gh.branchHead(gh.productionBranch);
    if (!head) throw new GitHubError(`There is no branch "${gh.productionBranch}" in ${gh.repo}, or the token can't see it.`, 404);
    return head;
  }

  /** One commit on top of `parent` whose files are those of `base` with the changes. */
  async function commit(gh: GitHubRepo, base: string, parent: string, files: FileChange[], message: string): Promise<string> {
    const baseTree = await gh.treeOf(base); const there = await gh.files(baseTree);
    const changes: TreeChange[] = [];
    for (const f of files) { // everything that can be refused is, before the first write
      const old = there.get(f.path);
      if (old && old.mode !== "100644" && old.mode !== "100755") throw new SafetyError(`${f.path} isn't an ordinary file in the repository, so the machine doesn't change it.`);
      // GitHub refuses the whole tree when a file to delete doesn't exist: https://docs.github.com/en/rest/git/trees (read 2026-12-29)
      if (f.content === null && !old) throw new GitHubError(`${f.path} should be removed, but it isn't on the site any more. Nothing was changed.`, 409);
      changes.push({ path: f.path, mode: old?.mode ?? "100644", sha: null });
    }
    for (let i = 0; i < files.length; i++) if (files[i].content !== null) changes[i].sha = await gh.createBlob(files[i].content!);
    const tree = await gh.createTree(baseTree, changes);
    if (tree === baseTree) throw new GitHubError("These files are already on the site exactly like this. Nothing was changed.", 409);
    return gh.createCommit(message, tree, parent);
  }

  function checkFiles(files: FileChange[]): void {
    if (!files.length) throw new SafetyError("There are no files to change.");
    for (const f of files) assertSafePath(f.path);
    if (new Set(files.map((f) => f.path)).size !== files.length) throw new SafetyError("The same file is listed twice.");
  }

  type NewDraft = Parameters<Connector["createDraft"]>[1];
  async function openDraft(ctx: ConnectorContext, a: NewDraft, rollback: boolean): Promise<DraftRef> {
    const gh = client(ctx);
    checkFiles(a.files); const previewCheck = expectedOf(a.previewCheck, a.files, rollback);
    const hint = a.branchHint.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-+|-+$/g, "") || "page";
    const branch = `${WORK_PREFIX}${hint}-${randomBytes(4).toString("hex")}`;
    gh.assertWorkBranch(branch);

    const baseSha = await productionHead(gh);
    const headSha = await commit(gh, baseSha, baseSha, a.files, a.title);
    let pr;
    try { await gh.createBranch(branch, headSha); pr = await gh.openPull({ title: a.title, body: a.body, head: branch }); }
    catch (e) {
      // The branch may exist even if the answer was lost. Its name is this call's own, so it can go.
      await gh.deleteBranch(branch).catch((x) => ctx.log?.(gh.redact(`[github] ${gh.repo}: the unfinished branch ${branch} may be left over: ${x.message}`)));
      throw e;
    }
    const state: DraftState = { repo: gh.repo, branch, baseRef: gh.productionBranch, prNumber: pr.number, prUrl: pr.url, baseSha, headSha, files: a.files.map((f) => f.path), merged: false, previewCheck };
    return { state: { ...state }, ref: headSha, previewUrl: null }; // Netlify has only now heard of it
  }

  /** The paths in which two commits differ. A moved page is two paths here, where a list of a pull request's files may show one. */
  async function changedBetween(gh: GitHubRepo, from: string, to: string): Promise<string[]> {
    const [a, b] = await Promise.all([from, to].map(async (c) => gh.files(await gh.treeOf(c))));
    const same = (x?: TreeEntry, y?: TreeEntry) => x?.sha === y?.sha && x?.mode === y?.mode && x?.type === y?.type;
    return [...new Set([...a.keys(), ...b.keys()])].filter((p) => !same(a.get(p), b.get(p))).sort();
  }

  /**
   * Where the preview may be: first what Netlify reported on the head commit, then its default
   * address. https://docs.netlify.com/deploy/deploy-notifications and
   * https://docs.netlify.com/manage/domains/manage-domains/manage-domains-for-deploy-previews/ (read 2026-12-29)
   * A status is recognised by its target's host, because the text of its `context` isn't documented.
   */
  async function previewHosts(ctx: ConnectorContext, gh: GitHubRepo, n: number, head: string): Promise<string[]> {
    const site = ctx.adapter.netlifySiteName; const out: string[] = [];
    try {
      for (const s of await gh.statuses(head)) {
        let host: string; try { host = assertPreviewUrl(s.targetUrl, suffix).hostname; } catch { continue; }
        // This pull request's preview, or one deploy of this very site: never just any page on Netlify.
        if (s.state === "success" && (host.startsWith(`deploy-preview-${n}--`) || (site && host.endsWith(`--${site.toLowerCase()}${suffix}`)))) { out.push(host); break; }
      }
    } catch (e: any) { ctx.log?.(gh.redact(`[netlify] ${gh.repo}: the commit's statuses couldn't be read, so the default preview address is used: ${e.message}`)); }
    if (site) {
      if (!SITE_NAME.test(site)) throw new SafetyError(`"${site.slice(0, 100)}" isn't a Netlify project name (the part before ${suffix}).`);
      out.push(assertPreviewUrl(`https://deploy-preview-${n}--${site}${suffix}`, suffix).hostname);
    }
    return [...new Set(out)];
  }

  /**
   * The page's address on the preview once it really shows this draft, otherwise null. While the
   * first deploy is pending the whole address answers Not Found, so a missing page only counts as
   * "gone" when the home page is there: https://docs.netlify.com/site-deploys/deploy-previews/ (read 2026-12-29)
   */
  async function findPreview(ctx: ConnectorContext, gh: GitHubRepo, s: DraftState, head: string): Promise<string | null> {
    const want = s.previewCheck; const say = (m: string) => ctx.log?.(gh.redact(`[netlify] ${gh.repo} pull request ${s.prNumber}: ${m}`));
    if (!want) { say("nobody said what the preview has to show, so it can't be confirmed"); return null; }
    const see = (host: string, path: string) => seePreview(fetchOf(ctx), new URL(`https://${host}${path}`), suffix, o.timeoutMs ?? 15_000);
    for (const host of await previewHosts(ctx, gh, s.prNumber, head)) {
      try {
        const page = await see(host, pagePath(want.path));
        const has = page.status === 200 && markersIn(page.html).includes(want.marker);
        let ok: boolean;
        if (want.show === "gone") ok = !has && [200, 404, 410].includes(page.status) && (await see(host, "/")).status === 200;
        else ok = page.status === 200 && has === (want.show === "marker") && (!want.textSha256 || textHash(page.html) === want.textSha256);
        if (ok) return `https://${host}${pagePath(want.path)}`;
        say(`the preview at ${host} isn't ready (HTTP ${page.status}${page.status === 401 || page.status === 403 ? "; previews of this Netlify project seem to be protected, and then the machine can't confirm them" : ""})`);
      } catch (e: any) { say(`the preview at ${host} couldn't be read: ${String(e?.name === "TimeoutError" ? "no answer in time" : e?.cause?.message ?? e?.message ?? e).slice(0, 200)}`); }
    }
    return null;
  }

  async function publish(ctx: ConnectorContext, state: DraftRef["state"], a: { expectRef: string; message: string }) {
    const gh = client(ctx); const s = own(gh, state);
    const mergeSha = await gh.mergePull(s.prNumber, { repo: s.repo, expectHead: a.expectRef, headRef: s.branch, title: a.message });
    return { result: { mergeSha, prNumber: s.prNumber, prUrl: s.prUrl } };
  }

  async function readSite(ctx: ConnectorContext, paths: string[]): Promise<Record<string, LiveState>> {
    const gh = client(ctx);
    const files = await gh.files(await gh.treeOf(await productionHead(gh))); // one commit, so the files belong together
    const all = [...new Set(paths)]; const out: Record<string, LiveState> = {};
    for (const p of all) out[p] = { exists: false, content: null, sha256: null, platformRef: null };
    const found = all.filter((p) => files.has(p));
    for (let i = 0; i < found.length; i += 6) {
      await Promise.all(found.slice(i, i + 6).map(async (p) => {
        const e = files.get(p)!;
        if (e.type !== "blob" || e.mode === "120000") throw new GitHubError(`${p} isn't an ordinary file in ${gh.repo}.`, 200);
        const content = await gh.text(e.sha, p);
        out[p] = { exists: true, content, sha256: sha256(content), platformRef: e.sha };
      }));
    }
    return out;
  }

  return {
    platform: "netlify_git",

    async check(ctx) {
      const a = ctx.adapter; const out: string[] = [];
      if (!isRepoName(a.repo)) return ['The GitHub repository has to be written as "owner/name".'];
      if (!a.productionBranch) return ["The live branch is missing (usually main)."];
      if (!a.netlifySiteName || !SITE_NAME.test(a.netlifySiteName)) out.push(`The Netlify project name is missing or wrong. It is the part before ${suffix}, without dots or slashes.`);
      const at = (e: unknown, words: Partial<Record<number, string>>) => { // our words for what we know, GitHub's for the rest
        if (!(e instanceof GitHubError)) throw e;
        return (!e.rateLimited && words[e.status]) || e.message;
      };
      const settings = "GitHub, Settings, Developer settings, Fine-grained tokens";
      let gh: GitHubRepo;
      try {
        gh = client(ctx); const name = await gh.fullName();
        if (name.toLowerCase() !== gh.repo.toLowerCase()) return [...out, `GitHub says the repository is called "${name.slice(0, 200)}", but the settings say "${gh.repo}". Correct the settings.`];
      } catch (e) {
        const unseen = `The token can't see ${a.repo}. Check the repository's name, and that the token gives access to it (${settings}, Repository access).`;
        return [...out, at(e, { 401: `GitHub doesn't accept the token: it is wrong, was withdrawn or has expired. Make a new one (${settings}) and store it again.`, 403: unseen, 404: unseen })];
      }
      const contents = `The token may not read the files of ${a.repo}. Give it "Contents: Read and write" (${settings}).`;
      let head: string | null = null;
      try {
        head = await gh.branchHead(gh.productionBranch);
        if (!head) out.push(`There is no branch "${gh.productionBranch}" in ${gh.repo}. Correct the live branch in the settings.`);
        else {
          const files = await gh.files(await gh.treeOf(head));
          if (!a.templatePage || !files.has(a.templatePage)) out.push(`The template page "${a.templatePage ?? ""}" isn't in ${gh.repo} on the branch ${gh.productionBranch}. Choose a page that exists.`);
          if (a.redirectsFile && !files.has(a.redirectsFile)) out.push(`The redirects file "${a.redirectsFile}" isn't in ${gh.repo} on the branch ${gh.productionBranch}. Add an empty one or correct the name.`);
        }
      } catch (e) { out.push(at(e, { 403: contents })); }
      /*
       * May the token make a branch? Storing a blob needs the same permission (Contents: write) and
       * touches no branch, no pull request and no page. The content never changes, so it is the
       * same object each time. https://docs.github.com/en/rest/git/blobs and /git/refs (read 2026-12-29)
       */
      try { await gh.createBlob("Permission check by the SEO Asset Machine.\n"); }
      catch (e) { const no = `The token may not make a branch in ${gh.repo}. Give it "Contents: Read and write" (${settings}).`; out.push(at(e, { 403: no, 404: no })); }
      if (head) {
        try { await gh.statuses(head); }
        catch (e) { const no = `The token may not read commit statuses in ${gh.repo}. Give it "Commit statuses: Read-only" (${settings}).`; out.push(at(e, { 403: no, 404: no })); }
      }
      return [...new Set(out)];
    },

    readSite,
    getLive: async (ctx, path) => (await readSite(ctx, [path]))[path],
    createDraft: (ctx, a) => openDraft(ctx, a, false),
    rollback: (ctx, a) => openDraft(ctx, a, true), // the files as they were before; a removal where there was none

    async updateDraft(ctx, state, a) {
      const gh = client(ctx); const s = own(gh, state);
      checkFiles(a.files);
      const previewCheck = s.previewCheck && expectedOf(s.previewCheck, a.files, s.previewCheck.show !== "marker");
      if (previewCheck) {
        const page = a.files.find((f) => f.path === previewCheck.path)!.content;
        if (page !== null) previewCheck.textSha256 = textHash(page); // the preview keeps showing the old version until the new one is built
      }
      const [pr, at] = [await gh.pull(s.prNumber), await gh.branchHead(s.branch)];
      if (!pr.open || pr.baseRef !== gh.productionBranch || pr.headRef !== s.branch) throw new GitHubError(`Pull request ${s.prNumber} isn't open any more. Make a new preview.`, 409);
      if (at !== s.headSha) throw new GitHubError(`The branch ${s.branch} was changed by somebody else. Make a new preview.`, 409);
      // From the same starting point, so a file only the earlier version changed goes back to what it was.
      const headSha = await commit(gh, s.baseSha, s.headSha, a.files, "Update the page");
      await gh.moveBranch(s.branch, headSha);
      const next: DraftState = { ...s, headSha, files: a.files.map((f) => f.path), previewCheck };
      return { state: { ...next }, ref: headSha, previewUrl: null };
    },

    async getDraft(ctx, state) {
      const gh = client(ctx); const s = own(gh, state);
      const pr = await gh.pull(s.prNumber);
      if (pr.headRef !== s.branch) throw new SafetyError(`Pull request ${s.prNumber} isn't the one the machine made.`);
      const ours = pr.baseRef === gh.productionBranch; // somebody can point a pull request at another branch
      if (!ours) ctx.log?.(`[github] ${gh.repo} pull request ${s.prNumber} now goes into another branch, so it counts as closed`);
      const open = pr.open && ours; const next = { ...s, merged: pr.merged && ours };
      if (!open) return { state: next, ref: pr.headSha, previewUrl: null, open, changedPaths: s.files };
      const changedPaths = await changedBetween(gh, s.baseSha, pr.headSha);
      // A head that isn't ours is refused by the service; its preview would be of something else.
      return { state: next, ref: pr.headSha, previewUrl: pr.headSha === s.headSha ? await findPreview(ctx, gh, s, pr.headSha) : null, open, changedPaths };
    },

    async discardDraft(ctx, state) {
      const gh = client(ctx); const s = own(gh, state);
      const pr = await gh.pull(s.prNumber);
      if (pr.headRef !== s.branch) throw new SafetyError(`Pull request ${s.prNumber} isn't the one the machine made.`);
      if (pr.open) await gh.closePull(s.prNumber);
      if (await gh.branchHead(s.branch)) await gh.deleteBranch(s.branch);
    },

    publish,
    applyLiveEdit: publish, // for git the same: the draft was made from the live page, and is merged
  };
}

/** The one the server uses: api.github.com and .netlify.app, nothing else. service.ts finds it by its `platform`. */
export const netlifyGitConnector: Connector = createNetlifyGitConnector();
