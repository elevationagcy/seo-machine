/**
 * Server command line, run inside the api container:
 *   docker compose --env-file /opt/seo/secrets.env exec api node apps/server/dist/cli.js <command>
 *
 *   create-owner [email]        first owner account (asks for the password, hidden)
 *   reset-2fa <email>           break-glass: clear someone's 2FA (lost phone, no recovery codes)
 *   set-password <email>        set a new password from the server shell (asks, hidden)
 *   users                       list accounts
 *   credential-set <client> <kind> [label]   store a client credential (asks for the value, hidden)
 *   credential-list [client]    list stored credentials (never their values)
 *   rotate-master-key           rewrap every stored secret under NEW_MASTER_KEY
 *   alert-test                  send a test alert to Telegram and email
 *   budget                      this month's AI spend against the budgets
 *   publish-check <client>      can this client's site be published to? Says what to fix; changes nothing
 *   google-verify <domain> [client-id]   make the Google service account a verified owner of a domain
 *                               (when Search Console's Add-user screen refuses its email); shows the DNS record to add
 *
 * Commands that change accounts or secrets are written to the audit log as actor "system".
 * Secrets are read from the terminal without echo and never printed.
 */
import { randomBytes } from "node:crypto";
import readline from "node:readline";
import { Writable } from "node:stream";
import { Alerter } from "./alerts.js";
import { hashPassword, passwordProblem } from "./auth/password.js";
import { createUser, deleteUserSessions, listUsers, normEmail, totpContext } from "./auth/users.js";
import { budgetSummary } from "./budgets.js";
import { loadConfig } from "./config.js";
import { MasterKey, rewrap, seal, type Sealed } from "./crypto/envelope.js";
import { createDb, scoped } from "./db/client.js";
import { audit } from "./repo/audit.js";
import { loadServiceAccount } from "./data/google.js";
import { cleanDomain, confirmDomain, getDnsToken, verifyClient } from "./data/site-verify.js";
import { getDomain, updateDomain } from "./data/domains.js";
import { publishCheck } from "./publish-check.js";
import { defaultPublishDeps } from "./publish/service.js";

function ask(question: string, hidden = false): Promise<string> {
  let muted = false;
  const out = new Writable({ write(chunk, _enc, cb) { if (!muted) process.stdout.write(chunk); cb(); } });
  const rl = readline.createInterface({ input: process.stdin, output: out, terminal: process.stdin.isTTY });
  return new Promise((res) => {
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write("\n"); res(a); });
    muted = hidden;
  });
}

async function askNewPassword(email: string): Promise<string> {
  for (;;) {
    const a = await ask("New password (12+ characters, hidden): ", true);
    const p = passwordProblem(a, email); if (p) { console.log("  " + p); continue; }
    const b = await ask("Same again: ", true);
    if (a !== b) { console.log("  They don't match."); continue; }
    return a;
  }
}

