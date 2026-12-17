# SEO Asset Machine v3

Monetize Brands' SEO production system. It moves the v2 browser tool (Claude artifact, 4 Dec 2026) onto the Hostinger VPS at `seo.monetizebrands.com`, adding live data, a background queue, safe publishing, measurement, reporting and a locked-down agent interface. **Only the owner can publish or change anything on a live site.**

**Current phase: 1b (hardening), awaiting owner approval.** See `docs/PHASE-1B-REPORT.md`. Earlier: `docs/PHASE-1A-REPORT.md`, `docs/PHASE-0-REPORT.md`.

## Where things are

| Path | What |
|---|---|
| `docs/PHASE-1B-REPORT.md` | Phase 1b report: sign-in and 2FA, isolation, audit log, budgets, backups, alerts |
| `docs/PHASE-1A-REPORT.md` | Phase 1a report: what was built, acceptance tests, deploy steps, risks |
| `docs/PARITY.md` | Every legacy v2 check and what happened to it on the server |
| `docs/PHASE-0-REPORT.md` | Phase 0 report: what was done, acceptance tests, owner checklist, risks |
| `docs/SEO-Asset-Machine-Capabilities.md` | What v2 does, written from its source code |
| `docs/VPS-AUDIT.md` | Server findings and the coexistence plan with project 1 |
| `docs/PORT-PLAN.md` | How v2 code moves into this repo, and the gaps found |
| `docs/LEGACY-CALIBRATION.md` | What the 12 live v2 assets show about the scoring |
| `docs/PORSSA-VENDOR-OFFBOARDING.md` | Checklist the owner runs before the machine touches Porssa |
| `DECISIONS.md` | Every decision, with the reason |
| `RUNBOOK.md` | How to operate the system (grows each phase) |
| `config/owner.yaml` | Non-secret owner values; gaps marked `TODO` |
| `.env.example` | Template for `/opt/seo/secrets.env` (secrets never go in the repo) |
| `legacy/artifact/` | v2 source, tests, knowledge files and specs (read-only reference) |
| `legacy/data/` | Full export of the v2 database, with `MANIFEST.json` checksums |
| `packages/kernel/` | The nine v2 core files, verbatim, loaded in Node (lint, scoring, prompts, pipeline) |
| `apps/server/` | API, background worker, database schema and migrations, legacy importer |
| `apps/web/` | Builds the web UI from the v2 screens (`build.mjs`) |
| `deploy/install.sh` | One-command install and update on the VPS (see RUNBOOK, "the quick way") |
| `deploy/restore.sh` | Restore test: newest offsite backup into a scratch database, every table checked |
| `Dockerfile`, `docker-compose.yml`, `deploy/caddy/` | How it runs on the VPS |
| `scripts/` | Legacy export conversion and validation, read-only VPS audit, legacy-suite runner, parity table |

## Developing
`npm ci && npm run build && npm test` (needs Postgres 16 binaries, `redis-server` and Chromium for Playwright; see `apps/server/test/helpers/services.ts`). Parity run: `npm run parity`.

## Rules that never change
The eight guardrails in section 2 of the build prompt: no invented facts, schema from real facts only, a server-side publish gate bound to a content hash and owner 2FA, owner-only publishing, no live actions by agents or jobs, an append-only audit log, scoped per-client credentials, and database-enforced client isolation.
