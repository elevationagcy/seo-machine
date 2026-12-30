/**
 * Publishing: the ground every other file here stands on (docs/PHASE-4-SPEC.md, Part S).
 *   - PublishDeps, what the service needs from outside (connector, renderer, clock...)
 *   - PublishRefused, the one error a person may see
 *   - publish_settings: read, created from config/owner.yaml, and checked (adapterProblems)
 *   - the client's own platform credential, opened just before use
 *   - rows of `publications`, and what the machine keeps about each one
 *   - who may take an owner action (requireOwnerSession)
 */
import type pg from "pg";
import type { Alerter } from "../alerts.js";
import { TWOFA_FRESH_MS } from "../auth/users.js";
import type { Config } from "../config.js";
import { credentialContext, open, type MasterKey, type Sealed } from "../crypto/envelope.js";
import type { DataClients } from "../data/factory.js";
import { audit, sha256 } from "../repo/audit.js";
import type { AssetFinal, Connector, ConnectorContext, ExpectedLive, LiveMismatch, LiveState, Publication, Q, RenderedPage, SiteAdapterConfig } from "./types.js";

/* ------------------------------------------------------------------ dependencies */

/** Part R's pure functions (render.ts, compare.ts). */
export interface RenderFns {
  planRender(final: AssetFinal, adapter: SiteAdapterConfig, o: { kind: "new" | "improve"; currentUrl?: string }): { targetPath: string; targetUrl: string; needs: string[]; blockers: string[] };
  renderPage(a: { assetId: string; final: AssetFinal; adapter: SiteAdapterConfig; kind: "new" | "improve"; currentUrl?: string; files: Record<string, LiveState> }): RenderedPage;
  expectedFrom(html: string, url: string): ExpectedLive;
  compareLive(expected: ExpectedLive, liveHtml: string, o?: { xRobotsTag?: string | null }): LiveMismatch[];
}
/** `url` is where the request ended up after redirects, when known. */
export interface FetchedPage { status: number; html: string; xRobotsTag: string | null; url?: string }

export interface PublishDeps {
  cfg: Config;
  /** The all-clients pool: system work, users, fleet counts. */
  sys: pg.Pool;
  mk: MasterKey;
  alerter?: Alerter | null;
  connectorFor(platform: SiteAdapterConfig["platform"]): Connector;
  render?: RenderFns;
  fetchPage?: (url: string) => Promise<FetchedPage>;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Google and DataForSEO clients for the final baseline; built from cfg when absent. */
  data?: DataClients;
}

export const nowOf = (d: Pick<PublishDeps, "now">): Date => d.now?.() ?? new Date();
export const logOf = (d: Pick<PublishDeps, "log">) => d.log ?? ((m: string) => console.log(m));

/** The injected renderer, or the real one. Imported on first use: this file must load without Part R (tests inject a stub). */
export async function rendererOf(d: Pick<PublishDeps, "render">): Promise<RenderFns> {
  if (d.render) return d.render;
  const files = ["./render.js", "./compare.js"]; // not literals, so the compiler doesn't need the files
  const [r, c] = await Promise.all(files.map((f) => import(f)));
  const all = { ...r, ...c };
  return { planRender: all.planRender, renderPage: all.renderPage, expectedFrom: all.expectedFrom, compareLive: all.compareLive };
}

/** A refusal, in words for the owner. `code` is stable; `details` lists separate points (for example each blocker). */
export class PublishRefused extends Error {
  constructor(public code: string, message: string, public details: string[] = []) { super(message); this.name = "PublishRefused"; }
}

/* ------------------------------------------------------------------ settings */

export interface PublishSettings {
  clientId: string; adapter: Partial<SiteAdapterConfig>;
  maxPerDay: number; maxPerWeek: number; windowStartHour: number; windowEndHour: number;
  breaker: "green" | "tripped"; breakerAt: string | null; breakerDetail: any;
  firstPublishAt: string | null; updatedAt: string;
}
export const DEFAULT_CAPS = { maxPerDay: 2, maxPerWeek: 8, windowStartHour: 8, windowEndHour: 18 } as const;

