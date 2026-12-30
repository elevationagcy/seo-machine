/**
 * A local stand-in for the parts of GitHub's REST API that the connector uses, and for Netlify's
 * Deploy Previews of the same repositories. It follows docs/PHASE-4-API-FACTS.md and nothing else.
 *
 *   const gh = await startGitHubFake({ "owner/site": { files: { "index.html": "..." } } });
 *   const connector = createNetlifyGitConnector({ fetchImpl: gh.fetch });
 *
 * `gh.fetch` sends api.github.com and *.netlify.app to this server and refuses every other host,
 * so no test can reach the real ones. Real HTTP either way: headers, statuses, timeouts.
 *
 * Models: branches, commits, trees (with base_tree), blobs, pull requests, three-way squash merge with
 * the head guard and conflicts, statuses, token permissions, failures on demand (`fail`), previews that
 * are built when a test says so, and the production site.
 * Doesn't model: branch protection and rulesets, checks, reviews, paging, webhooks, renames in lists
 * of files, the _redirects file on previews, Netlify's rewriting of pages.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FileChange } from "../../src/publish/types.js";
import { startServer, type TestServer } from "./data-fakes.js";

type Entry = { mode: string; sha: string };
type Files = Record<string, Entry>;
type Perm = "none" | "read" | "write";
export interface TokenPerms { contents: Perm; pulls: Perm; statuses: Perm; repos: string[] }
export interface FakePull { number: number; title: string; body: string; head: string; base: string; headSha: string; state: "open" | "closed"; merged: boolean; mergeSha: string | null }
export interface Failure {
  method?: string; path: RegExp; status?: number; body?: unknown; headers?: Record<string, string>; times?: number;
  /** Do what was asked, then lose the answer. */ after?: boolean;
  /** Cut the connection. */ drop?: boolean;
  /** Never answer. */ hang?: boolean;
}

const sha1 = (s: string | Buffer) => createHash("sha1").update(s).digest("hex");
class Refuse extends Error { constructor(public status: number, message: string) { super(message); } }

