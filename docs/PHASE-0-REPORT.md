# Phase 0 report: inputs and VPS audit

**Date:** 15 Dec 2026
**Status: 4 of 5 acceptance items pass; the VPS item is partial, waiting for one short follow-up check from the owner (about 10 seconds to run).**
**Nothing on the server or any client site was changed. No money was spent.**

---

## 1. What was built

| File | Purpose |
|---|---|
| `legacy/data/{clients,assets,pages,metrics,audits,settings}.json` | Full export of the v2 database, all six collections |
| `legacy/data/MANIFEST.json` | Counts, SHA-256 checksums and validation results; Phase 1a's importer must match these |
| `legacy/artifact/` | v2 source (18 files), the built `index.html` (identical to the live version), 7 test suites, the 8 dumped prompts, the knowledge files and both v2 specs |
| `scripts/import_artifact_dump.py` | Converts database exports into collection files |
| `scripts/validate_legacy.py` | Validates the export: envelope, counts, required fields, size near the trim threshold, cross-references |
| `scripts/vps-audit.sh` | Read-only server audit, run from the owner's Mac with one command; passes `shellcheck` |
| `docs/VPS-AUDIT.md` | Server findings, coexistence plan with a rollback per change, and the follow-up check |
| `docs/PORSSA-VENDOR-OFFBOARDING.md` | Owner checklist (9 sections), ordered so you never lock yourself out |
| `docs/PORT-PLAN.md` | Module-by-module port plan, golden-master test approach, 12 gaps |
| `docs/LEGACY-CALIBRATION.md` | What the 12 live v2 assets show about the scoring |
| `config/owner.yaml` | Every verifiable value filled in; 24 gaps marked |
| `DECISIONS.md` | D-001 to D-010 |
| `RUNBOOK.md` | Phase 0 sections: SSH, audit, portal check, KVM 2 upgrade |
| `.gitignore`, `.env.example`, `.pre-commit-config.yaml` | Secrets stay out of the repo; a gitleaks secret scan runs on every commit |

## 2. How to run, test and roll back

- **Validate the legacy export:** `python3 -I scripts/validate_legacy.py legacy/data` (exit code 0 means valid).
- **Audit the server:** see `RUNBOOK.md`, "Running the read-only audit".
- **Rollback:** nothing in Phase 0 changes the server or any site, so there is nothing to roll back. The rollback for every Phase 1 change is in `docs/VPS-AUDIT.md` section 3.6.

## 3. Acceptance tests

### 3.1 Six collections validated, with counts: **PASS**

```
collection count  largest doc  sha256
clients        1      31,504B  f191b6849c850765...
assets        12      78,358B  119dcdac7f5ed594...
pages          4       4,612B  03f1cb650ed04445...
metrics        0           0B  d86c706cbe50f89c...
audits         0           0B  ffb7666d9a4c4026...
settings       0           0B  786dd6a266c79d96...
total documents: 17
errors: 0
warnings: 2   (two keywords marked "queued" from a browser session; imported as "new")
```

- The database's own counter reports **17 documents**, which matches.
- The largest asset is 78 KB, well under the ~190 KB point where v2 trims assets, so **nothing was silently cut off**.
- Exported directly from the artifact database (D-001), so no export button or per-collection chat export was needed.
- **What's in it:** 1 client (Monetize Brands, 35 keywords), 12 assets from one live run on 3 Dec, and 4 page snapshots. `settings` is empty, meaning v2 ran on its defaults.

### 3.2 VPS audit and coexistence plan; portal confirmed working: **PARTIAL**

- **Done:** first audit read and analysed (`docs/VPS-AUDIT.md`), coexistence plan written with a rollback per change, ports chosen and confirmed free. The portal loaded its "Client sign-in" page on 15 Dec. No change was made, so its "after" state is unchanged.
- **Waiting on the follow-up check** (`docs/VPS-AUDIT.md` section 4) for three things the first audit didn't show:
  - how Caddy is configured (Caddyfile or admin API), which decides how the new site is added safely;
  - which Linux user runs Hermes, which decides the security risk (D-009);
  - how much memory Hermes and the portal use, which decides KVM 2 vs KVM 4.
- **Main findings:**
  - The proxy is **Caddy, not nginx**.
  - Project 1 is a **Python/gunicorn systemd service, not PM2**.
  - **Hermes is already running on the host.**
  - Swap already exists.
  - Docker is installed with no containers.
  - The server has 1 vCPU and 2.2 GB of memory available.

### 3.3 Porssa vendor-offboarding checklist delivered: **PASS**
`docs/PORSSA-VENDOR-OFFBOARDING.md`. It covers:
- the WordPress users, application passwords, plugins (including remote-management connectors) and scheduled tasks;
- GA4, Google Tag Manager (the site uses it) and Search Console, verifying your own ownership before removing theirs;
- the `seo@` Google account, hosting, DNS and Bing;
- recording the vendor's two quartzite pages and metadata change for the baseline.

### 3.4 `owner.yaml` complete or gaps listed: **PASS (gaps listed)**
24 gaps: 21 for the owner and 3 the build looks up itself in Phase 2 (DataForSEO location codes). Each gap is grouped in section 6 by the phase that needs it.
- **Verified against vendor docs:** both OpenRouter model IDs and their prices.
- **Verified from the sites' public pages:** both client sites run WordPress with Elementor.

### 3.5 Port plan with gaps noted: **PASS**
`docs/PORT-PLAN.md`. Phase 1a proves "unchanged" with golden-master tests: the legacy functions and the ported ones run over the same fixtures, including the 12 real assets, and must produce byte-identical output and prompts.

## 4. Costs

