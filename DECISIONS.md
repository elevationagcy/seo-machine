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
