# Phase 2 report: measurement

**Date:** 17 December 2026. **Status:** built and tested; waiting for the owner's setup (Google service account, DataForSEO) and approval. Two helper agents worked alongside the main build: one wrote the connector unit tests (and fixed the bugs they found), the other did the installer and runbook steps.

## 1. In one paragraph

The machine now measures. Each day it reads monetizebrands.com's sitemap, its Search Console performance (all 16 months on the first run, then kept forever), Google's index status for each page (within Google's 2,000-a-day limit, new pages first), and GA4 key events (form submissions, click-to-call) per landing page. It checks Google ranks for a starting keyword list through DataForSEO's cheaper queue, including whether a local pack or AI Overview appears. Weekly it records Core Web Vitals. A new **Data** page shows each source's status with a **Test connection** button, plus index, rank, key-event and speed views, and takes the **baseline**: the starting picture that later work is measured against. Everything here only reads. Nothing can change a live site, a Search Console property or Google's index.

## 2. Acceptance tests (from the build prompt)

| Test | Result | Evidence |
|---|---|---|
| A baseline exists for each domain; it fails and lists what's missing if GSC or GA4 isn't set up | **Pass (stand-ins here; real once you've done the setup in section 6)** | `data.test.ts`: with nothing set up, the baseline is recorded as failed, listing the Search Console property, GA4 property, rank location (and the Google key or DataForSEO when absent), with an audit entry. With everything set up, it completes with 90-day Search Console totals, top pages and queries, index status of every sitemap URL, ranks, Core Web Vitals and GA4 key events. Only monetizebrands.com is active (D-041). |
| The URL Inspection quota budgeter keeps under the cap (simulated 2,000) | **Pass** | `data.test.ts`: 2,412 URLs, 12 of them just published. Exactly 2,000 are inspected and the 12 new pages go first. A second run that day inspects nothing. Another client on the same property gets nothing more. 412 wait for tomorrow. Two runs at the same moment can't overspend (the count is reserved under a database lock). |
| Index state and ranks are visible daily | **Pass** | The scheduler test runs the daily data task: sitemap, Search Console, GA4, inspection and rank posting all record "OK"; a dormant client is skipped; the same day never runs twice. Rank results are collected every 15 minutes. The Data page shows them (tested through the real routes). |
| Each connector: setup screen, Test connection, schedule, last-sync status, alert on failure | **Pass** | Data page (owner sets up; editor can test only their own clients; viewer can't test; another client's page is "not found"). A Google 403 is shown on the connector with the fix ("add seo-machine@… as a user") and sends a connector alert, once a day at most. Missing setup shows "Not set up", with no alert. |

## 3. What was built

| Part | What it does |
|---|---|
| Google sign-in | One agency service account, read-only scopes (`webmasters.readonly`, `analytics.readonly`), JWT signed with Node's own crypto (D-032). The key file is installed by `install.sh --google`. |
| Search Console | Page × query × device per day, plus accurate site totals kept separately (Google drops some rows when grouping by query). 16-month backfill once; then the last 5 days again daily (D-033). |
| URL Inspection | Daily, within 2,000 per property per Pacific day, new pages first, indexed older pages at most weekly. Every result is kept (D-034). |
| Sitemap | Found from robots.txt or the usual paths; follows a sitemap index; notes URLs without `lastmod`. |
| GA4 | Sessions and key events per landing page and channel, with the key-event names (D-035). |
| PageSpeed | Mondays: the home page and top 9 pages; field Core Web Vitals when Google has them, the lab score always (D-036). |
| Rank tracking | DataForSEO Standard queue, depth 100, daily; local pack and AI Overview (content loaded Mondays). The starting list is the top 50 Search Console queries plus your keywords. Costs about $10–12 a month for one domain (D-037). |
| Data budget | $150/month total and $50/domain, on the Account page. Reaching a limit pauses rank checks ("Paused (budget)"); nothing fails (D-038). |
| Baseline | A provisional baseline now, and the final one right before the first publish (Phase 4) (D-039). |
| Safe fetcher | The one way the server fetches web pages: public addresses only, checked at connection time and on every redirect, robots.txt respected, 1 request a second per site (D-040). |
| Data page | `/data` (and a **Data** link at the top of every page): setup, connections, baseline, index, ranks, key events, Core Web Vitals, data spend. |
| Scheduler | Daily data pull 05:00, rank collection every 15 minutes, PageSpeed Mondays 06:00 (LA time). Runs in the background, so the heartbeat is never delayed. Plus "Sync now". |
| Isolation | Every new table with client data has database-enforced client isolation, like Phase 1b. Tested. |
| Installer | `install.sh --google <key.json>` (checks it, installs it readable only by the app, prints the email to add in Search Console and GA4, offers to delete the upload, asks for an optional PageSpeed key) and `install.sh --dataforseo` (login and hidden API password). Secrets with `$`, `#` or quotes are now stored safely, which also fixes a hidden risk for earlier secrets. |

## 4. Tests

| Suite | Result |
|---|---|
| Kernel | 23/23 |
| Server (11 files) | 308/308, including `data.test.ts` (17, real Postgres and Redis, stand-ins for Google, DataForSEO and a website) and `data-unit.test.ts` (192, no database) |
| Browser end-to-end | 7/7 |
| Legacy parity on the signed-in server | 897 checks, 0 unexplained (section 5) |
| Type check, build | OK |
| `shellcheck`, `bash -n` on install.sh; `docker compose config` | OK |

All API details were checked against the official documentation before coding. The URLs are in code comments and DECISIONS.md D-032 to D-037.

Bugs the tests found and fixed before you saw them:
- **Address checks.** IPv6 addresses written in long form slipped past the private-address check. A trailing dot (`localhost.`) slipped past the host check.
- **robots.txt.** A crafted robots.txt pattern could freeze the server. Large robots.txt files and redirect loops were wrongly treated as errors.
- **Sitemaps.** Only the first of several sitemaps listed in robots.txt was read.
- **URL selection.** A database NULL meant URLs never inspected before were skipped.
- **Old test.** The Stop/Resume browser test now slows its mock job, because with the 8.0 target a job can finish in one round.

## 5. Legacy parity

All of v2's own test suites were run again against the signed-in server, in four screen and theme combinations: **897 checks, 867 ported, 24 replaced, 6 retired, 0 unexplained** (`docs/PARITY.md`). The one change from Phase 1b is a check that reads the screen half a second after Start. Its steps reach the page by polling, and this time they didn't arrive in that half second in one combination. It passed in the other three, and the existing timing rule explains it.

The run found two things, both fixed:
- **Target setting.** v2's scripted test jobs assume the old 9.0 target. With your 8.0 they finish a round earlier, so the parity harness now runs at v2's 9.0. The target is a setting, not a code change.
- **Lost edits.** A real but rare bug from Phase 1b: if the page checked the server at the same moment you saved an edit (for example the assignee on an asset), the older copy could briefly replace your edit on screen. The page now keeps your newer copy (D-042).

## 6. What you need to do (click-by-click in RUNBOOK, "Phase 2: measurement setup")

1. **Google Cloud (about 15 minutes).** Create a project, enable three APIs, create a service account and a JSON key. Upload the key and run `install.sh --google /root/<file>.json`. Optionally create a PageSpeed API key.
2. **Search Console.** Add the service-account email as a **Full** user. **GA4:** add it as a **Viewer**, and mark form submissions and click-to-call as key events.
3. **DataForSEO.** Sign up and add prepaid credit (this spends money: ranks for monetizebrands.com cost roughly $10–12 a month; $50 of credit lasts months). Then run `install.sh --dataforseo`.
4. **Data page.** Enter the Search Console property and GA4 ID, pick Los Angeles, press **Test connection** on each row, then **Take baseline**.

Questions:
- Does monetizebrands.com use Google Tag Manager? That decides how click-to-call is tracked (RUNBOOK step 4).
- Is the Search Console property a Domain property (`sc-domain:monetizebrands.com`) or a URL-prefix one?

## 7. Decisions made for you (change any of them)

- **Acceptance on one domain.** Acceptance ran on monetizebrands.com only, because the other two are dormant (D-041).
- **Rank checks.** Daily, top 100, mobile, with AI Overview content on Mondays only, which halves that cost (D-037).
- **Keywords.** Search volume and difficulty lookups are built but not scheduled until Phase 3 keyword research.
- **Still open.** Should the Netlify publisher move ahead of WordPress? It matters for Phase 4, since only monetizebrands.com (Netlify) is active.

## 8. Not done in Phase 2 / known limits

- Ranks and Search Console figures aren't yet written into the v2 Keywords screen's volume/clicks columns. That comes with the Phase 3 keyword work.
- If Google removes field data from PageSpeed (they've said they plan to), the weekly run keeps the lab score. The CrUX API would replace field data and isn't built.
- After a redirect to another site, the fetcher doesn't re-read that site's robots.txt. It only matters for competitor pages later, and will be done then.
