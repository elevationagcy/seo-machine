/**
 * The Data page (Phase 2): for each client you can see, its measurement setup and results.
 *   - Setup: Search Console property, GA4 property ID, sitemap, rank location and device (owner)
 *   - Each connector: status, last sync, last error, "Test connection" (owner or editor)
 *   - "Sync now" and "Take baseline" (owner)
 *   - Daily views: index status, ranks, key events, Core Web Vitals, data spend
 *   - Facts to add to the profile: the [ADD: ...] placeholders and reviewer missing facts, grouped (src/profile-gaps.ts)
 * Plain server-rendered HTML forms, like the Account page. Everything here only READS from
 * Google and DataForSEO; nothing on a live site can be changed from this page.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Config } from "../config.js";
import type { Alerter } from "../alerts.js";
import { audit } from "../repo/audit.js";
import { clientStatus } from "../clients.js";
import { getBudgets, dataMonthSpend } from "../budgets.js";
import { esc, msg, page } from "../web/pages.js";
import { getDomain, updateDomain, validGscProperty } from "../data/domains.js";
import { dataDeps, type DataClients } from "../data/factory.js";
import { CONNECTOR_LABELS, testConnector, type ConnectorKind } from "../data/sync.js";
import { latestBaseline, startBaseline, baselinePrerequisites } from "../data/baseline.js";
import { INSPECTION_DAILY_LIMIT, quotaUsed, pacificDate } from "../data/sync.js";
import { profileGaps, type ProfileGaps } from "../profile-gaps.js";

export interface DataRouteDeps {
  cfg: Config; sys: pg.Pool; redis: Redis | null; alerter: Alerter | null; data: DataClients;
  who: (req: FastifyRequest) => { actorType: "user"; actorId: string | null; ip: string };
}

const KINDS: ConnectorKind[] = ["gsc", "inspection", "sitemap", "ga4", "pagespeed", "ranks"];
const usd = (n: number) => "$" + Number(n).toFixed(2);
const when = (t: any) => (t ? new Date(t).toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" }) : "never");
const CLIENT_RE = /^[A-Za-z0-9_.:@+~-]{1,100}$/;

const STATUS_TEXT: Record<string, string> = { ok: "OK", error: "Error", paused: "Paused (budget)", not_set_up: "Not set up" };

export function registerDataRoutes(app: FastifyInstance, d: DataRouteDeps) {
  const role = (req: FastifyRequest) => req.auth.user!.role;
  /** Loads a client through the request's own scope, so a client you can't see is a 404. */
  const visible = async (req: FastifyRequest, id: string) => {
    if (!CLIENT_RE.test(id)) return null;
    const r = await req.db.query("SELECT id, name FROM clients WHERE id = $1", [id]);
    return r.rowCount ? (r.rows[0] as { id: string; name: string }) : null;
  };
  const deps = (req: FastifyRequest) => dataDeps(d.cfg, req.db, d.sys, d.data, d.alerter);

  app.get<{ Querystring: { client?: string; ok?: string; err?: string; test?: string; testok?: string; loc?: string } }>("/data", async (req, reply) => {
    const user = req.auth.user!;
    const list = (await req.db.query("SELECT id, name FROM clients ORDER BY name")).rows as Array<{ id: string; name: string }>;
    if (!list.length) return reply.type("text/html").send(page("Data", `<div class="panel"><h1>Data</h1><p>No clients.</p></div>`, { user }));
    const sel = list.find((c) => c.id === req.query.client) ?? list.find((c) => clientStatus(d.cfg, c.id) === "active") ?? list[0];
    const tabs = `<nav class="tabs small" style="margin-bottom:12px">${list.map((c) => c.id === sel.id ? `<strong>${esc(c.name)}</strong>` : `<a href="/data?client=${encodeURIComponent(c.id)}">${esc(c.name)}</a>`).join(" · ")} · <a href="/">Back to the machine</a></nav>`;
    const body = tabs
      + msg(req.query.err) + msg(req.query.ok, "ok")
      + (req.query.test ? msg(req.query.test, req.query.testok === "1" ? "ok" : "err") : "")
      + await clientSection(req, sel, req.query.loc);
    return reply.type("text/html").header("cache-control", "no-store").send(page("Data", body, { user }));
  });

  async function clientSection(req: FastifyRequest, c: { id: string; name: string }, locQuery?: string): Promise<string> {
    const isOwner = role(req) === "owner"; const canTest = role(req) !== "viewer";
    const q = req.db; const dd = deps(req);
    const dormant = clientStatus(d.cfg, c.id) === "dormant";
    const dom = await getDomain(q, d.cfg, c.id);
    if (!dom) return `<div class="panel"><h1>${esc(c.name)}</h1><p>This client has no website domain yet.</p></div>` + await factsPanel(req, c.id);
    const base = `/data/${encodeURIComponent(c.id)}`;
    const conns = new Map((await q.query("SELECT * FROM connectors WHERE client_id = $1", [c.id])).rows.map((r) => [r.kind, r]));
    const out: string[] = [];

    out.push(`<div class="panel"><h1>${esc(c.name)} <span class="muted small">${esc(dom.domain)}</span></h1>${dormant ? `<p class="msg err">Dormant: nothing is synced for this client until you activate it in config/owner.yaml.</p>` : ""}
      <form method="post" action="${base}/domain"><div class="row">
        <div><label>Search Console property</label><input type="text" name="gscProperty" placeholder="sc-domain:${esc(dom.domain)}" value="${esc(dom.gscProperty ?? "")}" ${isOwner ? "" : "disabled"}><div class="small muted">Domain property: sc-domain:${esc(dom.domain)}. URL-prefix: https://${esc(dom.domain)}/ (with the slash).</div></div>
        <div><label>GA4 property ID</label><input type="text" name="ga4PropertyId" inputmode="numeric" placeholder="123456789" value="${esc(dom.ga4PropertyId ?? "")}" ${isOwner ? "" : "disabled"}><div class="small muted">GA4 Admin → Property details. A number.</div></div>
      </div><div class="row">
        <div><label>Sitemap URL (optional)</label><input type="text" name="sitemapUrl" placeholder="found automatically" value="${esc(dom.sitemapUrl ?? "")}" ${isOwner ? "" : "disabled"}></div>
        <div><label>Rank device</label><select name="device" ${isOwner ? "" : "disabled"}><option value="mobile" ${dom.device === "mobile" ? "selected" : ""}>Mobile</option><option value="desktop" ${dom.device === "desktop" ? "selected" : ""}>Desktop</option></select></div>
      </div>${isOwner ? `<button>Save setup</button>` : ""}</form>
      <div style="margin-top:16px"><strong>Rank location:</strong> ${dom.locationCode ? `${esc(String(dom.locationCode))}` : `<span class="muted">not chosen</span>`}
      ${isOwner ? `<form method="post" action="${base}/location" class="row" style="align-items:end"><div><label>Find a location (DataForSEO)</label><input type="text" name="query" value="${esc(locQuery ?? "Los Angeles,California")}"></div><div style="flex:0 0 auto"><button class="secondary">Look up</button></div></form>${await locationChoices(req, c.id, locQuery)}` : ""}</div></div>`);

    // connectors
    const rows = KINDS.map((k) => {
      const r: any = conns.get(k);
      const st = r?.status ?? "not_set_up";
      const detail = r?.detail ? summarizeDetail(k, r.detail) : "";
      return `<tr><td>${esc(CONNECTOR_LABELS[k])}</td><td>${esc(STATUS_TEXT[st] ?? st)}</td><td class="small">${esc(when(r?.last_sync_at))}<br><span class="muted">last OK: ${esc(when(r?.last_ok_at))}</span></td><td class="small">${r?.last_error ? `<span style="color:var(--bad)">${esc(r.last_error)}</span><br>` : ""}${esc(detail)}</td>
        <td>${canTest ? `<form method="post" action="${base}/test/${k}"><button class="secondary" style="margin:0;padding:4px 10px">Test connection</button></form>` : ""}</td></tr>`;
    }).join("");
    const day = pacificDate(new Date());
    const quota = dom.gscProperty ? await quotaUsed(d.sys, dom.gscProperty, day) : 0;
    out.push(`<div class="panel"><h2>Connections</h2><table><tr><th>Source</th><th>Status</th><th>Last sync</th><th>Notes</th><th></th></tr>${rows}</table>
      <p class="small muted">URL Inspection calls today: ${quota} of ${INSPECTION_DAILY_LIMIT} (Google's limit per property; new pages are inspected first). Runs daily at 5:00, PageSpeed on Mondays, ranks collected every 15 minutes (Los Angeles time). If a sync fails you get an alert.</p>
      ${isOwner && !dormant ? `<form method="post" action="${base}/sync" style="display:inline"><button>Sync now</button></form>` : ""}</div>`);

    // baseline
    const b = await latestBaseline(q, c.id);
    const missing = await baselinePrerequisites(dd, c.id);
    out.push(`<div class="panel"><h2>Baseline</h2>${b ? baselineHtml(b) : `<p class="muted">No baseline yet.</p>`}
      ${missing.length ? `<p class="small">Before a baseline can be taken, set up: ${missing.map(esc).join("; ")}.</p>` : ""}
      ${isOwner && !dormant ? `<form method="post" action="${base}/baseline"><button ${b?.status === "collecting" ? "disabled" : ""}>${b ? "Take a new baseline" : "Take baseline"}</button></form>` : ""}
      <p class="small muted">A provisional baseline now; the final one is taken right before this domain's first publish.</p></div>`);
    out.push(await factsPanel(req, c.id));

    out.push(await keywordsHtml(q, c.id, base, isOwner));
    out.push(await viewsHtml(q, c.id, dom.domain));

    const budgets = await getBudgets(d.sys);
    const spent = await dataMonthSpend(d.sys, c.id);
    out.push(`<div class="panel"><h2>Data spend this month</h2><p>${usd(spent)} of ${usd(budgets.dataPerClientMonthUsd)} for this domain · ${usd(await dataMonthSpend(d.sys))} of ${usd(budgets.dataTotalMonthUsd)} in total. ${isOwner ? `<a href="/account">Change budgets</a>` : ""}</p></div>`);
    return out.join("");
  }

  /** "Facts to add to the profile": read through req.db, so only this user's clients' assets are seen. */
  async function factsPanel(req: FastifyRequest, clientId: string): Promise<string> {
    try {
      return factsHtml(await profileGaps(req.db, clientId), clientId);
    } catch (e: any) {
      req.log.error({ err: e }, "profile gaps failed");
      return `<div class="panel"><h2>Facts to add to the profile</h2>${msg("The list could not be built: " + String(e?.message ?? e))}</div>`;
    }
  }

  async function locationChoices(req: FastifyRequest, clientId: string, query?: string): Promise<string> {
    if (!query) return "";
    if (!d.data.dfs) return `<p class="small muted">Set up DataForSEO first (install.sh --dataforseo).</p>`;
    try {
      const found = await d.data.dfs.findLocation(query);
      if (!found.length) return `<p class="small">No location matched “${esc(query)}”. Try "Los Angeles".</p>`;
      return `<form method="post" action="/data/${encodeURIComponent(clientId)}/domain"><input type="hidden" name="only" value="location">${found.map((l, i) => `<label style="font-weight:400"><input type="radio" name="locationCode" value="${l.code}" ${i === 0 ? "checked" : ""}> ${esc(l.name)} <span class="muted small">(${esc(l.type)}, ${l.code})</span></label>`).join("")}<button>Use this location</button></form>`;
    } catch (e: any) { return msg(String(e?.message ?? e)); }
  }

  /* ---- actions ---- */
  app.post<{ Params: { client: string }; Body: Record<string, string> }>("/data/:client/domain", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send("Not found");
    if (role(req) !== "owner") return reply.code(403).send("Only the owner can change data setup");
    const b = req.body ?? {};
    const back = (q: string) => reply.redirect(`/data?client=${encodeURIComponent(c.id)}&${q}`);
    await getDomain(req.db, d.cfg, c.id);
    const patch: any = {};
    if (b.only === "location") {
      const code = Number(b.locationCode);
      if (!Number.isInteger(code) || code <= 0 || code > 99_999_999) return back("err=" + encodeURIComponent("Choose a location."));
      patch.locationCode = code;
    } else {
      const gsc = String(b.gscProperty ?? "").trim();
      if (gsc && !validGscProperty(gsc)) return back("err=" + encodeURIComponent("The Search Console property should look like sc-domain:example.com or https://example.com/"));
      const ga4 = String(b.ga4PropertyId ?? "").trim().replace(/^properties\//, "");
      if (ga4 && !/^\d{4,15}$/.test(ga4)) return back("err=" + encodeURIComponent("The GA4 property ID is a number (GA4 Admin → Property details)."));
      const sm = String(b.sitemapUrl ?? "").trim();
      if (sm && !/^https:\/\/[^\s]+$/i.test(sm)) return back("err=" + encodeURIComponent("The sitemap URL should start with https://"));
      Object.assign(patch, { gscProperty: gsc, ga4PropertyId: ga4, sitemapUrl: sm, device: b.device === "desktop" ? "desktop" : "mobile" });
    }
    const before = await getDomain(req.db, d.cfg, c.id);
    await updateDomain(req.db, c.id, patch);
    await audit(d.sys, { ...d.who(req), action: "data.domain.update", clientId: c.id, inputs: { before, patch } });
    return back("ok=" + encodeURIComponent("Saved."));
  });

  app.post<{ Params: { client: string }; Body: { query?: string } }>("/data/:client/location", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send("Not found");
    if (role(req) !== "owner") return reply.code(403).send("Only the owner can change data setup");
    const qy = String(req.body?.query ?? "").trim().slice(0, 100);
    return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&loc=${encodeURIComponent(qy || "Los Angeles")}`);
  });

  app.post<{ Params: { client: string; kind: string } }>("/data/:client/test/:kind", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send("Not found");
    if (role(req) === "viewer") return reply.code(403).send("Your account can only view");
    const kind = req.params.kind as ConnectorKind;
    if (!KINDS.includes(kind)) return reply.code(404).send("Not found");
    const r = await testConnector(deps(req), c.id, kind);
    await audit(d.sys, { ...d.who(req), action: "data.test", clientId: c.id, target: kind, outputs: { ok: r.ok, message: r.message } });
    return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&testok=${r.ok ? 1 : 0}&test=${encodeURIComponent(`${CONNECTOR_LABELS[kind]}: ${r.message}`)}`);
  });

  app.post<{ Params: { client: string } }>("/data/:client/sync", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send("Not found");
    if (role(req) !== "owner") return reply.code(403).send("Only the owner can do this");
    if (clientStatus(d.cfg, c.id) === "dormant") return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&err=` + encodeURIComponent("This client is dormant."));
    if (!d.redis) return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&err=` + encodeURIComponent("The scheduler can't be reached (Redis is down)."));
    await d.redis.publish("seo:data-now", "data");
    await audit(d.sys, { ...d.who(req), action: "data.sync_now", clientId: c.id });
    return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&ok=` + encodeURIComponent("Sync started for all active clients. Refresh in a few minutes."));
  });

  app.post<{ Params: { client: string } }>("/data/:client/baseline", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send("Not found");
    if (role(req) !== "owner") return reply.code(403).send("Only the owner can do this");
    if (clientStatus(d.cfg, c.id) === "dormant") return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&err=` + encodeURIComponent("This client is dormant."));
    const cur = await latestBaseline(req.db, c.id);
    if (cur?.status === "collecting") return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&err=` + encodeURIComponent("A baseline is already being collected."));
    const uid = req.auth.user!.id;
    // The first pass can take minutes (16 months of Search Console, ranks queue), so it runs after the answer
    const b = await startBaselineQuick(req, c.id, uid);
    return reply.redirect(`/data?client=${encodeURIComponent(c.id)}&` + (b.status === "failed" ? "err=" + encodeURIComponent("Baseline not taken. Missing: " + b.missing.join("; ")) : "ok=" + encodeURIComponent("Baseline started. It fills in over the next minutes; refresh to see progress.")));
  });

  /** Records the failed baseline at once if prerequisites are missing; otherwise starts collection in the background. */
  async function startBaselineQuick(req: FastifyRequest, clientId: string, userId: string | number | null) {
    const dd = deps(req);
    const missing = await baselinePrerequisites(dd, clientId);
    const uidNum = userId == null ? null : Number(userId);
    if (missing.length) return startBaseline(dd, clientId, { userId: uidNum });
    const p = startBaseline(dd, clientId, { userId: uidNum });
    p.catch((e) => console.error("[data] baseline failed:", e?.message ?? e));
    return { status: "collecting", missing: [] as string[] };
  }

  /** Tracked rank keywords: stop, resume or add. A stopped keyword stays in the list, so the daily refresh from Search Console can't add it back. */
  app.post<{ Params: { client: string }; Body: Record<string, string | string[]> }>("/data/:client/keywords", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send("Not found");
    if (role(req) !== "owner") return reply.code(403).send("Only the owner can change tracked keywords");
    const b = req.body ?? {};
    const back = (q: string) => reply.redirect(`/data?client=${encodeURIComponent(c.id)}&${q}#keywords`);
    const norm = (k: unknown) => String(k ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    const picked = (Array.isArray(b.kw) ? b.kw : b.kw ? [b.kw] : []).map(norm).filter((k) => k && k.length <= 200).slice(0, 500);
    const action = String(b.action ?? "");
    if (action === "stop" || action === "resume") {
      if (!picked.length) return back("err=" + encodeURIComponent("Tick at least one keyword first."));
      const r = await req.db.query("UPDATE rank_keywords SET active = $3 WHERE client_id = $1 AND keyword = ANY($2::text[]) AND active <> $3", [c.id, picked, action === "resume"]);
      await audit(d.sys, { ...d.who(req), action: `data.keywords.${action}`, clientId: c.id, inputs: { keywords: picked.slice(0, 50), count: picked.length }, outputs: { changed: r.rowCount } });
      return back("ok=" + encodeURIComponent(action === "stop" ? `Stopped tracking ${r.rowCount} keyword${r.rowCount === 1 ? "" : "s"}. They stay listed as stopped, so they won't come back.` : `Tracking ${r.rowCount} keyword${r.rowCount === 1 ? "" : "s"} again.`));
    }
    if (action === "add") {
      const lines = String(b.add ?? "").split(/[\r\n,]+/).map(norm).filter((k) => k && k.length <= 200).slice(0, 100);
      if (!lines.length) return back("err=" + encodeURIComponent("Type at least one keyword."));
      let added = 0;
      for (const k of lines) {
        const r = await req.db.query("INSERT INTO rank_keywords (client_id, keyword, source) VALUES ($1, $2, 'target') ON CONFLICT (client_id, keyword) DO UPDATE SET active = true WHERE NOT rank_keywords.active", [c.id, k]);
        added += r.rowCount ?? 0;
      }
      await audit(d.sys, { ...d.who(req), action: "data.keywords.add", clientId: c.id, inputs: { keywords: lines.slice(0, 50) }, outputs: { added } });
      return back("ok=" + encodeURIComponent(`Added ${added} keyword${added === 1 ? "" : "s"}. They are checked from the next daily run.`));
    }
    return reply.code(400).send("Unknown action");
  });

  /* ---- JSON for later UI work ---- */
  app.get<{ Params: { client: string } }>("/api/data/:client/profile-gaps", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send({ error: { code: "not_found", message: "No such client" } });
    return profileGaps(req.db, c.id);
  });

  app.get<{ Params: { client: string } }>("/api/data/:client/summary", async (req, reply) => {
    const c = await visible(req, req.params.client);
    if (!c) return reply.code(404).send({ error: { code: "not_found", message: "No such client" } });
    const dom = await getDomain(req.db, d.cfg, c.id);
    const conns = (await req.db.query("SELECT kind, status, last_sync_at, last_ok_at, last_error FROM connectors WHERE client_id = $1", [c.id])).rows;
    const b = await latestBaseline(req.db, c.id);
    return { domain: dom, connectors: conns, baseline: b ? { id: b.id, status: b.status, startedAt: b.startedAt, completedAt: b.completedAt, missing: b.missing } : null };
  });
}

