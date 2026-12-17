/** Domain config per client (build prompt section 7), seeded from config/owner.yaml. */
import type pg from "pg";
import type { Config } from "../config.js";

export interface DomainConfig {
  clientId: string; domain: string; gscProperty: string | null; ga4PropertyId: string | null; sitemapUrl: string | null;
  locationCode: number | null; languageCode: string; device: "mobile" | "desktop"; authorityTier: string | null; ymyl: boolean;
}

const notTodo = (v: unknown) => (v === undefined || v === null || (typeof v === "string" && (v.startsWith("TODO") || v.trim() === "")) ? null : v);

function fromOwner(cfg: Config, clientId: string): Partial<DomainConfig> {
  const c = (Array.isArray(cfg.owner?.clients) ? cfg.owner.clients : []).find((x: any) => x?.id === clientId) ?? {};
  const loc = Number(notTodo(c.rank_location_code));
  return {
    domain: notTodo(c.domain) as string | null ?? undefined,
    gscProperty: notTodo(c.gsc_property) as string | null,
    ga4PropertyId: notTodo(c.ga4_property_id) != null ? String(c.ga4_property_id).replace(/^properties\//, "") : null,
    locationCode: Number.isFinite(loc) && loc > 0 ? loc : null,
    device: c.device === "desktop" ? "desktop" : "mobile",
    authorityTier: notTodo(c.authority_tier) as string | null,
    ymyl: c.ymyl === true,
  };
}

const rowTo = (r: any): DomainConfig => ({
  clientId: r.client_id, domain: r.domain, gscProperty: r.gsc_property, ga4PropertyId: r.ga4_property_id, sitemapUrl: r.sitemap_url,
  locationCode: r.location_code, languageCode: r.language_code, device: r.device === "desktop" ? "desktop" : "mobile", authorityTier: r.authority_tier, ymyl: r.ymyl,
});

/** The client's domain config; created from owner.yaml (or the client's website field) the first time. */
export async function getDomain(q: pg.Pool, cfg: Config, clientId: string): Promise<DomainConfig | null> {
  const r = await q.query("SELECT * FROM domains WHERE client_id = $1", [clientId]);
  if (r.rowCount) return rowTo(r.rows[0]);
  const c = await q.query("SELECT data FROM clients WHERE id = $1", [clientId]);
  if (!c.rowCount) return null;
  const o = fromOwner(cfg, clientId);
  const site = String(c.rows[0].data?.website ?? c.rows[0].data?.url ?? "");
  const domain = (o.domain ?? site.replace(/^https?:\/\//, "").replace(/\/.*$/, "")).replace(/:\d+$/, "").replace(/^www\./, "").toLowerCase();
  if (!domain) return null;
  await q.query(
    `INSERT INTO domains (client_id, domain, gsc_property, ga4_property_id, location_code, device, authority_tier, ymyl)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (client_id) DO NOTHING`,
    [clientId, domain, o.gscProperty ?? null, o.ga4PropertyId ?? null, o.locationCode ?? null, o.device ?? "mobile", o.authorityTier ?? null, !!o.ymyl]);
  return rowTo((await q.query("SELECT * FROM domains WHERE client_id = $1", [clientId])).rows[0]);
}

export async function updateDomain(q: pg.Pool, clientId: string, patch: Partial<Pick<DomainConfig, "gscProperty" | "ga4PropertyId" | "sitemapUrl" | "locationCode" | "device" | "languageCode">>): Promise<void> {
  const cols: string[] = []; const vals: any[] = [clientId];
  const map: Record<string, string> = { gscProperty: "gsc_property", ga4PropertyId: "ga4_property_id", sitemapUrl: "sitemap_url", locationCode: "location_code", device: "device", languageCode: "language_code" };
  for (const [k, v] of Object.entries(patch)) { if (v === undefined || !map[k]) continue; vals.push(v === "" ? null : v); cols.push(`${map[k]} = $${vals.length}`); }
  if (!cols.length) return;
  await q.query(`UPDATE domains SET ${cols.join(", ")}, updated_at = now() WHERE client_id = $1`, vals);
}

/** Validates a Search Console property string: "sc-domain:example.com" or "https://example.com/". */
export function validGscProperty(p: string): boolean {
  return /^sc-domain:[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(p) || /^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?\/$/i.test(p);
}
