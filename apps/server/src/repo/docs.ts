/**
 * Document repository: the only code that reads or writes v2-shaped documents.
 *
 * Isolation: every client-owned document is stored with its client_id, derived on write from
 * the document itself (never trusted from the URL alone), and every per-client read takes a
 * clientId. Phase 1b adds per-user access checks and database-level tests on top of this.
 *
 * Server-owned keyword fields: `status`, `assetId` and `bestScore` on a client's keywords are
 * set by the pipeline (in the worker) and by the keyword endpoints. A browser saving a client
 * document can't overwrite them, because its copy may be seconds out of date while a job
 * finishes in the background.
 */
import type pg from "pg";
import { withTx } from "../db/client.js";

export const COLLECTIONS = ["clients", "assets", "pages", "metrics", "audits", "settings"] as const;
export type Collection = (typeof COLLECTIONS)[number];
export const SERVER_OWNED_KEYWORD_FIELDS = ["status", "assetId", "bestScore"] as const;
const SETTINGS_IDS = new Set(["house"]); // "runner" is written only through the runner endpoints

export class DocError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface DocRow { id: string; data: any; version: number; updatedAt: string }

const isCollection = (c: string): c is Collection => (COLLECTIONS as readonly string[]).includes(c);
const ID_RE = /^[A-Za-z0-9_.:@+~-][A-Za-z0-9_.:@+~/-]{0,199}$/;

function stripId(o: any): any { if (!o || typeof o !== "object" || Array.isArray(o)) return o; const { id, ...rest } = o; return rest; }

/** client_id for a document; throws if a client-owned document doesn't name its client. */
function clientIdFor(col: Collection, id: string, data: any): string | null {
  if (col === "settings") return null;
  if (col === "clients") return id;
  const cid = data?.clientId ?? (col === "audits" ? id : undefined);
  if (typeof cid !== "string" || !cid) throw new DocError(400, `${col} document must carry clientId`);
  return cid;
}

export function mergeServerOwnedKeywordFields(incoming: any, current: any): any {
  if (!incoming || !Array.isArray(incoming.keywords) || !current || !Array.isArray(current.keywords)) return incoming;
  const byId = new Map(current.keywords.filter((k: any) => k && k.id).map((k: any) => [k.id, k]));
  const keywords = incoming.keywords.map((k: any) => {
    const cur: any = k && k.id ? byId.get(k.id) : null;
    if (!cur) return k;
    const out = { ...k };
    for (const f of SERVER_OWNED_KEYWORD_FIELDS) { if (f in cur) out[f] = cur[f]; else delete out[f]; }
    return out;
  });
  return { ...incoming, keywords };
}

export async function getState(pool: pg.Pool, since?: string): Promise<{ serverTime: string; docs: Record<Collection, DocRow[]>; deleted: Array<{ collection: string; id: string }> }> {
  const serverTime = (await pool.query("SELECT now() AS t")).rows[0].t.toISOString();
  const docs = {} as Record<Collection, DocRow[]>;
  for (const col of COLLECTIONS) {
    const where = col === "settings" ? `WHERE id = 'house'${since ? " AND updated_at > $1" : ""}` : since ? "WHERE updated_at > $1" : "";
    const r = await pool.query(`SELECT id, data, version, updated_at FROM ${col} ${where} ORDER BY id`, since ? [since] : []);
    docs[col] = r.rows.map((x) => ({ id: x.id, data: x.data, version: x.version, updatedAt: x.updated_at.toISOString() }));
  }
  const deleted = since ? (await pool.query("SELECT collection, doc_id FROM tombstones WHERE deleted_at > $1 ORDER BY id", [since])).rows.map((x) => ({ collection: x.collection, id: x.doc_id })) : [];
  return { serverTime, docs, deleted };
}

export async function putDoc(pool: pg.Pool, col: string, id: string, raw: any): Promise<DocRow> {
  return withTx(pool, (c) => putDocTx(c, col, id, raw));
}

