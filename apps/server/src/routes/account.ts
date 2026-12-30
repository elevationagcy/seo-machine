/**
 * The Account page: your own sign-in settings for everyone; for the owner also people and
 * roles, budgets, alerts, backups, client status and the audit log.
 *
 * Owner actions that change who can do what, or what may be spent, need a 2FA check within
 * the last 12 hours (the same freshness rule the publish gate uses, guardrail 3d). Every
 * change is written to the audit log.
 */
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import type pg from "pg";
import type { Config } from "../config.js";
import type { MasterKey } from "../crypto/envelope.js";
import type { Alerter } from "../alerts.js";
import { budgetSummary, getBudgets, setBudgets } from "../budgets.js";
import { clientStatus } from "../clients.js";
import { audit, recentAudit } from "../repo/audit.js";
import { getRunnerSettings, isScoringMethod, SCORING_METHODS, setRunnerScoring, type ScoringMethod } from "../repo/docs.js";
import { verifyTotp } from "../auth/totp.js";
import {
  countOwners, createUser, deleteUserSessions, getUserById, listUsers, openTotp, ROLES, setClientAccess, twofaFresh, type Role,
} from "../auth/users.js";
import { hashPassword } from "../auth/password.js";
import { esc, msg, page } from "../web/pages.js";
import { deleteSession } from "../auth/users.js";
import type { Limiter } from "./auth.js";
import { safeNext } from "./auth.js";

export interface AccountDeps {
  cfg: Config; sys: pg.Pool; raw: pg.Pool; redis: Redis | null; mk: MasterKey; alerter: Alerter | null;
  owner: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  limiter: Limiter;
  who: (req: FastifyRequest) => { actorType: "user"; actorId: string | null; ip: string };
}

const usd = (n: number) => "$" + Number(n).toFixed(2);
const DONE: Record<string, string> = {
  password: "Password changed. Other devices were signed out.", sessions: "Signed out on every other device.",
  budgets: "Budgets saved.", user: "Saved.", alert: "Test alert sent.", backup: "Backup started. It appears below in a minute.",
  verified: "Verified. Owner changes are unlocked for 12 hours.",
  scoring: "Scoring method saved. Jobs that start from now on use it; a job already started keeps the method it started with.",
  "scoring-same": "Scoring method unchanged.",
};

/** One plain sentence per scoring method, for the Account page (docs/SCORING-V3.md). */
const SCORING_TEXT: Record<ScoringMethod, string> = {
  v2: "v2: the original scoring.",
  v3: "v3: checklist scoring with a claims ledger (docs/SCORING-V3.md).",
};

function bar(spent: number, cap: number) {
  const pct = cap > 0 ? Math.min(100, (spent / cap) * 100) : 0;
  return `<div class="bar ${pct >= 100 ? "over" : pct >= 80 ? "warn" : ""}"><span style="width:${pct.toFixed(1)}%"></span></div>`;
}

