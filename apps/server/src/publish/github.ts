/**
 * A small GitHub REST client for publishing (docs/PHASE-4-SPEC.md, Part G). It knows one
 * repository and one production branch, and refuses, before any request is sent, everything a
 * publish must never do: write to the production branch other than by merging a pull request,
 * merge into anything else, or touch a file that runs code.
 *
 * Every fact about the API is taken from docs/PHASE-4-API-FACTS.md; the page is named at each
 * call ("read 2026-12-29" = in the copies described there).
 *
 * Errors: GitHubError (status = the HTTP status, 0 = no answer) with GitHub's own message;
 * SafetyError for a refusal of our own. Neither ever holds the token.
 */

export class GitHubError extends Error {
  constructor(message: string, public status: number, public rateLimited = false) { super(message); this.name = "GitHubError"; }
}
/** Refused by this client itself. Nothing was changed. */
export class SafetyError extends Error {
  constructor(message: string) { super(message); this.name = "SafetyError"; }
}

export interface GitHubDeps {
  /** "owner/name": the only repository this client talks to. */
  repo: string;
  productionBranch: string;
  token: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
  /** For tests. */
  timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number;
}

export interface TreeEntry { mode: string; type: string; sha: string }
export interface TreeChange { path: string; mode: string; sha: string | null }
export interface Pull { number: number; url: string; open: boolean; merged: boolean; headSha: string; headRef: string; baseRef: string }
export interface CommitStatus { state: string; targetUrl: string }

/** Branches the machine makes. It never writes to a branch with another name. */
export const WORK_PREFIX = "seo/";
const TIMEOUT_MS = 15_000;
const MAX_RETRIES = 2;
/** All waiting for rate limits together, per client (one is made for each connector call): callers may hold database locks. */
const MAX_WAIT_MS = 65_000;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

export const isRepoName = (s: unknown): s is string => typeof s === "string" && REPO.test(s);
const bareBranch = (ref: string) => ref.replace(/^\/+/, "").replace(/^refs\//i, "").replace(/^heads\//i, "").toLowerCase();

/** Only pages and the redirects file are ever changed. Compared without case: some systems don't tell the difference. */
export function assertSafePath(path: string): void {
  const no = (why: string) => { throw new SafetyError(`The machine doesn't change "${String(path).slice(0, 200)}" in the site's repository: ${why}.`); };
  if (typeof path !== "string" || !path) return no("there is no file name");
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) no("it is an absolute path");
  if (/[\\\u0000-\u001f\u007f]/.test(path)) no("it has characters that don't belong in a file name");
  const parts = path.toLowerCase().split("/");
  if (parts.includes("..")) no("it points outside the repository");
  if (parts.some((x) => x === "" || x === ".")) no("it isn't a plain file path");
  if (parts.some((x) => x === ".github" || x === ".git")) no("that folder controls the repository");
  if (parts[0] === "netlify" || parts[0] === "scripts") no("that folder holds code that runs");
  if (["netlify.toml", "package.json", "package-lock.json"].includes(parts[parts.length - 1])) no("that file controls how the site is built");
}

function assertSha(sha: string, what: string): void {
  if (typeof sha !== "string" || !SHA.test(sha)) throw new SafetyError(`${what} isn't a full commit or object ID.`);
}

export class GitHubRepo {
  readonly repo: string; readonly productionBranch: string;
  private token: string; private base: string; private f: typeof fetch; private waited = 0;

  constructor(private d: GitHubDeps) {
    if (!isRepoName(d.repo)) throw new SafetyError(`"${String(d.repo ?? "").slice(0, 200)}" isn't a GitHub repository (owner/name).`);
    if (!d.productionBranch?.trim()) throw new SafetyError("The live branch isn't set, so nothing can be protected or published.");
    this.repo = d.repo; this.productionBranch = d.productionBranch;
    this.token = String(d.token ?? "").trim();
    // An odd character would make fetch throw an error that quotes the whole header.
    if (!/^[\x21-\x7e]+$/.test(this.token)) throw new GitHubError("The stored GitHub token is empty or has characters that a token never has. Store it again.", 0);
    this.base = (d.apiBase ?? "https://api.github.com").replace(/\/$/, ""); this.f = d.fetchImpl ?? fetch;
  }