- **Observed:** $0. No model or DataForSEO calls were made.
- **Projected LLM cost** on `anthropic/claude-sonnet-5.5` ($2 per million input tokens, $10 per million output, cache reads $0.10 per million; verified on OpenRouter 15 Dec), from v2's real prompt sizes, with 3 revision rounds and an allowance for reasoning tokens:

| | Per job | $150/month buys | Fleet cap 8/day costs |
|---|---|---|---|
| As v2 is written | about $0.43 | about 345 jobs (11/day) | about $104/month |
| With static prompt parts cached (after D-005) | about $0.34 | about 440 jobs (15/day) | about $81/month |

Estimates only. Phase 1a replaces them with measured cost per job. Because v2 never reaches its 9.0 target, every job currently runs all its rounds, so these figures are already the maximum per job. DataForSEO cost is measured in Phase 2.

## 5. Changes to `DECISIONS.md`

| ID | Decision | Type |
|---|---|---|
| D-001 | Legacy data exported directly from the artifact database | build |
| D-002 | Reuse the host's Caddy; no certbot | build |
| D-003 | Ports 127.0.0.1:3410 to 3412 | build |
| D-004 | Port the vanilla front end with Vite, not a React rewrite | build, proposed |
| D-005 | Prompt caching reorder only after a byte-identical port and a measured comparison | build |
| D-006 | **DataForSEO Backlinks has no $100 minimum since 1 Jul 2026** | flag, owner |
| D-007 | **Both pilot sites use Elementor**: how to handle live edits | flag, owner (before Phase 4) |
| D-008 | **Rubric not calibrated on Sonnet 5.5**; measure in Phase 1a | flag |
| D-009 | **Hermes already running on the host** | flag, owner |
| D-010 | Alert email: stepan@ or sstepan@ | flag, owner |

## 6. What the owner must do next

**Before Phase 1 can start**
- [ ] Run the follow-up check (`docs/VPS-AUDIT.md` section 4) on the server and attach `server-check-2.txt`.
- [ ] Decide on Hermes (D-009) once I've read that output.
- [ ] Upgrade the VPS to KVM 2: snapshot first, then follow `RUNBOOK.md`. KVM 4 only if the follow-up shows Hermes is memory-heavy.
- [ ] Create an **empty private GitHub repo** and reply with its name (for example `monetizebrands/seo-machine`). I connect it to this session and push the Phase 0 work there; no token needs to pass through the chat.
- [ ] Confirm the alert email (D-010).
- [ ] Tell me what monetizebrands.com is built on and where it's hosted. It shows no WordPress signals, and that decides where the Phase 4 canary goes.

**Start now, in parallel (no dependency on the build)**
- [ ] Porssa vendor offboarding (`docs/PORSSA-VENDOR-OFFBOARDING.md`).
- [ ] The same checklist for Consult Pros: the same vendor works there, and Consult Pros runs in parallel.
- [ ] Add the facts the 12 v2 assets kept asking for to the Monetize Brands profile. That removes most of the 135 placeholders from future pages:
  - your surname
  - a business phone number
  - the period behind the 7.4x return on ad spend
  - typical time from first call to live campaigns
  - minimum budget and management fee
  - the Athinas and testimonial periods
  - your Google Business Profile URL

**Before Phase 1b**
- [ ] Backup storage: create a Backblaze B2 bucket (recommended) or S3 bucket, and send the bucket name.
- [ ] A Telegram chat for alerts (we set up the bot together in Phase 1b).
- [ ] A free Healthchecks.io account.

**Before Phase 2**
- [ ] A Google Cloud project and service account (I give step-by-step instructions in Phase 2).
- [ ] A Search Console property for each domain. **Consult Pros has none: create and verify it.**
- [ ] GA4 property IDs and key events (form submit, click-to-call) for each domain.
- [ ] A DataForSEO account; send the login email.
- [ ] A device choice per domain (mobile recommended for local service searches).

**Decisions that can wait**
- [ ] D-006: turn on Backlinks for the Consult Pros link review (Phase 5).
- [ ] D-007: how to handle Elementor live edits (before Phase 4).

## 7. Risks and open questions

1. **The scoring doesn't converge** (`docs/LEGACY-CALIBRATION.md`).
   - In 48 live reviews, 9.0 was never reached (highest 7.6).
   - 38% of reviews landed exactly on the 6.0 anchor.
   - Revisions raised and lowered scores equally (average change -0.01).
   - The build prompt keeps this pipeline exactly, so Phase 1a ports it unchanged and runs about $9 of measurements. Then you choose whether to adjust. **This is the biggest quality and cost risk in the plan.**
2. **Hermes on the host** may be able to read secrets and control Docker, depending on its user (D-009). No client credential should be stored on the server until that's settled.
3. **Elementor on both pilot sites** means most live-page edits (improve jobs, internal-link insertions) become manual instructions under the current design (D-007). That moves work onto your review time.
4. **Your review time is the real throughput limit.** Each new page needs a human fact-check and placeholder fill. The 12 v2 pages averaged 11 placeholders each. The 8 pages a day the fleet cap allows could take more of your time than you have, so the inbox's "estimated review time" counter will matter.
5. **The vendor is still active on Consult Pros.** It must be offboarded there too before the machine touches that site.
6. **No WordPress site of ours is confirmed for the canary** (monetizebrands.com shows no WordPress signals).
7. **Ubuntu version not yet confirmed** (the follow-up check prints it).
8. **Capacity:** on the current 1 vCPU, project 2 would compete with the portal and Hermes. Phase 1 waits for the KVM 2 upgrade.

**Phase 1a starts only after you reply "approved".** It doesn't need every item above. It needs the follow-up check, the Hermes decision, the KVM 2 upgrade and the GitHub repo.