/** How many rows of the facts table the Data page shows (the JSON has them all, up to its own cap). */
export const FACTS_SHOWN = 40;
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export function factsHtml(g: ProfileGaps, clientId: string): string {
  const head = `<div class="panel"><h2>Facts to add to the profile</h2>
    <p>These are facts the writer needed and could not find. Add each one to the client profile once, and future pages will stop asking for it.</p>`;
  if (!g.groups.length) return head + `<p><strong>No missing facts. Nothing is waiting on you.</strong></p></div>`;
  const rows = g.groups.slice(0, FACTS_SHOWN).map((f) => {
    const kws = f.assets.slice(0, 3).map((a) => esc(a.keyword || a.id));
    const more = f.assetCount - kws.length;
    const alt = f.examples.filter((e) => e !== f.ask);
    // a short ask ("Period the testimonial covers") needs the sentence around it to say which one
    const where = f.context && (!alt.length || f.ask.split(/\s+/).length <= 4) ? `<span class="muted">In the page: “${esc(f.context)}”</span>` : "";
    const example = [...alt.map((e) => `“${esc(e)}”`), where].filter(Boolean).join("<br>") || `<span class="muted">Only asked this way.</span>`;
    const split = f.sources.placeholder && f.sources.reviewer ? `<br><span class="muted">${f.sources.placeholder} in pages, ${f.sources.reviewer} by the reviewer</span>`
      : f.sources.reviewer ? `<br><span class="muted">by the reviewer</span>` : "";
    return `<tr><td>${esc(f.ask)}</td><td>${f.count}${split}</td><td class="small"><strong>${f.assetCount}</strong>: ${kws.join(", ")}${more > 0 ? ` +${more} more` : ""}</td><td class="small">${example}</td></tr>`;
  }).join("");
  const total = g.totalGroups;
  const shown = Math.min(FACTS_SHOWN, g.groups.length);
  const json = `/api/data/${encodeURIComponent(clientId)}/profile-gaps`;
  return head + `<p><strong>${plural(g.placeholders, "placeholder")} across ${plural(g.assets, "page")}; ${plural(total, "distinct fact")}.</strong></p>
    <table><tr><th>Fact needed</th><th>Asked for</th><th>Pages</th><th>Example wording</th></tr>${rows}</table>
    ${total > shown ? `<p class="small">Showing the ${shown} most-asked of ${total} facts. <a href="${esc(json)}">The full list (JSON)</a>.</p>` : ""}
    <p class="small muted">"Asked for" counts each placeholder wording on a page and each fact the reviewer listed for the version that was kept. Asks are grouped when they name the same fact; when unsure they stay separate.</p></div>`;
}