/** One repository and its Netlify project. */
export class FakeRepo {
  blobs = new Map<string, Buffer>(); trees = new Map<string, Files>(); commits = new Map<string, { tree: string; parents: string[]; message: string }>();
  refs = new Map<string, string>(); pulls: FakePull[] = []; status = new Map<string, Array<{ state: string; context: string; target_url: string; description: string }>>();
  /** Preview host to the commit it serves. */
  deployed = new Map<string, string>();
  /** Netlify builds a preview as soon as there is something to build. */
  autoPreview = false;
  /** Netlify also reports to GitHub as a commit status. */
  reportStatus = false;
  /** Previews ask for a password. */
  protectedPreviews = false;
  /** Runs between the connector's look at the pull request and GitHub's own check in the merge call. */
  beforeMerge: (() => void) | null = null;
  constructor(public fullName: string, public siteName: string, public productionBranch: string, files: Record<string, string | Buffer>) {
    this.refs.set(productionBranch, this.commitFiles({}, Object.entries(files).map(([path, content]) => ({ path, content })), [], "start"));
  }
  putBlob(b: Buffer) { const sha = sha1(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])); this.blobs.set(sha, b); return sha; }
  putTree(f: Files) { const sorted = Object.fromEntries(Object.entries(f).sort(([a], [b]) => (a < b ? -1 : 1))); const sha = sha1("tree" + JSON.stringify(sorted)); this.trees.set(sha, sorted); return sha; }
  putCommit(tree: string, parents: string[], message: string) { const sha = sha1(JSON.stringify([tree, parents, message, this.commits.size])); this.commits.set(sha, { tree, parents, message }); return sha; }
  private commitFiles(from: Files, changes: Array<{ path: string; content: string | Buffer | null }>, parents: string[], message: string) {
    const f = { ...from };
    for (const c of changes) { if (c.content === null) delete f[c.path]; else f[c.path] = { mode: f[c.path]?.mode ?? "100644", sha: this.putBlob(Buffer.from(c.content as any)) }; }
    return this.putCommit(this.putTree(f), parents, message);
  }
  tree(commit: string): Files { return this.trees.get(this.commits.get(commit)!.tree)!; }

  /** What a person sees: path to content on a branch (default: production). */
  files(branch = this.productionBranch): Record<string, string> { return Object.fromEntries(Object.entries(this.tree(this.refs.get(branch)!)).map(([p, e]) => [p, this.blobs.get(e.sha)!.toString("utf8")])); }
  /** Somebody else pushes a commit to a branch. */
  push(branch: string, changes: Array<FileChange | { path: string; content: Buffer }>, message = "by hand"): string {
    const head = this.refs.get(branch)!; const sha = this.commitFiles(this.tree(head), changes, [head], message); this.setRef(branch, sha); return sha;
  }
  setRef(branch: string, sha: string) {
    this.refs.set(branch, sha);
    for (const p of this.pulls) if (p.state === "open" && p.head === branch) { p.headSha = sha; if (this.autoPreview) this.build(p.number); }
  }
  previewHost(n: number) { return `deploy-preview-${n}--${this.siteName}.netlify.app`; }
  /** Netlify finishes building the preview of a pull request as it is now. */
  build(n = this.pulls.length) {
    const p = this.pulls[n - 1]; this.deployed.set(this.previewHost(n), p.headSha);
    if (this.reportStatus) this.addStatus(p.headSha, "success", `https://${this.previewHost(n)}`);
  }
  addStatus(sha: string, state: string, target_url: string) { this.status.set(sha, [{ state, context: "some/context", target_url, description: "" }, ...(this.status.get(sha) ?? [])]); }
  ancestors(sha: string): Set<string> { const seen = new Set<string>(); const todo = [sha]; while (todo.length) { const s = todo.pop()!; if (!seen.has(s)) { seen.add(s); todo.push(...this.commits.get(s)!.parents); } } return seen; }

  merge(p: FakePull, title: string): string {
    const into = this.refs.get(p.base)!; const mine = this.ancestors(into);
    let base = p.headSha; while (!mine.has(base)) base = this.commits.get(base)!.parents[0];
    const [o, a, b] = [this.tree(base), this.tree(into), this.tree(p.headSha)]; const f = { ...a };
    for (const path of new Set([...Object.keys(o), ...Object.keys(b)])) {
      const [x, y, z] = [o[path]?.sha, a[path]?.sha, b[path]?.sha];
      if (x === z) continue;
      if (y !== x && y !== z) throw new Refuse(405, "Pull Request is not mergeable");
      if (b[path]) f[path] = b[path]; else delete f[path];
    }
    const sha = this.putCommit(this.putTree(f), [into], title);
    p.state = "closed"; p.merged = true; p.mergeSha = sha; this.setRef(p.base, sha); return sha;
  }
  /** What a host serves for an address, the way Netlify maps /a/b to a/b.html or a/b/index.html. */
  serve(commit: string, path: string): string | null {
    const files = this.tree(commit); const p = decodeURIComponent(path).replace(/^\/+|\/+$/g, "");
    const hit = (p ? [p, `${p}.html`, `${p}/index.html`] : ["index.html"]).find((x) => files[x]);
    return hit ? this.blobs.get(files[hit].sha)!.toString("utf8") : null;
  }
}

export interface FakeRequest { method: string; host: string; path: string; authorization: string | undefined; body: any }

export class GitHubFake {
  requests: FakeRequest[] = []; tokens = new Map<string, TokenPerms>(); private failures: Failure[] = [];
  repos = new Map<string, FakeRepo>(); server!: TestServer;
  /** Hosts outside *.netlify.app that answer (to see that the connector never asks them). */
  private hosts = new Map<string, (path: string, res: ServerResponse) => void>();

  repo(name: string) { return this.repos.get(name)!; }
  token(value: string, perms: Partial<TokenPerms> = {}) { this.tokens.set(value, { contents: "write", pulls: "write", statuses: "read", repos: [...this.repos.keys()], ...perms }); return value; }
  fail(f: Failure) { this.failures.push({ times: 1, ...f }); }
  serveHost(host: string, h: (path: string, res: ServerResponse) => void) { this.hosts.set(host, h); }
  /** Requests to GitHub that change something. */
  writes() { return this.requests.filter((r) => r.host === "api.github.com" && r.method !== "GET"); }
  close() { return this.server.close(); }

  /** For ConnectorContext.fetchImpl or NetlifyGitOptions.fetchImpl. */
  fetch: typeof fetch = async (input: any, init: any = {}) => {
    const u = new URL(String(input?.url ?? input));
    if (u.host !== "api.github.com" && !u.host.endsWith(".netlify.app") && !this.hosts.has(u.host)) throw new Error(`a test tried to reach ${u.host}`);
    return fetch(this.server.base + u.pathname + u.search, { ...init, headers: { ...init.headers, "x-fake-host": u.host } });
  };