export const iso = (v: any): string | null => (v == null ? null : new Date(v).toISOString());
const toSettings = (r: any): PublishSettings => ({
  clientId: r.client_id, adapter: r.adapter && typeof r.adapter === "object" ? r.adapter : {},
  maxPerDay: r.max_per_day, maxPerWeek: r.max_per_week, windowStartHour: r.window_start_hour, windowEndHour: r.window_end_hour,
  breaker: r.breaker === "green" ? "green" : "tripped", breakerAt: iso(r.breaker_at), breakerDetail: r.breaker_detail ?? null,
  firstPublishAt: iso(r.first_publish_at), updatedAt: iso(r.updated_at)!,
});

const YAML_KEYS: Array<[keyof SiteAdapterConfig, string]> = [
  ["platform", "platform"], ["siteOrigin", "site_origin"], ["repo", "repo"], ["productionBranch", "production_branch"],
  ["netlifySiteName", "netlify_site_name"], ["templatePage", "template_page"], ["redirectsFile", "redirects_file"],
];
function adapterFromOwner(cfg: Config, clientId: string): Partial<SiteAdapterConfig> {
  const p = (Array.isArray(cfg.owner?.clients) ? cfg.owner.clients : []).find((c: any) => c?.id === clientId)?.publishing ?? {};
  const out: Record<string, string> = {};
  for (const [key, yaml] of YAML_KEYS) { const v = p[yaml]; if (typeof v === "string" && v.trim() && !v.startsWith("TODO")) out[key] = v.trim(); }
  if (out.siteOrigin) out.siteOrigin = out.siteOrigin.replace(/\/+$/, "");
  return out as Partial<SiteAdapterConfig>;
}

/**
 * The client's publishing settings, created on first use. An adapter value that was still
 * missing (TODO in owner.yaml) is filled in once owner.yaml has it; a stored value is never replaced.
 */
export async function getPublishSettings(q: Q, cfg: Config, clientId: string): Promise<PublishSettings> {
  const read = async () => (await q.query("SELECT * FROM publish_settings WHERE client_id = $1", [clientId])).rows[0];
  const fromYaml = adapterFromOwner(cfg, clientId);
  let row = await read();
  if (!row) {
    if (!(await q.query("SELECT 1 FROM clients WHERE id = $1", [clientId])).rowCount) throw new PublishRefused("not_found", "No such client.");
    await q.query(
      "INSERT INTO publish_settings (client_id, adapter, max_per_day, max_per_week, window_start_hour, window_end_hour) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (client_id) DO NOTHING",
      [clientId, fromYaml, DEFAULT_CAPS.maxPerDay, DEFAULT_CAPS.maxPerWeek, DEFAULT_CAPS.windowStartHour, DEFAULT_CAPS.windowEndHour]);
    row = await read();
  }
  const s = toSettings(row);
  const missing = Object.entries(fromYaml).filter(([k]) => !(s.adapter as any)[k]);
  if (missing.length) {
    s.adapter = { ...s.adapter, ...Object.fromEntries(missing) };
    await q.query("UPDATE publish_settings SET adapter = $2, updated_at = now() WHERE client_id = $1", [clientId, s.adapter]);
  }
  return s;
}

/** Guardrail 7: is this URL on the client's own domain (or www. + domain), over https, on the normal port? */
export function onClientDomain(url: string, domain: string | null | undefined): boolean {
  let u: URL; try { u = new URL(url); } catch { return false; }
  const d = String(domain ?? "").toLowerCase();
  return !!d && u.protocol === "https:" && !u.port && !u.username && !u.password && (u.hostname === d || u.hostname === "www." + d);
}

/** What is missing or wrong in the site connection, in plain words. Empty when it can be used. */
export function adapterProblems(settings: Pick<PublishSettings, "adapter">, domain: string | null | undefined): string[] {
  const a = settings.adapter; const out: string[] = [];
  if (!a.platform || a.platform === "none") return ["This site isn't connected for publishing yet (config/owner.yaml: clients, publishing, platform)."];
  if (a.platform !== "netlify_git") return [`Publishing to "${a.platform}" isn't built.`];
  if (!domain) out.push("The client's domain isn't known (Data page).");
  if (!a.siteOrigin) out.push("The site's address is missing (site_origin).");
  else if (domain && !onClientDomain(a.siteOrigin, domain)) out.push(`The site's address (${a.siteOrigin}) isn't on the client's own domain. It must be https://${domain} or https://www.${domain}.`);
  else { try { const u = new URL(a.siteOrigin); if (u.origin !== a.siteOrigin) out.push("The site's address (site_origin) must be only https:// and the host name, with nothing after it."); } catch { out.push("The site's address (site_origin) isn't a web address."); } }
  if (!a.repo) out.push("The GitHub repository is missing (repo).");
  else if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(a.repo)) out.push(`The GitHub repository must be written as owner/name, not "${a.repo}".`);
  if (!a.productionBranch) out.push("The branch Netlify publishes is missing (production_branch).");
  if (!a.netlifySiteName) out.push("The Netlify project name is missing. The owner enters it on the Publishing page (it is the part before .netlify.app in the project's Netlify address).");
  if (!a.templatePage) out.push("The page new pages copy their header and footer from is missing (template_page).");
  return out;
}