export { credentialContext } from "./crypto/envelope.js";
import { credentialContext } from "./crypto/envelope.js";

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const cfg = loadConfig();
  const { pool: raw } = createDb(cfg.databaseUrl, 2);
  const sys = scoped(raw, "all");
  try {
    switch (cmd) {
      case "create-owner": {
        const existing = (await sys.query("SELECT count(*)::int AS n FROM users WHERE role = 'owner'")).rows[0].n;
        if (existing > 0 && !args.includes("--another")) { console.log("An owner account already exists. Add people from the Account page (or use --another)."); return; }
        const email = normEmail(args.find((a) => a.includes("@")) ?? await ask("Owner email: "));
        const pw = await askNewPassword(email);
        const id = await createUser(sys, { email, role: "owner", password: pw });
        await audit(sys, { actorType: "system", action: "user.created", target: id, reason: "cli create-owner", inputs: { email, role: "owner" } });
        console.log(`Owner account created for ${email}. Sign in at https://seo.monetizebrands.com and set up two-step sign-in.`);
        return;
      }
      case "reset-2fa": {
        const email = normEmail(args[0] ?? "");
        const r = await sys.query("UPDATE users SET totp_secret_enc = NULL, totp_last_counter = 0, recovery_codes = '[]' WHERE email = $1 RETURNING id", [email]);
        if (!r.rowCount) { console.log("No account with that email."); process.exitCode = 1; return; }
        await deleteUserSessions(sys, r.rows[0].id);
        await audit(sys, { actorType: "system", action: "auth.2fa.reset", target: r.rows[0].id, reason: "cli reset-2fa (break-glass)" });
        console.log(`2FA cleared for ${email}. They set it up again at their next sign-in.`);
        return;
      }
      case "set-password": {
        const email = normEmail(args[0] ?? "");
        const u = (await sys.query("SELECT id FROM users WHERE email = $1", [email])).rows[0];
        if (!u) { console.log("No account with that email."); process.exitCode = 1; return; }
        const pw = await askNewPassword(email);
        await sys.query("UPDATE users SET password_hash = $2, must_change_password = false, updated_at = now() WHERE id = $1", [u.id, await hashPassword(pw)]);
        await deleteUserSessions(sys, u.id);
        await audit(sys, { actorType: "system", action: "auth.password.set", target: u.id, reason: "cli set-password" });
        console.log("Password set. Their other sessions were signed out.");
        return;
      }
      case "users": {
        for (const u of await listUsers(sys)) console.log(`${u.email.padEnd(36)} ${u.role.padEnd(7)} 2FA:${u.has2fa ? "on " : "off"} ${u.disabled ? "DISABLED " : ""}${u.clients === "all" ? "all clients" : u.clients.join(", ")}`);
        return;
      }
      case "credential-set": {
        const [clientId, kind, label = ""] = args;
        if (!clientId || !kind) { console.log("usage: credential-set <client> <kind> [label]"); process.exitCode = 1; return; }
        const mk = MasterKey.fromBase64(cfg.masterKey);
        const c = (await sys.query("SELECT 1 FROM clients WHERE id = $1", [clientId])).rowCount;
        if (!c) { console.log("No such client."); process.exitCode = 1; return; }
        const value = await ask(`Value for ${clientId} / ${kind} (hidden): `, true);
        if (!value) { console.log("Nothing entered."); return; }
        const id = "cred_" + randomBytes(9).toString("base64url");
        await scoped(raw, [clientId]).query("INSERT INTO client_credentials (id, client_id, kind, label, sealed) VALUES ($1, $2, $3, $4, $5)", [id, clientId, kind, label, seal(mk, credentialContext(id), value)]);
        await audit(sys, { actorType: "system", action: "credential.stored", clientId, target: id, inputs: { kind, label } });
        console.log(`Stored (${id}), encrypted. It is never shown again; replace it with a new one if needed.`);
        return;
      }
      case "credential-list": {
        const rows = (await sys.query("SELECT id, client_id, kind, label, created_at, rotated_at FROM client_credentials WHERE ($1::text IS NULL OR client_id = $1) ORDER BY client_id, kind", [args[0] ?? null])).rows;
        for (const r of rows) console.log(`${r.id}  ${r.client_id.padEnd(20)} ${r.kind.padEnd(14)} ${r.label}  (added ${r.created_at.toISOString().slice(0, 10)})`);
        if (!rows.length) console.log("No credentials stored.");
        return;
      }
      case "rotate-master-key": {
        const oldKey = MasterKey.fromBase64(cfg.masterKey);
        const newKey = MasterKey.fromBase64(process.env.NEW_MASTER_KEY);
        let n = 0;
        const c = await raw.connect();
        try {
          await c.query("BEGIN");
          await c.query("SELECT set_config('app.all_clients', 'on', true)");
          for (const r of (await c.query("SELECT id, sealed FROM client_credentials FOR UPDATE")).rows) {
            await c.query("UPDATE client_credentials SET sealed = $2, rotated_at = now() WHERE id = $1", [r.id, rewrap(oldKey, newKey, credentialContext(r.id), r.sealed as Sealed)]); n++;
          }
          for (const r of (await c.query("SELECT id, totp_secret_enc FROM users WHERE totp_secret_enc IS NOT NULL FOR UPDATE")).rows) {
            await c.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [r.id, JSON.stringify(rewrap(oldKey, newKey, totpContext(r.id), JSON.parse(r.totp_secret_enc)))]); n++;
          }
          await c.query("COMMIT");
        } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
        await audit(sys, { actorType: "system", action: "secrets.master_key_rotated", outputs: { rewrapped: n, from: oldKey.id, to: newKey.id } });
        console.log(`Rewrapped ${n} secrets under the new key ${newKey.id}. Now put NEW_MASTER_KEY's value in MASTER_KEY in /opt/seo/secrets.env, restart, and update your offline copy.`);
        return;
      }
      case "alert-test": {
        const r = await new Alerter(cfg, sys).send("test", "Test alert", `Sent from the server command line at ${new Date().toISOString()}. If you can read this, alerts work.`, { dedupeKey: "test:" + Date.now(), quietHours: 0 });
        console.log(JSON.stringify(r.channels));
        if (!r.sent) process.exitCode = 1;
        return;
      }
      case "budget": {
        const s = await budgetSummary(sys);
        console.log(`This month: $${s.total.toFixed(2)} of $${s.budgets.llmTotalMonthUsd} (projected $${s.projected.toFixed(2)}). Per client $${s.budgets.llmPerClientMonthUsd}, per job $${s.budgets.llmPerJobUsd}.`);
        for (const c of s.perClient) console.log(`  ${c.clientId}: $${c.spent.toFixed(2)}`);
        return;
      }
      case "publish-check": {
        const clientId = args[0];
        if (!clientId) { console.log("usage: publish-check <client>"); process.exitCode = 1; return; }
        const mk = MasterKey.fromBase64(cfg.masterKey);
        if (!(await publishCheck(cfg, sys, clientId, () => defaultPublishDeps({ cfg, sys, mk, alerter: null }), (l) => console.log(l)))) process.exitCode = 1;
        return;
      }
      case "google-verify": {
        const domain = cleanDomain(args[0] ?? "");
        const clientId = args[1] ?? null;
        const key = loadServiceAccount(cfg.data.googleKeyFile ?? undefined);
        if (!key) { console.log("The Google key is not installed yet. Run: bash /opt/seo/seo-machine/deploy/install.sh --google /root/<key>.json"); process.exitCode = 1; return; }
        if (clientId && !(await getDomain(sys, cfg, clientId))) { console.log(`No client "${clientId}" with a domain.`); process.exitCode = 1; return; }
        const g = verifyClient(key, { tokenUri: cfg.data.googleTokenUri, apiBase: cfg.data.googleBases ? { webmasters: cfg.data.googleBases.webmasters, siteverification: process.env.GOOGLE_API_BASE + "/siteVerification/v1" } : undefined });
        const token = await getDnsToken(g, domain);
        console.log(`\nAdd this DNS record for ${domain} (in Netlify: Domains > ${domain} > DNS records > Add new record):\n`);
        console.log(`  Record type:  TXT\n  Name:         @\n  Value:        ${token}\n  TTL:          3600 (the default)\n`);
        console.log("Leave any existing TXT records in place. This value is not a secret.");
        await ask("\nPress Enter here once the record is saved... ");
        let r = await confirmDomain(g, domain);
        for (let i = 0; !r.verified && i < 20; i++) {
          console.log(`  Not visible to Google yet (${r.message.slice(0, 120)}). Trying again in 30 seconds (${i + 1} of 20; Ctrl-C to stop, then run this command again later)...`);
          await new Promise((res) => setTimeout(res, 30_000));
          r = await confirmDomain(g, domain);
        }
        if (!r.verified) { console.log("\nGoogle still can't see the record. DNS can take up to an hour. Run the same command again later; the record value stays the same."); process.exitCode = 1; return; }
        await audit(sys, { actorType: "system", action: "google.domain.verified", clientId, target: domain, outputs: { property: r.property, permissionLevel: r.permissionLevel, serviceAccount: g.email } });
        console.log(`\nDone: ${g.email} is now ${r.message} of ${r.property}.`);
        if (clientId) { await updateDomain(sys, clientId, { gscProperty: r.property }); console.log(`The Search Console property for "${clientId}" is set to ${r.property}.`); }
        else console.log(`On the Data page, enter the Search Console property as: ${r.property}`);
        console.log("Keep the TXT record in DNS: removing it removes this access.");
        return;
      }
      default:
        console.log("commands: create-owner, reset-2fa, set-password, users, credential-set, credential-list, rotate-master-key, alert-test, budget, publish-check, google-verify");
        if (cmd) process.exitCode = 1;
    }
  } finally { await raw.end(); }
}

main().catch((e) => { console.error("Error:", e.message); process.exit(1); });
