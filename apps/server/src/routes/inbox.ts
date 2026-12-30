/**
 * The Approval Inbox (build prompt section 11; docs/PHASE-3-SPEC.md C.3): the owner's main screen.
 *
 *   GET  /inbox                  what waits, most concrete findings first
 *   GET  /inbox/:id              one item: content with highlights, scorecard, findings, decision
 *   POST /inbox/:id/facts        "Facts checked" on exactly the content shown (owner or editor)
 *   POST /inbox/:id/approve      owner with fresh 2FA; signs an approval of exactly the content shown
 *   GET, POST /inbox/:id/edit    owner: change the text, which clears the fact check and approval
 *   POST /inbox/:id/reject       owner, with a reason
 *   POST /inbox/:id/snooze       owner: 1, 3 or 7 days
 *   POST /inbox/batch            always refused in Phase 3
 *
 * Every form that decides something carries the hash of the content the person was looking at. If
 * the stored content has another hash by then, nothing happens. Nothing here publishes or uses AI.
 * An approved asset's page also shows the "Publish" panel of routes/publishing.ts, which has its own actions.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { twofaFresh } from "../auth/users.js";
import { withTx } from "../db/client.js";
import { APPROVAL_VALID_MS, ApprovalError, assetContentSha, recordApproval, revokeApprovals, verifyApproval, type Queryable, type Verification } from "../inbox/approvals.js";
import { applyForm, EditError, formValues, IMAGE_PARTS, LINK_PARTS, schemaText, storeOwnerEdit } from "../inbox/edit.js";
import { Highlighter } from "../inbox/highlight.js";
import { approvedKeywords, assetFacts, getItem, keptReview, listItems, lockInbox, normKeyword, OWNER_EDIT, placeholdersIn, reviewMinutes, serpSummaries, syncInbox, syncLocked, ymylFindings, type InboxItem } from "../inbox/sync.js";
import { audit } from "../repo/audit.js";
import { esc, hidden, msg, page } from "../web/pages.js";
import { publishPanel, type PublishingRouteDeps } from "./publishing.js";

const KIND_LABEL: Record<string, string> = { asset: "Page or article", target_list: "Target keyword list" };
const STATUS_LABEL: Record<string, string> = { open: "Waiting", snoozed: "Snoozed", approved: "Approved", rejected: "Rejected" };
const DONE: Record<string, string> = {
  facts: "Facts checked: recorded for exactly this text.",
  approved: "Approved. The approval covers exactly this text and lasts 72 hours. Nothing was published. Next: make a preview under \"Publish\" below.",
  verified: "Confirmed that it's you. Now press the button again.",
  edited: "Saved. The automatic checks ran again. The fact check and any approval were cleared, because the text changed.",
  same: "Nothing was changed, so the fact check and approval stay as they were.",
  rejected: "Rejected. The reason is stored here.", snoozed: "Snoozed.",
};
const SNOOZE_DAYS: Record<string, string> = { "1": "1 day", "3": "3 days", "7": "1 week" };
const CRITERIA: Record<string, string> = { grammar: "Grammar", accuracy: "Accuracy", human: "Human", seo: "SEO", aeo: "AEO" };
const STALE: Record<string, string> = {
  hash_changed: "The text changed after it was approved, so that approval no longer counts.", expired: "The approval ran out after 72 hours.",
  revoked: "An earlier approval was withdrawn.", bad_signature: "The stored approval failed its signature check, so it doesn't count. Someone may have changed it in the database: check the audit log.",
};
const CHANGED = "The text changed since you opened this page. Read the current version below, then decide again.";
const BATCH_REFUSED = "Batch approval isn't available. New pages and improvements to page text are approved one at a time, after someone has read them.";

const STYLE = `<style>
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch} .chip{display:inline-block;padding:2px 9px;margin:2px 4px 2px 0;border-radius:999px;background:var(--panel-2);font-size:.82rem}
.chip.bad{background:var(--bad-bg)} .chip.good{background:var(--good-bg)} .chip.add,mark.ph{background:#ffe48a;color:#3b2f00}
a.item{display:block;color:inherit;text-decoration:none;margin-bottom:12px} a.item:hover,a.item:focus{border-color:var(--accent)} a.item h2{margin:0 0 4px}
.minutes{font-size:1.15rem;font-weight:600;margin:0 0 12px} .content{overflow-wrap:anywhere;line-height:1.65} .content h1{font-size:1.3rem;margin:18px 0 8px} .content h2{margin:22px 0 8px} .content h3{font-size:1rem;margin:16px 0 6px} .content table{min-width:520px} .content td,.content th{overflow-wrap:normal}
mark{color:inherit;border-radius:3px;padding:1px 2px} mark.fact{background:var(--good-bg)} mark.claim{background:var(--bad-bg);box-shadow:inset 0 -2px 0 var(--bad)}
sup.refs{font-size:.7rem;margin-left:2px;line-height:1} sup.refs a{text-decoration:none;padding:0 1px} sup.refs .rc,sup.refs .rn{color:var(--bad);font-weight:600}
.quote{color:var(--muted);border-left:3px solid var(--border);padding-left:8px;margin:4px 0} .pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:.88rem;background:var(--panel-2);border-radius:6px;padding:12px;margin:0}
ul.plain{list-style:none;padding:0;margin:0} ul.plain>li{padding:8px 0;border-bottom:1px solid var(--border);overflow-wrap:anywhere} ul.plain>li:last-child{border-bottom:0} :target{outline:2px solid var(--accent);outline-offset:2px}
textarea{width:100%;padding:9px 10px;border:1px solid var(--border);border-radius:6px;background:var(--panel);color:var(--fg);font:inherit} textarea.code{font-family:ui-monospace,Menlo,monospace;font-size:.88rem}
summary{cursor:pointer;min-height:40px;display:flex;align-items:center;font-weight:600} fieldset{border:1px solid var(--border);border-radius:6px;margin:0 0 12px;padding:4px 12px 12px} legend{padding:0 6px;color:var(--muted);font-size:.85rem}
.acts button,.acts .btn{min-height:44px} button[disabled]{opacity:.5;cursor:not-allowed} select,.filters button{min-height:40px}
@media(max-width:700px){.wrap{padding:16px 12px 48px} header.top{flex-wrap:wrap} .panel{padding:14px} .row>*{flex:1 1 100%} .filters>*{flex:1 1 45%} main button,main .btn{width:100%;text-align:center;min-height:44px} input[type=text],textarea,select{font-size:16px!important}}
</style>`;

const usd = (n: number) => "$" + (n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2));
const when = (t: any) => (t ? new Date(t).toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" }) : "");
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const score = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(1) : "-");
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const texts = (v: unknown): string[] => list(v).filter((x) => typeof x === "string" && x.trim());
const chip = (t: string, cls = "") => `<span class="chip ${cls}">${esc(t)}</span>`;
const strategyUrl = (clientId: string) => `/strategy?client=${encodeURIComponent(clientId)}`;

interface Loaded { item: InboxItem; asset: any | null; sha: string | null }
interface Gate { placeholders: string[]; factCheck: { by: string; at: Date } | null; ymyl: any[]; ymylUnreviewed: boolean; approval: Verification; reasons: string[] }

export function registerInboxRoutes(app: FastifyInstance, d: PublishingRouteDeps) {
  const role = (req: FastifyRequest) => req.auth.user!.role;
  const html = (reply: FastifyReply, req: FastifyRequest, title: string, body: string, code = 200) =>
    reply.code(code).type("text/html").header("cache-control", "no-store").send(page(title, STYLE + body, { user: req.auth.user }));

  /** An item through the request's own scope: another client's item doesn't exist. */
  async function load(req: FastifyRequest, raw: string): Promise<Loaded | null> {
    if (!/^\d{1,15}$/.test(raw)) return null;
    const item = await getItem(req.db, Number(raw));
    return item ? withAsset(req.db, item) : null;
  }
  async function withAsset(q: Queryable, item: InboxItem, lock = false): Promise<Loaded> {
    if (item.kind !== "asset") return { item, asset: null, sha: null };
    const r = await q.query(`SELECT data FROM assets WHERE id = $1 AND client_id = $2${lock ? " FOR UPDATE" : ""}`, [item.refId, item.clientId]);
    const asset = r.rows[0]?.data ?? null;
    try { return { item, asset, sha: assetContentSha(asset) }; } catch { return { item, asset: null, sha: null }; }
  }

  /** Everything that stands between this content and an approval. Used to show the checklist and, inside the transaction, to refuse. */
  async function gate(q: Queryable, x: Loaded): Promise<Gate> {
    const ref = { clientId: x.item.clientId, itemType: "asset", itemId: x.item.refId };
    const review = keptReview(x.asset);
    const placeholders = placeholdersIn(x.asset.final);
    const fc = (await q.query("SELECT checked_by, checked_at FROM fact_checks WHERE client_id = $1 AND asset_id = $2 AND content_sha256 = $3", [ref.clientId, ref.itemId, x.sha])).rows[0];
    const ymyl = ymylFindings(review);
    // On a YMYL domain a page reviewed without the YMYL rules may have findings nobody looked for.
    const isYmyl = (await q.query("SELECT ymyl FROM domains WHERE client_id = $1", [ref.clientId])).rows[0]?.ymyl === true;
    const ymylUnreviewed = isYmyl && review?.ymyl !== true;
    const reasons: string[] = [];
    if (placeholders.length) reasons.push(`${plural(placeholders.length, "missing fact")} still to fill in (the [ADD: ...] placeholders)`);
    if (ymyl.length) reasons.push(`${plural(ymyl.length, "YMYL finding")} open. Fix the text, then run another review round in the machine so the reviewer can clear them`);
    if (ymylUnreviewed) reasons.push("this is a YMYL site and the page wasn't reviewed with the YMYL rules. Run another review round in the machine");
    if (!fc) reasons.push("nobody has checked the facts of this exact text yet");
    return { placeholders, factCheck: fc ? { by: fc.checked_by, at: fc.checked_at } : null, ymyl, ymylUnreviewed, approval: await verifyApproval(q, d.mk, { ...ref, contentSha256: x.sha! }), reasons };
  }

  /** The owner sees who did something by email; everyone else sees a role, not other people's addresses. */
  async function person(req: FastifyRequest, id: string | null): Promise<string> {
    if (!id) return "someone";
    if (id === req.auth.user!.id) return "you";
    const u = (await d.sys.query("SELECT email, role FROM users WHERE id = $1", [id])).rows[0];
    return u ? (role(req) === "owner" ? String(u.email) : `the ${u.role}`) : "a removed user";
  }

  /* ------------------------------------------------------------ list */

  app.get<{ Querystring: { client?: string; kind?: string; show?: string; err?: string } }>("/inbox", async (req, reply) => {
    const clients = (await req.db.query("SELECT id, name FROM clients ORDER BY name, id")).rows as Array<{ id: string; name: string }>;
    const problems: string[] = [];
    for (const c of clients) {
      try { await syncInbox(req.db, d.sys, c.id, { mk: d.mk }); } catch (e: any) { req.log.error({ err: e, client: c.id }, "inbox sync failed"); problems.push(c.name); }
    }
    const client = clients.find((c) => c.id === req.query.client)?.id;
    const kind = String(req.query.kind ?? "") in KIND_LABEL ? String(req.query.kind) : undefined;
    const show = String(req.query.show ?? "") in STATUS_LABEL ? String(req.query.show) : "open";
    const open = await listItems(req.db, { status: "open" });
    const items = show === "open" ? open.filter((i) => (!client || i.clientId === client) && (!kind || i.kind === kind)) : await listItems(req.db, { status: show, clientId: client, kind });
    const minutes = open.reduce((t, i) => t + reviewMinutes(i), 0);
    const opt = (v: string, label: string, sel: boolean) => `<option value="${esc(v)}" ${sel ? "selected" : ""}>${esc(label)}</option>`;
    const body = `<h1>Inbox</h1>${msg(req.query.err)}${problems.length ? msg(`The list could not be updated for: ${problems.join(", ")}. What you see may be out of date.`) : ""}
      <p class="minutes">Estimated review time today: ${plural(minutes, "minute")}</p>
      <form method="get" action="/inbox" class="row filters" style="align-items:end;margin-bottom:16px">
        <div><label for="f-client">Client</label><select id="f-client" name="client">${opt("", "All clients", !client)}${clients.map((c) => opt(c.id, c.name, c.id === client)).join("")}</select></div>
        <div><label for="f-kind">Kind</label><select id="f-kind" name="kind">${opt("", "Everything", !kind)}${Object.entries(KIND_LABEL).map(([k, l]) => opt(k, l, k === kind)).join("")}</select></div>
        <div><label for="f-show">Show</label><select id="f-show" name="show">${Object.entries(STATUS_LABEL).map(([k, l]) => opt(k, l, k === show)).join("")}</select></div>
        <div><button class="secondary">Filter</button></div></form>
      ${items.length ? items.map(card).join("") : `<div class="panel"><p style="margin:0">${show === "open" ? "Nothing is waiting for you." : `Nothing ${STATUS_LABEL[show].toLowerCase()}.`}</p></div>`}
      <p class="small muted">Pages with claims the reviewer couldn't trace come first, then missing facts, then automatic-check findings, then the lowest score. The score is a rough guide only.</p>`;
    return html(reply, req, "Inbox", body);
  });

  function card(i: InboxItem): string {
    const x = i.data; const chips: string[] = [];
    if (x.ymyl) chips.push(chip(plural(x.ymyl, "YMYL finding"), "bad"));
    if (x.claims) chips.push(chip(`${plural(x.claims, "claim")} to check`, "bad"));
    if (x.placeholders) chips.push(chip(`${plural(x.placeholders, "fact")} missing`, "add"));
    if (x.checks) chips.push(chip(plural(x.checks, "automatic finding")));
    if (i.kind === "asset") chips.push(chip(`Score ${score(x.overall)}`));
    if (i.kind === "asset" && x.onApprovedList === false) chips.push(chip("Not on the approved keyword list"));
    if (x.mock) chips.push(chip("Test text (mock job)", "bad"));
    if (x.stale) chips.push(chip(x.stale === "hash_changed" ? "Changed since approval" : x.stale === "expired" ? "Approval ran out" : "Approval no longer valid", "bad"));
    const what = i.kind === "asset" ? [x.improve ? "Improve an existing page" : x.typeName, x.keyword ? `keyword: ${x.keyword}` : ""] : [KIND_LABEL[i.kind] ?? i.kind];
    return `<a class="panel item" href="/inbox/${i.id}"><h2>${esc(x.title || KIND_LABEL[i.kind] || i.kind)}</h2>
      <div class="small muted">${[i.clientName, ...what].filter(Boolean).map((t) => esc(t)).join(" · ")}</div><div style="margin:6px 0">${chips.join("")}</div>
      <div class="small muted">About ${plural(reviewMinutes(i), "minute")} to review${typeof x.costUsd === "number" ? ` · AI cost ${usd(x.costUsd)}` : ""}${i.status === "snoozed" ? ` · back ${esc(when(i.snoozeUntil))}` : ""}${i.status === "rejected" && i.rejectReason ? ` · ${esc(i.rejectReason.slice(0, 140))}` : ""}</div></a>`;
  }

  /* ------------------------------------------------------------ one item */

  app.get<{ Params: { id: string }; Querystring: { done?: string; err?: string } }>("/inbox/:id", async (req, reply) => {
    const first = await load(req, req.params.id);
    if (!first) return reply.code(404).send("Not found");
    await syncInbox(req.db, d.sys, first.item.clientId, { mk: d.mk });
    const x = await load(req, req.params.id);
    if (!x) return reply.code(404).send("Not found");
    const head = `<p class="small"><a href="/inbox">Back to the inbox</a></p>${msg(DONE[req.query.done ?? ""], "ok")}${msg(req.query.err)}`;
    if (x.item.kind !== "asset") return html(reply, req, "Inbox", head + otherItem(req, x.item));
    if (!x.asset || !x.sha) return html(reply, req, "Inbox", head + `<div class="panel"><h1>${esc(x.item.data.title)}</h1>${msg("This item's text can't be read. Open the machine and check the asset.")}</div>`);
    return html(reply, req, String(x.item.data.title ?? "Inbox"), head + await assetPage(req, x));
  });

  /** Target keyword lists are decided on the Strategy page, where their rules live. */
  function otherItem(req: FastifyRequest, i: InboxItem): string {
    const skip = new Set(["title", "summary", "stamp", "reviewMinutes"]);
    const flat = Object.entries(i.data).flatMap(([k, v]) => (v && typeof v === "object" && !Array.isArray(v) && k !== "summary" ? Object.entries(v) : [[k, v] as [string, unknown]]));
    const rows = flat.map(([k, v]): [string, unknown] => [k, Array.isArray(v) ? texts(v).join(", ") : v]).filter(([k, v]) => !skip.has(k) && ["string", "number", "boolean"].includes(typeof v) && v !== "").slice(0, 30);
    const nice = (k: string) => { const t = k.replace(/([A-Z])/g, " $1").replace(/_/g, " ").toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };
    const sum = i.data.summary;
    return `<div class="panel"><h1>${esc(i.data.title || KIND_LABEL[i.kind] || i.kind)}</h1><p class="small muted">${esc(i.clientName)} · ${esc(KIND_LABEL[i.kind] ?? i.kind)} · ${esc(STATUS_LABEL[i.status] ?? i.status)}</p>
      ${typeof sum === "string" ? `<p>${esc(sum)}</p>` : sum && typeof sum === "object" ? `<pre class="pre">${esc(JSON.stringify(sum, null, 2))}</pre>` : ""}
      ${rows.length ? `<div class="scroll"><table>${rows.map(([k, v]) => `<tr><th>${esc(nice(k))}</th><td>${esc(v === true ? "yes" : v === false ? "no" : v)}</td></tr>`).join("")}</table></div>` : ""}
      ${i.kind === "target_list" ? `<div class="acts"><a class="btn" href="${esc(strategyUrl(i.clientId))}">Open on the Strategy page</a></div><p class="small muted">You check, change and approve the keyword list there.</p>` : ""}
      ${role(req) === "owner" && (i.status === "open" || i.status === "snoozed") ? snoozeForm(i) : ""}</div>`;
  }

  const snoozeForm = (i: InboxItem) => `<form method="post" action="/inbox/${i.id}/snooze" class="acts row" style="align-items:end"><div><label for="days">Not now</label><select id="days" name="days">${Object.entries(SNOOZE_DAYS).map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select></div><div><button class="secondary">Snooze</button></div></form>`;

  async function assetPage(req: FastifyRequest, x: Loaded): Promise<string> {
    const { item, asset } = x; const f = asset.final; const review = keptReview(asset) ?? {}; const facts = assetFacts(asset); const g = await gate(req.db, x);
    const isOwner = role(req) === "owner"; const canCheck = role(req) !== "viewer"; const data = item.data;
    const used = texts(review.clientFactsUsed); const claims = texts(review.inventedClaims);
    const hl = new Highlighter({ facts: used, claims, brand: item.clientName });
    // Rendered first: it also tells us which facts and claims were located.
    const bodyHtml = hl.markdown(f.markdown);
    const field = (label: string, v: unknown) => (typeof v === "string" && v.trim() ? `<tr><th>${esc(label)}</th><td>${hl.text(v)}</td></tr>` : "");
    const metaHtml = field("Title tag", f.titleTag) + field("Meta description", f.metaDescription) + field("URL", f.slug) + field("H1", f.h1) + field("Main keyword", f.primaryKeyword) + field("Other keywords", texts(f.secondaryKeywords).join(", "));
    const rows = (v: unknown, parts: readonly string[]) => list(v).filter((r) => r && typeof r === "object").map((r) => `<tr>${parts.map((p) => `<td>${hl.text(r[p])}</td>`).join("")}</tr>`).join("");
    const images = rows(f.images, IMAGE_PARTS); const links = rows(f.internalLinks, LINK_PARTS);
    const serp = (await serpSummaries(req.db, item.clientId, asset.keyword)).get(normKeyword(asset.keyword));
    const listed = await approvedKeywords(req.db, item.clientId);
    const edits = list(asset.history).filter((h) => h?.kind === OWNER_EDIT);
    // The owner changed the text after the last review: the reviewer's findings describe the older text. A finding
    // whose quoted words are no longer anywhere in the page is folded away, so the list shows what still applies.
    const hist = list(asset.history); const editedSince = facts.edited || (hist.length > 0 && hist[hist.length - 1]?.kind === OWNER_EDIT); // facts.edited also covers an edit made on the Library screen
    const plain = (t: unknown) => String(t ?? "").normalize("NFKC").toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/[*_`#>|\\]/g, " ").replace(/\s+/g, " ").trim();
    const leaves = (v: unknown, out: string[] = []): string[] => { if (typeof v === "string") out.push(v); else if (v && typeof v === "object") for (const x of Object.values(v)) leaves(x, out); return out; };
    const whole = editedSince ? plain(leaves(f).join("\n")) : "";
    const stillThere = (quote: unknown): boolean => {
      if (!editedSince) return true;
      const parts = plain(quote).split(/\.{3,}|\u2026/).map((x) => x.trim()).filter((x) => x.length >= 8);
      return parts.length === 0 || parts.every((x) => whole.includes(x)); // no usable quote: can't tell, so it stays
    };
    const p: string[] = [];

    // what this is, and what still blocks it
    const ok = (yes: boolean, yesText: string, noText: string) => `<li>${chip(yes ? "Done" : "To do", yes ? "good" : "bad")} ${yes ? yesText : noText}</li>`;
    const a = g.approval;
    p.push(`<div class="panel"><h1>${esc(facts.title)}</h1><p class="small muted">${[item.clientName, facts.improve ? "Improve an existing page" : facts.typeName, `keyword: ${facts.keyword}`, STATUS_LABEL[item.status] ?? item.status].map((t) => esc(t)).join(" · ")}</p>
      ${a.ok ? msg(`Approved by ${await person(req, a.approval.approvedBy)} on ${when(a.approval.approvedAt)}. Good until ${when(a.approval.expiresAt)}, for exactly this text.`, "ok") : a.reason !== "none" ? msg(STALE[a.reason]) : ""}
      ${item.status === "snoozed" ? msg(`Snoozed until ${when(item.snoozeUntil)}.`, "ok") : ""}
      ${item.rejectReason ? msg(`${item.status === "rejected" ? `Rejected by ${await person(req, item.decidedBy)} on ${when(item.decidedAt)}` : "Last time it was rejected"}: ${item.rejectReason}`) : ""}
      ${data.mock ? msg("This is test text from a mock job, not real content.") : ""}
      ${listed && !listed.has(normKeyword(asset.keyword)) ? `<div class="msg err">This keyword isn't on the approved keyword list. You can approve the text, but it can't be published until the keyword is on the list.${isOwner ? ` To add it for free, open <a href="${esc(strategyUrl(item.clientId))}">the Strategy page</a> and use "Change the approved list".` : ""}</div>` : ""}
      <ul class="plain">${ok(!g.placeholders.length, "No missing facts", `<a href="#placeholders">${plural(g.placeholders.length, "missing fact")} to fill in</a>`)}
      ${ok(!!g.factCheck, g.factCheck ? `Facts checked by ${esc(await person(req, g.factCheck.by))}, ${esc(when(g.factCheck.at))}` : "", "Read the text and check its facts")}
      ${g.ymyl.length || g.ymylUnreviewed ? ok(false, "", g.ymyl.length ? `<a href="#ymyl">${plural(g.ymyl.length, "YMYL finding")} open</a>` : "Needs a review with the YMYL rules") : ""}</ul>
      <p class="small muted">About ${plural(facts.reviewMinutes, "minute")} to review · ${facts.words} words · ${typeof data.costUsd === "number" ? `AI cost ${usd(data.costUsd)}` : "AI cost not recorded"}</p>
      <div class="acts"><a class="btn" href="#decide">Go to the decision</a></div></div>`);
    p.push(await publishPanel(req, d, { clientId: item.clientId, assetId: item.refId, back: `/inbox/${item.id}` })); // empty until the text is approved

    if (g.ymyl.length) p.push(`<div class="panel" id="ymyl"><h2>Must be fixed first (YMYL)</h2>${issues(g.ymyl)}</div>`);
    if (g.placeholders.length) p.push(`<div class="panel" id="placeholders"><h2>Missing facts (${g.placeholders.length})</h2><ul class="plain">${g.placeholders.map((t) => `<li><mark class="ph">${esc(t)}</mark></li>`).join("")}</ul>
      <p class="small muted">${isOwner ? `<a href="/inbox/${item.id}/edit">Edit the text</a> to fill them in, or add` : "Add"} them to the client profile and run another round.</p></div>`);

    // the text
    p.push(`<div class="panel"><h2>The text</h2>
      <p class="small"><mark class="claim">Red</mark>: the reviewer couldn't find this in the profile. <mark class="fact">Green</mark>: seems to match a profile fact the reviewer listed. <mark class="ph">Yellow</mark>: a fact is missing. The small codes link to the lists below the text.</p>
      <p class="small"><strong>The colors are a best-effort aid, not a guarantee.</strong> Sentences are matched by shared words and figures, so some are missed and a green one can still be wrong. Your own check is what counts.${facts.edited ? " The text was edited after the last review, so the reviewer hasn't seen all of it." : ""}</p>
      ${metaHtml ? `<div class="scroll"><table>${metaHtml}</table></div>` : ""}<div class="content">${bodyHtml}</div>
      ${links ? `<h2 style="margin-top:20px">Internal links</h2><div class="scroll"><table><tr><th>Link text</th><th>Goes to</th></tr>${links}</table></div>` : ""}
      ${images ? `<h2 style="margin-top:20px">Images to add</h2><div class="scroll"><table><tr><th>Where</th><th>What it shows</th><th>Alt text</th></tr>${images}</table></div>` : ""}
      ${list(f.schema).length ? `<details><summary>Schema code (${plural(list(f.schema).length, "block")})</summary>${list(f.schema).map((b) => `<div class="scroll" style="margin-bottom:8px"><pre class="pre">${hl.code(schemaText(b))}</pre></div>`).join("")}</details>` : ""}
      ${typeof f.schemaNotes === "string" && f.schemaNotes.trim() ? `<details><summary>Notes on the schema</summary><p>${hl.text(f.schemaNotes)}</p></details>` : ""}</div>`);

    // reviewer
    const others = list(review.issues).filter((i) => !g.ymyl.includes(i));
    const current = others.filter((i) => stillThere(i?.quote)); const gone = others.filter((i) => !current.includes(i));
    p.push(`<div class="panel"><h2>What the reviewer found${editedSince ? " (before your edit)" : ""}</h2>
      ${editedSince ? msg(`You changed the text after this review, so the reviewer has not read the text as it is now. Findings that quote words no longer in the page are folded away under "No longer in the text". Queue another round on the Run screen if you want a fresh review.`, "ok") : ""}
      ${typeof review.verdict === "string" && review.verdict ? `<p>${esc(review.verdict)}</p>` : ""}
      <h2>Claims to check (${claims.length})</h2>${claims.length ? `<ul class="plain">${claims.map((c, i) => `<li id="claim-${i + 1}"><strong>C${i + 1}</strong> ${esc(c)}${hl.foundClaims.has(i + 1) ? "" : ` <span class="muted small">(${editedSince ? "not found in the text as it is now; your edit may have removed it" : "not located in the text: look for it yourself"})</span>`}</li>`).join("")}</ul>` : `<p class="muted">The reviewer listed none.</p>`}
      <h2 style="margin-top:16px">Other findings (${current.length})</h2>${issues(current)}
      ${gone.length ? `<details id="gone"><summary>No longer in the text (${gone.length})</summary><p class="small muted">The words these findings quote are not in the page any more.</p>${issues(gone)}</details>` : ""}
      ${texts(review.missingFacts).length ? `<details><summary>Facts the reviewer says are missing (${texts(review.missingFacts).length})</summary><ul>${texts(review.missingFacts).map((t) => `<li>${esc(t)}</li>`).join("")}</ul></details>` : ""}
      <details open><summary>Profile facts the reviewer says are used (${used.length})</summary><ul class="plain">${used.map((t, i) => `<li id="fact-${i + 1}"><strong>F${i + 1}</strong> ${esc(t)}${hl.foundFacts.has(i + 1) ? "" : ` <span class="muted small">(not located in the text)</span>`}</li>`).join("")}</ul></details></div>`);

    // scorecard
    const crit = [...Object.keys(CRITERIA), ...Object.keys(facts.scores).filter((k) => !(k in CRITERIA))];
    const names: Record<string, string> = { ...CRITERIA, ...Object.fromEntries(list(review.criteria).filter((c) => c?.key).map((c) => [String(c.key), String(c.name)])) };
    const lint = list(asset.lint).filter((i) => i && i.severity !== "info");
    p.push(`<div class="panel"><h2>Scorecard</h2><div class="scroll"><table><tr>${crit.map((k) => `<th>${esc(names[k] ?? k)}</th>`).join("")}<th>Overall</th></tr><tr>${crit.map((k) => `<td>${score(facts.scores[k])}</td>`).join("")}<td><strong>${score(facts.overall)}</strong></td></tr></table></div>
      <p class="small muted">Out of 10, from the last AI review${edits.length ? ". The text was edited after that review and has not been scored again" : ""}. A rough guide only: two reviews of the same page can differ by a point. The findings above matter more.</p>
      ${texts(review.caps).length ? `<p class="small">Limits applied: ${esc(texts(review.caps).join("; "))}</p>` : ""}
      <h2>Automatic checks (${lint.length})</h2>${lint.length ? `<ul class="plain">${lint.map((i) => `<li>${chip(String(i.severity), i.severity === "high" ? "bad" : "")} ${esc(i.message)}${i.quote ? `<div class="quote small">${esc(i.quote)}</div>` : ""}</li>`).join("")}</ul>` : `<p class="muted">No findings.</p>`}
      <h2 style="margin-top:16px">How different it is</h2><p>${facts.similarity ? `Closest of this client's own pages: "${esc(facts.similarity.keyword)}", ${Math.round(facts.similarity.score * 100)}% alike.${facts.similarity.score >= 0.5 ? " <strong>Too similar to publish as a separate page.</strong>" : facts.similarity.score >= 0.35 ? " It reads like a variant." : ""}` : "No other page of this kind to compare with."}</p>
      ${facts.competitorSimilarity.length ? `<ul class="plain">${facts.competitorSimilarity.map((c) => `<li class="small">Competitor ${esc(c.url)}: ${Math.round(c.score * 100)}% alike${edits.length ? " (before your edit)" : ""}</li>`).join("")}</ul>` : `<p class="small muted">Not compared with competitor pages.</p>`}</div>`);

    p.push(`<div class="panel"><h2>What ranks now</h2>${serp ? `<p class="small muted">Google's top 10 for this keyword, ${esc(when(serp.fetchedAt))}. The wording comes from other websites.</p><pre class="pre">${esc(serp.summary)}</pre>` : `<p class="muted">No live search results were saved for this keyword.</p>`}</div>`);

    p.push(decide(req, x, g, isOwner, canCheck));
    return p.join("");
  }

  function issues(items: any[]): string {
    if (!items.length) return `<p class="muted">None.</p>`;
    const order: Record<string, number> = { high: 0, medium: 1, low: 2 };
    return `<ul class="plain">${items.filter((i) => i && typeof i === "object").sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3)).map((i) => `<li>${chip(String(i.severity ?? ""), i.severity === "high" ? "bad" : "")} <span class="small muted">${esc(CRITERIA[i.criterion] ?? i.criterion)}</span>
      ${i.quote ? `<div class="quote small">${esc(i.quote)}</div>` : ""}<div>${esc(i.fix)}</div></li>`).join("")}</ul>`;
  }

  function decide(req: FastifyRequest, x: Loaded, g: Gate, isOwner: boolean, canCheck: boolean): string {
    const { item } = x; const sha = hidden("sha", x.sha!); const base = `/inbox/${item.id}`;
    if (!canCheck) return `<div class="panel" id="decide"><h2>Decision</h2><p class="muted">Your account can only view.</p></div>`;
    const out: string[] = [];
    out.push(g.factCheck ? `<p>${chip("Done", "good")} Facts checked for this exact text.</p>`
      : `<form method="post" action="${base}/facts" class="acts">${sha}<p>I have read this text and checked every fact in it.</p><button>Facts checked</button></form>`);
    if (isOwner && !g.approval.ok) {
      out.push(g.reasons.length ? `<h2 style="margin-top:20px">Approve</h2><p>Not possible yet:</p><ul>${g.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul><div class="acts"><button disabled>Approve</button></div>`
        : `<h2 style="margin-top:20px">Approve</h2><form method="post" action="${base}/approve" class="acts">${sha}<p class="small muted">Covers exactly this text for ${APPROVAL_VALID_MS / 3600_000} hours. Any change cancels it. Nothing is published.${twofaFresh(req.auth.session) ? "" : " You'll be asked for a code from your authenticator app first. After entering it, come back to the inbox and approve."}</p><button>Approve</button></form>`);
    }
    if (isOwner) {
      out.push(`<h2 style="margin-top:20px">Approve with edits</h2><p class="small muted">Change the text first. It then needs a new fact check.</p><div class="acts"><a class="btn" href="${base}/edit">Edit the text</a></div>`);
      if (item.status !== "rejected") out.push(`<h2 style="margin-top:20px">Reject</h2><form method="post" action="${base}/reject" class="acts">${sha}<label for="reason">Why? (required)</label><textarea id="reason" name="reason" rows="3" maxlength="2000" required></textarea><button class="danger">Reject</button></form>`);
      if (item.status === "open" || item.status === "snoozed") out.push(snoozeForm(item));
    } else out.push(`<p class="small muted">Only the owner approves, edits here, rejects or snoozes.</p>`);
    return `<div class="panel" id="decide"><h2>Decision</h2>${out.join("")}</div>`;
  }

  /* ------------------------------------------------------------ actions */

  /** Runs a decision on an asset item: visibility (404), role (403), then a locked transaction in which the content must still be what the form showed. */
  async function act(req: FastifyRequest<any>, reply: FastifyReply, need: "owner" | "editor", fn: (c: pg.PoolClient, x: Loaded & { sha: string }) => Promise<string>, opts: { fresh?: boolean; rethrow?: boolean } = {}): Promise<unknown> {
    const seen = await load(req, (req.params as any).id);
    if (!seen) return reply.code(404).send("Not found");
    if (role(req) === "viewer") return reply.code(403).send("Your account can only view");
    if (need === "owner" && role(req) !== "owner") return reply.code(403).send("Only the owner can do this");
    const base = `/inbox/${seen.item.id}`;
    if (seen.item.kind !== "asset") return reply.redirect(`${base}?err=` + encodeURIComponent("Decide on the keyword list on the Strategy page."));
    // the same 12-hour rule as the owner forms in account.ts
    if (opts.fresh && !twofaFresh(req.auth.session)) return reply.redirect("/account/verify?next=" + encodeURIComponent(base));
    const posted = String((req.body as any)?.sha ?? "");
    try {
      const to = await withTx(req.db, async (c) => {
        await lockInbox(c, seen.item.clientId);
        const item = await getItem(c, seen.item.id);
        if (!item) throw new Refused("This item is no longer in the inbox.");
        const x = await withAsset(c, item, true);
        if (!x.asset || !x.sha) throw new Refused("This item's text can't be read.");
        if (posted !== x.sha) throw new Refused(CHANGED);
        return fn(c, x as Loaded & { sha: string });
      });
      return reply.redirect(`${base}?${to}`);
    } catch (e) {
      if (!opts.rethrow && (e instanceof Refused || e instanceof ApprovalError)) return reply.redirect(`${base}?err=${encodeURIComponent(e.message)}#decide`);
      throw e;
    }
  }
  const target = (x: Loaded) => `assets/${x.item.refId}`;

  app.post<{ Params: { id: string }; Body: Record<string, string> }>("/inbox/:id/facts", (req, reply) => act(req, reply, "editor", async (c, x) => {
    const r = await c.query("INSERT INTO fact_checks (client_id, asset_id, content_sha256, checked_by) VALUES ($1,$2,$3,$4) ON CONFLICT (client_id, asset_id, content_sha256) DO NOTHING", [x.item.clientId, x.item.refId, x.sha, req.auth.user!.id]);
    if (r.rowCount) await audit(c, { ...d.who(req), action: "inbox.facts_checked", clientId: x.item.clientId, target: target(x), contentSha256: x.sha });
    return "done=facts#decide";
  }));

  app.post<{ Params: { id: string }; Body: Record<string, string> }>("/inbox/:id/approve", (req, reply) => act(req, reply, "owner", async (c, x) => {
    const g = await gate(c, x);
    if (g.approval.ok) return "done=approved";
    if (g.reasons.length) throw new Refused("Not approved: " + g.reasons.join("; ") + ".");
    const uid = req.auth.user!.id;
    const a = await recordApproval(c, d.mk, { clientId: x.item.clientId, itemType: "asset", itemId: x.item.refId, contentSha256: x.sha, userId: uid, twofaAt: req.auth.session!.twofaAt, withEdits: x.asset.edited === true });
    await c.query("UPDATE inbox_items SET status = 'approved', content_sha256 = $2, snooze_until = NULL, reject_reason = NULL, decided_by = $3, decided_at = now(), updated_at = now(), data = data || '{\"stale\": null}' WHERE id = $1", [x.item.id, x.sha, uid]);
    await audit(c, { ...d.who(req), action: "inbox.approved", clientId: x.item.clientId, target: target(x), approvedBy: uid, contentSha256: x.sha, outputs: { approval: a.id, expiresAt: a.expiresAt, withEdits: a.withEdits } });
    return "done=approved";
  }, { fresh: true }));

  app.post<{ Params: { id: string }; Body: Record<string, string> }>("/inbox/:id/reject", (req, reply) => act(req, reply, "owner", async (c, x) => {
    const why = String(req.body?.reason ?? "").replace(/\u0000/g, "").trim().slice(0, 2000);
    if (!why) throw new Refused("Say why you're rejecting it.");
    const revoked = await revokeApprovals(c, { clientId: x.item.clientId, itemType: "asset", itemId: x.item.refId, reason: "rejected: " + why });
    await c.query("UPDATE inbox_items SET status = 'rejected', content_sha256 = $2, snooze_until = NULL, reject_reason = $3, decided_by = $4, decided_at = now(), updated_at = now(), data = data || '{\"stale\": null}' WHERE id = $1", [x.item.id, x.sha, why, req.auth.user!.id]);
    await audit(c, { ...d.who(req), action: "inbox.rejected", clientId: x.item.clientId, target: target(x), reason: why, contentSha256: x.sha, outputs: { approvalsWithdrawn: revoked } });
    return "done=rejected";
  }));

  // Snoozing hides an item of any kind; it decides nothing about its content, so it needs no hash.
  app.post<{ Params: { id: string }; Body: Record<string, string> }>("/inbox/:id/snooze", async (req, reply) => {
    const x = await load(req, req.params.id);
    if (!x) return reply.code(404).send("Not found");
    if (role(req) !== "owner") return reply.code(403).send(role(req) === "viewer" ? "Your account can only view" : "Only the owner can do this");
    const days = String(req.body?.days ?? "");
    if (!Object.hasOwn(SNOOZE_DAYS, days)) return reply.redirect(`/inbox/${x.item.id}?err=` + encodeURIComponent("Choose 1 day, 3 days or 1 week."));
    const r = await req.db.query("UPDATE inbox_items SET status = 'snoozed', snooze_until = now() + make_interval(days => $2), updated_at = now() WHERE id = $1 AND status IN ('open', 'snoozed')", [x.item.id, Number(days)]);
    if (!r.rowCount) return reply.redirect(`/inbox/${x.item.id}?err=` + encodeURIComponent("Only waiting items can be snoozed."));
    await audit(d.sys, { ...d.who(req), action: "inbox.snoozed", clientId: x.item.clientId, target: x.item.kind === "asset" ? target(x) : `${x.item.kind}/${x.item.refId}`, inputs: { days: Number(days) } });
    return reply.redirect(`/inbox/${x.item.id}?done=snoozed`);
  });

  /** Batch approval is only ever for title/meta rewrites and link insertions (section 11), and those kinds don't exist yet. */
  app.post("/inbox/batch", async (req, reply) => {
    if (role(req) !== "owner") return reply.code(403).send(role(req) === "viewer" ? "Your account can only view" : "Only the owner can do this");
    await audit(d.sys, { ...d.who(req), action: "inbox.batch_refused", reason: BATCH_REFUSED });
    return html(reply, req, "Inbox", `<div class="panel"><h1>Inbox</h1>${msg(BATCH_REFUSED)}<a class="btn" href="/inbox">Back to the inbox</a></div>`, 409);
  });

  /* ------------------------------------------------------------ approve with edits */

  function editPage(req: FastifyRequest, x: Loaded, v: Record<string, string>, err?: string): string {
    const f = x.asset.final; const keep = x.asset.kind === "improve";
    const id = (k: string) => `e-${k}`;
    const line = (k: string, label: string, note = "") => `<label for="${id(k)}">${esc(label)}</label><input type="text" id="${id(k)}" name="${k}" value="${esc(v[k])}">${note ? `<div class="small muted">${esc(note)}</div>` : ""}`;
    // HTML drops one line break right after <textarea>, so one is always added
    const area = (k: string, label: string, n: number, cls = "") => `<label for="${id(k)}">${esc(label)}</label><textarea id="${id(k)}" name="${k}" rows="${n}" class="${cls}">\n${esc(v[k])}</textarea>`;
    const rows = (key: string, count: number, one: string, parts: Array<[string, string]>) => Array.from({ length: count + 1 }, (_, i) => `<fieldset><legend>${esc(i < count ? `${one} ${i + 1}` : `Add a ${one.toLowerCase()}`)}</legend>${parts.map(([p, l]) => line(`${key}${i}_${p}`, l)).join("")}</fieldset>`).join("");
    const n = (k: string) => list(f[k]).length; const left = placeholdersIn(f);
    return `<p class="small"><a href="/inbox/${x.item.id}">Back without saving</a></p>${msg(err)}<h1>Edit: ${esc(x.item.data.title)}</h1>
      <p class="muted">Saving runs the automatic checks again and clears the fact check and any approval. You then check the facts and approve the new text.</p>
      ${left.length ? `<div class="panel"><h2>Missing facts to fill in (${left.length})</h2><ul>${left.map((t) => `<li><mark class="ph">${esc(t)}</mark></li>`).join("")}</ul><p class="small muted">Replace each one, brackets included, with a real fact, or delete the sentence.</p></div>` : ""}
      <form method="post" action="/inbox/${x.item.id}/edit" class="acts">${hidden("sha", x.sha!)}
      <div class="panel">${area("markdown", "Page text (Markdown)", 28, "code")}</div>
      <div class="panel">${line("titleTag", "Title tag", "60 characters or fewer")}${line("metaDescription", "Meta description", "110 to 155 characters")}${keep ? `<p class="small muted">URL: ${esc(f.slug)} (an existing page keeps its URL)</p>` : line("slug", "URL")}${line("h1", "H1", "The same as the heading at the top of the page text")}${area("secondaryKeywords", "Other keywords, one per line", 3)}</div>
      <div class="panel"><details><summary>Internal links (${n("internalLinks")})</summary><p class="small muted">Empty both boxes to remove a link.</p>${rows("link", n("internalLinks"), "Link", [["anchor", "Link text"], ["targetUrlOrPageIdea", "Goes to"]])}</details>
      <details><summary>Images (${n("images")})</summary><p class="small muted">Empty all three boxes to remove an image.</p>${rows("img", n("images"), "Image", [["placement", "Where"], ["description", "What it shows"], ["altText", "Alt text"]])}</details>
      <details><summary>Schema code and notes (${n("schema")})</summary>${list(f.schema).map((_, i) => area(`schema${i}`, `Schema block ${i + 1}`, 10, "code")).join("")}${area("schemaNotes", "Notes on the schema (not published)", 4)}</details></div>
      <button>Save the edited text</button></form>`;
  }

  app.get<{ Params: { id: string } }>("/inbox/:id/edit", async (req, reply) => {
    const x = await load(req, req.params.id);
    if (!x) return reply.code(404).send("Not found");
    if (role(req) !== "owner") return reply.code(403).send("Only the owner can do this");
    if (!x.asset || !x.sha) return reply.redirect(`/inbox/${x.item.id}`);
    return html(reply, req, "Edit", editPage(req, x, formValues(x.asset.final)));
  });

  // The app's form parser stops at 64 KB; a long page needs more, so this one route allows what the JSON API allows.
  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>("/inbox/:id/edit", { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    try {
      return await act(req, reply, "owner", async (c, x) => {
        // A job that is part-way through this page would overwrite the edit when it finishes.
        const busy = await c.query("SELECT 1 FROM jobs WHERE client_id = $1 AND job->>'assetId' = $2 AND (status = 'running' OR (status = 'paused' AND jsonb_typeof(job->'ctx') = 'object')) LIMIT 1", [x.item.clientId, x.item.refId]);
        if (busy.rowCount) throw new EditError("The machine is working on this page right now, and would overwrite your edit. Wait for the job to finish, or remove it on the Run screen. Nothing was saved.");
        const edit = applyForm(x.asset.final, req.body ?? {}, { keepSlug: x.asset.kind === "improve" });
        const newSha = assetContentSha({ final: edit.final });
        if (!edit.changed.length || newSha === x.sha) return "done=same";
        await storeOwnerEdit(c, x.item.clientId, x.item.refId, x.asset, edit, req.auth.user!.id);
        const withdrawn = await revokeApprovals(c, { clientId: x.item.clientId, itemType: "asset", itemId: x.item.refId, reason: "the text was edited" });
        await audit(c, { ...d.who(req), action: "inbox.edited", clientId: x.item.clientId, target: target(x), contentSha256: newSha, inputs: { from: x.sha, fields: edit.changed }, outputs: { approvalsWithdrawn: withdrawn } });
        await syncLocked(c, x.item.clientId, { mk: d.mk });
        return "done=edited";
      }, { rethrow: true });
    } catch (e) {
      if (e instanceof Refused) {
        // someone else changed the text meanwhile: save nothing, but don't lose what the owner typed
        return html(reply, req, "Edit", `<div class="panel"><h1>Not saved</h1>${msg(e.message === CHANGED ? "The text changed while you were editing it, so your version was not saved." : e.message)}
          <p>Your page text is below. Copy what you need, then open the current version and edit that.</p><textarea rows="16" class="code" readonly aria-label="Your page text">\n${esc(req.body?.markdown)}</textarea>
          <div class="acts"><a class="btn" href="/inbox/${esc(req.params.id)}/edit">Edit the current version</a></div></div>`, 409);
      }
      if (!(e instanceof EditError)) throw e;
      // keep what the owner typed
      const x = await load(req, req.params.id);
      if (!x?.asset || !x.sha) throw e;
      const v = formValues(x.asset.final);
      for (const k of Object.keys(v)) if (typeof req.body?.[k] === "string") v[k] = req.body[k] as string;
      return html(reply, req, "Edit", editPage(req, x, v, e.message), 400);
    }
  });
}

/** A decision that can't be taken; the message is shown on the item. Thrown inside the transaction, so nothing is written. */
class Refused extends Error {}