/** putDoc inside a transaction the caller already holds (used by the importer). */
export async function putDocTx(c: pg.PoolClient, col: string, id: string, raw: any): Promise<DocRow> {
  if (!isCollection(col)) throw new DocError(404, "unknown collection");
  if (!ID_RE.test(id)) throw new DocError(400, "invalid id");
  if (col === "settings" && !SETTINGS_IDS.has(id)) throw new DocError(400, "unknown settings document");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new DocError(400, "body must be a JSON object");
  let data = stripId(raw);
  if (JSON.stringify(data).length > 2_000_000) throw new DocError(413, "document too large");
  const clientId = clientIdFor(col, id, data);
  {
    if (clientId && col !== "clients") {
      const ok = await c.query("SELECT 1 FROM clients WHERE id = $1", [clientId]);
      if (!ok.rowCount) throw new DocError(409, "client does not exist");
    }
    const cur = await c.query(`SELECT data, version${col !== "settings" && col !== "clients" ? ", client_id" : ""} FROM ${col} WHERE id = $1 FOR UPDATE`, [id]);
    const existing = cur.rows[0];
    if (existing && clientId && col !== "clients" && existing.client_id !== clientId) throw new DocError(409, "document belongs to a different client");
    if (col === "clients" && existing) data = mergeServerOwnedKeywordFields(data, existing.data);
    const version = existing ? existing.version + 1 : 1;
    let sql: string; let params: any[];
    switch (col) {
      case "clients":
        sql = `INSERT INTO clients (id, name, data, version) VALUES ($1, $2, $3, $4)
               ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now() RETURNING updated_at`;
        params = [id, String(data.name ?? id), data, version]; break;
      case "assets":
        sql = `INSERT INTO assets (id, client_id, keyword, asset_type, status, data, version) VALUES ($1,$2,$3,$4,$5,$6,$7)
               ON CONFLICT (id) DO UPDATE SET keyword = EXCLUDED.keyword, asset_type = EXCLUDED.asset_type, status = EXCLUDED.status, data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now() RETURNING updated_at`;
        params = [id, clientId, String(data.keyword ?? ""), String(data.assetType ?? ""), String(data.status ?? ""), data, version]; break;
      case "pages":
        sql = `INSERT INTO pages (id, client_id, url, data, version) VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now() RETURNING updated_at`;
        params = [id, clientId, String(data.url ?? ""), data, version]; break;
      case "metrics":
        sql = `INSERT INTO metrics (id, client_id, kind, date, data, version) VALUES ($1,$2,$3,$4,$5,$6)
               ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, date = EXCLUDED.date, data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now() RETURNING updated_at`;
        params = [id, clientId, String(data.kind ?? ""), String(data.date ?? ""), data, version]; break;
      case "audits":
        sql = `INSERT INTO audits (id, client_id, data, version) VALUES ($1,$2,$3,$4)
               ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now() RETURNING updated_at`;
        params = [id, clientId, data, version]; break;
      case "settings":
        sql = `INSERT INTO settings (id, data, version) VALUES ($1,$2,$3)
               ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now() RETURNING updated_at`;
        params = [id, data, version]; break;
    }
    const r = await c.query(sql!, params!);
    return { id, data, version, updatedAt: r.rows[0].updated_at.toISOString() };
  }
}

export async function deleteDoc(pool: pg.Pool, col: string, id: string): Promise<void> {
  if (!isCollection(col)) throw new DocError(404, "unknown collection");
  if (col === "settings") throw new DocError(400, "settings can't be deleted");
  await withTx(pool, async (c) => {
    if (col === "clients") {
      // record tombstones for everything the cascade removes, so open browsers drop them too
      for (const child of ["assets", "pages", "metrics", "audits"]) {
        await c.query(`INSERT INTO tombstones (collection, doc_id, client_id) SELECT $1, id, client_id FROM ${child} WHERE client_id = $2`, [child, id]);
      }
    }
    const r = await c.query(`DELETE FROM ${col} WHERE id = $1 RETURNING ${col === "clients" ? "id AS client_id" : "client_id"}`, [id]);
    if (r.rowCount) await c.query("INSERT INTO tombstones (collection, doc_id, client_id) VALUES ($1, $2, $3)", [col, id, r.rows[0].client_id]);
  });
}

/* ---- reads used by the pipeline (always scoped to one client) ---- */
const rowsData = (r: pg.QueryResult) => r.rows.map((x) => ({ ...x.data, id: x.id }));