async function keywordsHtml(q: pg.Pool, clientId: string, base: string, isOwner: boolean): Promise<string> {
  const rows = (await q.query(
    `SELECT k.keyword, k.source, k.active,
            (SELECT r.rank_group FROM rank_checks r WHERE r.client_id = k.client_id AND r.keyword = k.keyword ORDER BY r.checked_at DESC LIMIT 1) AS rank
       FROM rank_keywords k WHERE k.client_id = $1 ORDER BY k.active DESC, k.source, k.keyword LIMIT 500`, [clientId])).rows;
  const SRC: Record<string, string> = { gsc: "Search Console", profile: "Your keywords", target: "Target list or added here" };
  const active = rows.filter((r) => r.active), stopped = rows.filter((r) => !r.active);
  const table = (list: any[], action: "stop" | "resume", button: string) => !list.length ? "" : `<form method="post" action="${base}/keywords"><input type="hidden" name="action" value="${action}">
    <table><tr><th></th><th>Keyword</th><th>From</th><th>Last rank</th></tr>${list.map((r) => `<tr><td>${isOwner ? `<input type="checkbox" name="kw" value="${esc(r.keyword)}">` : ""}</td><td>${esc(r.keyword)}</td><td class="small">${esc(SRC[r.source] ?? r.source)}</td><td>${r.rank ?? "—"}</td></tr>`).join("")}</table>
    ${isOwner ? `<button class="secondary">${button}</button>` : ""}</form>`;
  return `<div class="panel" id="keywords"><h2>Tracked keywords</h2>
    <p class="small muted">${active.length} tracked, about $${(active.length * 0.006 * 30.4).toFixed(2)} a month at one check a day. The list starts from your top Search Console searches plus your own keywords. Tick the ones that have nothing to do with the business and stop them; a stopped keyword is kept in the list below so the daily refresh can't add it back.</p>
    ${active.length ? table(active, "stop", "Stop tracking ticked") : `<p class="muted">No keywords tracked yet. They appear after the first Search Console sync.</p>`}
    ${stopped.length ? `<h3 style="margin-top:16px">Stopped (${stopped.length})</h3>${table(stopped, "resume", "Track ticked again")}` : ""}
    ${isOwner ? `<form method="post" action="${base}/keywords" style="margin-top:16px"><input type="hidden" name="action" value="add"><label>Add keywords (one per line)</label><textarea name="add" rows="3" style="width:100%" placeholder="marketing agency glendale"></textarea><button class="secondary">Add</button></form>` : ""}</div>`;
}

