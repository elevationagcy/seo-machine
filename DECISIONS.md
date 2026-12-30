# Decisions log

Each entry: the decision, why, and who made it. **Owner decisions** are listed with a recommendation and wait for the owner's answer. **Build decisions** were made under rule 3 of the build prompt (simplest option that respects the guardrails) and can be reversed.

---

## Phase 0 (14-15 Dec 2026)

### D-001 Legacy data exported directly from the artifact database (build)
The build session has read access to the v2 artifact's database, so all six collections were exported straight from it (`db_query` to files), converted by `scripts/import_artifact_dump.py`, and validated by `scripts/validate_legacy.py`. No "Export all collections" button, and no one-collection-at-a-time chat export, was needed. Counts match the database's own total (17 documents). Largest asset 78 KB, well under the ~190 KB trim point, so nothing was silently cut.

### D-002 Host reverse proxy is Caddy, so certbot is not used (build)
The prompt expected nginx. The server runs Caddy on 80/443 and no nginx. Following the prompt's rule (reuse the host's proxy), the build adds one Caddy site for `seo.monetizebrands.com`. Caddy manages that certificate itself. The method (Caddyfile import vs admin API route) is decided once the follow-up check shows how Caddy is configured. See `docs/VPS-AUDIT.md` section 2.1.

### D-003 Project 2 binds 127.0.0.1:3410 (web), :3411 (api), :3412 (mcp) (build)
All free on the server. Postgres and Redis publish no host ports.

### D-004 Front end: port the existing vanilla TypeScript screens with Vite (build, proposed for Phase 1a)
The v2 screens are about 2,400 lines of framework-free code with a small `h()` element helper. Rewriting them in React would risk changing behaviour the 763 legacy checks protect. Porting them as TypeScript modules, built with Vite and backed by the API instead of the in-page store, is the simplest option that keeps them working. The Approval Inbox is built the same way. To revisit only if the owner wants a different stack.

### D-005 Prompt caching: port prompts byte-identical first, then reorder as a measured change (build)
Prompt caching only reuses the beginning of a prompt. The v2 writer prompt puts the per-job brief before the static playbook, rules and templates, so as written almost nothing can be cached. Reordering (static first, brief last) changes the prompt, which the build prompt's "keep the pipeline exactly" forbids. Plan:
1. Phase 1a ports prompts byte-identical (proven by golden-master tests).
2. A separate change moves the static sections first, with no wording change.
3. It's accepted only if a 12-job comparison against the unchanged order shows no score shift beyond the measured reviewer noise (`docs/LEGACY-CALIBRATION.md`).

The same applies to the 50-asset cap on the brief's "other assets" list.

### D-006 DataForSEO Backlinks no longer has a $100/month minimum (flag; owner decision)
The build prompt (sections 6.2 and 8.8) keeps Backlinks off because of a $100/month minimum. DataForSEO removed that commitment on **1 July 2026**: Backlinks is now pay-as-you-go like the other APIs (source: https://dataforseo.com/update/pricing-update-in-dataforseo-apis). Some older DataForSEO help pages still mention the minimum. Per rule 4, the docs win. The same update raised Keywords Data, DataForSEO Labs and On-Page prices by about 20%.
**Recommendation:** enable Backlinks in Phase 5 for the Consult Pros link review at per-request cost (cents per report), instead of relying only on manual Semrush exports. `dataforseo_backlinks_enabled` stays `false` until the owner says otherwise.

### D-007 Both pilot client sites use Elementor (flag; owner decision before Phase 4)
consultprosinc.com (Elementor Pro) and porssausa.com (Elementor 4.4.3) were checked from their public pages. On Elementor pages, the WordPress `content` field is not what renders, so improve jobs and internal-link insertions on existing pages can't be written through the normal REST API (build prompt 9.1). Options:
- **(a) Manual instructions** for every live-page edit on these sites, as the prompt specifies. Safe; uses owner time.
- **(b) Elementor-aware writes**, editing the page's Elementor data. Possible, but that format is internal to Elementor and changes between versions, so it's fragile.
- **(c) New pages as normal block-editor pages** that use the site's header and footer, with live-page edits staying manual.

**Recommendation:** (c) for new pages plus (a) for edits in Phase 4. Revisit (b) only after a test on `wordpress-test` with the same Elementor version.

### D-008 The rubric was not calibrated on Sonnet 5.5 (flag)
The build prompt says the rubric and "first draft = 6" anchor were tuned on the production model. The only live evidence (12 assets, 3 Dec) came from the artifact's "complex" tier, and the model isn't recorded. Those runs also show the reviewer is noisy (about ±0.7), revisions don't raise scores on average (-0.01), and 9.0 was never reached (highest 7.6). Phase 1a runs the measurements in `docs/LEGACY-CALIBRATION.md` (about $9 total) before scores drive anything.

### D-009 Hermes is already running on the host (flag; owner decision)
The prompt plans Hermes for Phase 7, isolated in its own container. It is already installed and running as host services (`hermes-console-worker`, `up-hermes-dashboard`, two loopback ports). Depending on its Linux user (follow-up check), it may be able to read the secrets file and control Docker, which would defeat guardrails 5 and 7. Options: keep as is with hardening, move into the isolated container now, or stop it until Phase 7. **Recommendation:** decided from the follow-up output. If it runs as root or in the `docker` group, move or stop it before any client credential is stored on the server.

### D-010 Alert email address (flag; owner decision)
The prompt's `owner.yaml` sends alerts to `stepan@monetizebrands.com`. The owner's saved work email is `sstepan@monetizebrands.com`. One of them is likely a typo. Left as TODO until confirmed.

**Resolved 16 Dec 2026:** the owner chose `stepan@monetizebrands.com`.

## Phase 1a

### D-002 (resolved) Caddy: one site file pulled in by one import line
The follow-up check showed Caddy runs from `/etc/caddy/Caddyfile` (`caddy run --environ --config /etc/caddy/Caddyfile`, reload with `--force`), so the Caddyfile method applies, not the admin-API method. The site lives in its own file, `deploy/caddy/seo.monetizebrands.com.caddy`, copied to `/etc/caddy/sites/`. The only change to the shared file is one line at the end: `import /etc/caddy/sites/*.caddy`. Every change is checked with `caddy validate` before `systemctl reload caddy` (graceful). `autosave.json` exists, but Caddy isn't started with `--resume`, so the Caddyfile is what loads. The project 1 blocks are never edited.

### D-003 (amended) One app port: 127.0.0.1:3411
The API serves the web screens itself (same origin, no CORS), so Caddy proxies everything to `127.0.0.1:3411`. Port 3410 stays reserved and unused; 3412 stays reserved for the MCP server (Phase 7).

### D-004 (superseded by D-011) No Vite port of the screens

### D-009 (resolved) Hermes kept as it is
Owner decision, 14 Dec 2026. Hermes stays installed and running as host services; nothing in this build touches it. Recorded risk: medium. Hermes runs as user `hermes` (uid 1000) with supplementary group `agencyops`, which `client-portal` also uses. It isn't in the `docker` group and has no sudo, so it can't reach project 2's containers or the Docker socket. Project 2's database has no host port and its API listens only on 127.0.0.1 behind Caddy's password. Hardening to consider later (owner's call): remove `hermes` from `agencyops` if Hermes doesn't need the portal's files. Phase 7 revisits this.

