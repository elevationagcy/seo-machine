# Phase 4a report: the publish gate and Netlify publishing

**Date:** 30 December 2026. **Status:** built and tested here against stand-ins. **No real call to GitHub or Netlify has been made, and nothing on monetizebrands.com or its repository was changed.** The first real preview and the first real publish happen on the owner's server, starting with one canary page. WordPress, inbound internal links and the image library are Phase 4b.

Built by four helper agents in parallel (page renderer, GitHub/Netlify connector, publish service and gate, pages), from a spec and shared tables written first (`docs/PHASE-4-SPEC.md`); then joined, fixed and tested end to end by the main build.

## 1. In one paragraph

An approved page can now reach the live website, and only one way. From the Inbox, **Make a preview** builds the page in the site's own design and puts it on GitHub as a proposed change (a pull request); Netlify builds a private-link preview of it. The owner opens the preview and presses **Publish** (owner only, authenticator code within 12 hours). That signs a one-time authorization tied to the exact text, the exact page bytes, the address and the exact proposed change, valid 72 hours. Every 5 minutes the server checks everything again in one database transaction and, only if all of it still holds and the site is inside its publish window and limits, merges the change. Netlify then publishes it. The server reads the live page, compares it with what was approved, keeps the before and after, and starts index tracking. **Roll back** undoes it through the same steps. The machine never writes to the live branch directly.

## 2. Acceptance tests (build prompt, Phase 4 and Phase 6 Netlify)

| Test | Result | Evidence |
|---|---|---|
| A publish without owner approval, with a stale hash, through a non-web or non-owner actor, or after an edit made post-approval is each rejected | **Pass** | `publish-gate.test.ts`, `publish-service.test.ts` (73), `publish-e2e.test.ts` |
| Improve flow on a live page with a live-hash check, including the mismatch path | **Pass** | `publish-service.test.ts` |
| A slug change creates a 301 line; rollback restores the previous revision | **Pass with stand-ins** | `publish-render.test.ts`, `publish-service.test.ts`, `publish-e2e.test.ts` (rollback leaves the site byte-identical). The redirect is not proven on real Netlify. |
| Circuit breaker trips on simulated index statuses, pauses the queue, only the owner resumes | **Pass** | `publish-gate.test.ts` |
| A Netlify change goes pull request, Deploy Preview, merge on a test repository | **Pass on the local GitHub stand-in only** | `publish-github.test.ts` (47), `publish-e2e.test.ts` (3). No test repository on real GitHub was used. |
| Canary: one page goes live on monetizebrands.com, is verified and tracked | **Not done yet: this is the owner's next step** (section 6) | The canary rule itself is tested: until one page is verified, only one may be in flight |
| Client isolation, wrong-domain refusal, token never in pages, logs or errors | **Pass** | all five publishing suites |

Suites at this commit: kernel 220, server 715 (24 files), browser 9, legacy parity 897 checks with 0 unexplained.

## 3. What was built

| Part | What it does |
|---|---|
| Renderer (`src/publish/render.ts`, `markdown.ts`, `compare.ts`) | Turns the approved text into one complete HTML page using an existing page of the site as the template (head, header, footer copied byte for byte; title, description and canonical replaced). Same input, same bytes. Raw HTML in the text is never passed through. Checked by eye against the real site's CSS at phone and desktop width: no sideways scroll, tables scroll in their own box. |
| What stops a preview | A placeholder anywhere; a missing title or description; forbidden schema (FAQPage, HowTo, Review, AggregateRating); more than one business entity; an address already used; unsafe links. |
| What the renderer changes, and tells you | A link to a page of the site that isn't live yet is shown as plain text (no broken links). Suggested images are not placed yet. Each is listed beside the preview. |
| Connector (`src/publish/github.ts`, `netlify-git.ts`) | GitHub REST with a token limited to the one repository. One commit on a new `seo/...` branch, a pull request, the Deploy Preview address confirmed by fetching the page, a squash merge guarded by the exact commit the owner looked at. Refuses in code to touch the live branch directly, any other repository, or files that run code (`netlify.toml`, `package.json`, `scripts/`, `.github/`). |
| Gate and service (`src/publish/gate.ts`, `service.ts`, `authorize.ts`, `limits.ts`, `breaker.ts`) | The checks of guardrail 3 at the moment of publishing; signed single-use authorizations; limits (2 a day and 8 a week at first, 8 a day across all sites), publish window (8 AM to 6 PM Los Angeles), canary rule, circuit breaker with the exact rule of section 7, final baseline before the first publish, crash-safe reconcile that never publishes twice, live check, revisions, rollback. |
| Pages (`/publishing`, the Publish panel in the Inbox) | Plain-word status at each step, the preview link, what changes, the reasons for waiting. Owner-only actions need the authenticator code. |
| `cli.js publish-check <client>` | Tests the stored token and the connection without changing the site's files (it stores one unused data blob in the repository to prove write access). |

## 4. Decisions made (D-064 to D-070 in DECISIONS.md)

Plain-text fallback for links to pages not live yet; `service-seo.html` as the template; the authorization signs more than the build prompt asks; a tripped breaker fails already-authorized pages instead of holding them; rollbacks skip the limits and the breaker; API facts were read by the coordinator and frozen in `docs/PHASE-4-API-FACTS.md`; the owner enters the Netlify project name on the Publishing page.

## 5. Known limits (honest list)

- **Nothing here has run against real GitHub or Netlify.** The stand-in follows the documentation as read on 29 December 2026. Things only a real run can show: whether Netlify reports the preview on the commit for this site, whether `/services` still opens once a `services/` folder exists next to `services.html`, whether an old `.html` address is caught by a redirect line, how long a deploy takes, and whether a repository rule blocks the merge.
- **New pages have no links pointing to them** from the menu or other pages (they are in the sitemap). Inbound links are Phase 4b.
- **No images are placed.** A page with an image placeholder cannot be previewed until the placeholder is edited out.
- **The home page's business schema has no `@id`**, so a new page's business schema can't be tied to it; each such page gets a note. One line on the home page fixes it.
- **The live check compares** title, description, H1, canonical, robots, schema, links and image alt text, plus that the new version is being served. It does not compare every word of the body.
- **An improve replaces the whole main part of an existing page** with the new text in the standard layout; hand-built sections on that page (cards, forms, video) would go. The preview shows this, and the note counts what would be removed. Improving the home page this way is not sensible.
- **Merged `seo/...` branches stay** in the repository; they are harmless and can be deleted by hand.
- **A preview link is not private:** anyone who has the link can open it, unless the Netlify project protects its previews (and then the machine can't confirm the preview).
- **If the process dies between creating a pull request and saving it**, an unused pull request is left on GitHub. The machine never publishes it.
- The layout mapping is specific to this site's CSS class names. Another static site needs its own mapping.

## 6. What the owner does now

RUNBOOK.md, "Phase 4: publishing setup". In short: install; create the GitHub token and store it over SSH; enter the Netlify project name; run the check; then publish one canary page and look at it.

## 7. Next

Phase 4b: the WordPress connector with its companion plugin, inbound internal-link proposals, the image library. Then Phase 5 (audits, reports, refresh loop).
