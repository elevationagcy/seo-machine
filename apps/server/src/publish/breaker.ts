/**
 * The circuit breaker (build prompt section 7). If a third of a site's recent pages are not
 * getting into Google's index, publishing more of them makes it worse, so publishing stops
 * until the owner has looked. Evaluated after each day's inspections and inside the gate.
 */
import type pg from "pg";
import type { Alerter } from "../alerts.js";
import { withTx } from "../db/client.js";
import { audit } from "../repo/audit.js";
import { auditRefusals, getPublishSettings, iso, nowOf, PublishRefused, requireOwnerSession, type OwnerSession, type PublishDeps, type PublishSettings } from "./settings.js";
import type { Q } from "./types.js";

export const BREAKER_SAMPLE = 20;
export const BREAKER_AGE_DAYS = 21;
export const BREAKER_RATE = 0.33;
/** coverageState as the URL Inspection API words it (tracked_urls.coverage_state keeps it as received). */
export const NOT_INDEXED_STATES = ["Crawled - currently not indexed", "Discovered - currently not indexed", "URL is unknown to Google"];
const plain = (s: unknown) => String(s ?? "").normalize("NFKC").replace(/[\u2010-\u2015]/g, "-").replace(/\s+/g, " ").trim().toLowerCase();
const BAD = new Set(NOT_INDEXED_STATES.map(plain));

export interface BreakerResult { breaker: "green" | "tripped"; trippedNow: boolean; checked: number; notIndexed: number; urls: string[] }

/**
 * The last 20 published URLs that are at least 21 days old (all of them when there are fewer;
 * none means green). It only ever trips the breaker; resumeBreaker() is the one way back. After a
 * resume the URLs the owner had in front of them don't trip it again by themselves: it takes at
 * least one more page that isn't indexed. Otherwise the next publish would undo the resume.
 */
export async function evaluateBreaker(sys: Q, clientId: string, now: Date, o: { alerter?: Alerter | null } = {}): Promise<BreakerResult> {
  const rows = (await sys.query(
    `SELECT url, coverage_state FROM tracked_urls WHERE client_id = $1 AND published_at IS NOT NULL AND published_at <= $2::timestamptz - make_interval(days => $3)
      ORDER BY published_at DESC, url LIMIT $4`, [clientId, now.toISOString(), BREAKER_AGE_DAYS, BREAKER_SAMPLE])).rows;
  const urls = rows.filter((r) => BAD.has(plain(r.coverage_state))).map((r) => r.url as string);
  const cur = (await sys.query("SELECT breaker, breaker_detail FROM publish_settings WHERE client_id = $1", [clientId])).rows[0];
  const out: BreakerResult = { breaker: cur && cur.breaker !== "green" ? "tripped" : "green", trippedNow: false, checked: rows.length, notIndexed: urls.length, urls };
  if (!cur || out.breaker === "tripped" || !rows.length || urls.length / rows.length < BREAKER_RATE) return out;
  const accepted = new Set<string>(Array.isArray(cur.breaker_detail?.acceptedUrls) ? cur.breaker_detail.acceptedUrls : []);
  if (urls.every((u) => accepted.has(u))) return out;
  const r = await sys.query("UPDATE publish_settings SET breaker = 'tripped', breaker_at = $2, breaker_detail = $3, updated_at = now() WHERE client_id = $1 AND breaker = 'green'",
    [clientId, now.toISOString(), { checked: rows.length, notIndexed: urls.length, urls }]);
  out.breaker = "tripped"; out.trippedNow = !!r.rowCount;
  if (out.trippedNow) await audit(sys, { actorType: "system", action: "publish.breaker_tripped", clientId, outputs: { checked: rows.length, notIndexed: urls.length, urls } });
  if (out.trippedNow && o.alerter) await alertBreaker(sys, clientId, o.alerter);
  return out;
}

/** Sent once per trip, whoever noticed it. */
export async function alertBreaker(q: Q, clientId: string, alerter: Alerter | null | undefined): Promise<void> {
  if (!alerter) return;
  const r = (await q.query("SELECT breaker, breaker_at, breaker_detail FROM publish_settings WHERE client_id = $1", [clientId])).rows[0];
  if (!r || r.breaker === "green") return;
  const x = r.breaker_detail ?? {}; const urls: string[] = Array.isArray(x.urls) ? x.urls : [];
  await alerter.send("circuit_breaker", `Publishing is paused for ${clientId}`,
    `${x.notIndexed} of the last ${x.checked} published pages (21 or more days old) are not in Google's index. Nothing more is published on this site until you look at them and press Resume on the Publishing page.\n\n${urls.map((u) => "- " + u).join("\n")}`,
    { dedupeKey: `breaker:${clientId}:${iso(r.breaker_at)}`, quietHours: 24 * 365 });
}

export async function resumeBreaker(d: PublishDeps, q: pg.Pool, a: { clientId: string; session: OwnerSession }): Promise<PublishSettings> {
  return auditRefusals(d, { what: "resume breaker", clientId: a.clientId, target: "publish_settings", session: a.session }, async () => {
    await requireOwnerSession(d, a.session);
    return withTx(q, async (tx) => {
      await getPublishSettings(tx, d.cfg, a.clientId);
      const row = (await tx.query("SELECT breaker, breaker_at, breaker_detail FROM publish_settings WHERE client_id = $1 FOR UPDATE", [a.clientId])).rows[0];
      if (row.breaker === "green") throw new PublishRefused("not_tripped", "Publishing isn't paused on this site.");
      // What the owner accepts is the state now, which may be longer than the list from the day it tripped.
      const seen = await evaluateBreaker(tx, a.clientId, nowOf(d));
      const acceptedUrls = Array.from(new Set([...(Array.isArray(row.breaker_detail?.urls) ? row.breaker_detail.urls : []), ...seen.urls]));
      const at = nowOf(d).toISOString();
      await tx.query("UPDATE publish_settings SET breaker = 'green', breaker_at = $2, breaker_detail = $3, updated_at = now() WHERE client_id = $1",
        [a.clientId, at, { resumedBy: a.session.userId, resumedAt: at, trippedAt: iso(row.breaker_at), acceptedUrls }]);
      await audit(tx, { actorType: "user", actorId: a.session.userId, action: "publish.breaker_resumed", clientId: a.clientId, approvedBy: a.session.userId, inputs: { trippedAt: iso(row.breaker_at) }, outputs: { acceptedUrls } });
      return getPublishSettings(tx, d.cfg, a.clientId);
    });
  });
}