/* ------------------------------------------------------------------ connector and credential */

const CREDENTIAL_KIND: Record<string, string> = { netlify_git: "github" };

export interface Reach { connector: Connector; ctx: ConnectorContext }

/** The client's connector with its own credential (the newest one), or a refusal. */
export async function reach(d: PublishDeps, q: Q, clientId: string, adapter: Partial<SiteAdapterConfig>): Promise<Reach> {
  const kind = CREDENTIAL_KIND[String(adapter.platform)];
  const row = kind ? (await q.query("SELECT id, sealed FROM client_credentials WHERE client_id = $1 AND kind = $2 ORDER BY created_at DESC, id DESC LIMIT 1", [clientId, kind])).rows[0] : null;
  if (!row) throw new PublishRefused("credential", `The access token for this site isn't stored yet (on the server: cli.js credential-set ${clientId} ${kind ?? "github"}).`);
  let credential: string;
  try { credential = open(d.mk, credentialContext(row.id), row.sealed as Sealed); }
  catch { throw new PublishRefused("credential", "The stored access token for this site can't be opened with the current master key. Store it again."); }
  const clean = (m: string) => m.split(credential).join("[redacted]");
  const raw = d.connectorFor(adapter.platform as SiteAdapterConfig["platform"]);
  // Every error that leaves the connector goes through one place that takes the credential out of it.
  const connector = new Proxy(raw, {
    get(t, p, r) {
      const f = Reflect.get(t, p, r);
      if (typeof f !== "function") return f;
      return async (...args: unknown[]) => {
        try { return await f.apply(t, args); }
        catch (e: any) { const err: any = new Error(clean(String(e?.message ?? e)).slice(0, 500)); err.status = e?.status; throw err; }
      };
    },
  });
  return { connector, ctx: { clientId, adapter: adapter as SiteAdapterConfig, credential, log: (m) => logOf(d)(clean(m)) } };
}

/* ------------------------------------------------------------------ publications */

/** One file of a publish: what was there when it was rendered and what will be there. null = no such file. */
export interface FilePlan { path: string; before: string | null; after: string | null; beforeSha256: string | null; afterSha256: string | null }
/**
 * Kept in publications.draft under "machine", beside the connector's own state. Never handed to
 * pages or to the connector (it holds whole files). `ref` is the draft the owner is shown.
 */
export interface Machine {
  ref: string | null; files: FilePlan[];
  /** Every site file the renderer was given: path to content hash (null = did not exist). */
  sources: Record<string, string | null>;
  /** What the live page must show; null when the address must be gone (rollback of a new page). */
  expected: ExpectedLive | null;
  currentUrl: string | null;
}

export const PUB_COLS = `id, client_id, asset_id, kind, counts_toward_caps, status, target_url, target_path, content_sha256, rendered_sha256, (draft - 'machine') AS draft, preview_url,
  live_before_sha256, rollback_of, canary, error, created_by, created_at, authorized_at, published_at, verified_at, result`;
export const toPublication = (r: any): Publication => ({
  id: Number(r.id), clientId: r.client_id, assetId: r.asset_id, kind: r.kind, countsTowardCaps: r.counts_toward_caps, status: r.status,
  targetUrl: r.target_url, targetPath: r.target_path, contentSha256: r.content_sha256, renderedSha256: r.rendered_sha256, draft: r.draft, previewUrl: r.preview_url,
  liveBeforeSha256: r.live_before_sha256, rollbackOf: r.rollback_of == null ? null : Number(r.rollback_of), canary: r.canary, error: r.error, createdBy: r.created_by,
  createdAt: iso(r.created_at)!, authorizedAt: iso(r.authorized_at), publishedAt: iso(r.published_at), verifiedAt: iso(r.verified_at), result: r.result,
});

