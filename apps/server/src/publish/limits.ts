/**
 * How fast a site may be published to (build prompt section 7): caps per local day and ISO week,
 * the fleet cap, the publish window and the canary rule. All times are in the machine's
 * timezone (cfg.timezone) and every function takes the clock from its caller.
 */
import type pg from "pg";
import type { Config } from "../config.js";
import { withTx } from "../db/client.js";
import { audit } from "../repo/audit.js";
import { auditRefusals, DEFAULT_CAPS, getPublishSettings, nowOf, PublishRefused, requireOwnerSession, type OwnerSession, type PublishDeps, type PublishSettings } from "./settings.js";
import type { GateRefusal, Publication, Q } from "./types.js";

/** From the domain's first publish; until then and during it the starting caps can't be raised without an override. */
export const RAMP_DAYS = 14;
export const RAISED_PER_DAY = 4;
/** Even an override stops here: a number typed wrong shouldn't open the gates. */
export const OVERRIDE_PER_DAY = 50;
export const FLEET_DEFAULT = 8;
export const FLEET_MAX = 20;
export const FLEET_RAISE_DOMAINS = 6;
const DAY_MS = 86_400_000;

/* ------------------------------------------------------------------ window */

const localHour = (t: Date, tz: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(t));
type Window = Pick<PublishSettings, "windowStartHour" | "windowEndHour">;
export const windowOpen = (s: Window, now: Date, tz: string): boolean => { const h = localHour(now, tz); return h >= s.windowStartHour && h < s.windowEndHour; };
/** The next time the window opens; null while it is open. Walks in quarter hours, so clock changes need no special case. */
export function nextOpenAt(s: Window, now: Date, tz: string): string | null {
  if (windowOpen(s, now, tz)) return null;
  const step = 15 * 60_000;
  for (let t = Math.ceil((now.getTime() + 1) / step) * step, end = t + 3 * DAY_MS; t < end; t += step) if (windowOpen(s, new Date(t), tz)) return new Date(t).toISOString();
  return null;
}

/* ------------------------------------------------------------------ counting */

/** Publishes that count, by local day and ISO week. One that is being published right now already holds its place. */
async function used(q: Q, clientId: string | null, now: Date, tz: string): Promise<{ day: number; week: number }> {
  const r = await q.query(
    `WITH p AS (SELECT CASE WHEN status = 'publishing' THEN $2::timestamptz ELSE published_at END AT TIME ZONE $3 AS t FROM publications
                 WHERE counts_toward_caps AND ($1::text IS NULL OR client_id = $1) AND (published_at IS NOT NULL OR status = 'publishing')),
          n AS (SELECT $2::timestamptz AT TIME ZONE $3 AS t)
     SELECT count(*) FILTER (WHERE date_trunc('day', p.t) = date_trunc('day', n.t))::int AS day,
            count(*) FILTER (WHERE date_trunc('week', p.t) = date_trunc('week', n.t))::int AS week FROM p, n`, [clientId, now.toISOString(), tz]);
  return r.rows[0];
}
async function verifiedDomains(sys: Q): Promise<number> {
  return Number((await sys.query("SELECT count(DISTINCT client_id)::int AS n FROM publications WHERE status = 'verified' AND kind <> 'rollback'")).rows[0].n);
}
/** The fleet cap in force: owner.yaml's, unless the owner set another one. A raise counts only with 6 or more proven domains. */
export async function fleetCap(sys: Q, cfg: Config): Promise<number> {
  const y = Number(cfg.owner?.fleet_cap_per_day);
  const base = Math.min(FLEET_MAX, Number.isInteger(y) && y >= 0 ? y : FLEET_DEFAULT);
  const v = Number((await sys.query("SELECT data FROM settings WHERE id = 'publishing'")).rows[0]?.data?.fleetCapPerDay ?? NaN);
  if (!Number.isInteger(v) || v < 0) return base;
  return v <= base || (await verifiedDomains(sys)) >= FLEET_RAISE_DOMAINS ? Math.min(FLEET_MAX, v) : base;
}

/* ------------------------------------------------------------------ canary */

/** While a domain has no verified publication, its next one is the canary. */
export async function needsCanary(q: Q, clientId: string): Promise<boolean> {
  return !(await q.query("SELECT 1 FROM publications WHERE client_id = $1 AND status = 'verified' AND kind <> 'rollback' LIMIT 1", [clientId])).rowCount;
}
/** Another publication of an unproven domain that has to finish first (for `self`: only ones ahead of it in the queue). */
export async function canaryInFlight(q: Q, clientId: string, self?: Pick<Publication, "id" | "authorizedAt">): Promise<number | null> {
  if (!(await needsCanary(q, clientId))) return null;
  const r = await q.query(
    `SELECT id FROM publications WHERE client_id = $1 AND kind <> 'rollback' AND id IS DISTINCT FROM $2::bigint
        AND (status IN ('publishing', 'published') OR (status = 'authorized' AND ($2::bigint IS NULL OR (authorized_at, id) < ($3::timestamptz, $2::bigint)))) ORDER BY id LIMIT 1`,
    [clientId, self?.id ?? null, self?.authorizedAt ?? null]);
  return r.rowCount ? Number(r.rows[0].id) : null;
}

