/**
 * Phase 4: shared types for publishing (docs/PHASE-4-SPEC.md). The publish service (service.ts,
 * gate.ts) is the same for every platform; a Connector does the platform's part. Nothing here
 * talks to a network.
 */
import type pg from "pg";

/** How a client's site is published. Stored in publish_settings.adapter; seeded from config/owner.yaml clients[].publishing. */
export interface SiteAdapterConfig {
  /** "netlify_git": a static site in a GitHub repository that Netlify deploys. Others (wordpress...) come later. */
  platform: "netlify_git" | "none";
  /** The site's public origin, for example https://www.monetizebrands.com. Its host must be the client's domain or www. + domain. */
  siteOrigin: string;
  /** netlify_git: "owner/name" of the GitHub repository. */
  repo?: string;
  /** netlify_git: the branch Netlify publishes (never written to directly; only pull requests are merged into it). */
  productionBranch?: string;
  /** netlify_git: the Netlify site name (the part before .netlify.app), used to find a pull request's Deploy Preview. */
  netlifySiteName?: string;
  /** netlify_git: an existing page of the site whose head, header and footer new pages copy, for example service-seo.html. */
  templatePage?: string;
  /** netlify_git: the redirects file, for example _redirects. */
  redirectsFile?: string;
}

/** The approved content of an asset, as stored in assets.data.final. */
export interface AssetFinal {
  titleTag?: string; metaDescription?: string; slug?: string; h1?: string; primaryKeyword?: string; secondaryKeywords?: string[];
  markdown?: string; images?: Array<{ placement?: string; description?: string; altText?: string }>;
  internalLinks?: Array<{ anchor?: string; targetUrlOrPageIdea?: string }>; schema?: unknown[]; schemaNotes?: unknown;
  [k: string]: unknown;
}

/** What the live page must show, taken from the rendered page: the basis of verifyLive (build prompt 9.5). */
export interface ExpectedLive {
  url: string; title: string; metaDescription: string; h1: string; canonical: string; robots: string | null;
  /** Canonical JSON of each JSON-LD block, sorted. */
  jsonLd: string[];
  /** href of every link in the page's main content, in order. */
  links: string[];
  /** alt text of every image in the page's main content, in order. */
  imageAlts: string[];
}
export interface LiveMismatch { field: string; expected: string; found: string }

/** One file the publish changes on the platform. content null means the file is removed. */
export interface FileChange { path: string; content: string | null }

/** Everything the renderer worked out for one asset on one site. Deterministic: same inputs, same bytes. */
export interface RenderedPage {
  targetUrl: string;
  targetPath: string;
  html: string;
  renderedSha256: string;
  expected: ExpectedLive;
  /** Extra file changes that belong to this publish (a 301 line in the redirects file after a slug change). */
  extraFiles: FileChange[];
  /** Things that stop a preview being made, in plain words (a link to a page that does not exist, a placeholder, forbidden schema...). Empty when it can go ahead. */
  blockers: string[];
  /** Deterministic changes the renderer made that the owner should know about (shown beside the preview). */
  notes: string[];
}

export interface DraftRef {
  /** Opaque connector state stored in publications.draft (for git: branch, prNumber, prUrl, headSha, baseSha, files). */
  state: Record<string, unknown>;
  /** What an authorization is bound to: for git, the head commit of the pull request branch. */
  ref: string;
  /** Where a person can look at it before it is live; null while the platform is still building it. */
  previewUrl: string | null;
}

/** What a draft's preview must show before its address is given out: the page file, and the asset id in its <meta name="seo-machine-asset">. */
export interface PreviewCheck { path: string; marker: string }

export interface LiveState { exists: boolean; content: string | null; sha256: string | null; platformRef: string | null }

export interface ConnectorContext {
  clientId: string;
  adapter: SiteAdapterConfig;
  /** The client's own credential for this platform, opened from client_credentials just before use. Never logged. */
  credential: string;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

/**
 * The one interface every platform implements (build prompt section 9). A connector never decides
 * whether something may be published: service.ts calls publish/applyLiveEdit/rollback only after
 * gate.ts has passed inside one transaction.
 */
export interface Connector {
  platform: SiteAdapterConfig["platform"];
  /** Check the credential and the adapter config without changing anything. Returns problems in plain words. */
  check(ctx: ConnectorContext): Promise<string[]>;
  /** Read files of the site as they are now on the production branch (the template page, the redirects file, a page to improve). */
  readSite(ctx: ConnectorContext, paths: string[]): Promise<Record<string, LiveState>>;
  /** Put the changes somewhere not live and reviewable (git: a new branch and a pull request). */
  createDraft(ctx: ConnectorContext, a: { title: string; body: string; branchHint: string; files: FileChange[]; previewCheck?: PreviewCheck }): Promise<DraftRef>;
  /** Replace the draft's content after the asset changed (git: a new commit on the same branch). */
  updateDraft(ctx: ConnectorContext, draft: DraftRef["state"], a: { files: FileChange[] }): Promise<DraftRef>;
  /** Refresh a draft: its current ref and preview URL. Used while waiting for the preview and again at the gate. */
  getDraft(ctx: ConnectorContext, draft: DraftRef["state"]): Promise<DraftRef & { open: boolean; changedPaths: string[] }>;
  /** Abandon a draft (git: close the pull request and delete the branch). */
  discardDraft(ctx: ConnectorContext, draft: DraftRef["state"]): Promise<void>;
  /** What is live now at a path, for the live-content hash check. */
  getLive(ctx: ConnectorContext, path: string): Promise<LiveState>;
  /** Make the draft live (git: merge the pull request, only if its head is still `expectRef`). */
  publish(ctx: ConnectorContext, draft: DraftRef["state"], a: { expectRef: string; message: string }): Promise<{ result: Record<string, unknown> }>;
  /** An edit to a page that is already live. For git this is the same draft-then-merge path. */
  applyLiveEdit(ctx: ConnectorContext, draft: DraftRef["state"], a: { expectRef: string; message: string }): Promise<{ result: Record<string, unknown> }>;
  /** Put back the given earlier state of the files as a new draft, to be published through the gate like any other. */
  rollback(ctx: ConnectorContext, a: { title: string; body: string; branchHint: string; files: FileChange[]; previewCheck?: PreviewCheck }): Promise<DraftRef>;
}

export type Q = pg.Pool | pg.PoolClient;

export type PublicationStatus = "preparing" | "preview_ready" | "authorized" | "publishing" | "published" | "verified" | "mismatch" | "failed" | "cancelled" | "rolled_back";
export interface Publication {
  id: number; clientId: string; assetId: string; kind: "new" | "improve" | "rollback"; countsTowardCaps: boolean; status: PublicationStatus;
  targetUrl: string; targetPath: string; contentSha256: string; renderedSha256: string | null; draft: Record<string, unknown> | null; previewUrl: string | null;
  liveBeforeSha256: string | null; rollbackOf: number | null; canary: boolean; error: string | null; createdBy: string | null; createdAt: string;
  authorizedAt: string | null; publishedAt: string | null; verifiedAt: string | null; result: Record<string, unknown> | null;
}

/** A refusal by the publish gate. `code` is stable (tests and the UI use it); `message` is for the owner. */
export interface GateRefusal { code: string; message: string }
export type GateResult = { ok: true } | { ok: false; refusals: GateRefusal[] };