export async function getPublication(q: Q, clientId: string, id: number, lock = false): Promise<Publication | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const r = await q.query(`SELECT ${PUB_COLS} FROM publications WHERE id = $1 AND client_id = $2${lock ? " FOR UPDATE" : ""}`, [id, clientId]);
  return r.rowCount ? toPublication(r.rows[0]) : null;
}
export async function listPublications(q: Q, clientId: string, f: { assetId?: string } = {}): Promise<Publication[]> {
  const r = await q.query(`SELECT ${PUB_COLS} FROM publications WHERE client_id = $1 AND ($2::text IS NULL OR asset_id = $2) ORDER BY id DESC LIMIT 200`, [clientId, f.assetId ?? null]);
  return r.rows.map(toPublication);
}
export async function machineOf(q: Q, p: Pick<Publication, "id" | "clientId">): Promise<Machine> {
  const m = (await q.query("SELECT draft->'machine' AS m FROM publications WHERE id = $1 AND client_id = $2", [p.id, p.clientId])).rows[0]?.m;
  return { ref: m?.ref ?? null, files: Array.isArray(m?.files) ? m.files : [], sources: m?.sources ?? {}, expected: m?.expected ?? null, currentUrl: m?.currentUrl ?? null };
}
/** The connector's own state, without what the machine added. */
export function connectorState(p: Pick<Publication, "draft">): Record<string, unknown> {
  const { renderer: _r, machine: _m, ...state } = (p.draft ?? {}) as Record<string, unknown>;
  return state;
}

export const contentHash = (s: LiveState | undefined): string | null => (!s || !s.exists ? null : s.content != null ? sha256(s.content) : s.sha256);
/** What an authorization binds for a rollback, which has no rendered page: the exact files it restores. */
export const filesSha = (files: Array<{ path: string; content: string | null }>): string =>
  sha256(JSON.stringify(files.map((f) => [f.path, f.content == null ? null : sha256(f.content)] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1))));

/* ------------------------------------------------------------------ people */

/** Who is asking, taken from the signed-in web session. Jobs, agents and tokens have none. */
export interface OwnerSession { userId: string; twofaAt: string | Date | null | undefined; via: "web" | (string & {}) }
const CLOCK_SKEW_MS = 60_000;

export async function isActiveOwner(q: Q, userId: string | null | undefined): Promise<boolean> {
  return !!userId && !!(await q.query("SELECT 1 FROM users WHERE id = $1 AND role = 'owner' AND NOT disabled", [userId])).rowCount;
}
/** Guardrail 3(d): an active owner, in the web app, with two-step sign-in in the last 12 hours. Returns the 2FA time. */
export async function requireOwnerSession(d: PublishDeps, s: OwnerSession | null | undefined): Promise<Date> {
  if (!s || s.via !== "web") throw new PublishRefused("not_web", "Only a person signed in to the web app can do this.");
  if (!(await isActiveOwner(d.sys, s.userId))) throw new PublishRefused("not_owner", "Only an active owner can do this.");
  const now = nowOf(d).getTime(); const t = s.twofaAt ? new Date(s.twofaAt).getTime() : NaN;
  if (!Number.isFinite(t) || t > now + CLOCK_SKEW_MS || now - t > TWOFA_FRESH_MS) throw new PublishRefused("stale_2fa", "This needs a two-step code entered within the last 12 hours. Confirm it's you, then try again.");
  return new Date(t);
}

/** Runs an action; a refusal is written to the audit log (outside any transaction, so it stays) and passed on. */
export async function auditRefusals<T>(d: PublishDeps, a: { what: string; clientId: string | null; target: string; session?: OwnerSession | null; userId?: string | null }, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) {
    if (e instanceof PublishRefused) {
      const web = !a.session || a.session.via === "web";
      // The client id came from the caller and may not exist; audit_log keeps it as text.
      await audit(d.sys, { actorType: web ? "user" : "agent", actorId: a.session?.userId ?? a.userId ?? null, action: "publish.refused", clientId: a.clientId, target: a.target, reason: `${e.code}: ${e.message}`.slice(0, 500), inputs: { what: a.what, via: a.session?.via } });
    }
    throw e;
  }
}
