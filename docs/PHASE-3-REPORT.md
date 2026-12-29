# Phase 3 report: strategy and intelligence

**Date:** 29 December 2026. **Status:** built and tested here; waiting for the owner to install it, build the first target list on the real server, and approve. Four helper agents built the parts in parallel (kernel job context, keyword strategy, live-SERP briefs and gate, Approval Inbox); the main build wrote the spec and shared tables first, then joined the parts, fixed what the agents flagged outside their files, and ran every suite.

## 1. In one paragraph

The machine now decides what to write before it writes. The Strategy page builds a target keyword list for a client from its own data (its keywords, the last 90 days of Search Console, search volume, difficulty, current positions), proposes an action per keyword, and the owner edits and approves it with 6 to 12 "money" keywords. Every live writing job first reads the live top 10 for its keyword and gives the writer a brief of what is ranking; a job is refused when the site already has a page showing for that search, unless the person gives a reason. Regulated ("YMYL") domains run in a stricter mode. Finished pages land in an Approval Inbox where the owner fact-checks, edits, approves or rejects them one at a time; an approval is signed, tied to the exact text, and expires after 72 hours. Nothing publishes yet: that is Phase 4, and it will only accept what this inbox signed.

## 2. Acceptance tests

| Test (docs/PHASE-3-SPEC.md) | Result | Evidence |
|---|---|---|
| monetizebrands.com has a draft target list built from its own data; the owner can approve it with 6 to 12 money keywords | **Built and tested with stand-ins; the real list is built by the owner (section 6, about $0.31)** | `strategy.test.ts` (17): candidates, brand and stopped-keyword exclusion, enrichment with and without DataForSEO and at the budget limit, scripted AI including invalid output and invented keywords, approval rules, versions, rank tracking after approval, runway, isolation |
| A YMYL test asset with an uncited compliance claim is flagged "high" and blocked | **Pass** | `packages/kernel/test/job-context.test.ts`: the issue is high severity, the status is "needs facts", and it passes once cited. `inbox.test.ts`: the inbox refuses to approve it |
| A job for a keyword the site already ranks a page for is refused with the evidence | **Pass** | `serp.test.ts` (41) gate table; `phase3-wiring.test.ts`; browser test of the reason prompt |
| An approval is bound to the content hash, needs the owner and 2FA within 12 hours, expires at 72 hours, and any edit withdraws it | **Pass** | `inbox.test.ts` (29): tampering with any signed field, a one-microsecond expiry change, revocation, a changed master key |
| Batch approval is impossible | **Pass** | `POST /inbox/batch` always answers 409 and is audited |
| Client isolation on all new tables | **Pass** | Row-level security on the six new tables (migration 0008); another client's editor gets 404 on Strategy and Inbox |

Suites at this commit: kernel 220, server 506 (18 files), browser 8, legacy parity 897 checks with 0 unexplained.

## 3. What was built

| Part | What it does |
|---|---|
| Strategy page (`/strategy`) | Shows the cost before spending, builds a draft in the background, sortable table, owner edits (keep, money, action, asset type, add, delete), approve with 2FA. Shows the keyword runway (approved keywords with no page yet) and the monthly tracking cost of the kept set. |
| After approval | Rank tracking follows the approved list: kept keywords are tracked, everything else stops (except keywords you added by hand on the Data page). The daily refresh no longer adds Search Console queries by itself, which is what filled the list with unrelated "aeo services <city>" searches. |
| Live-SERP brief | One DataForSEO Live call per job at most ($0.006 worst case), reused for 7 days, or free when a rank check from the last 7 days exists. The writer sees ranks, domains, page types, word counts and heading outlines, never competitor body text or URLs. Competitor text is used only to check our page is not a near copy (similarity 0.35 or more is a high finding and caps the SEO score at 8). |
| Intent and overlap gate | Runs when a live job is queued. On the approved list the list's action decides. Off the list, a page with impressions in the last 90 days refuses the job with up to 5 pages as evidence; "Write a new page" needs a typed reason, which is audited with the person's name. Jobs for keywords not on the approved list are marked. |
| YMYL mode | Stricter writer and reviewer rules, a named expert author from the profile only, citations limited to the owner's approved sources (`config/owner.yaml`, `approved_source_list`), accuracy capped, and "needs facts" while an uncited claim is open. Always scoring v2. No active client is YMYL today; Consult Pros is, and is dormant. |
| Approval Inbox (`/inbox`) | One item per finished page or target list. Shows the text with facts and claims highlighted, placeholders, automatic-check failures and YMYL findings first, the score as a rough guide (D-051). Fact-check tick (owner or editor), then approve (owner, 2FA), approve with edits, reject with a reason, snooze 1, 3 or 7 days. |
| Signed approvals | HMAC-SHA256 with a key derived from the master key, over client, item, content hash, approver, times and "with edits". Withdrawn approvals have their signature erased. |