function summarizeDetail(k: ConnectorKind, x: any): string {
  try {
    if (k === "gsc") return `${x.from} to ${x.to}: ${x.rows} rows. ${x.note ?? ""}`;
    if (k === "ga4") return `${x.from} to ${x.to}. Key events: ${(x.keyEventNames ?? []).join(", ") || "none"}. ${x.warning ?? ""}`;
    if (k === "inspection") return `${x.inspected} inspected (${x.indexed} indexed), quota ${x.quotaUsed}/${x.quotaLimit}${x.skippedForQuota ? `, ${x.skippedForQuota} left for tomorrow` : ""}.`;
    if (k === "sitemap") return `${x.urls} URLs. ${(x.problems ?? []).join("; ")}`;
    if (k === "pagespeed") return `${x.measured} of ${x.of} pages measured (${x.strategy}).`;
    if (k === "ranks") return x.posted != null ? `${x.posted} checks posted for ${x.day}${x.costUsd != null ? ` ($${x.costUsd})` : ""}${x.pausedForBudget ? `, ${x.pausedForBudget} paused for budget` : ""}.` : x.collected != null ? `${x.collected} results collected, ${x.waiting} waiting.` : "";
  } catch { /* fall through */ }
  return "";
}

function baselineHtml(b: any): string {
  const st = b.status === "complete" ? "Complete" : b.status === "collecting" ? "Collecting…" : "Failed";
  const head = `<p><strong>${st}</strong> · started ${esc(when(b.startedAt))}${b.completedAt ? ` · finished ${esc(when(b.completedAt))}` : ""} · ${esc(b.kind)}</p>`;
  if (b.status === "failed") return head + `<p>Missing or failed:</p><ul>${(b.missing ?? []).map((m: string) => `<li>${esc(m)}</li>`).join("")}</ul>`;
  const steps = b.summary?.steps ?? {};
  const stepList = Object.entries(steps).map(([k, v]: any) => `<li>${esc(k)}: ${v.ok ? "done" : esc(v.error ?? "in progress")}</li>`).join("");
  const s = b.summary?.snapshot;
  if (!s) return head + `<ul class="small">${stepList}</ul>`;
  return head + `<table><tr><th>Search Console, 90 days</th><td>${s.gsc.clicks ?? 0} clicks · ${s.gsc.impressions ?? 0} impressions · avg position ${s.gsc.position ?? "n/a"} (${esc(s.gsc.from)} to ${esc(s.gsc.to)})</td></tr>
    <tr><th>Indexed</th><td>${s.index.indexed} of ${s.index.urls} sitemap URLs</td></tr>
    <tr><th>Ranks</th><td>${s.ranks.ranked} of ${s.ranks.keywords} keywords in the top 100, ${s.ranks.top10} in the top 10</td></tr>
    <tr><th>Key events, 90 days</th><td>${(s.ga4.keyEvents ?? []).map((e: any) => `${esc(e.event_name)}: ${e.key_events}`).join(", ") || "none"}</td></tr>
    <tr><th>Core Web Vitals</th><td>${(s.cwv ?? []).length} pages measured</td></tr></table>`;
}