  async handle(req: IncomingMessage, res: ServerResponse, raw: string): Promise<void> {
    const host = String(req.headers["x-fake-host"] ?? "api.github.com"); const [path, query] = (req.url ?? "/").split("?"); const method = req.method ?? "GET";
    let body: any; try { body = raw ? JSON.parse(raw) : undefined; } catch { body = raw; }
    this.requests.push({ method, host, path, authorization: req.headers.authorization, body });
    const f = this.failures.find((x) => x.times! > 0 && (!x.method || x.method === method) && x.path.test(host === "api.github.com" ? path : host + path));
    if (f) {
      f.times!--;
      if (f.after) this.api(method, path, query, body, req.headers.authorization);
      if (f.drop || f.after) { req.socket.destroy(); return; }
      if (f.hang) return;
      res.writeHead(f.status ?? 500, { "content-type": "application/json", ...f.headers }); res.end(typeof f.body === "string" ? f.body : JSON.stringify(f.body ?? { message: "Server Error" })); return;
    }
    if (host !== "api.github.com") return this.page(host, path, res);
    let status = 200; let out: any;
    try { [status, out] = this.api(method, path, query, body, req.headers.authorization); }
    catch (e: any) { if (!(e instanceof Refuse)) throw e; status = e.status; out = { message: e.message }; }
    res.writeHead(status, { "content-type": "application/json" }); res.end(status === 204 ? undefined : JSON.stringify(out));
  }

  private page(host: string, path: string, res: ServerResponse): void {
    const own = this.hosts.get(host); if (own) return own(path, res);
    let html: string | null = null;
    for (const r of this.repos.values()) {
      const commit = host === `${r.siteName}.netlify.app` ? r.refs.get(r.productionBranch) : r.deployed.get(host);
      if (!commit) continue;
      if (r.protectedPreviews) { res.writeHead(401); res.end("Password"); return; }
      html = r.serve(commit, path); break;
    }
    res.writeHead(html === null ? 404 : 200, { "content-type": "text/html; charset=utf-8" }); res.end(html ?? "Not Found");
  }

  private pullJson(r: FakeRepo, p: FakePull) {
    return { number: p.number, html_url: `https://github.com/${r.fullName}/pull/${p.number}`, state: p.state, merged: p.merged, title: p.title, body: p.body, head: { ref: p.head, sha: p.headSha }, base: { ref: p.base, repo: { full_name: r.fullName } } };
  }

  private api(method: string, path: string, query: string | undefined, b: any, auth: string | undefined): [number, any] {
    const t = this.tokens.get((auth ?? "").replace(/^Bearer /, "")); if (!t) throw new Refuse(401, "Bad credentials");
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path); const r = m && this.repos.get(m[1]);
    if (!m || !r || !t.repos.includes(m[1])) throw new Refuse(404, "Not Found");
    const p = m[2] ?? ""; const on = (verb: string, re: RegExp) => (method === verb ? re.exec(p) : null);
    const need = (have: Perm, want: "read" | "write") => { if (have === "none" || (want === "write" && have !== "write")) throw new Refuse(403, "Resource not accessible by personal access token"); };
    const isCommit = (s: any) => { if (!r.commits.has(s)) throw new Refuse(422, "Object does not exist"); return s as string; };
    let x: RegExpExecArray | null;

