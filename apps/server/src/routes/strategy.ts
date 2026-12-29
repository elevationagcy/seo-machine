/**
 * Keyword strategy pages (build prompt 8.2; docs/PHASE-3-SPEC.md, Part A).
 *   GET  /strategy?client=&sort=&dir=            the open draft and the approved list (everyone, their own clients)
 *   GET  /strategy/:client/build                 what a new draft costs, before anything is spent (owner)
 *   POST /strategy/:client/build                 build it, in the background (owner)
 *   POST /strategy/:client/lists/:id/save        keep, money, action and type for the rows on the form (owner)
 *   POST /strategy/:client/lists/:id/approve     saves the same form, then approves (owner, 2FA within 12 hours)
 *   POST /strategy/:client/lists/:id/add         one keyword by hand (owner)
 *   POST /strategy/:client/lists/:id/delete      delete the draft (owner)
 * Nothing here publishes anything or changes a live site.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SampleFn } from "@seo/kernel";
import { twofaFresh } from "../auth/users.js";
import { clientStatus } from "../clients.js";
import { serpTaskEstimate } from "../data/sync.js";
import { withTx } from "../db/client.js";
import { ApprovalError } from "../inbox/approvals.js";
import { liveSample } from "../llm/factory.js";
import { audit } from "../repo/audit.js";
import { approvalProblems, approveTargetList, ApproveRefused } from "../strategy/approve.js";
import { reviseApproved, ReviseRefused, addManual, assetTypes, buildList, BuildRefused, estimateBuild } from "../strategy/build.js";
import { adsForm, normKeyword } from "../strategy/keywords.js";
import {
  ACTIONS, counts, currentApproved, decideInboxItem, keywordRunway, listContentSha, listKeywords, lockList, MONEY_MAX, MONEY_MIN, newestDraft, putInboxItem, RUNWAY_WARN,
  type Action, type TargetKeyword, type TargetList,
} from "../strategy/lists.js";
import { esc, hidden, msg, page } from "../web/pages.js";
import type { PageRouteDeps } from "./shared.js";

const CLIENT_RE = /^[A-Za-z0-9_.:@+~-]{1,100}$/;
const usd = (n: number) => "$" + Number(n).toFixed(2);
const when = (t: any) => (t ? new Date(t).toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" }) : "");
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const SOURCE: Record<string, string> = { profile: "Your keywords", gsc: "Search Console", ai: "AI suggestion", manual: "Added by hand" };
const pathOf = (u: string) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
/** Only web addresses become links (the URL comes from Search Console data). */
const link = (u: string | null) => (!u ? "" : /^https?:\/\//i.test(u) ? `<a href="${esc(u)}" rel="noopener noreferrer" target="_blank">${esc(pathOf(u))}</a>` : esc(u));

/* ------------------------------------------------------------------ sorting (server-side, fixed columns) */
const SORTS: Record<string, { label: string; of: (k: TargetKeyword) => string | number | null; desc?: boolean }> = {
  keyword: { label: "Keyword", of: (k) => k.keyword }, source: { label: "Source", of: (k) => k.source }, intent: { label: "Intent", of: (k) => k.intent },
  volume: { label: "Volume", of: (k) => k.volume, desc: true }, difficulty: { label: "Difficulty", of: (k) => k.difficulty }, position: { label: "Position", of: (k) => k.position },
  page: { label: "Mapped page", of: (k) => k.mappedUrl }, action: { label: "Action", of: (k) => k.action }, type: { label: "Asset type", of: (k) => k.assetType },
  money: { label: "Money", of: (k) => Number(k.money), desc: true }, keep: { label: "Keep", of: (k) => Number(k.keep), desc: true },
};
interface Sort { by: string | null; desc: boolean }
export function sortRows(rows: TargetKeyword[], s: Sort): TargetKeyword[] {
  // Default: money keywords, then kept ones, then the most searched
  const start = (a: TargetKeyword, b: TargetKeyword) => Number(b.money) - Number(a.money) || Number(b.keep) - Number(a.keep) || (b.volume ?? -1) - (a.volume ?? -1) || (a.keyword < b.keyword ? -1 : 1);
  if (!s.by) return [...rows].sort(start);
  const of = SORTS[s.by].of;
  return [...rows].sort((a, b) => {
    const x = of(a), y = of(b);
    if (x === y) return start(a, b);
    if (x === null) return 1; // unknown values last, whichever way it is sorted
    if (y === null) return -1;
    return (x < y ? -1 : 1) * (s.desc ? -1 : 1);
  });
}

const STYLE = `<style>
main.wrap { max-width:1280px; } .kwwrap { margin-top:12px; } .kwt td.pg { min-width:130px; }
.kwwrap { overflow-x:auto; } .kwt th a { color:inherit; display:inline-block; padding:10px 0; } .kwt select { min-width:104px; min-height:40px; padding:6px; }
.kwt label.tick { display:flex; align-items:center; justify-content:center; min-width:40px; min-height:40px; margin:0; } .kwt input[type=checkbox] { width:20px; height:20px; }
.kwt td.kw { overflow-wrap:anywhere; min-width:150px; } .kwt td.pg { overflow-wrap:anywhere; } .kwt tr.off td { opacity:.62; }
.strat button, .strat .btn { min-height:40px; } .sortform { display:none; } .acts { display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
@media (max-width:699px) {
  .strat .panel { padding:14px; } .sortform { display:flex; gap:8px; align-items:end; margin-bottom:10px; } .sortform > div { flex:1; } .sortform button { margin:0; }
  .kwt, .kwt tbody, .kwt tr, .kwt td { display:block; width:100%; } .kwt thead { display:none; }
  .kwt tr { border:1px solid var(--border); border-radius:8px; padding:8px 10px; margin-bottom:10px; }
  .kwt td { display:flex; justify-content:space-between; align-items:center; gap:12px; border:0; padding:4px 0; } .kwt td::before { content:attr(data-l); color:var(--muted); font-size:.85rem; flex:0 0 auto; }
  .kwt td.kw { display:block; font-weight:600; } .kwt td.kw::before { content:none; } .kwt select { width:60%; } .acts > * { flex:1 1 100%; } .acts button { width:100%; }
}
</style>`;

export function registerStrategyRoutes(app: FastifyInstance, d: PageRouteDeps) {
  const isOwner = (req: FastifyRequest) => req.auth.user!.role === "owner";
  /** Builds running in this process. A restart ends the build too, so memory is the right place for this. */
  const builds = new Map<string, { running: boolean; error: string | null }>();
  /** Loads a client through the request's own scope, so a client you can't see is a 404. */
  const visible = async (req: FastifyRequest, id: string) => {
    if (!CLIENT_RE.test(id)) return null;
    const r = await req.db.query("SELECT id, name FROM clients WHERE id = $1", [id]);
    return r.rowCount ? (r.rows[0] as { id: string; name: string }) : null;
  };
  /** The AI for one client's build, or null: tests inject one; mock mode and a server without a key have none. */
  const aiFor = (clientId: string): SampleFn | null => {
    if (d.sample !== undefined) return d.sample;
    if (d.cfg.llm.mode === "mock") return null;
    // The sorted table can be long and thinking counts too, so this call gets more room than the usual support call
    const cfg = { ...d.cfg, llm: { ...d.cfg.llm, maxTokens: { ...d.cfg.llm.maxTokens, support: Math.max(24_000, d.cfg.llm.maxTokens.support) } } };
    return liveSample(cfg, d.sys, d.redis, { clientId, jobId: null }, d.alerter) as SampleFn | null;
  };
  const url = (clientId: string, q = "") => `/strategy?client=${encodeURIComponent(clientId)}${q ? "&" + q : ""}`;
  const back = (reply: FastifyReply, clientId: string, kind: "ok" | "err", text: string) => reply.redirect(url(clientId, `${kind}=${encodeURIComponent(text)}`));
  /** Client and owner checks shared by every action. Answers the request itself and returns null when refused. */
  const ownerClient = async (req: FastifyRequest<any>, reply: FastifyReply) => {
    const c = await visible(req, String((req.params as any).client));
    if (!c) { reply.code(404).send("Not found"); return null; }
    if (!isOwner(req)) { reply.code(403).send("Only the owner can change the keyword strategy"); return null; }
    return c;
  };
  const listId = (req: FastifyRequest<any>) => { const s = String((req.params as any).id); return /^\d{1,15}$/.test(s) ? Number(s) : 0; };

  /* ---------------------------------------------------------------- the page */
  app.get<{ Querystring: { client?: string; sort?: string; dir?: string; ok?: string; err?: string; done?: string } }>("/strategy", async (req, reply) => {
    const user = req.auth.user!;
    const clients = (await req.db.query("SELECT id, name FROM clients ORDER BY name")).rows as Array<{ id: string; name: string }>;
    if (req.query.client !== undefined && !clients.some((c) => c.id === req.query.client)) return reply.code(404).send("Not found");
    if (!clients.length) return reply.type("text/html").send(page("Strategy", `<div class="panel"><h1>Keyword strategy</h1><p>No clients.</p></div>`, { user }));
    const c = clients.find((x) => x.id === req.query.client) ?? clients.find((x) => clientStatus(d.cfg, x.id) === "active") ?? clients[0];
    const by = typeof req.query.sort === "string" && Object.hasOwn(SORTS, req.query.sort) ? req.query.sort : null;
    const sort: Sort = { by, desc: by ? (req.query.dir ? req.query.dir === "desc" : !!SORTS[by].desc) : false };
    const owner = isOwner(req); const dormant = clientStatus(d.cfg, c.id) === "dormant";
    const [draft, approved, runway, types] = [await newestDraft(req.db, c.id), await currentApproved(req.db, c.id), await keywordRunway(req.db, c.id), await assetTypes(d.sys)];
    const build = builds.get(c.id);
    const out: string[] = [STYLE, `<div class="strat"><nav class="tabs small" style="margin-bottom:12px">${clients.map((x) => (x.id === c.id ? `<strong>${esc(x.name)}</strong>` : `<a href="${esc(url(x.id))}">${esc(x.name)}</a>`)).join(" · ")} · <a href="/">Back to the machine</a></nav>`,
      msg(req.query.err), msg(req.query.ok, "ok"), msg(req.query.done === "verified" ? "Verified. You can approve now." : null, "ok")];

    out.push(`<div class="panel"><h1>Keyword strategy <span class="muted small">${esc(c.name)}</span></h1>`);
    if (dormant) out.push(msg("Dormant: no list is built for this client until you activate it in config/owner.yaml."));
    if (approved) {
      out.push(`<div class="msg ${runway.low ? "err" : "ok"}"><strong>Keyword runway: ${plural(runway.count, "approved keyword")} without an asset</strong> (of ${runway.total}).${runway.low ? ` That is under ${RUNWAY_WARN}: approve more keywords soon.` : ""}</div>`);
    } else out.push(`<p>No approved list yet. The approved list decides which pages may be published, what rank tracking covers and what reports measure.</p>`);
    if (build?.running) {
      reply.header("refresh", `10;url=${url(c.id)}`);
      out.push(`<p class="msg ok" role="status">Building a new draft. This takes a few minutes; the page refreshes by itself.</p>`);
    } else {
      if (build?.error) out.push(msg(`The last build failed: ${build.error}`));
      if (owner && !dormant) out.push(`<a class="btn" href="/strategy/${encodeURIComponent(c.id)}/build">${draft || approved ? "Build a new draft" : "Build a draft list"}</a> <span class="small muted">You see the cost first.</span>`);
      if (owner && approved && !draft) out.push(`<form method="post" action="/strategy/${encodeURIComponent(c.id)}/revise" style="margin-top:14px"><h2>Change the approved list</h2>
        <p class="small muted">Free. This copies version ${approved.version} into a draft you can add to, edit and approve. Version ${approved.version} stays in use until you approve the new one.</p>
        <label for="revkw">Keyword to add (optional)</label><input type="text" id="revkw" name="keyword" maxlength="80"><button class="secondary">Start a new version from this list</button></form>`);
    }
    out.push("</div>");
    if (draft) out.push(await draftPanel(req, c.id, draft, sort, types.map((t) => t.id), owner));
    if (approved) {
      const rows = (await listKeywords(req.db, c.id, approved.id)).filter((k) => k.keep);
      out.push(`<div class="panel"><h2>Approved list, version ${approved.version}</h2><p class="small muted">Approved ${esc(when(approved.approvedAt))}. ${plural(rows.length, "keyword")}, ${rows.filter((r) => r.money).length} of them money keywords.</p>
        <details ${draft ? "" : "open"}><summary style="min-height:40px;padding:8px 0;cursor:pointer">Show the keywords</summary>${sortForm(c.id, sort)}${table(c.id, rows, sort, [], false)}</details></div>`);
    }
    out.push("</div>");
    return reply.type("text/html").header("cache-control", "no-store").send(page("Strategy", out.join(""), { user }));
  });

  /** Header links can't be shown on a phone, where each keyword is a card, so sorting is a small form there. */
  const sortForm = (clientId: string, s: Sort) => `<form method="get" action="/strategy" class="sortform">${hidden("client", clientId)}<div><label>Sort by</label><select name="sort"><option value="">Most important first</option>${Object.entries(SORTS).map(([k, v]) => `<option value="${k}" ${k === s.by ? "selected" : ""}>${v.label}</option>`).join("")}</select></div><button class="secondary">Sort</button></form>`;

  function table(clientId: string, rows: TargetKeyword[], s: Sort, types: string[], edit: boolean): string {
    const head = Object.entries(SORTS).map(([k, v]) => {
      const desc = s.by === k ? !s.desc : !!v.desc;
      return `<th${s.by === k ? ` aria-sort="${s.desc ? "descending" : "ascending"}"` : ""}><a href="${esc(url(clientId, `sort=${k}&dir=${desc ? "desc" : "asc"}`))}">${v.label}${s.by === k ? (s.desc ? " ↓" : " ↑") : ""}</a></th>`;
    }).join("");
    const pos = (k: TargetKeyword) => (k.position != null ? `${Number.isInteger(k.position) ? k.position : k.position.toFixed(1)}${k.data?.positionFrom?.source === "gsc" ? ` <span class="muted small">avg</span>` : ""}` : k.data?.positionFrom?.source === "rank_check" ? "100+" : "—");
    const evidence = (k: TargetKeyword) => { const p = k.data?.gsc; return p ? `<br><span class="muted small">${plural(Number(p.impressions), "impression")} in ${Number(p.days)} days${(p.pages ?? []).length > 1 ? `, ${p.pages.length} pages show` : ""}</span>` : ""; };
    const body = sortRows(rows, s).map((k) => {
      const name = (f: string) => `${f}${k.id}`; const aria = (f: string) => esc(`${f}: ${k.keyword}`);
      const tick = (f: string, label: string, on: boolean) => (edit ? `<label class="tick"><input type="checkbox" name="${name(f)}" value="1" aria-label="${aria(label)}" ${on ? "checked" : ""}></label>` : on ? "Yes" : "No");
      const pick = (f: string, label: string, opts: readonly string[], v: string | null) => (edit ? `<select name="${name(f)}" aria-label="${aria(label)}">${v && !opts.includes(v) ? `<option selected>${esc(v)}</option>` : ""}${opts.map((o) => `<option ${o === v ? "selected" : ""}>${esc(o)}</option>`).join("")}</select>` : esc(v ?? "—"));
      return `<tr${k.keep ? "" : ' class="off"'}><td class="kw">${edit ? hidden("row", String(k.id)) : ""}${esc(k.keyword)}${k.reason ? `<br><span class="muted small" style="font-weight:400">${esc(k.reason)}</span>` : ""}</td>
        <td data-l="Source" class="small">${esc(SOURCE[k.source] ?? k.source)}</td><td data-l="Intent">${esc(k.intent ?? "—")}</td><td data-l="Volume">${k.volume ?? "—"}</td><td data-l="Difficulty">${k.difficulty ?? "—"}</td><td data-l="Position"><span>${pos(k)}</span></td>
        <td data-l="Mapped page" class="pg small"><span>${link(k.mappedUrl) || "—"}${evidence(k)}</span></td><td data-l="Action">${pick("a", "Action", ACTIONS, k.action)}</td><td data-l="Asset type">${pick("t", "Asset type", types, k.assetType)}</td>
        <td data-l="Money">${tick("m", "Money keyword", k.money)}</td><td data-l="Keep">${tick("k", "Keep", k.keep)}</td></tr>`;
    }).join("");
    return `<div class="kwwrap"><table class="kwt"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
  }

  function summaryHtml(l: TargetList): string {
    const s = l.summary ?? {}; const x = s.excluded ?? {}; const n = s.counts ?? {};
    const left = [["stopped", "stopped on the Data page"], ["brand", "with the brand name"], ["clientNames", "with a client's name"]].filter(([k]) => x[k]?.count)
      .map(([k, t]) => `<li>${Number(x[k].count)} ${t}: ${esc((x[k].examples ?? []).join(", "))}</li>`).join("");
    const ai = s.ai ?? {};
    if (s.copiedFrom) return `<p class="small">A copy of approved version ${Number(s.copiedFrom.version)}, made to change it. No cost: nothing was fetched and no AI ran, so volumes and positions are the ones from that version.</p>`;
    return `<p class="small">${Number(n.total ?? 0)} keywords: ${Number(n.profile ?? 0)} yours, ${Number(n.gsc ?? 0)} from Search Console, ${Number(n.ai ?? 0)} AI suggestions. Cost ${usd(s.cost?.totalUsd ?? 0)} (AI ${usd(s.cost?.aiUsd ?? 0)}, data ${usd(s.cost?.dataUsd ?? 0)}).${ai.invented ? ` The AI named ${plural(Number(ai.invented), "keyword")} that ${ai.invented === 1 ? "wasn't" : "weren't"} in the table; dropped.` : ""}</p>
      ${ai.classified ? "" : msg("Built without AI intents: actions and asset types are defaults, and no money keywords are proposed. Go through every row.")}
      ${(s.unavailable ?? []).length ? `<div class="small"><strong>Not available when this was built:</strong><ul>${s.unavailable.map((u: string) => `<li>${esc(u)}</li>`).join("")}</ul></div>` : ""}
      ${left ? `<details class="small"><summary style="min-height:40px;padding:8px 0;cursor:pointer">Searches left out</summary><ul>${left}</ul></details>` : ""}`;
  }

  async function draftPanel(req: FastifyRequest, clientId: string, l: TargetList, s: Sort, types: string[], owner: boolean): Promise<string> {
    const rows = await listKeywords(req.db, clientId, l.id); const c = counts(rows); const problems = approvalProblems(rows);
    const base = `/strategy/${encodeURIComponent(clientId)}/lists/${l.id}`; const month = c.kept * serpTaskEstimate(d.cfg) * 30.4;
    const head = `<div class="panel"><h2>Draft list, version ${l.version}</h2><p class="small muted">${l.summary?.copiedFrom ? "Started" : "Built"} ${esc(when(l.createdAt))}. Not in use until the owner approves it.</p>${summaryHtml(l)}
      <p><strong>${plural(c.kept, "keyword")} kept</strong> (${c.new} new, ${c.improve} to improve), <strong>${plural(c.money, "money keyword")}</strong> of the ${MONEY_MIN} to ${MONEY_MAX} needed. Tracking the kept keywords daily costs about ${usd(month)} a month.</p>`;
    if (!owner) return `${head}${sortForm(clientId, s)}${table(clientId, rows, s, types, false)}</div>`;
    const buttons = `<div class="acts"><button class="secondary">Save changes</button><button formaction="${base}/approve">Save and approve version ${l.version}</button></div>`;
    return `${head}${problems.length ? `<p class="small">Before it can be approved: ${problems.map(esc).join(" ")}</p>` : ""}
      <p class="small muted">Save before you sort; sorting drops unsaved changes. Unticking Keep also takes a keyword out of the money keywords. Rows the AI marked "skip" start unticked.</p>
      ${sortForm(clientId, s)}<form method="post" action="${base}/save">${hidden("seen", stateSha(rows))}${buttons}${table(clientId, rows, s, types, true)}${buttons}</form></div>
      <div class="panel"><h2>Add a keyword</h2><form method="post" action="${base}/add"><label for="addkw">Keyword</label><input type="text" id="addkw" name="keyword" maxlength="80" required><button class="secondary">Add to the draft</button></form>
      <p class="small muted">Save your changes above first.</p></div>
      <div class="panel"><h2>Delete this draft</h2><form method="post" action="${base}/delete"><button class="danger" onclick="return confirm('Delete draft version ${l.version}?')">Delete draft</button></form></div>`;
  }

  /* ---------------------------------------------------------------- building */
  app.get<{ Params: { client: string } }>("/strategy/:client/build", async (req, reply) => {
    const c = await ownerClient(req, reply); if (!c) return reply;
    if (clientStatus(d.cfg, c.id) === "dormant") return back(reply, c.id, "err", "This client is dormant, so nothing is built or bought for it.");
    const deps = { cfg: d.cfg, q: req.db, sys: d.sys, dfs: d.data.dfs };
    const ai = !!aiFor(c.id);
    const e = await estimateBuild(deps, c.id, ai);
    const post = (withAi: boolean, label: string, cls = "") => `<form method="post" action="/strategy/${encodeURIComponent(c.id)}/build">${hidden("ai", withAi ? "1" : "0")}<button ${cls}>${label}</button></form>`;
    const noData = !e.dfs ? "DataForSEO isn't set up, so there will be no search volume or difficulty." : !e.location ? "No rank location is chosen on the Data page, so there will be no search volume or difficulty." : "";
    const body = `${STYLE}<div class="strat"><div class="panel"><h1>Build a draft list <span class="muted small">${esc(c.name)}</span></h1>
      <p>${plural(e.candidates, "keyword")} to start from${ai ? `, plus up to ${e.keywords - e.candidates} AI suggestions` : ""}. An approved list stays in force until you approve the new one.</p>
      ${noData ? msg(noData) : ""}${ai ? "" : msg("AI is not available on this server (no OpenRouter key, or test mode). You can build the list without AI suggestions, intents or proposed money keywords, and set those yourself.")}
      <table><tr><th>Search volume (DataForSEO)</th><td>${usd(e.volumeUsd)}</td></tr><tr><th>Keyword difficulty (DataForSEO)</th><td>${usd(e.difficultyUsd)}</td></tr><tr><th>AI (${esc(e.aiModel)})</th><td>${ai ? "about " + usd(e.aiUsd) : "$0.00"}</td></tr><tr><th>Estimated total</th><td><strong>${ai ? "about " : ""}${usd(e.totalUsd)}</strong></td></tr></table>
      <p class="small muted">Data prices are DataForSEO's list prices. The AI figure assumes $2 in and $10 out per million tokens, and one retry can add to it. Both count towards your budgets; at a budget limit that part is left out and the draft says so.</p>
      ${post(ai, ai ? `Build the draft (about ${usd(e.totalUsd)})` : `Build without AI (${usd(e.totalUsd)})`)}${ai ? post(false, "Build without AI", 'class="secondary"') : ""}
      <p><a href="${esc(url(c.id))}">Cancel</a></p></div></div>`;
    return reply.type("text/html").header("cache-control", "no-store").send(page("Build a draft list", body, { user: req.auth.user }));
  });

  app.post<{ Params: { client: string }; Body: Record<string, string> }>("/strategy/:client/build", async (req, reply) => {
    const c = await ownerClient(req, reply); if (!c) return reply;
    if (clientStatus(d.cfg, c.id) === "dormant") return back(reply, c.id, "err", "This client is dormant, so nothing is built or bought for it.");
    if (builds.get(c.id)?.running) return back(reply, c.id, "err", "A draft is already being built.");
    const wantAi = req.body?.ai === "1"; const sample = wantAi ? aiFor(c.id) : null;
    if (wantAi && !sample) return back(reply, c.id, "err", "AI is not available on this server. Build the list without AI instead.");
    builds.set(c.id, { running: true, error: null });
    const who = d.who(req);
    try { await audit(d.sys, { ...who, action: "strategy.build.started", clientId: c.id, inputs: { ai: wantAi } }); }
    catch (e) { builds.delete(c.id); throw e; }
    // The AI calls take minutes, so the build goes on after this answer
    buildList({ cfg: d.cfg, q: req.db, sys: d.sys, dfs: d.data.dfs, sample }, c.id, who).then(
      () => { builds.delete(c.id); },
      async (e: any) => {
        const why = e instanceof BuildRefused ? e.message : "something went wrong on the server. Nothing was saved.";
        if (!(e instanceof BuildRefused)) app.log.error({ err: e }, "strategy build failed");
        builds.set(c.id, { running: false, error: why });
        await audit(d.sys, { ...who, action: "strategy.build.failed", clientId: c.id, outputs: { error: String(e?.message ?? e).slice(0, 300) } }).catch(() => {});
      });
    return back(reply, c.id, "ok", "Building started.");
  });

  /* ---------------------------------------------------------------- editing a draft */
  class Refused extends Error {}
  /** Runs a change on the open draft under a lock, refreshes its inbox item, and turns refusals into a message on the page. */
  const change = async (req: FastifyRequest<any>, reply: FastifyReply, clientId: string, fn: (tx: import("pg").PoolClient, l: TargetList) => Promise<string>): Promise<string | null> => {
    try {
      return await withTx(req.db, async (tx) => {
        const l = await lockList(tx, clientId, listId(req));
        if (!l) throw new Refused("That list no longer exists.");
        if (l.status !== "draft" || (await newestDraft(tx, clientId))?.id !== l.id) throw new Refused("Only the open draft can be changed.");
        const text = await fn(tx, l);
        await putInboxItem(tx, l, await listKeywords(tx, clientId, l.id));
        return text;
      });
    } catch (e) { if (e instanceof Refused) { back(reply, clientId, "err", e.message); return null; } throw e; }
  };

  /** Applies the submitted table. Only rows on the form change, so a keyword added in another tab isn't unticked. */
  const saveForm = async (tx: import("pg").PoolClient, req: FastifyRequest<any>, clientId: string, l: TargetList): Promise<{ changed: number; rows: TargetKeyword[] }> => {
    const b = (req.body ?? {}) as Record<string, string | string[]>;
    const rows = await listKeywords(tx, clientId, l.id);
    if (b.seen !== stateSha(rows)) throw new Refused("The draft changed since you opened this page. Your last changes were not saved; look it over and make them again.");
    const shown = new Set(([] as string[]).concat(b.row ?? [])); const types = new Set((await assetTypes(d.sys)).map((t) => t.id));
    const edits: Array<Pick<TargetKeyword, "id" | "keep" | "money" | "action" | "assetType">> = [];
    for (const k of rows) {
      if (!shown.has(String(k.id))) continue;
      const action = String(b[`a${k.id}`] ?? k.action) as Action; const type = String(b[`t${k.id}`] ?? k.assetType ?? "");
      if (!ACTIONS.includes(action) || (type && type !== k.assetType && !types.has(type))) throw new Refused("That action or asset type doesn't exist.");
      const keep = b[`k${k.id}`] === "1"; const next = { id: k.id, keep, money: keep && b[`m${k.id}`] === "1", action, assetType: type || null };
      if (next.keep !== k.keep || next.money !== k.money || next.action !== k.action || next.assetType !== k.assetType) { edits.push(next); Object.assign(k, next); }
    }
    if (edits.length) {
      await tx.query(
        `UPDATE target_keywords t SET keep = x.keep, money = x.money, action = x.action, asset_type = x."assetType"
           FROM jsonb_to_recordset($2::jsonb) AS x(id bigint, keep boolean, money boolean, action text, "assetType" text) WHERE t.id = x.id AND t.list_id = $1`, [l.id, JSON.stringify(edits)]);
      const name = new Map(rows.map((r) => [r.id, r.keyword]));
      await audit(tx, { ...d.who(req), action: "strategy.list.edited", clientId, target: String(l.id), inputs: { version: l.version, changed: edits.length, rows: edits.map(({ id, ...e }) => ({ keyword: name.get(id), ...e })) }, contentSha256: listContentSha(rows) });
    }
    return { changed: edits.length, rows };
  };

  app.post<{ Params: { client: string; id: string } }>("/strategy/:client/lists/:id/save", async (req, reply) => {
    const c = await ownerClient(req, reply); if (!c) return reply;
    const text = await change(req, reply, c.id, async (tx, l) => { const r = await saveForm(tx, req, c.id, l); return r.changed ? `Saved ${plural(r.changed, "change")}.` : "Nothing to save."; });
    return text === null ? reply : back(reply, c.id, "ok", text);
  });

  app.post<{ Params: { client: string; id: string } }>("/strategy/:client/lists/:id/approve", async (req, reply) => {
    const c = await ownerClient(req, reply); if (!c) return reply;
    // Save first: what gets approved is what is on the screen, and the edits survive the 2FA step
    let expectedSha256 = "";
    if ((await change(req, reply, c.id, async (tx, l) => { expectedSha256 = listContentSha((await saveForm(tx, req, c.id, l)).rows); return ""; })) === null) return reply;
    if (!twofaFresh(req.auth.session)) return reply.redirect("/account/verify?next=" + encodeURIComponent(url(c.id)));
    try {
      const r = await approveTargetList(req.db, d.mk, { clientId: c.id, listId: listId(req), userId: req.auth.user!.id, twofaAt: req.auth.session!.twofaAt, ip: d.who(req).ip, expectedSha256 });
      return back(reply, c.id, "ok", `Version ${r.version} is approved. ${plural(r.tracked, "keyword")} tracked from the next daily run${r.stopped ? `, ${r.stopped} no longer tracked` : ""}.`);
    } catch (e: any) {
      if (e instanceof ApprovalError && e.code === "stale_2fa") return reply.redirect("/account/verify?next=" + encodeURIComponent(url(c.id)));
      if (e instanceof ApproveRefused || e instanceof ApprovalError) return back(reply, c.id, "err", `Not approved. ${e.message}`);
      throw e;
    }
  });

  app.post<{ Params: { client: string; id: string }; Body: Record<string, string> }>("/strategy/:client/lists/:id/add", async (req, reply) => {
    const c = await ownerClient(req, reply); if (!c) return reply;
    const k = normKeyword(req.body?.keyword);
    if (!k || !adsForm(k)) return back(reply, c.id, "err", "Type a keyword of at most 80 characters and 10 words.");
    const text = await change(req, reply, c.id, async (tx, l) => {
      const r = await addManual(tx, c.id, l.id, k);
      await audit(tx, { ...d.who(req), action: "strategy.list.keyword_added", clientId: c.id, target: String(l.id), inputs: { version: l.version, keyword: k, result: r } });
      return r === "added" ? `Added "${k}".` : `"${k}" was already in the draft; it is kept.`;
    });
    return text === null ? reply : back(reply, c.id, "ok", text);
  });

  app.post<{ Params: { client: string }; Body: Record<string, string> }>("/strategy/:client/revise", async (req, reply) => {
    const c = await ownerClient(req, reply); if (!c) return reply;
    const raw = String(req.body?.keyword ?? "").trim(); const k = raw ? normKeyword(raw) : "";
    if (raw && (!k || !adsForm(k))) return back(reply, c.id, "err", "Type a keyword of at most 80 characters and 10 words, or leave the box empty.");
    try {
      const l = await reviseApproved(req.db, d.sys, c.id, d.who(req));
      let added = "";
      if (k) {
        const r = await withTx(req.db, (tx) => addManual(tx, c.id, l.id, k));
        const rows = await listKeywords(req.db, c.id, l.id);
        await putInboxItem(req.db, l, rows, true);
        await audit(d.sys, { ...d.who(req), action: "strategy.list.keyword_added", clientId: c.id, target: String(l.id), inputs: { version: l.version, keyword: k, result: r } });
        added = r === "added" ? ` "${k}" was added.` : ` "${k}" was already on the list.`;
      }
      return back(reply, c.id, "ok", `Draft version ${l.version} is a copy of the approved list.${added} Check it, then approve it.`);
    } catch (e) { if (e instanceof ReviseRefused) return back(reply, c.id, "err", e.message); throw e; }
  });

  app.post<{ Params: { client: string; id: string } }>("/strategy/:client/lists/:id/delete", async (req, reply) => {
    const c = await ownerClient(req, reply); if (!c) return reply;
    try {
      await withTx(req.db, async (tx) => {
        const l = await lockList(tx, c.id, listId(req));
        if (!l) throw new Refused("That list no longer exists.");
        if (l.status !== "draft") throw new Refused("Only a draft can be deleted.");
        await tx.query("DELETE FROM target_lists WHERE id = $1", [l.id]);
        await decideInboxItem(tx, c.id, l.id, "rejected", req.auth.user!.id, "The draft was deleted");
        const open = await newestDraft(tx, c.id); // an older draft is the open one again
        if (open) await putInboxItem(tx, open, await listKeywords(tx, c.id, open.id), true);
        await audit(tx, { ...d.who(req), action: "strategy.list.deleted", clientId: c.id, target: String(l.id), inputs: { version: l.version } });
      });
    } catch (e) { if (e instanceof Refused) return back(reply, c.id, "err", e.message); throw e; }
    return back(reply, c.id, "ok", "Draft deleted.");
  });
}

/** Everything editable about every row, kept or not: detects a form filled in on an out-of-date page. */
const stateSha = (rows: TargetKeyword[]) => listContentSha(rows.map((r) => ({ ...r, keep: true, assetType: `${r.assetType ?? ""}|${r.keep}` })));