/* ------------------------------------------------------------------ what the gate asks */

/** Reasons to wait. A rollback never waits. `tx` must see every client (fleet cap). */
export async function waitingReasons(tx: Q, cfg: Config, s: PublishSettings, p: Publication, now: Date): Promise<GateRefusal[]> {
  if (p.kind === "rollback") return [];
  const out: GateRefusal[] = [];
  if (!windowOpen(s, now, cfg.timezone)) out.push({ code: "outside_window", message: `Publishing happens between ${s.windowStartHour}:00 and ${s.windowEndHour}:00. It goes out when the window opens.` });
  if (p.countsTowardCaps) {
    const mine = await used(tx, p.clientId, now, cfg.timezone);
    if (mine.day >= s.maxPerDay) out.push({ code: "cap_day", message: `This site's limit of ${s.maxPerDay} a day is reached. It goes out on the next day with room.` });
    if (mine.week >= s.maxPerWeek) out.push({ code: "cap_week", message: `This site's limit of ${s.maxPerWeek} a week is reached. It goes out next week.` });
    const fleet = await fleetCap(tx, cfg);
    if ((await used(tx, null, now, cfg.timezone)).day >= fleet) out.push({ code: "fleet_cap", message: `The limit of ${fleet} a day across all sites is reached.` });
  }
  const first = await canaryInFlight(tx, p.clientId, p);
  if (first) out.push({ code: "canary_pending", message: `This site's first publish (number ${first}) has to be live and checked before the next one.` });
  return out;
}

export interface CapsStatus {
  day: { used: number; max: number }; week: { used: number; max: number }; fleet: { used: number; max: number };
  windowOpen: boolean; nextOpenAt: string | null; canaryPending: boolean; breaker: "green" | "tripped";
}
export async function capsStatus(q: Q, sys: Q, cfg: Config, clientId: string, now: Date): Promise<CapsStatus> {
  const s = await getPublishSettings(q, cfg, clientId);
  const mine = await used(q, clientId, now, cfg.timezone);
  return {
    day: { used: mine.day, max: s.maxPerDay }, week: { used: mine.week, max: s.maxPerWeek },
    fleet: { used: (await used(sys, null, now, cfg.timezone)).day, max: await fleetCap(sys, cfg) },
    windowOpen: windowOpen(s, now, cfg.timezone), nextOpenAt: nextOpenAt(s, now, cfg.timezone),
    canaryPending: (await canaryInFlight(q, clientId)) !== null, breaker: s.breaker,
  };
}

/* ------------------------------------------------------------------ changing the caps (owner, 2FA) */

const whole = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new PublishRefused("bad_input", `${what} must be a whole number from ${min} to ${max}.`);
  return v;
};

/**
 * The owner enters the site's Netlify project name (the part before .netlify.app). It only tells the
 * machine where a pull request's Deploy Preview is; where pages are published (the repository and the
 * live branch) comes from config/owner.yaml and can't be changed here. Refused while a publish is under way.
 */
export async function setNetlifySiteName(d: PublishDeps, q: pg.Pool, a: { clientId: string; session: OwnerSession; name: string }): Promise<PublishSettings> {
  return auditRefusals(d, { what: "netlify project name", clientId: a.clientId, target: "publish_settings", session: a.session }, async () => {
    await requireOwnerSession(d, a.session);
    const name = String(a.name ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\.netlify\.app\/?$/, "");
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name) || name.includes("--")) throw new PublishRefused("bad_input", "That doesn't look like a Netlify project name. It is the part before .netlify.app: small letters, numbers and single hyphens.");
    return withTx(q, async (tx) => {
      await getPublishSettings(tx, d.cfg, a.clientId);
      await tx.query("SELECT 1 FROM publish_settings WHERE client_id = $1 FOR UPDATE", [a.clientId]);
      const was = await getPublishSettings(tx, d.cfg, a.clientId);
      if (was.adapter.platform !== "netlify_git") throw new PublishRefused("bad_input", "This site isn't published through Netlify.");
      const busy = (await tx.query("SELECT 1 FROM publications WHERE client_id = $1 AND status IN ('preparing', 'preview_ready', 'authorized', 'publishing') LIMIT 1", [a.clientId])).rowCount;
      if (busy && was.adapter.netlifySiteName) throw new PublishRefused("busy", "A preview or a publish is under way for this site. Change the name once it has finished or been cancelled.");
      await tx.query("UPDATE publish_settings SET adapter = adapter || jsonb_build_object('netlifySiteName', $2::text), updated_at = now() WHERE client_id = $1", [a.clientId, name]);
      await audit(tx, { actorType: "user", actorId: a.session.userId, action: "publish.netlify_site_name", clientId: a.clientId, target: "publish_settings", approvedBy: a.session.userId, inputs: { name }, outputs: { before: was.adapter.netlifySiteName ?? null } });
      return getPublishSettings(tx, d.cfg, a.clientId);
    });
  });
}