  redact(s: string): string {
    return [this.token, encodeURIComponent(this.token), Buffer.from(this.token).toString("base64")].reduce((t, x) => t.split(x).join("[redacted]"), s);
  }
  private log(m: string) { this.d.log?.(this.redact(m)); }

  /* ---------------------------------------------------------------- safety */

  /** The production branch is never created, moved or deleted here, and neither is anybody else's. */
  assertWorkBranch(name: string): void {
    if (typeof name !== "string" || bareBranch(name) === bareBranch(this.productionBranch)) throw new SafetyError(`The machine never writes to the live branch (${this.productionBranch}) directly.`);
    if (!name.startsWith(WORK_PREFIX) || !/^[a-z0-9][a-z0-9/-]*[a-z0-9]$/.test(name) || name.includes("//")) throw new SafetyError(`"${name.slice(0, 200)}" isn't a branch the machine made (${WORK_PREFIX}...).`);
  }

  /* ---------------------------------------------------------------- one request */

  /**
   * Headers: docs/PHASE-4-API-FACTS.md, "GitHub REST" (read 2026-12-29).
   * Only a rate-limited answer is retried: GitHub refused it, so nothing happened. Any other
   * failure of a write might have happened after all, and the caller has to look.
   * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api (read 2026-12-29)
   */
  private async call(what: string, needs: string, method: string, path: string, body?: unknown, accept: number[] = []): Promise<{ status: number; data: any }> {
    const url = `${this.base}/repos/${this.repo}${path}`;
    for (let attempt = 0; ; attempt++) {
      let r: Response; let text: string;
      try {
        r = await this.f(url, {
          method, redirect: "manual", signal: AbortSignal.timeout(this.d.timeoutMs ?? TIMEOUT_MS), body: body === undefined ? undefined : JSON.stringify(body),
          headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${this.token}`, "user-agent": "seo-asset-machine", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        });
        text = await r.text();
      } catch (e: any) {
        const why = e?.name === "TimeoutError" || e?.name === "AbortError" ? "it didn't answer in time" : String(e?.cause?.message || e?.cause?.code || e?.message || e);
        throw new GitHubError(this.redact(`GitHub couldn't be reached (to ${what}): ${why.slice(0, 200)}`), 0);
      }
      let data: any = null; try { data = text ? JSON.parse(text) : null; } catch { /* handled below */ }
      if (accept.includes(r.status)) return { status: r.status, data };
      if (r.ok) {
        if (data === null && r.status !== 204) throw new GitHubError(`GitHub's answer couldn't be read (to ${what}, HTTP ${r.status}).`, r.status);
        return { status: r.status, data };
      }

      const said = this.redact(String(data?.message ?? "").slice(0, 200)) || "no reason given";
      const wait = this.rateLimitWait(r, said);
      if (wait !== null) {
        if (attempt < MAX_RETRIES && this.waited + wait <= MAX_WAIT_MS) {
          this.log(`[github] rate limited (to ${what}); waiting ${Math.ceil(wait / 1000)} s`);
          this.waited += wait; await (this.d.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms))))(wait); continue;
        }
        throw new GitHubError(`GitHub is limiting how often the machine may ask (to ${what}, HTTP ${r.status}: ${said}). Try again in ${Math.max(1, Math.ceil(wait / 60_000))} minute(s).`, r.status, true);
      }
      const hint = r.status === 401 ? " The token is wrong, was withdrawn or has expired."
        : r.status === 403 ? ` The token needs "${needs}" for ${this.repo}.`
        : r.status === 404 ? ` Either it doesn't exist, or the token has no access to it ("${needs}" for ${this.repo}).`
        : r.status >= 300 && r.status < 400 ? ` ${this.repo} was probably renamed or moved; the machine doesn't follow it.` : "";
      throw new GitHubError(`GitHub refused to ${what} (HTTP ${r.status}: ${said}).${hint}`, r.status);
    }
  }

  /** Milliseconds to wait, or null when this isn't a rate limit. Same page as above. */
  private rateLimitWait(r: Response, said: string): number | null {
    if (r.status !== 403 && r.status !== 429) return null;
    const after = r.headers.get("retry-after"); const none = r.headers.get("x-ratelimit-remaining") === "0"; const reset = Number(r.headers.get("x-ratelimit-reset"));
    // A 403 is also the answer to a missing permission, so without a header it takes the words.
    if (r.status === 403 && after === null && !none && !/rate limit/i.test(said)) return null;
    if (after !== null && /^\d+$/.test(after.trim())) return Number(after) * 1000;
    if (none && reset > 0) return Math.max(1000, reset * 1000 - (this.d.now ?? Date.now)());
    return 60_000;
  }

  private sha(x: any, what: string): string {
    if (typeof x !== "string" || !SHA.test(x)) throw new GitHubError(`GitHub's answer has no usable ID (to ${what}).`, 200);
    return x;
  }

  /* ---------------------------------------------------------------- reading */

  /** GET /repos/{o}/{r}: Metadata: read. docs/PHASE-4-API-FACTS.md (read 2026-12-29); only full_name is used. */
  async fullName(): Promise<string> { return String((await this.call("open the repository", "Metadata: read", "GET", "")).data?.full_name ?? ""); }

  /** GET git/ref/heads/{branch}: Contents: read; 404 = no such branch. https://docs.github.com/en/rest/git/refs (read 2026-12-29) */
  async branchHead(name: string): Promise<string | null> {
    const what = `read the branch ${name}`;
    const r = await this.call(what, "Contents: read", "GET", `/git/ref/heads/${name.split("/").map(encodeURIComponent).join("/")}`, undefined, [404]);
    return r.status === 404 ? null : this.sha(r.data?.object?.sha, what);
  }

  /** GET git/commits/{sha}: Contents: read. https://docs.github.com/en/rest/git/commits (read 2026-12-29) */
  async treeOf(commit: string): Promise<string> {
    assertSha(commit, "The commit");
    return this.sha((await this.call("read a commit", "Contents: read", "GET", `/git/commits/${commit}`)).data?.tree?.sha, "read a commit");
  }

  /** GET git/trees/{sha}?recursive=1: Contents: read. Every file of one commit. https://docs.github.com/en/rest/git/trees (read 2026-12-29) */
  async files(tree: string): Promise<Map<string, TreeEntry>> {
    assertSha(tree, "The tree");
    const { data } = await this.call("list the site's files", "Contents: read", "GET", `/git/trees/${tree}?recursive=1`);
    // "truncated" means the list isn't complete. A file that is only missing from the list must never count as "not there".
    if (data?.truncated !== false || !Array.isArray(data.tree)) throw new GitHubError(`GitHub didn't give the complete list of files in ${this.repo}; the repository is too large for the machine.`, 200);
    return new Map(data.tree.filter((e: any) => e.type !== "tree").map((e: any) => [String(e.path), { mode: String(e.mode), type: String(e.type), sha: String(e.sha) }]));
  }

  /** GET git/blobs/{sha}: Contents: read; base64, up to 100 MB. https://docs.github.com/en/rest/git/blobs (read 2026-12-29) */
  async text(blob: string, path: string): Promise<string> {
    assertSha(blob, "The file's ID");
    const { data } = await this.call(`read ${path}`, "Contents: read", "GET", `/git/blobs/${blob}`);
    if (data?.encoding !== "base64" || typeof data.content !== "string") throw new GitHubError(`GitHub sent ${path} in a form the machine doesn't know.`, 200);
    const bytes = Buffer.from(data.content, "base64"); const s = bytes.toString("utf8");
    // Writing such a file back would damage it, and its hash wouldn't be that of the file.
    if (!Buffer.from(s, "utf8").equals(bytes)) throw new GitHubError(`${path} isn't a UTF-8 text file, so the machine can't work with it.`, 200);
    return s;
  }

  /** GET pulls/{n}: Pull requests: read. https://docs.github.com/en/rest/pulls/pulls (read 2026-12-29) */
  async pull(n: number): Promise<Pull> {
    return this.toPull((await this.call(`read pull request ${n}`, "Pull requests: read", "GET", `/pulls/${this.num(n)}`)).data);
  }
  private num(n: number): number { if (!Number.isSafeInteger(n) || n <= 0) throw new SafetyError("That isn't a pull request number."); return n; }
  private toPull(p: any): Pull {
    if (!Number.isSafeInteger(p?.number) || !["open", "closed"].includes(p.state)) throw new GitHubError("GitHub's answer about the pull request couldn't be read.", 200);
    // Not needed for finding it (the address already names the repository), but if GitHub says it belongs elsewhere, stop.
    const at = p.base?.repo?.full_name;
    if (typeof at === "string" && at.toLowerCase() !== this.repo.toLowerCase()) throw new SafetyError(`Pull request ${p.number} belongs to ${at}, not to ${this.repo}.`);
    const own = `https://github.com/${this.repo}/pull/${p.number}`;
    return { number: p.number, url: own, open: p.state === "open" && p.merged !== true, merged: p.merged === true, headSha: this.sha(p.head?.sha, "read the pull request"), headRef: String(p.head?.ref ?? ""), baseRef: String(p.base?.ref ?? "") };
  }

  /** GET commits/{sha}/statuses: Commit statuses: read; newest first. https://docs.github.com/en/rest/commits/statuses (read 2026-12-29) */
  async statuses(commit: string): Promise<CommitStatus[]> {
    assertSha(commit, "The commit");
    const { data } = await this.call("read the commit's statuses", "Commit statuses: read", "GET", `/commits/${commit}/statuses`);
    return Array.isArray(data) ? data.map((s: any) => ({ state: String(s?.state ?? ""), targetUrl: String(s?.target_url ?? "") })) : [];
  }

  /* ---------------------------------------------------------------- writing, never on the production branch */

  /** POST git/blobs: Contents: write. Stores content; no branch or page changes. https://docs.github.com/en/rest/git/blobs (read 2026-12-29) */
  async createBlob(content: string): Promise<string> {
    return this.sha((await this.call("store a file", "Contents: read and write", "POST", "/git/blobs", { content, encoding: "utf-8" })).data?.sha, "store a file");
  }

  /** POST git/trees: Contents: write; `sha: null` removes a file. https://docs.github.com/en/rest/git/trees (read 2026-12-29) */
  async createTree(baseTree: string, changes: TreeChange[]): Promise<string> {
    assertSha(baseTree, "The tree to start from"); // without base_tree every unlisted file would be deleted
    for (const c of changes) assertSafePath(c.path);
    const tree = changes.map((c) => ({ path: c.path, mode: c.mode, type: "blob", sha: c.sha }));
    return this.sha((await this.call("store the changed files", "Contents: read and write", "POST", "/git/trees", { base_tree: baseTree, tree })).data?.sha, "store the changed files");
  }

  /** POST git/commits: Contents: write. On no branch until a ref points at it. https://docs.github.com/en/rest/git/commits (read 2026-12-29) */
  async createCommit(message: string, tree: string, parent: string): Promise<string> {
    assertSha(tree, "The tree"); assertSha(parent, "The parent commit");
    return this.sha((await this.call("make a commit", "Contents: read and write", "POST", "/git/commits", { message, tree, parents: [parent] })).data?.sha, "make a commit");
  }

  /** POST git/refs: Contents: write; `ref` fully qualified. https://docs.github.com/en/rest/git/refs (read 2026-12-29) */
  async createBranch(name: string, commit: string): Promise<void> {
    this.assertWorkBranch(name); assertSha(commit, "The commit");
    await this.call(`make the branch ${name}`, "Contents: read and write", "POST", "/git/refs", { ref: `refs/heads/${name}`, sha: commit });
  }

  /** PATCH git/refs/heads/{branch}: Contents: write; force false = only forward. https://docs.github.com/en/rest/git/refs (read 2026-12-29) */
  async moveBranch(name: string, commit: string): Promise<void> {
    this.assertWorkBranch(name); assertSha(commit, "The commit");
    await this.call(`update the branch ${name}`, "Contents: read and write", "PATCH", `/git/refs/heads/${name}`, { sha: commit, force: false });
  }

  /** DELETE git/refs/heads/{branch}: Contents: write; 204. https://docs.github.com/en/rest/git/refs (read 2026-12-29) */
  async deleteBranch(name: string): Promise<void> {
    this.assertWorkBranch(name);
    await this.call(`delete the branch ${name}`, "Contents: read and write", "DELETE", `/git/refs/heads/${name}`);
  }

  /** POST pulls: Pull requests: write; always into the production branch. https://docs.github.com/en/rest/pulls/pulls (read 2026-12-29) */
  async openPull(a: { title: string; body: string; head: string }): Promise<Pull> {
    this.assertWorkBranch(a.head);
    return this.toPull((await this.call("open the pull request", "Pull requests: read and write", "POST", "/pulls", { title: a.title, body: a.body, head: a.head, base: this.productionBranch })).data);
  }

  /** PATCH pulls/{n} state closed: Pull requests: write. https://docs.github.com/en/rest/pulls/pulls (read 2026-12-29) */
  async closePull(n: number): Promise<void> {
    await this.call(`close pull request ${n}`, "Pull requests: read and write", "PATCH", `/pulls/${this.num(n)}`, { state: "closed" });
  }

  /**
   * Makes a pull request live. The only write that reaches the production branch.
   * PUT pulls/{n}/merge: Contents: write; `sha` = "SHA that pull request head must match to allow
   * merge."; 405 can't be merged, 409 the head is another one. https://docs.github.com/en/rest/pulls/pulls (read 2026-12-29)
   */
  async mergePull(n: number, a: { repo: string; expectHead: string; headRef: string; title: string }): Promise<string> {
    if (a.repo !== this.repo) throw new SafetyError(`The pull request belongs to ${a.repo}, not to ${this.repo}.`);
    assertSha(a.expectHead, "The approved version"); // an empty one would switch GitHub's own guard off
    this.assertWorkBranch(a.headRef);
    const p = await this.pull(n);
    if (p.baseRef !== this.productionBranch) throw new SafetyError(`Pull request ${n} goes into "${p.baseRef}", not into the live branch (${this.productionBranch}).`);
    if (p.headRef !== a.headRef) throw new SafetyError(`Pull request ${n} isn't the one the machine made.`);
    if (!p.open) throw new GitHubError(`Pull request ${n} is already ${p.merged ? "merged" : "closed"}.`, 409);
    if (p.headSha !== a.expectHead) throw new GitHubError(`Pull request ${n} was changed after it was approved, so it wasn't merged.`, 409);
    const { data } = await this.call(`merge pull request ${n}`, "Contents: read and write", "PUT", `/pulls/${n}/merge`, { commit_title: a.title, commit_message: `Pull request ${n}`, sha: a.expectHead, merge_method: "squash" });
    if (data?.merged !== true) throw new GitHubError(`GitHub didn't confirm that pull request ${n} was merged: ${this.redact(String(data?.message ?? "no reason given").slice(0, 200))}`, 200);
    return this.sha(data.sha, "merge the pull request");
  }
}