## 4. Fixed while joining the parts

- After the 2FA step you now return to the page that asked (Strategy, Inbox, Data), not always Account.
- An editor can no longer change an asset's review record (history, kept round, score, YMYL flag) through the save route; only the text. This closes a way to hide findings before approval.
- DataForSEO task-level errors on volume and difficulty are now reported with their reason instead of looking like "no rows".
- The rank-check price estimate was out of date: depth 100 on the Standard queue is $0.0066, not $0.006 (pricing page re-read 29 December 2026). Recorded costs always came from the API; only the estimate was low.
- The Run screen now asks for the reason when a job is refused for overlap; before this there was no way to send one.
- The stale "Index status: Not set up" label on the Data page.

## 5. Known limits (honest list)

- **Not run against the real services here.** This workspace cannot reach DataForSEO or outside sites, so SERP calls, competitor pages and the AI passes were scripted. The first real build and the first real brief happen on your server.
- **Highlighting in the inbox is approximate.** It matches the reviewer's short descriptions to sentences by shared words and figures (it found 17 of 21 facts and 5 of 6 claims on the page checked in full). A green sentence can still be wrong; the page says so. It is an aid to your fact check, not a replacement.
- **YMYL blocking depends on the reviewer noticing** an uncited claim; cited sources are not opened and read. The loop can also stop at the target with a YMYL issue open; the inbox then refuses approval until a new review round clears it.
- **Page types of competitors are guesses** from the URL and headings.
- **Competitor similarity is not recalculated after you edit** in the inbox, because competitor text is not stored.
- **Old Library screen** labels an owner edit as "Revision N" with "-" for scores.
- **Changing the master key invalidates open approvals** (they must be approved again).
- **Difficulty is national (US)**; DataForSEO Labs has no city level. Volume uses your tracked city.

## 6. What the owner does now

See RUNBOOK.md, "Phase 3: strategy and inbox". In short: install the new zip, open Strategy, build the list (about $0.31), tidy it, tick 6 to 12 money keywords, approve. Then queue one keyword from the list and look at the result in the Inbox.

## 7. Next: Phase 4 (publishing)

Netlify first, then WordPress, as agreed (D-053). For monetizebrands.com: the machine commits a new page to a branch of `elevationagcy/monetizebrands-site`, the Inbox shows Netlify's preview link, and only your approval with 2FA merges it to `main`. Nothing is ever pushed to `main` directly. The publish gate will check, in one transaction: the signed approval for the exact text, a fact-check record, zero placeholders, no open YMYL finding, the keyword on the approved list, and not a test job. Rollback, live verification, a canary page, velocity caps and the final baseline come with it.

## 8. After the first real run (29 December 2026, later the same day)

The owner installed the build, built and approved target list version 1 (61 keywords, 12 money keywords), wrote one page ("dentist marketing agency", AI cost $0.57) and edited it. I read the Inbox and Strategy pages on the server. Four things were wrong or unclear, and are fixed in this build:

| Found on the server | Cause | Fix |
|---|---|---|
| The brief listed all ten competitors as "google.com, not fetched" | Since late August 2026 Google's result links are `google.com/goto` redirects. DataForSEO's Live mode leaves them unresolved unless asked. The stand-in used in tests returned plain addresses, so the tests could not catch it. | The Live call now sends `resolve_goto_urls: true` (free). A link that is still a redirect is shown as "site not known" with its title, is never fetched, and never counts as google.com. Saved results with no real address are not reused. The wait for results rises from 22 seconds to up to 3 minutes, only for keywords with no rank check in the last 7 days (D-060). |
| The page was not approved, though the owner believed it was | The old Library screen still has "fact-checked" and "Approved" ticks, which are notes only. The signed approval is given in the Inbox, and there it was blocked by one `[ADD: ...]` placeholder and a missing fact check. | The Library now says the ticks are notes and links to the Inbox (D-061). |
| The Inbox showed 24 findings quoting text the owner had already rewritten | Findings come from the last AI review, which read the older text. | After an owner edit, findings whose quoted words are no longer in the page are folded under "No longer in the text", and the panel says the review predates the edit (D-062). |
| "This keyword isn't on the approved list", with no cheap way to add it | Changing an approved list needed a full new build (about $0.31). | Strategy page: "Change the approved list" copies the approved version into a draft for free, optionally with one keyword added (D-063). |

What worked on the real server: the list build, approval with 2FA, rank tracking following the list, the job, the owner's edit, the placeholder and fact-check gates, and the off-list warning.

Suites at this commit: kernel 220, server 510, browser 9, legacy parity 897 checks with 0 unexplained (one browser step timed out on the first parity run and passed on the second).