export async function loadClientWorld(pool: pg.Pool, clientId: string): Promise<{ client: any | null; settings: any | null; assets: any[]; pages: any[] }> {
  const [c, s, a, p] = await Promise.all([
    pool.query("SELECT id, data FROM clients WHERE id = $1", [clientId]),
    pool.query("SELECT id, data FROM settings WHERE id = 'house'"),
    pool.query("SELECT id, data FROM assets WHERE client_id = $1", [clientId]),
    pool.query("SELECT id, data FROM pages WHERE client_id = $1", [clientId]),
  ]);
  return { client: rowsData(c)[0] ?? null, settings: s.rows[0] ? { ...s.rows[0].data, id: "house" } : null, assets: rowsData(a), pages: rowsData(p) };
}

/**
 * Change server-owned fields on some of a client's keywords, under a row lock, without
 * touching anything else in the client document (so a concurrent profile edit isn't lost).
 */
export async function patchKeywords(pool: pg.Pool, clientId: string, patches: Array<{ id: string; set: Record<string, unknown> }>): Promise<number> {
  if (!patches.length) return 0;
  return withTx(pool, async (c) => {
    const r = await c.query("SELECT data FROM clients WHERE id = $1 FOR UPDATE", [clientId]);
    if (!r.rowCount) return 0;
    const data = r.rows[0].data;
    let n = 0;
    const byId = new Map(patches.map((p) => [p.id, p.set]));
    const keywords = (Array.isArray(data.keywords) ? data.keywords : []).map((k: any) => {
      const set = k && byId.get(k.id);
      if (!set) return k;
      n++;
      const out = { ...k };
      for (const [f, v] of Object.entries(set)) { if (v === undefined) delete out[f]; else out[f] = v; }
      return out;
    });
    if (n) await c.query("UPDATE clients SET data = jsonb_set(data, '{keywords}', $2::jsonb), version = version + 1, updated_at = now() WHERE id = $1", [clientId, JSON.stringify(keywords)]);
    return n;
  });
}

/**
 * Review scoring methods (docs/SCORING-V3.md section 8). Kept here as the server's own list
 * of values the setting may hold; the kernel exports the same pair as SCORING_VERSIONS.
 */
export type ScoringMethod = "v2" | "v3";
export const SCORING_METHODS: readonly ScoringMethod[] = ["v2", "v3"];
export const isScoringMethod = (v: unknown): v is ScoringMethod => typeof v === "string" && (SCORING_METHODS as readonly string[]).includes(v);

export interface RunnerSettings { target: number; maxRounds: number; scoring: ScoringMethod }

/** settings.runner: the score target, rounds, and the scoring method (absent or unknown = "v2"). */
export async function getRunnerSettings(pool: pg.Pool): Promise<RunnerSettings> {
  const r = await pool.query("SELECT data FROM settings WHERE id = 'runner'");
  const d = r.rows[0]?.data ?? {};
  const target = Number(d.target), maxRounds = Number(d.maxRounds);
  return {
    target: target >= 8 && target <= 10 ? target : 8.0,
    maxRounds: maxRounds >= 1 && maxRounds <= 5 ? Math.round(maxRounds) : 3,
    scoring: isScoringMethod(d.scoring) ? d.scoring : "v2",
  };
}

/**
 * Set settings.runner.scoring only, leaving target, maxRounds and anything else in the document
 * as they are. Returns the method before and after (read under a row lock, so the audit entry
 * the caller writes names the real previous value). The caller writes the audit entry.
 */
export async function setRunnerScoring(sys: pg.Pool, scoring: ScoringMethod): Promise<{ from: ScoringMethod; to: ScoringMethod; changed: boolean }> {
  if (!isScoringMethod(scoring)) throw new DocError(400, "unknown scoring method");
  return withTx(sys, async (c) => {
    const cur = await c.query("SELECT data FROM settings WHERE id = 'runner' FOR UPDATE");
    const from: ScoringMethod = isScoringMethod(cur.rows[0]?.data?.scoring) ? cur.rows[0].data.scoring : "v2";
    if (!cur.rowCount) {
      await c.query("INSERT INTO settings (id, data) VALUES ('runner', $1) ON CONFLICT (id) DO NOTHING", [{ target: 8.0, maxRounds: 3, scoring }]);
    } else if (cur.rows[0].data?.scoring !== scoring) {
      await c.query("UPDATE settings SET data = data || jsonb_build_object('scoring', $1::text), version = version + 1, updated_at = now() WHERE id = 'runner'", [scoring]);
    }
    return { from, to: scoring, changed: from !== scoring };
  });
}