    if (method === "GET" && p === "") return [200, { full_name: r.fullName, default_branch: r.productionBranch, private: true }];
    if (p.startsWith("/git/")) need(t.contents, method === "GET" ? "read" : "write");
    if ((x = on("GET", /^\/git\/ref\/heads\/(.+)$/))) { const sha = r.refs.get(decodeURIComponent(x[1])); if (!sha) throw new Refuse(404, "Not Found"); return [200, { ref: `refs/heads/${x[1]}`, object: { type: "commit", sha } }]; }
    if (on("POST", /^\/git\/refs$/)) {
      const n = /^refs\/heads\/(.+)$/.exec(String(b.ref))?.[1]; if (!n) throw new Refuse(422, "Reference name must start with 'refs/'");
      if (r.refs.has(n)) throw new Refuse(422, "Reference already exists"); r.setRef(n, isCommit(b.sha)); return [201, { ref: b.ref, object: { type: "commit", sha: b.sha } }];
    }
    if ((x = on("PATCH", /^\/git\/refs\/heads\/(.+)$/))) {
      const old = r.refs.get(x[1]); if (!old) throw new Refuse(422, "Reference does not exist"); isCommit(b.sha);
      if (!b.force && !r.ancestors(b.sha).has(old)) throw new Refuse(422, "Update is not a fast forward"); r.setRef(x[1], b.sha); return [200, { ref: `refs/heads/${x[1]}`, object: { type: "commit", sha: b.sha } }];
    }
    if ((x = on("DELETE", /^\/git\/refs\/heads\/(.+)$/))) {
      if (!r.refs.has(x[1]) || x[1] === r.productionBranch) throw new Refuse(422, "Reference does not exist"); r.refs.delete(x[1]);
      for (const q of r.pulls) if (q.head === x[1] && q.state === "open") q.state = "closed"; return [204, null];
    }
    if (on("POST", /^\/git\/blobs$/)) return [201, { sha: r.putBlob(Buffer.from(b.content, b.encoding === "base64" ? "base64" : "utf8")) }];
    if ((x = on("GET", /^\/git\/blobs\/(\w+)$/))) { const v = r.blobs.get(x[1]); if (!v) throw new Refuse(404, "Not Found"); return [200, { sha: x[1], size: v.length, encoding: "base64", content: v.toString("base64").replace(/.{60}/g, "$&\n") }]; }
    if (on("POST", /^\/git\/trees$/)) {
      const f: Files = b.base_tree ? { ...(r.trees.get(b.base_tree) ?? (() => { throw new Refuse(404, "Not Found"); })()) } : {};
      for (const e of b.tree) {
        if (e.sha === null) { if (!f[e.path]) throw new Refuse(422, "GitRPC::BadObjectState"); delete f[e.path]; }
        else { if (!r.blobs.has(e.sha)) throw new Refuse(422, "tree.sha is not a valid blob"); f[e.path] = { mode: e.mode, sha: e.sha }; }
      }
      return [201, { sha: r.putTree(f) }];
    }
    if ((x = on("GET", /^\/git\/trees\/(\w+)$/))) {
      const f = r.trees.get(x[1]); if (!f) throw new Refuse(404, "Not Found");
      if (!/recursive=1/.test(query ?? "")) throw new Refuse(500, "the stand-in only lists whole trees");
      const dirs = new Set(Object.keys(f).flatMap((k) => k.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))));
      return [200, { sha: x[1], truncated: false, tree: [...[...dirs].map((d) => ({ path: d, mode: "040000", type: "tree", sha: sha1(d) })), ...Object.entries(f).map(([k, e]) => ({ path: k, mode: e.mode, type: e.mode === "160000" ? "commit" : "blob", sha: e.sha }))] }];
    }
    if (on("POST", /^\/git\/commits$/)) { if (!r.trees.has(b.tree)) throw new Refuse(422, "Tree SHA does not exist"); b.parents.forEach(isCommit); return [201, { sha: r.putCommit(b.tree, b.parents, b.message), tree: { sha: b.tree } }]; }
    if ((x = on("GET", /^\/git\/commits\/(\w+)$/))) { const c = r.commits.get(x[1]); if (!c) throw new Refuse(404, "Not Found"); return [200, { sha: x[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }]; }
    if ((x = on("GET", /^\/commits\/(\w+)\/statuses$/))) { need(t.statuses, "read"); return [200, r.status.get(x[1]) ?? []]; }

    if (on("POST", /^\/pulls$/)) {
      need(t.pulls, "write"); const head = r.refs.get(b.head); if (!head || !r.refs.has(b.base)) throw new Refuse(422, "Validation Failed");
      const q: FakePull = { number: r.pulls.length + 1, title: b.title, body: b.body, head: b.head, base: b.base, headSha: head, state: "open", merged: false, mergeSha: null };
      r.pulls.push(q); if (r.autoPreview) r.build(q.number); return [201, this.pullJson(r, q)];
    }
    if ((x = /^\/pulls\/(\d+)(\/merge)?$/.exec(p))) {
      const q = r.pulls[Number(x[1]) - 1]; if (!q) throw new Refuse(404, "Not Found");
      if (method === "PUT" && x[2]) {
        need(t.contents, "write"); r.beforeMerge?.();
        if (q.state !== "open") throw new Refuse(405, "Pull Request is not mergeable");
        if (b.sha && b.sha !== q.headSha) throw new Refuse(409, "Head branch was modified. Review and try the merge again.");
        return [200, { sha: r.merge(q, b.commit_title), merged: true, message: "Pull Request successfully merged" }];
      }
      if (method === "GET" && !x[2]) { need(t.pulls, "read"); return [200, this.pullJson(r, q)]; }
      if (method === "PATCH" && !x[2]) { need(t.pulls, "write"); if (b.state) q.state = b.state; return [200, this.pullJson(r, q)]; }
    }
    throw new Refuse(404, "Not Found");
  }
}

export async function startGitHubFake(repos: Record<string, { files: Record<string, string | Buffer>; siteName?: string; productionBranch?: string }>): Promise<GitHubFake> {
  const g = new GitHubFake();
  for (const [name, r] of Object.entries(repos)) g.repos.set(name, new FakeRepo(name, r.siteName ?? name.split("/")[1], r.productionBranch ?? "main", r.files));
  g.server = await startServer((req, res, body) => g.handle(req, res, body));
  return g;
}