async function viewsHtml(q: pg.Pool, clientId: string, domain: string): Promise<string> {
  const idx = (await q.query(`SELECT count(*) FILTER (WHERE in_sitemap OR source <> 'sitemap')::int AS urls, count(*) FILTER (WHERE verdict = 'PASS')::int AS indexed,
      count(*) FILTER (WHERE last_inspected_at IS NULL AND (in_sitemap OR source <> 'sitemap'))::int AS pending FROM tracked_urls WHERE client_id = $1`, [clientId])).rows[0];
  const notIdx = (await q.query(`SELECT url, coverage_state, last_inspected_at FROM tracked_urls WHERE client_id = $1 AND verdict IS NOT NULL AND verdict <> 'PASS' AND (in_sitemap OR source <> 'sitemap') ORDER BY published_at DESC NULLS LAST, last_inspected_at DESC LIMIT 25`, [clientId])).rows;
  const ranks = (await q.query(`WITH r AS (SELECT keyword, rank_group, url, in_local_pack, ai_overview, day, row_number() OVER (PARTITION BY keyword ORDER BY checked_at DESC) AS n FROM rank_checks rc WHERE client_id = $1 AND EXISTS (SELECT 1 FROM rank_keywords k WHERE k.client_id = rc.client_id AND k.keyword = rc.keyword AND k.active))
      SELECT a.keyword, a.rank_group, a.url, a.in_local_pack, a.ai_overview, a.day, b.rank_group AS prev FROM r a LEFT JOIN r b ON b.keyword = a.keyword AND b.n = 2 WHERE a.n = 1 ORDER BY a.rank_group NULLS LAST, a.keyword LIMIT 100`, [clientId])).rows;
  const ke = (await q.query(`SELECT event_name, sum(key_events)::float AS n FROM ga4_daily WHERE client_id = $1 AND event_name <> '(all)' AND date >= to_char(now() - interval '28 days', 'YYYY-MM-DD') GROUP BY 1 ORDER BY 2 DESC`, [clientId])).rows;
  const kePages = (await q.query(`SELECT landing_page, sum(key_events)::float AS n, sum(sessions)::int AS s FROM ga4_daily WHERE client_id = $1 AND event_name = '(all)' AND channel_group = 'Organic Search' AND date >= to_char(now() - interval '28 days', 'YYYY-MM-DD') GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 15`, [clientId])).rows;
  const cwv = (await q.query(`SELECT DISTINCT ON (url) url, lcp_ms, inp_ms, cls::float AS cls, field_category, perf_score, measured_at FROM pagespeed WHERE client_id = $1 ORDER BY url, measured_at DESC`, [clientId])).rows;
  const short = (u: string) => u.replace(/^https?:\/\/(www\.)?/, "").replace(domain, "") || "/";
  const delta = (cur: number | null, prev: number | null) => cur == null || prev == null ? "" : prev > cur ? ` <span style="color:var(--good)">▲${prev - cur}</span>` : prev < cur ? ` <span style="color:var(--bad)">▼${cur - prev}</span>` : "";
  return `<div class="panel"><h2>Index status</h2><p>${idx.indexed} of ${idx.urls} tracked URLs indexed${idx.pending ? ` · ${idx.pending} not inspected yet` : ""}.</p>
    ${notIdx.length ? `<table><tr><th>Not indexed</th><th>Google says</th><th>Checked</th></tr>${notIdx.map((r) => `<tr><td class="small">${esc(short(r.url))}</td><td class="small">${esc(r.coverage_state ?? "")}</td><td class="small">${esc(when(r.last_inspected_at))}</td></tr>`).join("")}</table>` : ""}</div>
  <div class="panel"><h2>Ranks</h2>${ranks.length ? `<table><tr><th>Keyword</th><th>Rank</th><th>Page</th><th>Local pack</th><th>AI Overview</th><th>Checked</th></tr>${ranks.map((r) => `<tr><td>${esc(r.keyword)}</td><td>${r.rank_group ?? "—"}${delta(r.rank_group, r.prev)}</td><td class="small">${esc(r.url ? short(r.url) : "")}</td><td>${r.in_local_pack ? "yes" : ""}</td><td>${r.ai_overview ? "shown" : ""}</td><td class="small">${esc(r.day)}</td></tr>`).join("")}</table><p class="small muted">Provisional list: the top 50 Search Console queries plus your keywords. "—" = not in the top 100.</p>` : `<p class="muted">No rank checks yet.</p>`}</div>
  <div class="panel"><h2>Key events (GA4, last 28 days)</h2>${ke.length ? `<p>${ke.map((r) => `${esc(r.event_name)}: <strong>${r.n}</strong>`).join(" · ")}</p>` : `<p class="muted">None recorded.</p>`}
    ${kePages.length ? `<table><tr><th>Organic landing page</th><th>Sessions</th><th>Key events</th></tr>${kePages.map((r) => `<tr><td class="small">${esc(r.landing_page)}</td><td>${r.s}</td><td>${r.n}</td></tr>`).join("")}</table>` : ""}</div>
  <div class="panel"><h2>Core Web Vitals</h2>${cwv.length ? `<table><tr><th>Page</th><th>LCP</th><th>INP</th><th>CLS</th><th>Real users</th><th>Lab score</th></tr>${cwv.map((r) => `<tr><td class="small">${esc(short(r.url))}</td><td>${r.lcp_ms != null ? (r.lcp_ms / 1000).toFixed(1) + " s" : "—"}</td><td>${r.inp_ms != null ? r.inp_ms + " ms" : "—"}</td><td>${r.cls ?? "—"}</td><td>${esc(r.field_category ?? "not enough data")}</td><td>${r.perf_score ?? "—"}</td></tr>`).join("")}</table><p class="small muted">Good: LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1. "Real users" comes from Google's Chrome data when the page has enough visits.</p>` : `<p class="muted">Not measured yet.</p>`}</div>`;
}