export function registerAccountRoutes(app: FastifyInstance, d: AccountDeps) {
  const { sys, owner, who } = d;

  /** Owner changes need 2FA in the last 12 hours. */
  const fresh = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!twofaFresh(req.auth.session)) return reply.redirect("/account/verify?next=" + encodeURIComponent("/account"));
  };

  app.get<{ Querystring: { next?: string; e?: string } }>("/account/verify", async (req, reply) => {
    reply.type("text/html").send(page("Confirm it's you", `<div class="panel"><h1>Confirm it's you</h1>${msg(req.query.e ? "That code isn't right." : null)}
      <p class="muted">Owner changes need a fresh code from your authenticator app (good for 12 hours).</p>
      <form method="post" action="/account/verify"><input type="hidden" name="next" value="${esc(req.query.next ?? "/account")}">
      <input name="code" class="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required autofocus aria-label="6-digit code"><button>Confirm</button></form></div>`, { user: req.auth.user, narrow: true }));
  });
  app.post<{ Body: { code?: string; next?: string } }>("/account/verify", async (req, reply) => {
    const u = req.auth.user!;
    if (await d.limiter.hit(`2fa:${u.id}`, 5, 15 * 60)) {
      // too many wrong codes: this session is ended, as on the sign-in page
      if (req.auth.token) await deleteSession(sys, req.auth.token);
      await audit(sys, { ...who(req), action: "auth.reverify.rate_limited" });
      return reply.redirect("/login");
    }
    const row = (await sys.query("SELECT totp_secret_enc, totp_last_counter FROM users WHERE id = $1", [u.id])).rows[0];
    const step = row?.totp_secret_enc ? verifyTotp(openTotp(d.mk, u.id, row.totp_secret_enc), String(req.body?.code ?? ""), Number(row.totp_last_counter)) : null;
    // back to the page that asked for the code (Account, Strategy, Inbox, Data); safeNext keeps it on this site
    const wanted = safeNext(req.body?.next ?? "/account");
    const next = /^\/(account|strategy|inbox|data|publishing)(\/|\?|$)/.test(wanted) ? wanted : "/account";
    if (step === null || !(await sys.query("UPDATE users SET totp_last_counter = $2 WHERE id = $1 AND totp_last_counter < $2", [u.id, step])).rowCount) {
      await audit(sys, { ...who(req), action: "auth.reverify.failed" });
      return reply.redirect("/account/verify?e=1&next=" + encodeURIComponent(next));
    }
    await d.limiter.clear(`2fa:${u.id}`);
    await sys.query("UPDATE sessions SET twofa_at = now() WHERE id = $1", [req.auth.session!.id]);
    await audit(sys, { ...who(req), action: "auth.reverify.ok" });
    return reply.redirect(next + (next.includes("?") ? "&" : "?") + "done=verified");
  });

  /** A temporary password is shown once, in the response to the POST that made it: never in a URL (logs, history). */
  const showTemp = (req: FastifyRequest, reply: FastifyReply, email: string, pw: string) => {
    reply.header("Cache-Control", "no-store").type("text/html").send(page("Temporary password", `<div class="panel"><h1>Temporary password</h1>
      <p>For <strong>${esc(email)}</strong>: <span class="mono" style="font-size:1.2rem">${esc(pw)}</span></p>
      <p class="small">Give it to them in person or by phone, not by email. They choose their own password and set up 2FA when they first sign in. It isn't shown again.</p>
      <a class="btn" href="/account">Back to Account</a></div>`, { user: req.auth.user, narrow: true }));
  };

  app.get<{ Querystring: { done?: string } }>("/account", async (req, reply) => {
    const u = req.auth.user!; const isOwner = u.role === "owner";
    const parts: string[] = [];
    parts.push(`<h1>Account</h1>${msg(DONE[req.query.done ?? ""] ?? null, "ok")}`);
    parts.push(`<div class="panel"><h2>You</h2><p>${esc(u.email)} · role <strong>${esc(u.role)}</strong> · two-step sign-in <strong>on</strong></p>
      <div class="row"><div><a class="btn" href="/account/password">Change password</a></div>
      <form method="post" action="/account/recovery-codes"><button class="secondary" onclick="return confirm('Make 10 new recovery codes? The old ones stop working.')">New recovery codes</button></form>
      <form method="post" action="/account/sign-out-everywhere"><button class="secondary">Sign out other devices</button></form></div>
      <p class="small muted"><a href="/">Back to the machine</a></p></div>`);
    if (isOwner) {
      const s = await budgetSummary(sys);
      const b = s.budgets;
      parts.push(`<div class="panel"><h2>AI budgets</h2>
        <p>This month: <strong>${usd(s.total)}</strong> of ${usd(b.llmTotalMonthUsd)} ${bar(s.total, b.llmTotalMonthUsd)}
        <span class="small muted">Projected month end: ${usd(s.projected)} (day ${s.dayOfMonth} of ${s.daysInMonth}). Alerts at 80% and 100%; at 100% jobs pause, they don't fail.</span></p>
        ${s.perClient.length ? `<table><tr><th>Client</th><th>This month</th><th></th></tr>${s.perClient.map((c) => `<tr><td>${esc(c.clientId)}</td><td>${usd(c.spent)} of ${usd(b.llmPerClientMonthUsd)}</td><td style="width:40%">${bar(c.spent, b.llmPerClientMonthUsd)}</td></tr>`).join("")}</table>` : `<p class="small muted">No AI spend by client yet this month.</p>`}
        <form method="post" action="/account/budgets"><div class="row">
          <div><label>Monthly total ($)</label><input type="number" name="total" min="0" step="1" value="${b.llmTotalMonthUsd}"></div>
          <div><label>Per client per month ($)</label><input type="number" name="client" min="0" step="1" value="${b.llmPerClientMonthUsd}"></div>
          <div><label>Per job ($)</label><input type="number" name="job" min="0" step="0.05" value="${b.llmPerJobUsd}"></div>
        </div>
        <h2 style="margin-top:18px">Data budget (DataForSEO)</h2>
        <p>This month: <strong>${usd(s.dataTotal)}</strong> of ${usd(b.dataTotalMonthUsd)} ${bar(s.dataTotal, b.dataTotalMonthUsd)}</p>
        <div class="row">
          <div><label>Data, monthly total ($)</label><input type="number" name="dataTotal" min="0" step="1" value="${b.dataTotalMonthUsd}"></div>
          <div><label>Data, per domain per month ($)</label><input type="number" name="dataClient" min="0" step="1" value="${b.dataPerClientMonthUsd}"></div>
        </div><button>Save budgets</button></form></div>`);

      const run = await getRunnerSettings(sys);
      parts.push(`<div class="panel"><h2>Scoring method</h2>
        <p>Now: <strong>${esc(run.scoring)}</strong>. ${esc(SCORING_TEXT[run.scoring])}</p>
        <ul class="small">${SCORING_METHODS.map((m) => `<li>${esc(SCORING_TEXT[m])}</li>`).join("")}</ul>
        <p class="small muted">Applies to jobs that start after you save; a job already started keeps its method. Mock (test) jobs always use v2. Compare the two first with the calibration run (RUNBOOK, Calibration).</p>
        <form method="post" action="/account/scoring"><div class="row"><div><label for="scoring">Scoring method</label><select id="scoring" name="scoring">${SCORING_METHODS.map((m) => `<option value="${esc(m)}" ${m === run.scoring ? "selected" : ""}>${esc(m)}</option>`).join("")}</select></div></div>
        <button>Save scoring method</button></form></div>`);

      const users = await listUsers(sys);
      const clients = (await sys.query("SELECT id, name FROM clients ORDER BY name")).rows;
      const clientBoxes = (sel: string[] | "all") => clients.map((c) => `<label style="display:inline;font-weight:400;margin-right:10px"><input type="checkbox" name="clients" value="${esc(c.id)}" ${sel !== "all" && sel.includes(c.id) ? "checked" : ""}> ${esc(c.name)}</label>`).join("");
      parts.push(`<div class="panel"><h2>People</h2>
        <p class="small muted">Owner: everything, including approvals and publishing (later phases). Editor: writes, fact-checks and runs jobs for the clients ticked. Viewer: reads the clients ticked.</p>
        <table><tr><th>Email</th><th>Role and access</th><th></th></tr>${users.map((x) => `<tr><td>${esc(x.email)}${x.disabled ? ' <span class="muted">(disabled)</span>' : ""}${x.has2fa ? "" : ' <span class="muted small">(2FA not set up yet)</span>'}</td>
          <td><form method="post" action="/account/users/${esc(x.id)}"><select name="role" aria-label="Role">${ROLES.map((r) => `<option ${r === x.role ? "selected" : ""}>${r}</option>`).join("")}</select>
            <div class="small" style="margin-top:6px">${x.role === "owner" ? "All clients" : clientBoxes(x.clients)}</div><button class="secondary" style="margin-top:6px">Save</button></form></td>
          <td>${x.id === u.id ? '<span class="small muted">you</span>' : `<form method="post" action="/account/users/${esc(x.id)}/temp-password"><button class="secondary" style="margin-top:0">New temporary password</button></form>
            <form method="post" action="/account/users/${esc(x.id)}/${x.disabled ? "enable" : "disable"}"><button class="${x.disabled ? "secondary" : "danger"}">${x.disabled ? "Enable" : "Disable"}</button></form>`}</td></tr>`).join("")}</table>
        <h2 style="margin-top:18px">Add a person</h2><form method="post" action="/account/users"><div class="row">
          <div><label>Email</label><input type="email" name="email" required></div>
          <div><label>Role</label><select name="role"><option>editor</option><option>viewer</option><option>owner</option></select></div></div>
          <div class="small" style="margin-top:8px">Clients: ${clientBoxes([])}</div><button>Add</button></form></div>`);

      const a = d.alerter?.configured() ?? { telegram: false, email: false };
      parts.push(`<div class="panel"><h2>Alerts</h2><p>Telegram: <strong>${a.telegram ? "set up" : "not set up"}</strong> · Email: <strong>${a.email ? "set up" : "not set up"}</strong>${d.cfg.alerts.emailTo ? ` (to ${esc(d.cfg.alerts.emailTo)})` : ""}</p>
        <p class="small muted">Sent for job failures, budgets, key or connector problems and backup failures. Set up with <span class="mono">install.sh --alerts</span> on the server (RUNBOOK).</p>
        <form method="post" action="/account/alerts/test"><button class="secondary" ${a.telegram || a.email ? "" : "disabled"}>Send a test alert</button></form></div>`);

      const bk = (await sys.query("SELECT id, started_at, finished_at, status, bytes, offsite_key, error FROM backups ORDER BY started_at DESC LIMIT 8")).rows;
      const off = d.cfg.backup.endpoint && d.cfg.backup.bucket && d.cfg.backup.keyId && d.cfg.backup.secret;
      parts.push(`<div class="panel"><h2>Backups</h2><p>Nightly at 3:15 a.m., encrypted. Offsite copy: <strong>${off ? esc(d.cfg.backup.bucket) : "not set up (local copy only)"}</strong>. Kept 30 days.</p>
        ${bk.length ? `<table><tr><th>Started</th><th>Status</th><th>Size</th><th>Offsite</th></tr>${bk.map((x) => `<tr><td>${esc(new Date(x.started_at).toLocaleString("en-US", { timeZone: "America/Los_Angeles" }))}</td><td>${esc(x.status)}${x.error ? `: <span class="small">${esc(String(x.error).slice(0, 120))}</span>` : ""}</td><td>${x.bytes ? (x.bytes / 1024 / 1024).toFixed(1) + " MB" : ""}</td><td class="small">${x.offsite_key ? "yes" : "no"}</td></tr>`).join("")}</table>` : `<p class="small muted">No backups yet.</p>`}
        <form method="post" action="/account/backups/run"><button class="secondary">Back up now</button></form></div>`);

      const cl = (await sys.query("SELECT id, name FROM clients ORDER BY name")).rows;
      parts.push(`<div class="panel"><h2>Clients</h2><table><tr><th>Client</th><th>Status</th></tr>${cl.map((c) => `<tr><td>${esc(c.name)}</td><td>${clientStatus(d.cfg, c.id)}</td></tr>`).join("")}</table>
        <p class="small muted">Dormant clients get no jobs or data pulls. Status is set in <span class="mono">config/owner.yaml</span>.</p>
        <p><a href="/account/audit">Audit log</a></p></div>`);
    }
    reply.type("text/html").send(page("Account", parts.join(""), { user: u }));
  });

  /* ---- owner: budgets ---- */
  app.post<{ Body: { total?: string; client?: string; job?: string; dataTotal?: string; dataClient?: string } }>("/account/budgets", { preHandler: [owner, fresh] }, async (req, reply) => {
    const before = await getBudgets(sys);
    const n = (v: unknown, dflt: number, max: number) => { const x = Number(v); return Number.isFinite(x) && x >= 0 && x <= max ? Math.round(x * 100) / 100 : dflt; };
    const next = { llmTotalMonthUsd: n(req.body?.total, before.llmTotalMonthUsd, 100000), llmPerClientMonthUsd: n(req.body?.client, before.llmPerClientMonthUsd, 100000), llmPerJobUsd: n(req.body?.job, before.llmPerJobUsd, 1000),
      dataTotalMonthUsd: n(req.body?.dataTotal, before.dataTotalMonthUsd, 100000), dataPerClientMonthUsd: n(req.body?.dataClient, before.dataPerClientMonthUsd, 100000) };
    await setBudgets(sys, next);
    await audit(sys, { ...who(req), action: "budgets.changed", inputs: { from: before, to: next } });
    return reply.redirect("/account?done=budgets");
  });

  /* ---- owner: scoring method (settings.runner.scoring; the Run screen's target and rounds are untouched) ---- */
  app.post<{ Body: { scoring?: string } }>("/account/scoring", { preHandler: [owner, fresh] }, async (req, reply) => {
    const want = req.body?.scoring;
    if (!isScoringMethod(want)) return reply.code(400).type("text/html").send(page("Account", `<div class="panel">${msg("Unknown scoring method.")}<a href="/account">Back</a></div>`, { user: req.auth.user }));
    const r = await setRunnerScoring(sys, want);
    if (!r.changed) return reply.redirect("/account?done=scoring-same");
    await audit(sys, { ...who(req), action: "runner.scoring.changed", inputs: { from: { scoring: r.from }, to: { scoring: r.to } } });
    return reply.redirect("/account?done=scoring");
  });

  /* ---- owner: people ---- */
  const tempPassword = () => randomBytes(12).toString("base64url");
  const parseClients = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map(String).filter((x) => /^[A-Za-z0-9_.:@+~/-]+$/.test(x));
  const allClients = (req: FastifyRequest): string[] => parseClients((req.body as any)?.clients);

  app.post<{ Body: { email?: string; role?: string } }>("/account/users", { preHandler: [owner, fresh] }, async (req, reply) => {
    const role = (ROLES.includes(req.body?.role as Role) ? req.body!.role : "viewer") as Role;
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const pw = tempPassword();
    try {
      const id = await createUser(sys, { email, role, password: pw, mustChangePassword: true, clients: role === "owner" ? [] : allClients(req) });
      await audit(sys, { ...who(req), action: "user.created", target: id, inputs: { email, role, clients: allClients(req) } });
    } catch (e: any) {
      const m = String(e?.message ?? e).includes("duplicate") ? "That email already has an account." : String(e?.message ?? e);
      return reply.type("text/html").code(400).send(page("Account", `<div class="panel">${msg(m)}<a href="/account">Back</a></div>`, { user: req.auth.user }));
    }
    return showTemp(req, reply, email, pw);
  });

  app.post<{ Params: { id: string }; Body: { role?: string } }>("/account/users/:id", { preHandler: [owner, fresh] }, async (req, reply) => {
    const target = await getUserById(sys, req.params.id);
    if (!target) return reply.code(404).send("No such user");
    const role = (ROLES.includes(req.body?.role as Role) ? req.body!.role : target.role) as Role;
    if (target.role === "owner" && role !== "owner" && (await countOwners(sys, target.id)) === 0) {
      return reply.type("text/html").code(400).send(page("Account", `<div class="panel">${msg("There must always be at least one active owner.")}<a href="/account">Back</a></div>`, { user: req.auth.user }));
    }
    const clients = role === "owner" ? [] : allClients(req);
    await sys.query("UPDATE users SET role = $2, updated_at = now() WHERE id = $1", [target.id, role]);
    await setClientAccess(sys, target.id, clients);
    if (role !== target.role) await deleteUserSessions(sys, target.id); // role change takes effect at next sign-in
    await audit(sys, { ...who(req), action: "user.updated", target: target.id, inputs: { from: { role: target.role, clients: target.clients }, to: { role, clients } } });
    return reply.redirect("/account?done=user");
  });

  app.post<{ Params: { id: string } }>("/account/users/:id/temp-password", { preHandler: [owner, fresh] }, async (req, reply) => {
    const target = await getUserById(sys, req.params.id);
    if (!target || target.id === req.auth.user!.id) return reply.code(400).send("Not allowed");
    const pw = tempPassword();
    await sys.query("UPDATE users SET password_hash = $2, must_change_password = true, updated_at = now() WHERE id = $1", [target.id, await hashPassword(pw)]);
    await deleteUserSessions(sys, target.id);
    await audit(sys, { ...who(req), action: "user.temp_password", target: target.id });
    return showTemp(req, reply, target.email, pw);
  });

  for (const act of ["disable", "enable"] as const) {
    app.post<{ Params: { id: string } }>(`/account/users/:id/${act}`, { preHandler: [owner, fresh] }, async (req, reply) => {
      const target = await getUserById(sys, req.params.id);
      if (!target || target.id === req.auth.user!.id) return reply.code(400).send("Not allowed");
      if (act === "disable" && target.role === "owner" && (await countOwners(sys, target.id)) === 0) return reply.code(400).send("There must always be at least one active owner.");
      await sys.query("UPDATE users SET disabled = $2, updated_at = now() WHERE id = $1", [target.id, act === "disable"]);
      if (act === "disable") await deleteUserSessions(sys, target.id);
      await audit(sys, { ...who(req), action: `user.${act}d`, target: target.id });
      return reply.redirect("/account?done=user");
    });
  }

  /* ---- owner: alerts, backups, audit ---- */
  app.post("/account/alerts/test", { preHandler: owner }, async (req, reply) => {
    if (!d.alerter) return reply.redirect("/account");
    await d.alerter.send("test", "Test alert", `Sent from the Account page by ${req.auth.user!.email} at ${new Date().toISOString()}. If you can read this, alerts work.`, { dedupeKey: "test:" + Date.now(), quietHours: 0 });
    return reply.redirect("/account?done=alert");
  });

  app.post("/account/backups/run", { preHandler: owner }, async (req, reply) => {
    if (d.redis) await d.redis.publish("seo:backup-now", req.auth.user!.id).catch(() => {});
    await audit(sys, { ...who(req), action: "backup.requested" });
    return reply.redirect("/account?done=backup");
  });

  app.get<{ Querystring: { client?: string; action?: string } }>("/account/audit", { preHandler: owner }, async (req, reply) => {
    const rows = await recentAudit(sys, { limit: 300, clientId: req.query.client || undefined, action: req.query.action || undefined });
    reply.type("text/html").send(page("Audit log", `<h1>Audit log</h1><p class="small muted">Every action by every person, job and system task. Nothing here can be edited or deleted, not even by the database owner.</p>
      <form method="get" class="row" style="align-items:end"><div><label>Action starts with</label><input type="text" name="action" value="${esc(req.query.action ?? "")}" placeholder="auth., job., doc., budgets."></div><div><label>Client</label><input type="text" name="client" value="${esc(req.query.client ?? "")}"></div><div><button>Filter</button></div></form>
      <div class="panel" style="overflow-x:auto"><table><tr><th>When (LA)</th><th>Who</th><th>Action</th><th>Client</th><th>Target</th><th>Details</th></tr>
      ${rows.map((r) => `<tr><td class="small">${esc(new Date(r.at).toLocaleString("en-US", { timeZone: "America/Los_Angeles" }))}</td><td class="small">${esc(r.actor_type)}${r.actor_id ? " " + esc(r.actor_id) : ""}</td><td class="mono small">${esc(r.action)}</td><td class="small">${esc(r.client_id ?? "")}</td><td class="small">${esc(r.target ?? "")}</td>
        <td class="small">${esc(r.reason ?? "")}${r.inputs ? ` <span class="mono muted">${esc(JSON.stringify(r.inputs).slice(0, 160))}</span>` : ""}${r.cost_usd ? ` · ${usd(Number(r.cost_usd))}` : ""}${r.content_sha256 ? ` <span class="mono muted">#${esc(String(r.content_sha256).slice(0, 10))}</span>` : ""}</td></tr>`).join("")}
      </table></div><p><a href="/account">Back to Account</a></p>`, { user: req.auth.user }));
  });

}
