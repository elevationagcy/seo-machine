# Phase 1b report: hardening

**Date:** 17 December 2026. **Status:** approved by the owner on 17 Dec 2026 (deployed with install.sh; calibration run, target set to 8.0, D-031). The owner's go-ahead for Phase 1b ("can we build the next phase?", 16 Dec) is recorded as the approval of Phase 1a.

## 1. In one paragraph

The machine now has its own sign-in, with a password plus a code from an authenticator app. It has three roles (owner, editor, viewer) and per-person client access, enforced by Postgres itself: a connection can only see the clients it's allowed, and with no scope it sees nothing. Every action is written to an audit log that the database refuses to change or delete, even for its owner. AI spend is limited per month, per client and per job; reaching a limit pauses work instead of failing it, with alerts at 80% and 100%. Client credentials and 2FA secrets are stored encrypted under a master key that you hold offline. Every night an encrypted backup goes to an offsite bucket, and a one-command restore test proves it can be brought back. Alerts go to Telegram and email, and a heartbeat to Healthchecks.io tells you if the scheduler stops.

## 2. Acceptance tests (from the build prompt)

| Test | Result | Evidence |
|---|---|---|
| A restore from offsite backup into a scratch database works | **Pass (with a stand-in bucket here; real bucket after setup)** | `backup.test.ts`: a real `pg_dump` (as the read-only backup role) is encrypted and uploaded with the real AWS SDK to a local stand-in that speaks S3 the way Backblaze B2 does, including rejecting the extra checksum headers B2 rejects. It is then downloaded, decrypted and restored with `pg_restore` into a scratch database. Every table count matches the backup's record; the restored database holds the data, the isolation policies and the append-only trigger. On the server: `deploy/restore.sh` (RUNBOOK, Backups) once your bucket is set up. |
| Isolation tests pass | **Pass** | `security.test.ts` (database level, the app's own role): client B's context reads none of client A's rows in any client table; it can't update, delete or insert them, or move its own rows to A, also through the repository layer. No scope means nothing visible. A scope never leaks to the next user of a pooled connection. `auth.test.ts` (API level): an editor for client B gets none of A's documents or jobs and can't write to A; the owner sees all. |
| An audit-log UPDATE fails at the database | **Pass** | `security.test.ts`: UPDATE, DELETE and TRUNCATE on `audit_log` fail for the app role (no privilege) **and** for the database owner (trigger). Secrets in logged inputs are redacted before storage. |
| A test alert reaches Telegram and email | **Pass (with stand-ins here; your real channels after setup)** | `budgets-alerts.test.ts`: the alert arrives at a Telegram Bot API stand-in (`sendMessage`, right chat id) and a Resend stand-in (right sender, recipient, subject, key), is deduplicated, and one broken channel doesn't stop the other. On the server: Account page, "Send a test alert", once you've run `install.sh --alerts`. |

The two "stand-in" results are real tests of the code. The last step, real delivery to your phone and inbox and a real Backblaze bucket, needs accounts only you can create (section 7). Until then backups are kept on the server only, and you are alerted about it.

## 3. What was built

| Part | What it does |
|---|---|
| Sign-in | Email + password (scrypt) + TOTP 2FA with a QR code and 10 recovery codes. Sessions in HttpOnly, SameSite=Strict, Secure cookies. A cross-site check on every change. Rate limits. Sign-in pages work without JavaScript. The Phase 1a Caddy password is removed by `install.sh`. |
| Roles and people | Owner, editor, viewer, with per-person client access. The owner adds people with a temporary password (changed at first sign-in), changes roles and disables accounts. Owner changes need a 2FA code from the last 12 hours, and the last owner can't be removed. |
| Isolation | Row-level security on every client table (D-020). Each request runs in the signed-in person's scope, each job in its own client's scope, and system tasks see all clients. |
| Audit log | Append-only, kept forever, viewable by the owner (Account, Audit log). Records sign-ins and failures, 2FA changes, document saves (with content hash), jobs (with cost), queue actions, keyword changes, budget and people changes, alerts, backups, calibration. |
| Encrypted secrets | Envelope encryption (AES-256-GCM, a data key per secret, row-bound) under `MASTER_KEY`. Client credentials are stored and listed from the server command line and never returned by the API. Master key rotation is one command. |
| Budgets | $150/month total, $50/client/month, $1.50/job to start, editable on the Account page. Checked before every live call and before a job starts. Reaching one pauses the job and queue with the reason. Alerts at 80% and 100%. Month-to-date spend, per-client spend and projected month end are on the Account page. |
| Dormant clients (D-018) | Jobs for a dormant client are refused by the API and by the worker. |
| Backups | Nightly at 03:15 LA: `pg_dump` as the read-only `seo_backup` role, encrypted in authenticated chunks, a local copy (7 days) and an offsite copy (30 days). `deploy/restore.sh` runs the restore test into a scratch database. |
| Scheduler | A new service: 5-minute heartbeat to Healthchecks.io, the nightly backup, and a daily purge (prompts and outputs older than 90 days, expired sessions). No task runs twice for the same slot; missed runs catch up. |
| Alerts | Telegram and email (Resend or SMTP), deduplicated. Sent for job errors, budgets, OpenRouter key or credit problems, and backup failures or local-only backups. |
| Calibration tool | `calibrate.js` re-reviews the 12 legacy assets with the pipeline's own reviewer code (taken from the verbatim v2 source), compares the scores, records the cost, and changes nothing. You run it once on the server (about $0.50). |
| Server command line | `cli.js`: create-owner, reset-2fa (break-glass), set-password, users, credential-set and credential-list, rotate-master-key, alert-test, budget. |
| Deployment | `install.sh` upgrades a Phase 1a install in place: it adds the new database roles and the master key (shown once, you type SAVED), creates your owner account, swaps the Caddy password for the app's sign-in, and offers to set up alerts, backups and monitoring. The image gains `pg_dump` 16. Compose gains the `migrate` (one-shot, the only holder of the database owner password), `scheduler` and `tools` services. |

## 4. Tests

| Suite | Result |
|---|---|
| Kernel golden master | 23/23 (unchanged) |
| Server | 98/98: config 2, OpenRouter 14, data and jobs 16, database security 12, crypto and passwords 10, sign-in, roles and the review fixes 23, budgets, alerts, dormant and credentials 11, backups and scheduler 8, calibration 2 |
| Browser end to end | 7/7. The acceptance test from Phase 1a (queue, close the browser, power loss, the job finishes) now signs in through the real pages with a real 2FA code, plus a sign-out test |
| Legacy v2 suites, unchanged, against the signed-in server | 897 checks: 868 pass unchanged, 23 replaced, 6 retired, 0 unexplained (`docs/PARITY.md`). Same as Phase 1a; the one timing-sensitive check that varied there now passes, because the Run screen ignores poll answers that predate a Start or Stop. |

## 5. Independent security review

A separate agent read all the Phase 1b security code without seeing how it was built. It found two high-severity bugs; both are fixed, with tests:
- **Viewers could write.** A viewer could make changes by spelling the API path with a percent-escape (`/%61pi/...`).
- **Temporary passwords leaked.** Passwords for new people were placed in a URL, which could leave them in logs and browser history.

Two medium and four low findings are also fixed or reduced: a rate limit on the owner's step-up code, queue control and pause messages for editors, the encryption tag length, not revealing other clients, and passing the backup password through the environment. The browser AI endpoint now accepts only a plain prompt. Details in D-030.

The reviewer confirmed these sound:
- connection scoping,
- row-level security on every client table,
- the append-only audit log,
- session handling,
- TOTP replay protection,
- the redirect checks,
- the origin check,
- the static file route,
- SQL parameterisation.

## 6. Decisions logged

D-020 (database roles and row-level security; why the worker and scheduler also connect), D-021 (sign-in design), D-022 (envelope encryption, master key), D-023 (backups), D-024 (alerts), D-025 (budgets), D-026 (calibration uses the pipeline's own code), D-027 (scheduler), D-028 (Referrer-Policy), D-029 (the legacy-suite test proxy), D-030 (fixes from the security review). Details in `DECISIONS.md`.

## 7. What you need to do

1. **Approve or comment** on Phase 1b.
2. **Install or update with the same one command** (RUNBOOK, "the quick way"), using the new zip. On this run it will:
   - show your **master key** once: write it down, keep it offline, type SAVED;
   - ask you to **choose your password**;
   - offer alerts, backups and monitoring (you can say no and do them later).

   Then sign in and scan the QR code.
3. **Create three free or cheap accounts** (step-by-step in the RUNBOOK), then run the matching `install.sh` option for each:
   - a **Telegram bot** (and Resend or an SMTP login for email) → `--alerts`, then "Send a test alert";
   - a **Backblaze B2 bucket and key** (about $0.01/month at this size) → `--backups`, then "Back up now" and `restore.sh`;
   - a **Healthchecks.io check** → `--monitoring`; optionally an UptimeRobot monitor on `/api/health`.
4. **Run the calibration check** once (RUNBOOK, about $0.50) and paste its report into the build chat. It tells us whether the 9.0 target means on the new model what it meant on v2.
5. Still open from earlier: the two questions about Phase 3–6 order (Netlify publishing before WordPress? acceptance tests re-pointed from the dormant clients to Monetize Brands?).

## 8. Not done here, and why

1. **Real delivery to your Telegram and inbox, a real Backblaze bucket, the Healthchecks ping:** these need your accounts (section 7). The code paths are tested against stand-ins that speak each service's API.
2. **Docker image not built in this workspace:** Docker Hub is blocked here, as in Phase 1a. The compose file is validated, and the install script is tested against a simulated server, both for an upgrade from your Phase 1a install and for a fresh install. The new Dockerfile step (installing `pg_dump` 16 from the PostgreSQL apt repository) first runs on the VPS.
3. **Client offboarding command** (export, revoke, delete): listed in the build prompt's architecture section but not in Phase 1b's scope. It comes with Phase 4, when clients have connectors and credentials to revoke.

## 9. Risks

- **The master key is now critical.** Lose it and backups can't be restored. Leak it, together with a backup, and that backup can be read. Keep the written copy somewhere safe and offline; rotation is one command.
- **Recovery codes.** If you lose your phone and your codes, the break-glass reset needs SSH access to the server, which only you have.
- **Budget overshoot.** A limit can be passed by the cost of the one call in flight (cents). Budgets count OpenRouter's reported cost; OpenRouter's own key limit is a second, independent cap. Set one on openrouter.ai.
- **Editors' reach.** Editors can start and stop the shared queue (it's one queue across clients), but they can only see, write and queue work for their own clients.
