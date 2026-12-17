# Phase 1a report: server foundation

**Date:** 15 December 2026. **Status:** built and tested; waiting for the owner's "approved" before Phase 1b.

## 1. In one paragraph

The v2 machine now runs as a server app. Clients, keywords, assets and page snapshots live in Postgres. The draft, review and revise pipeline runs in a background worker, so jobs keep going when the browser is closed and pick up where they stopped after a crash or reboot. The screens are the v2 screens: the same code, served by the API. All v2 data imported with matching counts. The v2 pipeline itself runs unchanged: its nine core files are byte-identical copies, and tests prove it gives the same output on the server as in the original page. Model calls go through OpenRouter, with models, output limits and reasoning effort set in `config/owner.yaml`.

## 2. Acceptance tests (from the build prompt)

| Test | Result | Evidence |
|---|---|---|
| All legacy data imported, counts match Phase 0 | **Pass** | clients 1, assets 12, pages 4, metrics 0, audits 0, settings 0 (17, as in `legacy/data/MANIFEST.json`). File checksums are verified before import, and every document is read back and compared field by field after. The only change on import is the documented one: the two keywords left "queued" by the browser became "new". Tests: `server.test.ts` "imports every legacy document ...". |
| A job queued from the UI finishes after the browser is closed and the VPS is rebooted | **Pass (simulated here; real reboot is step 6 of the deploy)** | `apps/web/test/e2e.test.ts`. In real Chromium: queue a keyword in the Keywords screen and press Start on the Run screen. Then close the browser. When the draft is done, simulate a power loss: worker killed with `kill -9`, Postgres stopped without a clean shutdown, Redis killed with all queue data lost. Restart everything, and nobody touches the UI. The job resumes at the step it was on (still exactly one draft, not restarted), finishes, sets the keyword to done, and appears in Library when the browser is opened again. The real-server version is in `RUNBOOK.md`, "Deploying Phase 1a", step 6. |
| Test parity table complete | **Pass** | `docs/PARITY.md`: every legacy check, each marked ported, replaced or retired with a reason; 0 unexplained (counts in section 4). |

## 3. What was built