### D-011 The v2 core runs verbatim on the server; the v2 screens are reassembled, not rewritten
Phase 1a's rule is "run the existing pipeline unchanged". The nine core files (`00-kb` to `70-pipeline`) are copied byte for byte into `packages/kernel/legacy/` and run in Node as one classic script. Browser globals are shimmed (window, document, localStorage, requestAnimationFrame, DOMParser from linkedom). Checksums against `legacy/artifact/src` are a test, and golden-master tests compare Node with the original page in Chromium.

The web UI is built by `apps/web/build.mjs` the same way v2's `build.py` built it. Built without the server changes, the output is byte-identical to the live artifact (md5 `3817e747…`); that's checked. The changes for the server are listed in the build script and asserted:
1. `claude-shim.js` provides the host capabilities v2 asked for (`db` → the API, `sample` → the API's support endpoint, `downloads` → a normal download). So `20-store.js` and `80-app.js` run unchanged.
2. `70-pipeline.js` is replaced in the page by `70-runner-remote.js`, with the same interface. Jobs run in the worker with the real `70-pipeline.js`.
3. Two text patches: "mark them new" goes through the keyword endpoint, and the store never falls back to one browser's localStorage.

This supersedes D-004. A Vite/TypeScript port would have rewritten about 2,400 lines that 897 legacy checks protect. Redesigning the screens belongs in a later phase.

### D-012 Drizzle ORM for schema and migrations
Drizzle (drizzle-orm 0.36, drizzle-kit 0.28) over Prisma: SQL-shaped, no separate engine binary, and plain `pg` stays available for row locks and advisory locks. Migrations are generated SQL files in `apps/server/src/db/migrations`, applied at API and worker start (idempotent).

### D-013 Reasoning effort and output limits are calibration variables
OpenRouter's `reasoning.effort` shares the `max_tokens` budget. A reasoning model can spend the whole budget thinking and return nothing (`finish_reason: "length"` with empty content). Both are set in `owner.yaml` under `llm:`. Defaults: effort medium; 32k tokens for writer and reviser, 16k for reviewer, 12k for support. An empty reply fails clearly ("raise llm.max_tokens") instead of being treated as a draft. These values, plus the model per role, are what Phase 1b's calibration run tunes against the legacy scores (D-008).

### D-014 Data model: whole v2 documents in JSONB, with indexed columns lifted out
Every v2 document is stored whole in a `data` JSONB column, so the unchanged screens and pipeline read and write the same shapes. `client_id`, keyword, type, status, URL and dates are real columns with indexes and foreign keys (cascade on client delete). Keywords stay inside the client document in Phase 1a, as in v2. Their server-owned fields (`status`, `assetId`, `bestScore`) can't be overwritten by a browser saving a stale copy; they change only through the worker and the keyword endpoint. Phase 3 moves keywords to their own table.

### D-015 Queue: Postgres is the source of truth, BullMQ carries "run this now"
Jobs, their saved progress (`ctx`) and the queue state live in Postgres. A dispatcher sends runnable jobs to BullMQ with unique message IDs. A job is claimed atomically in Postgres, and a per-client advisory lock is held for the whole run (at most one job per client; two clients in parallel, concurrency 2). Progress is saved about every 300 ms, so after a crash or reboot the job resumes at the step it was on. Tested with `kill -9` and with a simulated power loss (Postgres stopped in immediate mode, Redis data lost). Start, Stop and Resume behave as in v2, including "the queue stays running until the stopped job has actually halted".

### D-016 Mock mode on the server
The page's `#mock` marks the jobs it creates as mock. The worker runs them with v2's own MockLLM (`makeMockSample`), and they are never billed or sent to OpenRouter. The v2 mock's test flags (`window.__MOCK_*__`) are sent at Start and shared by mock jobs, like v2's single window. That's how the legacy end-to-end suites run unchanged against the server. `SERVER_MOCK_DELAY_MS` (tests only) slows mock calls so tests can stop or kill a job part-way.

## After Phase 1a delivery

### D-017 monetizebrands.com is hosted on Netlify
Owner-stated, 16 Dec 2026. It isn't WordPress, so it doesn't use the Phase 4 WordPress connector. The build prompt puts Netlify publishing in Phase 6 (section 9.2): Git-based sites only, with a branch commit, a pull request, the Deploy Preview shown for approval, and a merge through the publish gate. Sites without a Git repo get the copy-ready package instead. Before Phase 4, ask: is the site built from a Git repo, and with what generator? Phase 4's canary rule then applies: because monetizebrands.com isn't WordPress, the canary goes on a non-client WordPress site the owner names. Since Monetize Brands is now the only active client (D-018), offer the owner the option of moving the Netlify connector ahead of WordPress.

### D-018 Consult Pros and Porssa USA are dormant; monetizebrands.com goes first
Owner decision, 16 Dec 2026. Both stay in `owner.yaml` with `status: dormant`. No data is pulled, no jobs run and nothing is published for them until the owner switches them to `active`. For Porssa that happens after `docs/PORSSA-VENDOR-OFFBOARDING.md`; for Consult Pros, after its vendor offboarding. Phase 1b enforces the flag in code: the worker and data jobs refuse dormant clients. Monetize Brands (monetizebrands.com) is the only active client.

### D-019 One-command install instead of a manual runbook
Owner request, 16 Dec 2026: the manual deploy steps were too long. `deploy/install.sh` does steps 2 to 5 itself: secrets file with generated passwords, containers, data import, Caddy site with validation and automatic rollback, and before/after portal checks. It's safe to run again. The owner types only two things, and only into the server's terminal: the OpenRouter key and the site password. The manual steps stay in `RUNBOOK.md` as reference.

## Phase 1b

### D-020 Database roles and row-level security
- **Three roles.** `seo` (database owner) is used only by the one-shot `migrate` service and by restores. `seo_app` runs api, worker and scheduler; it isn't a superuser, can't bypass row-level security, and may only INSERT and SELECT on `audit_log`. `seo_backup` is read-only (`default_transaction_read_only`) with BYPASSRLS, so `pg_dump` sees every client.
- **Isolation in Postgres.** Every client table has a row-level security policy (migration 0003). A connection sees and writes only the clients in its scope:
  - a user's assigned clients (owners: all);
  - one client for a running job;
  - all for system tasks.

  With no scope it sees nothing (fails closed). `ScopedPool` sets the scope when a connection is checked out and clears it before the connection goes back, so it can't leak (tested).
- **Deviation from the build prompt.** Section 4 says the api is "the only service with database credentials". Because Postgres is the source of truth for the queue (D-015), the worker and scheduler connect too, as `seo_app` with the same restrictions. The owner password is held only by `migrate`.

### D-021 Sign-in: email + password + TOTP, three roles
- **Passwords and 2FA.** Passwords are hashed with scrypt (N=2^17, OWASP minimum) and must be 12+ characters. 2FA is TOTP (RFC 6238, verified against the RFC's test vectors), and a code can't be reused. There are 10 single-use recovery codes, stored only as hashes. The TOTP secret is stored envelope-encrypted.
- **Sessions.** After the password, a session lasts 10 minutes for the 2FA step; 2FA then issues a new token. Sessions end after 7 days unused or 30 days total. Cookies are HttpOnly, SameSite=Strict, and Secure behind Caddy.
- **Cross-site protection.** Every state-changing request must carry an Origin (or Referer) from the site itself.
- **Rate limits.** 5 failed tries per account and 20 per IP in 15 minutes. An unknown email and a wrong password get identical answers.
- **Roles.**
  - Owner: everything.
  - Editor: drafts and runs jobs for assigned clients. Can't add or delete clients, change house settings, budgets or people.
  - Viewer: read only.
- **Owner safeguards.** Owner changes (people, budgets) need a 2FA code within the last 12 hours, the same freshness rule as the publish gate. There must always be one active owner.
- **New people.** They get a temporary password, which the owner passes on in person or by phone. They must replace it and set up 2FA at first sign-in.
- **Lost phone.** Use a recovery code. If none is left, run the break-glass `cli.js reset-2fa <email>` from the server shell (audited).
- **Caddy.** The interim Caddy password from Phase 1a is removed by `install.sh`.

### D-022 Envelope encryption for stored secrets
- **How it works.** Each secret gets its own random AES-256-GCM data key, which is wrapped with `MASTER_KEY`. The row's context (for example `credential:<id>`) is bound in as associated data, so a sealed value can't be moved to another row.
- **Rotation.** `cli.js rotate-master-key` rewraps every data key without decrypting the data.
- **Backups.** They are encrypted with a key derived from `MASTER_KEY` (HKDF), so the owner's offline copy of `MASTER_KEY` is required to restore. `install.sh` shows it once and waits for "SAVED".

### D-023 Backups: nightly, encrypted, offsite, tested restore
- **What runs.** `pg_dump` (custom format) runs as `seo_backup` at 03:15 Los Angeles time. The output is encrypted in 1 MiB authenticated chunks, so tampering or truncation is detected, then uploaded to an S3-compatible bucket.
- **Retention.** Offsite copies are kept 30 days and local copies 7 days.
- **Provider.** Backblaze B2 is recommended (cheapest for small dumps). The owner creates the bucket and key.
- **B2 compatibility.** The AWS SDK's newer automatic checksums are switched off (`WHEN_REQUIRED`) because B2 rejects those headers. The test bucket stand-in rejects them the same way.
- **Restore test.** `deploy/restore.sh` restores the newest offsite backup into a scratch database and compares every table count with the backup's record. It never touches the live database.
- **Missing bucket.** Until a bucket is set up, backups are local only, and the owner is alerted weekly.

### D-024 Alerts: Telegram and email, deduplicated
- **Channels.** Alerts go out by Telegram (Bot API `sendMessage`) and by email, through Resend or any SMTP server.
- **Deduplication.** Each alert has a dedupe key and a quiet period, so one problem sends one alert. A failing channel never stops the job or task that raised the alert.
- **Types sent now.** Job errors, budget 80% and 100%, a job paused by its budget, OpenRouter key or credit problems, and backup failures or local-only backups.
- **Missed heartbeat.** Healthchecks.io sends this itself when the scheduler's 5-minute ping stops.
- **Later phases.** Circuit-breaker and publish-mismatch alerts arrive with Phase 4.

### D-025 Budgets
- **Limits.** Monthly total, per client per month, and per job. Starting values come from `owner.yaml` ($150 / $50 / $1.50); the owner changes them on the Account page (fresh 2FA, audited).
- **When they're checked.** Before each live call and before a job starts. One call can overshoot by its own cost, at most a few cents.
- **What happens at a limit.** Reaching one pauses the job and the queue with the reason; it doesn't fail them.
- **Alerts.** At 80% and at 100%, once per budget per month.
- **Rules.** Months follow Los Angeles time. Mock jobs are never limited.

### D-026 Calibration uses the pipeline's own reviewer code
- **The tool.** `calibrate.js` re-reviews the stored final version of each scored asset and compares the new overall with the stored one. Nothing is written to the assets.
- **Same code as the pipeline.** It uses the pipeline's reviewer prompt, validator, normaliser and scoring. The validator and normaliser live inside the Runner's closure, so they're evaluated from the verbatim v2 source text (`reviewHelpers` in the kernel), not copied.
- **Cost.** About $0.50 for the 12 assets, shown before it asks to go ahead.
- **When it runs.** The owner runs it once after the install; it needs the live key.

### D-027 Scheduler: its own small service, slot-deduplicated
- **What runs.** A `scheduler` service runs the heartbeat (every 5 minutes), the backup (03:15) and the purge (04:00: prompts and outputs older than 90 days, expired sessions).
- **No double runs.** Each run claims a (task, slot) row, so a restart can't run a task twice. A run missed while the server was down happens when it comes back that day.
- **Manual backups.** "Back up now" on the Account page reaches it over Redis.

### D-028 Referrer-Policy is same-origin, not no-referrer
With `no-referrer`, browsers send `Origin: null` on form posts, which the cross-site check (D-021) must refuse. `same-origin` keeps the Origin header and still sends nothing to other sites. The setting is changed in both the app and the Caddy site file.

### D-029 Legacy suites behind sign-in (test harness only)
The unchanged v2 suites can't sign in. `legacy-on-server.ts` therefore puts a local proxy in front of the API that adds an owner's session cookie. The API runs with every check on (session, origin, row-level security). The proxy exists only in test code.

### D-030 Fixes from the independent security review (Phase 1b)
A separate agent reviewed the Phase 1b code without seeing how it was built. Each fix below has a test.
- **(High) Viewer write through an encoded path.** A viewer could write through a percent-encoded path such as `/%61pi/jobs`: the router decodes it, but the read-only check looked at the raw URL. Access checks now use the decoded path and the matched route.
- **(High) Temporary passwords in URLs.** They were put in a redirect URL, so they reached request logs and browser history. They are now shown once, in the response page (`Cache-Control: no-store`), never in a URL.
- **(Medium) No limit on owner step-up checks.** The owner's step-up 2FA check had no rate limit. Now 5 wrong codes in 15 minutes ends the session, as on the sign-in page.
- **(Medium) Editors and the shared queue.** Editors could start or stop the shared queue while other clients' jobs were in it, and saw those clients' pause messages. An editor may now control the queue only while every unfinished job is theirs, and sees a neutral pause message otherwise.
- **(Low) Authentication tag length.** It is enforced at 16 bytes when decrypting stored secrets and backups.
- **(Low) Client existence leak.** A job for a client the user can't see now returns "not found" before any dormant or budget check, so other clients' existence and spend aren't revealed.
- **(Low) Backup password visible in `ps`.** The backup role's password was on `pg_dump`'s command line; it's now passed in the environment.
- **(Low, reduced) Browser AI endpoint.** It now accepts only a plain prompt string with one of the two v2 openings, so no message lists. Text after the opening is still free-form; spend is capped by the budgets and every call is audited. Fully server-built prompts come when the UI is redesigned.

### D-031 Calibration result, 17 Dec 2026 (owner ran it on the server)
Reviewer `anthropic/claude-sonnet-5.5` via OpenRouter, reasoning medium. It re-reviewed the 12 legacy assets; cost $0.74 (the estimate of $0.54 was low; the estimate is now $0.065 per asset).

| Measure | Value |
|---|---|
| Mean score, v2 | 7.14 |
| Mean score, new | 6.02 |
| Mean difference | −1.12 |
| Mean absolute difference | 1.12 |
| Largest difference | 1.60 |
| Correlation | 0.40 |

Reading:
- **Uniformly stricter.** The new reviewer scored **every** asset lower, by 0.3 to 1.6 points.
- **Weak correlation, but not meaningful here.** The v2 scores span only 6.7–7.6, and with 12 assets in so narrow a range a low correlation says little about ordering.
- **The 9.0 target was never reached in v2 either.** No v2 version ever reached 9.0 (highest 7.6; LEGACY-CALIBRATION.md). With the stricter reviewer, practically every job will run all its rounds and keep the best version, so each job costs its maximum, about $0.43.
- **Rubric unchanged.** Per the build prompt, the rubric isn't changed automatically. The real calibration, scores against Search Console outcomes, is Phase 6.

The target (keep 9.0, or a lower equivalent such as 8.0) is the owner's decision; see below.

**Decision (owner, 17 Dec 2026): target lowered to 8.0.** Migration 0004 moves a target still at 9.0 to 8.0 and writes an audit entry; a value the owner sets later on the Run screen is kept. New databases start at 8.0. The rubric is unchanged. Owner also approved Phase 1b and the start of Phase 2.

## Phase 2: measurement

### D-032 One agency service account, read-only scopes, plain fetch
Google access uses one service account for the agency (OAuth 2.0 JWT bearer flow, `developers.google.com/identity/protocols/oauth2/service-account`), signed with `node:crypto`; no Google SDK. Each client adds its email on its own Search Console property (**Full**, because Restricted users get fetch-only URL Inspection: `support.google.com/webmasters/answer/7687615`) and GA4 property (**Viewer**). So there are no shared logins (guardrail 7). Scopes are `webmasters.readonly` and `analytics.readonly` only; nothing in Phase 2 can change a property, a site or Google's index. The Indexing API is not used. The key file is installed by `install.sh --google` at `/opt/seo/secrets/google-sa.json` (uid 1000, mode 400; folder 711) and mounted read-only. Like other server secrets it lives on disk and not in the database, because it is the agency's own credential, not a client's.

### D-033 Search Console: backfill once, keep forever, totals kept separately
- **Backfill.** The first sync fetches 16 months (everything Search Console keeps). Each day after that, the last 5 days are fetched again, because recent data is still being finalized.
- **Two sets of rows.** Page × query × device rows go in `gsc_daily`, and site totals (dimension `date` only) go in `gsc_totals`. Google says grouping by page or query can drop data, so accurate totals come only without those dimensions (`developers.google.com/webmaster-tools/v1/how-tos/all-your-data`).
- **Data lag.** Data typically lags 2–3 days, and the Data page says so.

### D-034 URL Inspection budgeter
Google's limit is 2,000 calls/day and 600/minute **per property** (`developers.google.com/webmaster-tools/limits`).
- **One shared count.** The count is kept in `inspection_quota` per property per Pacific day. It is reserved atomically (row lock), so restarts, parallel runs and two clients on one property can never overspend.
- **Order.** URLs the machine published or first saw in the last 30 days, and not yet indexed, go first; then never-inspected URLs; then the oldest inspection.
- **Frequency.** A URL is inspected at most daily, and an indexed older URL at most weekly.
- **Pace.** About 500 calls/minute.
- **Stops.** A 429/403/401 stops the run for the day.
- **What counts as indexed.** Only `verdict` (PASS/FAIL/NEUTRAL) decides this. `coverageState` is free display text, not an enum.
- **Test.** Covered against a simulated 2,000-call cap.

### D-035 GA4: key events, two reports
Report 1: `sessions` and `keyEvents` by date × `landingPage` × `sessionDefaultChannelGroup`. Report 2: `keyEvents` by the same plus `eventName`, filtered to keyEvents > 0, which names the key events (form submit, click-to-call).
- **Why two.** No per-event `keyEvents:<name>` metric is documented, so per-event counts come from report 2.
- **Deprecated names.** `conversions` is deprecated (renamed `keyEvents`, changelog 2024-05-06).
- **History.** The first sync takes 14 months; after that, the last 3 days are fetched again each day.

### D-036 PageSpeed weekly; lab score always stored
- **Schedule.** Mondays: the home page plus the 9 pages with the most Search Console clicks, using the domain's device (mobile by default). An API key is recommended for automated use.
- **Field data.** Google says it plans to stop including CrUX field data in this API. So the lab performance score is always stored, field Core Web Vitals are a bonus, and metric keys are read defensively.
- **Later.** If field data disappears, the CrUX API is the replacement (not built yet).

### D-037 DataForSEO ranks: Standard queue, depth 100, AI Overview weekly
- **Prices.** Standard queue is $0.0006 per 10 results, so depth 100 is $0.006 per keyword check. `load_async_ai_overview` adds one base price (`dataforseo.com/pricing/serp/google-organic-serp-api`, Dec 2026).
- **Cadence.** Ranks are checked daily. AI Overview content is loaded on Mondays only. AI Overview presence comes from `item_types`.
- **Cost.** The provisional list is the top 50 Search Console queries (90 days) plus the client's own keywords. For one domain that is about $10–12/month, under the $50/domain cap.
- **Collection.** Results are collected every 15 minutes via `tasks_ready` (free).
- **Errors.** HTTP is 200 even on errors, so `status_code` decides.
- **Budget checks.** Each response's `cost` is recorded in `data_costs`. Before posting, the check uses the estimate in owner.yaml. When the next task wouldn't fit, the rest are left, and the connector shows "Paused (budget)" with no failure alert.
- **Not used.** Search volume ($0.09/task) and keyword difficulty endpoints are implemented but not scheduled; Phase 3 keyword research will call them. Backlinks stays off (D-006).

### D-038 Data budget
`budgets.dataTotalMonthUsd` ($150) and `dataPerClientMonthUsd` ($50) sit beside the AI budgets. They are editable on the Account page (fresh 2FA, audited) and are added to existing budget settings by migrate without touching the AI values.

### D-039 Baseline
A **provisional** baseline can be taken from the Data page now. The **final** one is taken right before a domain's first publish (Phase 4).
- **Fails at once.** It fails immediately, listing what's missing, if the Google key, the Search Console property, the GA4 property, DataForSEO or the rank location isn't set up. It never records a partial picture as complete.
- **Collection.** It is collected over several passes, because rank results arrive from the queue and sites over 2,000 URLs need more than a day of inspections. It gives up after 7 days, listing what didn't finish.
- **Frozen snapshot.** The frozen numbers: 90-day Search Console totals plus top pages and queries; index status of sitemap URLs; ranks; Core Web Vitals; GA4 key events and top landing pages. The raw rows stay forever.

### D-040 Safe fetcher
Sitemaps and robots.txt (and, later, live verification and competitor pages) go through one fetcher.
- **Allowed targets.** Only http(s) to public host names.
- **Address checks.** Every resolved address is checked at connect time, which closes the DNS-rebinding gap, and every redirect is re-checked. Private, loopback, link-local, CGNAT, reserved and IPv4-mapped IPv6 addresses are refused, as are single-label names (docker service names).
- **robots.txt.** It is honoured per RFC 9309.
- **Limits.** 1 request/second per host, size and time limits, and at most 5 redirects.

### D-041 Acceptance on one domain
The build prompt's Phase 2 acceptance names three domains. Porssa USA and Consult Pros are dormant (D-018), so acceptance runs on monetizebrands.com. Dormant clients are skipped by every data task. Their baselines are taken when the owner activates them, which is also before their first publish.

### D-042 Newer local edits survive an older poll answer
**The bug.** Found by the parity run. The page polls `/api/state` every few seconds. A poll that left before a save (or while it was in flight) answered with the document as it was before the save, and overwrote the newer copy on screen. In the run, an asset's assignee vanished right after it was typed. It was rare and timing-dependent, but real for people too.

**The fix.** The shim now records each local write. It ignores a polled copy of a document written locally after that poll started, or still being written; full reloads keep those copies. A failed write forces the next poll to reload everything from the server. The parity harness also runs at v2's 9.0 target, because v2's scripted mock jobs assume it (D-031 is a setting, not a code change).

## Scoring (between Phase 2 and Phase 3)

### D-043 Why scores were stuck, and scoring v3
**Trigger.** The owner asked (17 Dec 2026) why the new server scored the same 12 pages lower than v2 (D-031), asked for the cause to be found and fixed, and asked for Jeremy AI's view.

**Finding.** The cause is the scoring design v2 and the server share, not the new server and not the pages (`docs/SCORING-V3.md` section 1, from the 48 stored v2 review rounds):
- The prompt's "any material invention means accuracy is 5 or lower", with the code's "overall capped at accuracy + 1", sets a page to exactly 6.0 when the reviewer can't trace one sentence to the profile. This produced all 18 of the exact-6.0 rounds.
- "Invented claim" covered harmless general copy as well as real fabrications, so whether the cap fired was close to chance.
- v2 kept the best of four such reviews (7.14 mean; all 12 from uncapped rounds). A single fresh review of the same text is expected to be lower. A reviewer that flags every page would give a mean difference of −1.14 and a largest of 1.6; the calibration measured −1.12 and 1.60. This is confirmed or refuted for free from the saved records with `calibrate.js --explain`.
- The other four criteria are single gut-feel numbers anchored at 6 and barely move (standard deviation 0.3 to 0.55).

**Correction.** `docs/LEGACY-CALIBRATION.md` (Phase 0) wrongly said no caps were applied; corrected in place. D-031's reading "uniformly stricter" described the symptom; this is the mechanism.

**Decision.** Scoring v3 as specified in `docs/SCORING-V3.md`:
- **Checklist.** A fixed checklist per criterion, graded pass / partial / fail with quoted evidence; code computes the scores.
- **Claims ledger.** Fabricated facts cap accuracy at 5. Each unsupported specific costs 1.0. General copy is not a claim. Quotes are verified against the draft.
- **Open claims gate.** No "passed" status while any verified claim is open, and the loop keeps revising while claims are open.
- **Previous findings.** Later reviews verify the earlier findings first.
- **Writers.** One writer rule is added so writers and reviewers use the same definition.

**Guardrail 1.** "No invented facts" is unchanged in force and stricter in effect: every fabricated or unsupported claim must be removed or turned into a placeholder before a page can pass, and the owner's fact-check before publishing is untouched.

**Rollout.**
- v2 stays the default and its code path is byte-identical (golden-master and parity tests unchanged). v3 is a kernel option built from asserted patches.
- The owner switches after measuring on the server: `calibrate.js --scoring v3 --repeat 2`, about $1.70. The build environment has no AI key, so v3's behaviour with the real reviewer is measured there, not assumed.
- Mock jobs always use v2. A job keeps the scoring it started with.

**Outside view.** Jeremy AI (asked 17 Dec 2026, no client data or secrets sent) agreed with the three-way claim split and raised three risks the design answers:
- Checklists get gamed. Answer: graded checks, verified quotes, and the owner's gate.
- The loop must feed back the failed checks, not a number. Answer: it does.
- A thin profile is the real bottleneck. Answer: D-044.

**Deferred until after the measurement.** A writer-side claims ledger, a "conversion" criterion (offer, proof, call to action), and a blind confirmation review of the kept version.

### D-044 "Facts to add" report
A per-client list on the Data page (and as JSON) groups the `[ADD: ...]` placeholders in the kept version of every asset and the reviewer's missing facts, most-asked first, so the owner fills each once in the profile. It is deterministic and read-only, with no AI calls. Merging is conservative: two asks are merged only when clearly the same fact.

### D-045 Scoring v3: hardening after the agents' reviews, and known limits
Three Opus agents built D-043 and D-044 in parallel (kernel; server switch and calibration; Facts to add). Their reviews named ways a reviewer model could inflate a score. These were closed:
- **Skipped criteria.** If more than half of a criterion's weight is graded "na", those grades count as fail (a criterion with every check "na" would otherwise have scored 10).
- **Unquoted passes.** A ★ check passed without its quoted passage counts as partial.
- **Unverified claims.** A claim whose quote isn't in the draft isn't scored and isn't sent back as a fix, but it now stops the "passed" status (the status is "needs facts"), so a person looks at it.
- **Leftover v2 wording.** The rubric shown in v3 drops v2's "9 vs 6" heading and "any material invention = fail" note. In the default agency review prompt, v3 replaces the two sentences that carried the old definition and the "first draft is a 6" anchor.

Known limits, to watch in the measurement:
- The claims gate depends on the reviewer quoting exactly; the calibration report counts unverified claims.
- A writer can avoid claims by writing more placeholders; the owner's fact-check and the Facts to add list are the answer to that.
- An over-strict reviewer makes every job use all its rounds.
- If the owner switches back to v2 and runs "another round" on a page last reviewed with v3, v2 reuses that stored review's check-derived scores without the ledger; start such a page with a fresh job instead.

Job scoring is fixed when a job first runs and stored on the job, so a restart or a setting change mid-job can't mix methods.

### D-046 The calibration gap: hypothesis refuted by the saved records
The owner ran `calibrate.js --explain` (17 Dec 2026). D-043 guessed that the new reviewer had put nearly every page on the 6.0 cap. The records say otherwise: the cap fired on 1 of 12 reviews and explains 0.02 of the 1.12 gap.

**What the gap is.**
- About 0.58 is the best-of-four selection in v2's kept scores (7.14 kept against 6.56 for all rounds).
- About 0.54 is the new reviewer grading every criterion lower: grammar −0.73, accuracy −1.53, human −0.78, seo −1.35, aeo −1.12. D-031's "uniformly stricter" was the right description.

**What still stands from D-043.** The cap shaped v2's own history (18 of 48 rounds); the claim lists mix real problems with general facts; and the criterion scores cluster near 6. Those are the reasons for v3, and they don't depend on the refuted guess.

**Expectation for the v3 measurement.** These 12 texts contain real unsupported statements, so v3 should also score their accuracy low. The test of v3 is whether scores respond to fixes and whether repeat reviews agree, not whether the first numbers are higher. `docs/SCORING-V3.md` section 1 is corrected.

### D-047 Service account verifies domain ownership itself when "Add user" fails
**Trigger.** The owner reported (28 Dec 2026) that Search Console refuses the service-account email with "email not found". This is a reported Google-side problem with newer service accounts (`discuss.google.dev/t/problem-with-new-service-accounts/362176`), not a setup error.

**Decision.** A one-off command, `cli.js google-verify <domain> [client-id]`:
- gets a DNS TXT token from the Site Verification API and prints the record to add;
- once the owner has added it, asks Google to verify, adds the `sc-domain:` property to the service account's Search Console (`sites.add`), confirms `siteOwner`, and sets the client's Search Console property;
- writes an audit entry.

**Scopes.** Only this command signs in with `siteverification` and `webmasters` (read/write). The running server keeps its two read-only scopes (D-032), and a test asserts that.

**Trade-off.** The service account becomes a verified owner of the domain property, more than the Full user planned in D-032. Removing the TXT record removes it. It is used per domain only when the Add-user screen fails.

**Unknown.** If the owner's existing property is a URL-prefix one, how much history Google shows in the new Domain property is not documented; the first sync will show it.

### D-048 Scoring v3.1: the first v3 maths was too harsh
**Trigger.** The owner's first v3 measurement stopped at 5 of 24 reviews (OpenRouter credit ran out): mean overall 1.22, accuracy 0.22, 0 fabricated and 37 unsupported claims, every review at the accuracy cap.

**Cause.** A design error in D-043's formula, not the pages and not the profile edit made the same day. Accuracy lost 1.0 per unsupported claim (up to 4), on top of accuracy checks failing for the same statements, and v2's "overall = accuracy + 1" cap then set the whole page to about 1. A page with no fabricated fact scored far below the 6.0 that v2 gave a page with one.

**Decision.** `docs/SCORING-V3.md` section 5, "v3.1 correction":
- 0.5 per unsupported claim, at most 3.
- Check a3 judges placeholders only, so a statement is counted once.
- The accuracy + 1 cap applies only with a fabricated fact; otherwise the overall is the mean, held to accuracy + 3 when accuracy is below 7.
- The open-claims gate is unchanged, so guardrail 1 keeps its force: a page with any open claim can't pass.
- The claim rules gained a materiality test and three more "not a claim" cases.

**Checking it for free.** `calibrate.js --explain` now scores the saved replies again with the installed rules and prints both results, with each review's claims and failed checks. The owner runs this before paying for another run.

**Still unknown.** Whether about 7 unsupported claims per page is the reviewer over-listing or the pages. The explain output decides that; the weights may change again after it.

### D-049 Tracked keywords can be stopped
The provisional rank list comes from the top 50 Search Console queries, which include unrelated searches (the owner's example: "monetize forward llc"). The Data page gains a "Tracked keywords" panel: the owner ticks keywords and stops them, resumes them, or adds his own. A stopped keyword stays in the table as inactive, so the daily refresh can't re-add it; it is no longer checked or shown in the Ranks view. Changes are audited.

### D-050 Scoring v3.2: evidence for every finding, and a "stretch" class
**Trigger.** The owner ran `--explain` on the stopped v3 run. With the v3.1 maths the same five saved reviews average 3.86, still far below v2's kept 7.23.

**What the records show.**
- Nearly every check was graded "partial" (22 to 28 of 29 per review), so each criterion sat near 5. The cause is the prompt's "when in doubt, give the lower grade".
- The claims lists included items the reviewer itself annotated as supported by the profile, matching the profile's figures, or general statements. Most others were closer wording of a profile fact, not new facts.
- The profile edit made the same day shows no effect in the lists.

**Decision.** `docs/SCORING-V3.md` section 5, "v3.2 correction":
- A partial or fail counts only with a quote that is in the draft, or "(absent)". The grading instruction is rewritten to match.
- A "stretch" class is added: 0.2 each, at most 1, not blocking.
- The reviewer is told to leave out anything its own reason would call supported, matching or general.

**Guardrail 1.** Unchanged in force: fabricated facts still cap the page, and unsupported operational statements still block a pass.

**Rollout.** v2 stays the machine's scoring. The next measurement is a cheap trial on the same three pages (`--scoring v3 --repeat 2 --limit 3`, about $0.45) before any full run. `--limit` is new.

**Open question.** Whether v3 is worth adopting at all is decided by that trial. If two reviews of the same page still disagree widely or most checks still come back partial, the fallback is to keep v2 and take only its two cheap fixes (the narrower claim definition and no cap without a fabricated fact).

### D-051 Scoring v3 is not adopted
**Trial.** The owner ran `--scoring v3 --repeat 2 --limit 3` with v3.2 (29 Dec 2026 UTC, $0.42): 6 reviews of 3 pages.

**Result against the tests set in D-050.**
- **Agreement between two reviews of the same page:** failed. They differed by 1.07 on average (one page scored 5 and 3). Within-page standard deviation was 0.75, against 0.59 for v2's stored rounds, which is itself an upper bound.
- **Most checks pass:** failed. Ten checks were failed or partial on all six reviews.
- **Fewer claims:** partly. Unsupported claims fell from about 7 to about 2 per review, but the reviewers listed 37 stretches and 4 fabricated claims, and accuracy averaged 3.17.
- Mean overall was 4.83 against 6.58 for all v2 rounds.

**Decision.** v3 stays in the code as an option but is not switched on and is not developed further for now. The machine keeps v2 scoring with the 8.0 target (D-031). The reviewer model finds something on every read whichever way it is asked, so more rubric tuning is not expected to produce a stable number.

**What is kept from this work.**
- The diagnosis (`docs/SCORING-V3.md` section 1) and the free `--explain` command.
- The "Facts to add" report (D-044). The checks that failed on every review (results without a period, placeholders, name and contact details, attributable proof) are mostly profile gaps, which that report lists.

**Consequence to design around in Phase 3.** Under v2 no page has reached 8.0 (best kept score 7.6), so "passed" is not a usable gate on its own. The Approval Inbox should sort by the concrete findings (fabricated or unsupported claims listed, placeholders left, automatic-check failures) with the score shown as a rough guide.

### D-052 Phase 2 treated as approved; Phase 3 built with four helper agents
**Date:** 29 December 2026. The owner had done the Phase 2 setup, asked me to check the connections, and wrote "yes lets build netlify publishing before wordpress and we'll do wordpress right after." I checked the Data page on the server (five connections OK, baseline complete) and took that message as approval to continue. Phase 3 comes before publishing in the build prompt and the publish gate needs its approvals, so Phase 3 was built first. Spec: `docs/PHASE-3-SPEC.md`; report: `docs/PHASE-3-REPORT.md`.

### D-053 Publishing order: Netlify, then WordPress; the site adapter is static HTML
**Date:** 29 December 2026. Owner's choice. monetizebrands.com is plain HTML in `elevationagcy/monetizebrands-site` (no content folder or frontmatter), so the Netlify connector for it writes a whole `.html` page from the site's own header, footer and CSS, on a branch, and opens a pull request. The owner's rule is recorded here verbatim: "Don't push to main until I approve the preview link, because pushes to main can go live automatically." The machine never pushes to `main`; a merge happens only through the publish gate.

### D-054 Approvals are signed and tied to the text
**Date:** 29 December 2026. HMAC-SHA256, key = HKDF-SHA256(master key, info `seo-approval-v1`). Signed: client, item type, item id, content SHA-256 (of `asset.final` only, canonical JSON, NFC), approver, approved-at, 2FA-at, expires-at (72 h), with-edits. Revoking erases the signature. The build prompt's guardrail 3 also wants the target URL in the authorization; that is not known at approval time, so Phase 4 signs a second, publish-time authorization that includes it.

### D-055 After a target list is approved, it alone drives rank tracking
**Date:** 29 December 2026. Kept keywords are tracked; others stop, except ones the owner added by hand. The daily refresh stops adding Search Console and profile keywords once a list is approved. Reason: the automatic top-50 list had filled with unrelated searches (D-049), and tracking costs about $0.18 per keyword per month.

### D-056 The overlap gate can be overridden only off the approved list, with a reason
**Date:** 29 December 2026. On the approved list the owner has already decided (new, improve, skip), so the list's action stands and a reason does not override it. Off the list, "write a new page" needs a typed reason; the reason and the person are in the audit log. Jobs for keywords off the list carry `notOnApprovedList`, set from the server's check only.

### D-057 Review records are server-owned for non-owners
**Date:** 29 December 2026. `PUT /api/docs/assets/:id` keeps the stored `history`, `bestRound`, `before`, `after` and `ymyl` when the caller is not the owner. An editor could otherwise remove listed claims or YMYL findings before the owner approves. The content hash covers only the text, so this had to be closed separately. Phase 4's gate still never trusts display fields.

### D-058 YMYL approved sources come from config/owner.yaml
**Date:** 29 December 2026. `clients[].approved_source_list` is passed to the kernel in the job context and replaces any list on the client record (which editors can change). An unfilled `TODO(owner)` counts as an empty list: the page may then cite only the client's own documents. Consult Pros needs this filled before it is activated.

### D-059 DataForSEO Standard-queue price estimate corrected to $0.0066
**Date:** 29 December 2026. dataforseo.com/pricing/serp/google-organic-serp-api now lists $0.0012 for the first 10 results and $0.0006 per further 10, so depth 100 is $0.0066 (was estimated at $0.006). Only the pre-check estimate changes; recorded costs are the API's own figures.

### D-060 Live SERP calls ask DataForSEO to resolve Google's goto links
**Date:** 29 December 2026. Found on the first real brief: every competitor came back as google.com. Google's result links have been `google.com/goto` redirects since late August 2026; in Live mode DataForSEO returns them as they are unless the task sends `resolve_goto_urls: true`, which is free, can add well over a minute, and resolves about half of the links (the Standard queue used for rank tracking resolves all by default). Sources, read 29 December 2026: dataforseo.com/help-center/how-to-resolve-google-goto-urls-with-dataforseo and dataforseo.com/update/new-goto-url-limits-and-how-this-affects-your-results. The call now sends the flag and waits up to 180 seconds (brief total 235 seconds). An unresolved link keeps its position and title, shows "site not known", and is never fetched. A saved snapshot with no real address is not reused. Not used: the separate goto converter endpoint ($0.001 per task), since it faces the same throttling. Lesson recorded: the test stand-in returned what the documentation's older examples showed, so a real call is the only proof for an outside service; the phase report says which parts have not had one.

### D-061 The Library's ticks are labelled as notes
**Date:** 29 December 2026. The old Library screen's "fact-checked" and "Approved" ticks stay (the legacy suite depends on them) but a line under them now says the approval that allows publishing is given in the Approval Inbox, with a link. The publish gate never reads those ticks (D-054).

### D-062 After an owner edit, findings that no longer match the text are folded away
**Date:** 29 December 2026. A finding stays when it has no quote or when every part of its quote (split at "...") is still in the page's text, compared without Markdown marks, case or spacing. The others move under "No longer in the text". Nothing is deleted from the review record.

### D-063 An approved list can be changed for free
**Date:** 29 December 2026. "Change the approved list" on the Strategy page copies the approved version into the next draft (no data or AI cost), optionally adding one keyword. The approved version stays in force until the owner approves the copy with 2FA. Refused while another draft is open.

### D-064 Publishing a page to a static Netlify site: template page, and plain text for links to pages not live yet
**Date:** 30 December 2026. New pages copy the head, header and footer of `service-seo.html` (owner.yaml `template_page`) byte for byte and build the body with the site's existing CSS classes. A link to a page of the same site that does not exist yet is rendered as plain text and listed in a note beside the preview, instead of blocking the page or shipping a broken link. The owner's authorization is bound to those exact bytes. The link comes back when the page is rendered again after its target is live.

### D-065 The owner's "I approved it" (29 December) was taken as the go-ahead for Phase 4
**Date:** 30 December 2026. At that moment the server showed the Phase 3 update not installed and the dentist page still waiting; the owner was told so in the same reply. Phase 4a was built anyway because both readings of his message lead to publishing as the next step and nothing in the build touches a live site. Open on the owner's side: install, the first real target-list revision, the redirect fix's first real run.

### D-066 What a publish authorization signs
**Date:** 30 December 2026. More than guardrail 3(d) asks: owner, content SHA-256, target URL, expiry (72 h), plus the SHA-256 of the rendered page bytes, the pull request's head commit, the publication id and the action (publish or rollback). HMAC-SHA256, key HKDF(master key, `seo-publish-auth-v1`). Used once; using it rewrites the signature so clearing `used_at` cannot revive it. It is created only by a route handling a logged-in browser session (`via: "web"`), never from a form field.

### D-067 Breaker and rollbacks
**Date:** 30 December 2026. A tripped circuit breaker fails pages that were already authorized (the owner authorizes again after resuming) and refuses new authorizations; after a resume the same not-indexed URLs do not trip it again, a further one does. Rollbacks are owner-only and signed like publishes but are not held by the limits, the window, the canary rule or the breaker, and do not count toward the limits.

### D-068 Outside-API facts are frozen in docs/PHASE-4-API-FACTS.md
**Date:** 30 December 2026. The connector agent could not get web permission while the owner was away, so the coordinator read the GitHub REST and Netlify documentation and wrote the facts down; the connector relies only on that file. Unconfirmed items are listed in the file and in the report.

### D-069 The Netlify project name is entered by the owner on the Publishing page
**Date:** 30 December 2026. It only tells the machine where a pull request's Deploy Preview is. The repository, the live branch and the site address still come from `config/owner.yaml` and cannot be changed in the UI.

### D-070 Phase 4 split: 4a Netlify now, 4b WordPress, inbound links and images next
**Date:** 30 December 2026. Follows the owner's order (D-053). Until 4b, new pages have no inbound links and no images.
