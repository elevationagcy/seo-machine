# Port plan: v2 artifact to v3 production system

**Goal:** move the v2 tool off the browser without changing what already works. Phase 1a ports; it does not improve. Every behaviour change has its own phase, test and decision record.

**Source:** `legacy/artifact/src/` (18 files, about 5,500 lines of browser JavaScript, built into one `index.html` by `build.py`) and `legacy/artifact/tests/` (7 Python Playwright suites, 763 checks, all passing on 4 Dec 2026 against simulated AI and a stand-in database).

---

## 1. Target repo layout

```
seo-machine/
  packages/core/        pure TypeScript, no I/O: lint, scoring, distinctness, page audit,
                        CSV, keyword merge and opportunity rules, results joins, diff,
                        link map, checklist, Markdown renderer, HTML extraction, asset
                        types, prompt builders, pipeline step logic
  packages/kb/          the five knowledge files as Markdown, loaded at runtime and
                        hashed into every asset record (which playbook version wrote it)
  apps/api/             REST API and auth; the only service with database credentials
  apps/worker/          BullMQ jobs: pipeline, syncs, rank checks, audits
  apps/scheduler/       cron triggers and heartbeat
  apps/web/             front end (ported screens + Approval Inbox)
  apps/mcp/             agent endpoint (Phase 5)
  db/                   migrations
  legacy/               v2 source, tests and data export (read-only reference)
  config/owner.yaml     non-secret owner values
  scripts/              Phase 0 tools, importer, backup and restore
  docs/                 reports, runbook, decisions
```

## 2. Module map

| Legacy file | Lines | Goes to | What changes in Phase 1a |
|---|---|---|---|
| `00-kb.js` | 58 | `packages/kb` | Knowledge files read from disk instead of embedded strings. Section extraction (`KBX`) kept byte-identical. |
| `10-util.js` | 164 | split: `core` (escaping, slugify, scores, statuses), `web` (DOM helpers, dialogs, toasts) | None in behaviour. |
| `15-types.js` | 220 | `core/types` | Asset types, house settings, client overrides, URL helpers. Defaults identical. |
| `20-store.js` | 226 | replaced by `api` repositories | Three-way db/localStorage/memory store becomes Postgres behind a repository layer that requires `client_id` on every call. The ~190 KB asset trim goes away. |
| `30-md.js` | 150 | `core/md` | Same renderer. A server-side allowlist sanitizer is added at publish time (Phase 4), on top of it. |
| `40-lint.js` | 340 | `core/lint` | None. Pure functions, ported line for line. |
| `45-data.js` | 670 | `core/extract`, `core/audit`, `core/csv`, `core/kwdata`, `core/results`, `core/diff`, `core/linkmap`, `core/checklist` | `Extract` uses the browser's `DOMParser`; on the server it uses `linkedom` with the same traversal. Everything else is pure. |
| `50-prompts.js` | 362 | `core/prompts` | None in Phase 1a: prompt text byte-identical (see D-005 for the caching reorder, which is a separate, tested change). |
| `60-sampler.js` | 319 | `worker/llm` | The `sample()` capability is replaced by an OpenRouter client with the same contract: text in, text out, streaming, cancel, truncation flag. The tolerant JSON parse for reviewer output is kept. `MockLLM` ports the existing canned responses exactly. |
| `70-pipeline.js` | 465 | `core/pipeline` (pure step logic) + `worker/jobs` (BullMQ) | The loop, caps, best-version rule and statuses are kept. The runner is split from UI state, and **job state is saved after every Claude call**, so a reboot resumes mid-job instead of restarting it. |
| `80-app.js` to `88-export.js`, `head.html` | 2,448 | `apps/web` | Screens ported against the API instead of the in-page store. See D-004 for the front-end approach. |
| `build.py` | 54 | retired | Replaced by the normal TypeScript build. |

## 3. How "unchanged" is proven: golden-master tests

The legacy core functions are plain JavaScript. In Phase 1a the build:
1. Loads the **legacy** functions in Node and runs them over a fixture corpus: every lint, audit, CSV, diff, results, link-map and scoring fixture from the 7 Python suites, plus the **12 real assets and 4 real snapshots** from `legacy/data/`.
2. Saves their outputs as golden files.
3. Runs the **ported TypeScript** functions over the same corpus and requires byte-identical output.
4. Builds every prompt (writer, reviewer, reviser, improver, keyword, extract) for the real Monetize Brands profile with both versions and requires identical text.