| Part | What it does |
|---|---|
| `packages/kernel` | The nine v2 core files, copied byte for byte, loaded in Node with small browser shims. Lint, scoring, distinctness, the instant audit, CSV parsing, extraction, results and prompts are all available as pure modules, and so is the pipeline. |
| `apps/server`: database | Postgres 16 via Drizzle (D-012). One table per v2 collection plus jobs, queue state, model-call log (tokens, cost, latency for every call), prompt/output store (90-day retention, purge added in 1b) and deletions. Every client-owned row has `client_id` with a foreign key (D-014). |
| `apps/server`: OpenRouter client | Implements the v2 "sample" contract, so the v2 pipeline uses it unchanged. Streams replies. Detects truncation and runs v2's continuation. Retries only on 429/5xx, at most 3 times, honouring Retry-After. Never retries a bad key or empty credits. Caches identical calls for 5 minutes. Records cost per call and per job. At startup it checks the model IDs against OpenRouter and logs their prices. Every API behaviour relied on is cited to OpenRouter's docs in the code. |
| `apps/server`: worker | BullMQ worker with Postgres as the source of truth (D-015). At most one job per client, two clients in parallel. Progress is saved about every 300 ms. Interrupted jobs resume on start. Start, Stop, Resume and the "error pauses the queue" behaviour match v2. |
| `apps/server`: API | Fastify on 127.0.0.1:3411. Serves documents, changes since a given time (so open browsers see each other's edits), jobs, queue controls and keyword status. Two AI calls run from the browser: profile fill and keyword suggestions, and only those two prompts are accepted. It also serves the web screens. |
| `apps/web` | Builds the UI from the v2 source exactly as v2's `build.py` did. Unpatched, the output is byte-identical to the live artifact (checked). The server changes are listed and asserted in `build.mjs`: a connector file, the remote queue, and two small patches (D-011). |
| Importer | `node apps/server/dist/import-legacy.js`. Runs in one transaction, refuses to import twice unless `--replace` is given, and checks counts and content after. |
| Deployment | `Dockerfile` (one image, non-root), `docker-compose.yml` (postgres, redis, api, worker; only the API publishes a port, on 127.0.0.1; memory limits; log rotation), the Caddy site file with an interim password, and step-by-step deploy, reboot test and rollback in `RUNBOOK.md`. |

## 4. Tests

| Suite | Result |
|---|---|
| Kernel golden master (`packages/kernel`) | 23/23. Checksums of the 9 core files. The knowledge base matches the live artifact. More than 150 cases give identical output in Node and in the original page in Chromium. Scoring reproduces the stored score and status of all 12 production assets. The full pipeline gives identical results in 7 job modes. |
| Server (`apps/server`) | 32/32. Config never logs secrets. 14 OpenRouter client tests against a local fake that speaks the documented wire format. 16 database and job tests on real Postgres 16 and Redis: import, document rules, server-owned keyword fields, isolation checks, one job per client, Stop/Resume, error pause, resume after `kill -9`, v1-shaped documents, rejected API key. |
| Browser end to end (`apps/web`) | 6/6, including the acceptance test above. |
| Legacy v2 suites run **unchanged** against the server | 897 checks: see `docs/PARITY.md`. 867 pass unchanged. 24 are replaced: 15 are the old "page makes no network requests" check, where every recorded request goes to the same server and there are no console errors; 1 is a timing check that reads the Run screen 0.5 s after Start and passed at the other screen sizes; the rest are tested on the server instead. 6 are retired: the fallback to saving in one browser is deliberately gone. 0 unexplained. |

**Correction to Phase 0:** the Phase 0 documents said 763 legacy checks. Running every suite at every screen size and colour scheme it supports gives 897; `docs/PARITY.md` is the authoritative count.

**Found and fixed while testing:** the startup log printed the Redis password for URLs of the form `redis://:password@host` (the form compose uses). The redaction now covers it, with a test. A secret scan of the repo finds nothing (438 files).

## 5. Decisions logged

D-002 resolved (Caddy: one site file, one import line), D-003 amended (one port, 3411), D-004 superseded, D-009 resolved (Hermes kept; risk medium; hardening note), D-011 (core verbatim, screens reassembled), D-012 (Drizzle), D-013 (reasoning effort and output limits are calibration variables), D-014 (JSONB documents with indexed columns), D-015 (queue design), D-016 (mock mode on the server). Details in `DECISIONS.md`.

## 6. Not verified here, and why

1. **The Docker image wasn't built in this workspace.** Docker Hub is blocked from the build environment, so the base images can't be pulled. Instead:
   - The compose file is validated (`docker compose config`).
   - The image's exact build steps (`npm ci`, build, prune to production dependencies) were rehearsed from a clean copy.
   - The pruned build ran as the containers would: import, health check, web page served, a mock job completed.

   The first real image build happens on the VPS in deploy step 3.
2. **No live OpenRouter call has been made.** There's no key in this environment, and keys never go in the chat. The client is tested against the documented wire format, and the first live job is the reboot test in deploy step 6 (about $0.40).
3. **Reboot on the real VPS:** simulated here (section 2); you run the real one in deploy step 6.

## 7. What you need to do

1. **Approve or comment** on Phase 1a.
2. **Deploy with one command** (`RUNBOOK.md`, "Deploying Phase 1a: the quick way"): one paste in your Mac's Terminal, about 5 minutes. You type only the server password, your OpenRouter key and a new site password, all into Terminal, never into a chat. Put a monthly limit on the OpenRouter key on openrouter.ai.
3. **Reboot test** on the real server (`RUNBOOK.md` step 6).

Settled on 16 Dec 2026:
- GitHub access is granted and the code is pushed to `elevationagcy/seo-machine`.
- Alerts go to stepan@monetizebrands.com (D-010).
- monetizebrands.com runs on Netlify (D-017).
- Porssa and Consult Pros are dormant until their vendors are offboarded (D-018).

## 8. Risks and limits in this phase

- **Interim login:** Caddy's single password protects the whole site until Phase 1b adds real accounts with 2FA, per-user client access and the audit log. Use a strong, unique password.
- **Scores aren't calibrated on the new models yet** (D-008, D-013). Phase 1b's first task is a calibration run against the 12 legacy assets before any client work.
- **Two jobs at once is new.** v2 ran one at a time. A job for each of two clients can now overlap, and the Run screen shows the most recently started one. Set `worker.concurrency: 1` in `owner.yaml` for v2's exact behaviour.
- **Profile fill and keyword suggestions** from the browser show their result when it's complete rather than streaming. Pipeline jobs reach the Run screen by polling, about a second behind; right after pressing Start the step list can take up to a second to appear.
- **No backups yet** (Phase 1b). Until then the database lives only in the `pgdata` Docker volume on the VPS.

## 9. Phase 1b preview (starts only after "approved")

Accounts with 2FA, per-user client access enforced in the database, the append-only audit log, budgets enforced in code, nightly encrypted backups with a tested restore, health checks and alerts, the 90-day prompt purge, and the calibration run.