export async function setCaps(d: PublishDeps, q: pg.Pool, a: { clientId: string; session: OwnerSession; maxPerDay: number; maxPerWeek: number; windowStartHour: number; windowEndHour: number; override?: boolean }): Promise<PublishSettings> {
  return auditRefusals(d, { what: "caps", clientId: a.clientId, target: "publish_settings", session: a.session }, async () => {
    await requireOwnerSession(d, a.session);
    const day = whole(a.maxPerDay, 0, OVERRIDE_PER_DAY, "The daily limit"); const week = whole(a.maxPerWeek, 0, OVERRIDE_PER_DAY * 7, "The weekly limit");
    const start = whole(a.windowStartHour, 0, 23, "The first hour"); const end = whole(a.windowEndHour, 1, 24, "The last hour");
    if (end <= start) throw new PublishRefused("bad_input", "The window must end after it starts.");
    return withTx(q, async (tx) => {
      await getPublishSettings(tx, d.cfg, a.clientId);
      await tx.query("SELECT 1 FROM publish_settings WHERE client_id = $1 FOR UPDATE", [a.clientId]);
      const was = await getPublishSettings(tx, d.cfg, a.clientId);
      const ramp = !was.firstPublishAt || nowOf(d).getTime() - Date.parse(was.firstPublishAt) < RAMP_DAYS * DAY_MS;
      const dayLimit = ramp || was.breaker !== "green" ? DEFAULT_CAPS.maxPerDay : RAISED_PER_DAY;
      // Only a raise needs permission: saving the window shouldn't fail because of a cap an earlier override allowed.
      const raised = (day > was.maxPerDay && day > dayLimit) || (week > was.maxPerWeek && week > DEFAULT_CAPS.maxPerWeek);
      if (raised && a.override !== true) {
        throw new PublishRefused("cap_too_high", `Without an override the limits are ${dayLimit} a day and ${DEFAULT_CAPS.maxPerWeek} a week${ramp ? ` (up to ${RAISED_PER_DAY} a day ${RAMP_DAYS} days after the first publish)` : was.breaker !== "green" ? " while publishing is paused by the circuit breaker" : ""}.`);
      }
      await tx.query("UPDATE publish_settings SET max_per_day = $2, max_per_week = $3, window_start_hour = $4, window_end_hour = $5, updated_at = now() WHERE client_id = $1", [a.clientId, day, week, start, end]);
      await audit(tx, {
        actorType: "user", actorId: a.session.userId, action: "publish.caps", clientId: a.clientId, target: "publish_settings", approvedBy: a.session.userId,
        inputs: { maxPerDay: day, maxPerWeek: week, windowStartHour: start, windowEndHour: end, override: raised },
        outputs: { before: { maxPerDay: was.maxPerDay, maxPerWeek: was.maxPerWeek, windowStartHour: was.windowStartHour, windowEndHour: was.windowEndHour } },
      });
      return getPublishSettings(tx, d.cfg, a.clientId);
    });
  });
}

/** The limit across all sites. Above owner.yaml's number only once 6 or more domains have a verified page, and never above 20. */
export async function setFleetCap(d: PublishDeps, a: { session: OwnerSession; max: number }): Promise<number> {
  return auditRefusals(d, { what: "fleet cap", clientId: null, target: "settings/publishing", session: a.session }, async () => {
    await requireOwnerSession(d, a.session);
    const max = whole(a.max, 0, FLEET_MAX, "The limit across all sites");
    return withTx(d.sys, async (tx) => {
      const before = await fleetCap(tx, d.cfg);
      const y = Number(d.cfg.owner?.fleet_cap_per_day); const base = Number.isInteger(y) && y >= 0 ? y : FLEET_DEFAULT;
      const n = await verifiedDomains(tx);
      if (max > base && n < FLEET_RAISE_DOMAINS) throw new PublishRefused("cap_too_high", `The limit across all sites stays at ${base} a day until ${FLEET_RAISE_DOMAINS} sites have a page that is live and checked. There ${n === 1 ? "is" : "are"} ${n} now.`);
      await tx.query("INSERT INTO settings (id, data) VALUES ('publishing', $1) ON CONFLICT (id) DO UPDATE SET data = settings.data || EXCLUDED.data, version = settings.version + 1, updated_at = now()", [{ fleetCapPerDay: max }]);
      await audit(tx, { actorType: "user", actorId: a.session.userId, action: "publish.fleet_cap", target: "settings/publishing", approvedBy: a.session.userId, inputs: { max }, outputs: { before } });
      return max;
    });
  });
}