This is stronger than re-implementing the tests by hand, and it gives the parity table its evidence: each legacy check is marked ported (golden match), replaced (with the new test that covers it) or retired (with a reason, for example "browser localStorage fallback no longer exists").

## 4. Data import

- Source: `legacy/data/*.json` (17 documents; checksums in `legacy/data/MANIFEST.json`).
- Legacy ids are kept (`monetize-brands`, asset ids, keyword ids, page ids), so every record traces back to v2.
- The 2 keywords marked "queued" are imported as "new": the v2 queue lived only in the browser and those jobs never ran.
- The v2 tick boxes `factChecked`, `approved` and `published` are all false on the 12 assets, so nothing has to be mapped into the new signed-approval model. Any future import with ticked boxes would bring them in as "needs re-approval", because a v2 tick has no owner identity, 2FA or content hash behind it.
- Settings: the `settings` collection is empty, meaning v2 ran on defaults. Defaults come from code, so nothing is imported.
- **Accept test:** counts match `MANIFEST.json` exactly (1 / 12 / 4 / 0 / 0 / 0), and a re-export of the imported data reproduces the same field values.

## 5. Gaps found between the legacy code and the v3 prompt

| # | Gap | Why it matters | Where it's handled |
|---|---|---|---|
| G1 | **Prompt caching needs the static parts first; the legacy writer puts the dynamic brief before the playbook.** | Caching only reuses a prompt's beginning. As written, nothing static comes first, so caching saves almost nothing. Reordering changes the prompt, which "keep the pipeline exactly" forbids. | D-005: port byte-identical first, then reorder as a separate measured change. |
| G2 | **The rubric was never calibrated on Sonnet 5.5.** The 12 live assets were written by whatever model the artifact's "complex" tier gave the viewer; assets don't record which model. | The prompt assumes the "first draft = 6" anchor was tuned on the production model. It wasn't. | D-008: calibration run before trusting scores. |
| G3 | **Scores don't converge in live use** (`docs/LEGACY-CALIBRATION.md`). | Every job runs all rounds, so cost per job is at its maximum and the target is never reached. | Reported as a risk; measured in Phase 1a; the owner decides any change. |
| G4 | No cost tracking in v2. | Budgets and per-job cost display are required. | OpenRouter returns token usage and cost per call; stored per call, job and asset. |
| G5 | No content hash, approval record or audit trail in v2. | The publish gate is new. | Phase 1b (audit log, roles) and Phase 4 (authorization). |
| G6 | The brief lists every other asset for the client. | Prompt grows without limit as a client accumulates pages. | Capped at the 50 most relevant (keyword-term overlap plus same hub folder). This changes the prompt, so it ships behind the same measurement as D-005. |
| G7 | Distinctness compares only against the client's own assets. | v3 also compares against the top 3 competitor pages. | Phase 3 (live-SERP briefs). |
| G8 | Accuracy cap is fixed. | YMYL tightens it to accuracy + 0.5 below 9. | Phase 3, behind the per-domain `ymyl` flag, with its own test. |
| G9 | `Extract` depends on the browser DOM. | The server has none. | `linkedom`, verified by the golden-master tests on the same HTML fixtures, including the hostile-HTML fixture. |
| G10 | The knowledge files are baked into the build. | You can't tell which playbook version produced an asset. | Each asset stores a hash of the knowledge files used. |
| G11 | Both pilot client sites use Elementor. | Editing `content` on Elementor pages does nothing; improve jobs and link insertions become manual instructions on most of their pages. | D-007: owner decision needed before Phase 4. |
| G12 | monetizebrands.com shows no WordPress signals. | The Phase 4 canary needs a WordPress site. | Owner to confirm the platform (owner.yaml). |

## 6. What Phase 1a will not do
- No new features beyond the move off the browser.
- No prompt, rubric, scoring or lint changes (G1 and G6 are measured changes after parity).
- No connection to any live client site.
