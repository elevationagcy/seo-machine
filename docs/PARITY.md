# Test parity: legacy v2 checks on the server (Phase 1b: sign-in, row-level security and all checks on)

Every check the v2 test suites make, run **unchanged** (no legacy test file edited) against the server: the server-built page served by the real API over HTTP, with the background worker (v2 MockLLM), Postgres 16 and Redis. Each suite starts from an empty database. Since Phase 1b the suites reach the signed-in API through a test-only proxy that adds an owner's session cookie (D-029). Baseline: the same suites against the original artifact page, all passing.

How to reproduce: `node --import tsx apps/server/test/legacy-on-server.ts` then `python3 scripts/parity_table.py`. Raw logs: `docs/parity/`.

**897 checks: 867 ported (pass unchanged), 24 replaced (tested another way, named below), 6 retired (deliberately gone), 0 unexplained.**

Note on the count: the Phase 0 documents said 763 checks. That figure came from an earlier mix of screen sizes. Running every suite at every size it supports (the two end-to-end suites at 1280 and 375 px, light and dark) gives the total above; this table is the authoritative count from now on.

## Summary by run

| Run | Checks | Ported | Replaced | Retired | Unexplained |
|---|---|---|---|---|---|
| test_units | 55 | 54 | 1 | 0 | 0 |
| test_units_v2 | 97 | 96 | 1 | 0 | 0 |
| test_null_caps | 61 | 53 | 4 | 4 | 0 |
| test_fake_caps | 13 | 5 | 6 | 2 | 0 |
| test_compat_v1 | 37 | 34 | 3 | 0 | 0 |
| test_e2e_mock-1280-light | 67 | 66 | 1 | 0 | 0 |
| test_e2e_mock-375-light | 67 | 66 | 1 | 0 | 0 |
| test_e2e_mock-1280-dark | 67 | 66 | 1 | 0 | 0 |
| test_e2e_mock-375-dark | 67 | 66 | 1 | 0 | 0 |
| test_e2e_v2-1280-light | 90 | 88 | 2 | 0 | 0 |
| test_e2e_v2-375-light | 93 | 92 | 1 | 0 | 0 |
| test_e2e_v2-1280-dark | 90 | 89 | 1 | 0 | 0 |
| test_e2e_v2-375-dark | 93 | 92 | 1 | 0 | 0 |

## Also tested in Node, outside the browser

- `packages/kernel/test/golden.test.ts` (23 tests): the nine v2 core files run verbatim on the server; more than 150 cases of lint, scoring, distinctness, CSV parsing, the instant audit, extraction, results, diff and every prompt give identical output in Node and in the original page in Chromium; scoring reproduces the stored overall score and status of all 12 production assets; the full pipeline gives identical assets in 7 job modes.
- `apps/server/test/*.test.ts` (98): OpenRouter client, data and jobs (including resume after `kill -9`), database isolation and the append-only audit log, sign-in and 2FA, roles, budgets, alerts, encrypted credentials, backups and restore, scheduler, calibration.
- `apps/web/test/e2e.test.ts` (7): signing in through the real pages with a 2FA code, the Phase 1a acceptance test (queue in the UI, close the browser, power loss mid-job, job finishes), Stop/Resume, and sign-out.

## Every check

| Run | # | Check | Result | Reason / replacement |
|---|---|---|---|---|
| test_units | 1 | positive contrast: "It's not just marketing, it's a system." -> | Ported |  |
| test_units | 2 | positive contrast: 'This is not about ads; this is about revenue.' -> | Ported |  |
| test_units | 3 | positive contrast: "We're not only an agency. We're a partner." -> | Ported |  |
| test_units | 4 | positive contrast: "Don't just run ads, do the follow-up too." -> | Ported |  |
| test_units | 5 | positive contrast: "Don't guess at budgets. Instead measure closed revenue." -> | Ported |  |
| test_units | 6 | positive contrast: 'We offer not just leads but booked calls.' -> | Ported |  |
| test_units | 7 | positive contrast: "The work isn't about clicks, it's about customers." -> | Ported |  |
| test_units | 8 | positive contrast: "That's not a cost; that's an investment." -> | Ported |  |
| test_units | 9 | positive dash: 'One team runs it all — ads, search and CRM.' -> | Ported |  |
| test_units | 10 | positive dash: 'We answer fast—usually the same day.' -> | Ported |  |
| test_units | 11 | positive dash: 'Results matter – not reports.' -> | Ported |  |
| test_units | 12 | positive banned: 'We help you unlock growth.' -> | Ported |  |
| test_units | 13 | positive banned: 'A seamless handoff between channels.' -> | Ported |  |
| test_units | 14 | positive banned: "In today's market, speed wins." -> | Ported |  |
| test_units | 15 | positive banned: 'Take your marketing to the next level.' -> | Ported |  |
| test_units | 16 | positive banned: 'Our team will delve into your numbers.' -> | Ported |  |
| test_units | 17 | positive banned: "Whether you're a dentist or a plumber, call us." -> | Ported |  |
| test_units | 18 | positive banned: 'It’s important to note that results vary.' -> | Ported |  |
| test_units | 19 | negative: 'One team runs ads, search and CRM against a single revenue target.' -> | Ported |  |
| test_units | 20 | negative: 'Most engagements start with the two or three areas losing the most money.' -> | Ported |  |
| test_units | 21 | negative: 'The first call is a free 30-minute review of your numbers.' -> | Ported |  |
| test_units | 22 | negative: 'Pages of 400–500 words can rank well.' -> | Ported |  |
| test_units | 23 | negative: 'We use a well-known, two-step intake process.' -> | Ported |  |
| test_units | 24 | negative: "Don't worry about the setup; the team handles it." -> | Ported |  |
| test_units | 25 | negative: "It's a four-step process: audit, build, deploy, compound." -> | Ported |  |
| test_units | 26 | negative: 'This is the page for ADU builders in Glendale.' -> | Ported |  |
| test_units | 27 | negative: 'Clients keep ownership of every ad account.' -> | Ported |  |
| test_units | 28 | negative: 'Not every business is a fit, and the founder says so on the first call.' -> | Ported |  |
| test_units | 29 | negative: "We're based in Glendale and serve the San Fernando Valley." -> | Ported |  |
| test_units | 30 | negative: 'Landscaping companies need different pages than plumbers.' -> | Ported |  |
| test_units | 31 | negative: 'The team tracks leads to closed revenue each month.' -> | Ported |  |
| test_units | 32 | negative: 'Elevated ceilings are common in Glendale remodels.' -> | Ported |  |
| test_units | 33 | md: raw <img onerror> is escaped | Ported |  |
| test_units | 34 | md: javascript: link not emitted as href | Ported |  |
| test_units | 35 | md: https link emitted | Ported |  |
| test_units | 36 | md: no attribute injection, no script tag | Ported |  |
| test_units | 37 | md: bold/italic/code | Ported |  |
| test_units | 38 | md: table | Ported |  |
| test_units | 39 | md: lists, nested list, headings | Ported |  |
| test_units | 40 | md: no classes or inline styles | Ported |  |
| test_units | 41 | md: | Ported |  |
| test_units | 42 | delimiter format round-trips  | Ported |  |
| test_units | 43 | parser: missing ===END=== reported as incomplete | Ported |  |
| test_units | 44 | parser: fenced JSON array of schema blocks | Ported |  |
| test_units | 45 | snapshot adapter tolerates shapes | Ported |  |
| test_units | 46 | client form: existingPages round-trips through the editor format (incl. extra keys) | Ported |  |
| test_units | 47 | client form: competitors round-trips through the editor format (incl. extra keys) | Ported |  |
| test_units | 48 | client form: services round-trips through the editor format (incl. extra keys) | Ported |  |
| test_units | 49 | client form: audience round-trips through the editor format (incl. extra keys) | Ported |  |
| test_units | 50 | client form: founders round-trips through the editor format (incl. extra keys) | Ported |  |
| test_units | 51 | client form: proofPoints round-trips through the editor format (incl. extra keys) | Ported |  |
| test_units | 52 | client form: editing a page title keeps its h1 and purpose | Ported |  |
| test_units | 53 | same-intent signature | Ported |  |
| test_units | 54 | distinctness: city/service swap scores 1, unrelated text 0 | Ported |  |
| test_units | 55 | no console errors | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 4 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_units_v2 | 1 | extract: title 'Meta Ads Agency in Los Angeles \| Monetize Brands' | Ported |  |
| test_units_v2 | 2 | extract: meta description (case-insensitive name) | Ported |  |
| test_units_v2 | 3 | extract: canonical | Ported |  |
| test_units_v2 | 4 | extract: robots noindex detected | Ported |  |
| test_units_v2 | 5 | extract: first h1 and count | Ported |  |
| test_units_v2 | 6 | extract: h2/h3 outline | Ported |  |
| test_units_v2 | 7 | extract: headings kept as markdown in text | Ported |  |
| test_units_v2 | 8 | extract: list items as '- ' lines | Ported |  |
| test_units_v2 | 9 | extract: main preferred; nav/aside/footer excluded | Ported |  |
| test_units_v2 | 10 | extract: script/style text excluded | Ported |  |
| test_units_v2 | 11 | extract: JSON-LD @graph types | Ported |  |
| test_units_v2 | 12 | extract: internal links resolved | Ported |  |
| test_units_v2 | 13 | extract: external links dropped | Ported |  |
| test_units_v2 | 14 | extract: image alts | Ported |  |
| test_units_v2 | 15 | extract: word count 96 | Ported |  |
| test_units_v2 | 16 | extract: inline script in parsed page did not run | Ported |  |
| test_units_v2 | 17 | extract: body fallback strips chrome '# Plumber in Glendale\n\nWe fix drains.' | Ported |  |
| test_units_v2 | 18 | hostile: nothing executed (no __pwned globals) | Ported |  |
| test_units_v2 | 19 | hostile: javascript: link not extracted | Ported |  |
| test_units_v2 | 20 | hostile: entities decoded to plain text 'Hostile <page>' 'Hello there <script>' | Ported |  |
| test_units_v2 | 21 | hostile: script bodies not in text | Ported |  |
| test_units_v2 | 22 | hostile: literal markup survives as text (escaped later on display) | Ported |  |
| test_units_v2 | 23 | hostile: extractor returns plain data only | Ported |  |
| test_units_v2 | 24 | hostile: text inserted as a text node creates no elements | Ported |  |
| test_units_v2 | 25 | audit: noindex and thin content are high | Ported |  |
| test_units_v2 | 26 | audit: retired FAQPage and broken JSON-LD flagged | Ported |  |
| test_units_v2 | 27 | audit: image without alt | Ported |  |
| test_units_v2 | 28 | audit: enough internal links -> no finding | Ported |  |
| test_units_v2 | 29 | audit: every finding has a one-line fix | Ported |  |
| test_units_v2 | 30 | audit: same H2 list on 3 pages = templated headings, high | Ported |  |
| test_units_v2 | 31 | audit: near-duplicate body across snapshots | Ported |  |
| test_units_v2 | 32 | audit: slogan-style headings (no service/area/industry words) | Ported |  |
| test_units_v2 | 33 | audit: review markup, two H1s, H3 before H2, no meta, no internal links | Ported |  |
| test_units_v2 | 34 | audit: dash/banned checks; pasted text skips schema/link checks | Ported |  |
| test_units_v2 | 35 | csv: Keyword Planner UTF-16 decoded, tab-delimited, header after 2 title rows 2 | Ported |  |
| test_units_v2 | 36 | csv: KP columns mapped | Ported |  |
| test_units_v2 | 37 | csv: KP record | Ported |  |
| test_units_v2 | 38 | csv: '1,300' parsed; source guessed | Ported |  |
| test_units_v2 | 39 | csv: UTF-16 without BOM detected by zero bytes | Ported |  |
| test_units_v2 | 40 | csv: Search Console Pages.csv mapped | Ported |  |
| test_units_v2 | 41 | csv: CTR percent and position parsed | Ported |  |
| test_units_v2 | 42 | csv: Ahrefs quoted comma in keyword and '1,200' volume | Ported |  |
| test_units_v2 | 43 | csv: doubled quotes unescaped | Ported |  |
| test_units_v2 | 44 | csv: Ahrefs KD / current position / current URL mapped | Ported |  |
| test_units_v2 | 45 | csv: empty cells -> null | Ported |  |
| test_units_v2 | 46 | csv: newline inside quotes, CRLF | Ported |  |
| test_units_v2 | 47 | csv: zip detected | Ported |  |
| test_units_v2 | 48 | csv: number parsing | Ported |  |
| test_units_v2 | 49 | merge: matched by normalised text, 1 new 2/1 | Ported |  |
| test_units_v2 | 50 | merge: metrics stored with source and importedAt | Ported |  |
| test_units_v2 | 51 | merge: ranking 5-20 with traffic sets the overlap URL | Ported |  |
| test_units_v2 | 52 | merge: existing overlap and fields kept | Ported |  |
| test_units_v2 | 53 | merge: new keyword source import | Ported |  |
| test_units_v2 | 54 | merge: addNew false skips unknown keywords | Ported |  |
| test_units_v2 | 55 | merge: new keywords capped at 300, top by impressions | Ported |  |
| test_units_v2 | 56 | opportunity rules | Ported |  |
| test_units_v2 | 57 | opportunity: course rule stated | Ported |  |
| test_units_v2 | 58 | results: rows for other sites left out of the snapshot | Ported |  |
| test_units_v2 | 59 | results: snapshot id clientId--date--kind, sorted by impressions | Ported |  |
| test_units_v2 | 60 | results: snapshot page joined despite trailing slash, deltas | Ported |  |
| test_units_v2 | 61 | results: position 8.4 with impressions -> improve | Ported |  |
| test_units_v2 | 62 | results: published asset joined; 640 impressions, CTR 0.31% at 3.1 -> rewrite title | Ported |  |
| test_units_v2 | 63 | results: 90+ days, no impressions -> merge or remove | Ported |  |
| test_units_v2 | 64 | results: www/trailing-slash variants match; position 22 -> no action | Ported |  |
| test_units_v2 | 65 | results: unpublished assets not listed | Ported |  |
| test_units_v2 | 66 | results: queries join by normalised keyword | Ported |  |
| test_units_v2 | 67 | results: two URLs for one query -> possible cannibalisation | Ported |  |
| test_units_v2 | 68 | results: capped at 2,000 rows (and under 200 KB), top by impressions | Ported |  |
| test_units_v2 | 69 | diff: runs rebuild both sides | Ported |  |
| test_units_v2 | 70 | diff: minimal word-level edits | Ported |  |
| test_units_v2 | 71 | diff: 5,000-word LCS keeps every surviving word | Ported |  |
| test_units_v2 | 72 | diff: 5,000 words in 111 ms | Ported |  |
| test_units_v2 | 73 | diff: over 6,000 words falls back to paragraph level | Ported |  |
| test_units_v2 | 74 | changes: delimiter field parsed | Ported |  |
| test_units_v2 | 75 | changes: page computes title/meta/h1/headings fallback | Ported |  |
| test_units_v2 | 76 | types: four built-in records | Ported |  |
| test_units_v2 | 77 | types: edited built-in replaces default; custom appended | Ported |  |
| test_units_v2 | 78 | prompt: custom type instructions with tokens expanded | Ported |  |
| test_units_v2 | 79 | prompt: fixed rules, then house rules, then custom instructions | Ported |  |
| test_units_v2 | 80 | prompt: house writer rules, client and job instructions included | Ported |  |
| test_units_v2 | 81 | prompt: fixed guardrails ([ADD] rule, no review markup) in the fixed block | Ported |  |
| test_units_v2 | 82 | prompt: client CTA override in brief | Ported |  |
| test_units_v2 | 83 | prompt: output format drops fields the custom type does not output | Ported |  |
| test_units_v2 | 84 | prompt: house review prompt, extra criterion in schema, client reviewer instructions | Ported |  |
| test_units_v2 | 85 | prompt: edited built-in instructions used | Ported |  |
| test_units_v2 | 86 | lint: custom type with profile none checks only its own fields | Ported |  |
| test_units_v2 | 87 | types: unknown type id falls back safely | Ported |  |
| test_units_v2 | 88 | prompt: improve rewrite keeps slug, recommends 301, preserves facts | Ported |  |
| test_units_v2 | 89 | prompt: existing page facts allowed; changes field requested | Ported |  |
| test_units_v2 | 90 | prompt: Before review infers keyword and gets the audit findings | Ported |  |
| test_units_v2 | 91 | prompt: improve reviser also returns changes | Ported |  |
| test_units_v2 | 92 | prompt: defaults (no overrides) have no custom block | Ported |  |
| test_units_v2 | 93 | url: pageId and match key | Ported |  |
| test_units_v2 | 94 | lint: v1 call shape (type id string) still works | Ported |  |
| test_units_v2 | 95 | checklist: KB.audit parsed into items 35/9 | Ported |  |
| test_units_v2 | 96 | checklist: noindex, duplicate titles, meta, alt, schema pre-filled from snapshots | Ported |  |
| test_units_v2 | 97 | no console errors / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 4 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_null_caps | 1 | null-light-1280: footer shows localStorage store | Retired | With no host database v2 kept work in localStorage. The server always stores in Postgres and never falls back to one browser (build.mjs patch 2); the page shows 'Saved to shared workspace'. |
| test_null_caps | 2 | null-light-1280: footer shows AI unavailable | Ported |  |
| test_null_caps | 3 | null-light-1280: client created and in switcher | Ported |  |
| test_null_caps | 4 | null-light-1280: fill-profile disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 5 | null-light-1280: view pages renders | Ported |  |
| test_null_caps | 6 | null-light-1280: view keywords renders | Ported |  |
| test_null_caps | 7 | null-light-1280: Suggest disabled with reason | Ported |  |
| test_null_caps | 8 | null-light-1280: view run renders | Ported |  |
| test_null_caps | 9 | null-light-1280: Start disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 10 | null-light-1280: view library renders | Ported |  |
| test_null_caps | 11 | null-light-1280: view results renders | Ported |  |
| test_null_caps | 12 | null-light-1280: view playbook renders | Ported |  |
| test_null_caps | 13 | null-light-1280: view settings renders | Ported |  |
| test_null_caps | 14 | null-light-1280: client persisted after reload | Ported |  |
| test_null_caps | 15 | null-light-1280: zero console errors / native dialogs / network requests | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 10 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_null_caps | 16 | null-light-390: footer shows localStorage store | Retired | With no host database v2 kept work in localStorage. The server always stores in Postgres and never falls back to one browser (build.mjs patch 2); the page shows 'Saved to shared workspace'. |
| test_null_caps | 17 | null-light-390: footer shows AI unavailable | Ported |  |
| test_null_caps | 18 | null-light-390: client created and in switcher | Ported |  |
| test_null_caps | 19 | null-light-390: fill-profile disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 20 | null-light-390: view pages renders | Ported |  |
| test_null_caps | 21 | null-light-390: view keywords renders | Ported |  |
| test_null_caps | 22 | null-light-390: Suggest disabled with reason | Ported |  |
| test_null_caps | 23 | null-light-390: view run renders | Ported |  |
| test_null_caps | 24 | null-light-390: Start disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 25 | null-light-390: view library renders | Ported |  |
| test_null_caps | 26 | null-light-390: view results renders | Ported |  |
| test_null_caps | 27 | null-light-390: view playbook renders | Ported |  |
| test_null_caps | 28 | null-light-390: view settings renders | Ported |  |
| test_null_caps | 29 | null-light-390: client persisted after reload | Ported |  |
| test_null_caps | 30 | null-light-390: zero console errors / native dialogs / network requests | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 10 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_null_caps | 31 | null-dark-1280: footer shows localStorage store | Retired | With no host database v2 kept work in localStorage. The server always stores in Postgres and never falls back to one browser (build.mjs patch 2); the page shows 'Saved to shared workspace'. |
| test_null_caps | 32 | null-dark-1280: footer shows AI unavailable | Ported |  |
| test_null_caps | 33 | null-dark-1280: client created and in switcher | Ported |  |
| test_null_caps | 34 | null-dark-1280: fill-profile disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 35 | null-dark-1280: view pages renders | Ported |  |
| test_null_caps | 36 | null-dark-1280: view keywords renders | Ported |  |
| test_null_caps | 37 | null-dark-1280: Suggest disabled with reason | Ported |  |
| test_null_caps | 38 | null-dark-1280: view run renders | Ported |  |
| test_null_caps | 39 | null-dark-1280: Start disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 40 | null-dark-1280: view library renders | Ported |  |
| test_null_caps | 41 | null-dark-1280: view results renders | Ported |  |
| test_null_caps | 42 | null-dark-1280: view playbook renders | Ported |  |
| test_null_caps | 43 | null-dark-1280: view settings renders | Ported |  |
| test_null_caps | 44 | null-dark-1280: client persisted after reload | Ported |  |
| test_null_caps | 45 | null-dark-1280: zero console errors / native dialogs / network requests | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 10 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_null_caps | 46 | null-dark-390: footer shows localStorage store | Retired | With no host database v2 kept work in localStorage. The server always stores in Postgres and never falls back to one browser (build.mjs patch 2); the page shows 'Saved to shared workspace'. |
| test_null_caps | 47 | null-dark-390: footer shows AI unavailable | Ported |  |
| test_null_caps | 48 | null-dark-390: client created and in switcher | Ported |  |
| test_null_caps | 49 | null-dark-390: fill-profile disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 50 | null-dark-390: view pages renders | Ported |  |
| test_null_caps | 51 | null-dark-390: view keywords renders | Ported |  |
| test_null_caps | 52 | null-dark-390: Suggest disabled with reason | Ported |  |
| test_null_caps | 53 | null-dark-390: view run renders | Ported |  |
| test_null_caps | 54 | null-dark-390: Start disabled with reason 'AI is unavailable in this view' | Ported |  |
| test_null_caps | 55 | null-dark-390: view library renders | Ported |  |
| test_null_caps | 56 | null-dark-390: view results renders | Ported |  |
| test_null_caps | 57 | null-dark-390: view playbook renders | Ported |  |
| test_null_caps | 58 | null-dark-390: view settings renders | Ported |  |
| test_null_caps | 59 | null-dark-390: client persisted after reload | Ported |  |
| test_null_caps | 60 | null-dark-390: zero console errors / native dialogs / network requests | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 10 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_null_caps | 61 | no page-level horizontal overflow in any screenshot | Ported |  |
| test_fake_caps | 1 | db store active in footer | Ported |  |
| test_fake_caps | 2 | empty db shows friendly empty state | Ported |  |
| test_fake_caps | 3 | import wrote exactly one client doc | Ported |  |
| test_fake_caps | 4 | three keystrokes -> one debounced write | Ported |  |
| test_fake_caps | 5 | downloads.save called from click | Ported |  |
| test_fake_caps | 6 | Start enabled once sample resolved | Replaced | The suite's client exists only in its in-page fake database, so the server refuses the job (client does not exist) and Start stays disabled. Start/Stop/Resume on the server: e2e.test.ts "Stop and Resume from the Run screen" and the legacy e2e suites (ported). |
| test_fake_caps | 7 | not_granted: exactly one call, no retry loop | Replaced | 'not granted' was the artifact host refusing Claude access; on the server the equivalent is OpenRouter rejecting the key. server.test.ts "a rejected API key pauses the queue with a clear message after exactly one call, no retry loop"; openrouter.test.ts "does not retry 402 (credits) or 401 (key)". |
| test_fake_caps | 8 | not_granted: Run/Resume hidden | Replaced | Same as above: a rejected key pauses the queue with its reason (pause message shown with Resume), tested in server.test.ts. Hiding Run was specific to a per-page permission the server doesn't have. |
| test_fake_caps | 9 | not_granted: banner message shown | Replaced | Same as above; the pause message names the key problem (server.test.ts asserts the text). |
| test_fake_caps | 10 | no console errors | Replaced | Not reached. Page errors on the server UI: e2e.test.ts "raised no page errors in any of the above". |
| test_fake_caps | 11 | loading state while db is silent | Retired | The server page waits for its own API (build.mjs patch 2: up to 10 minutes) instead of a host database; e2e covers the normal load. |
| test_fake_caps | 12 | falls back to localStorage after 10 s, no reload | Retired | Deliberate: on the server, work is never kept in one browser where it could be lost (build.mjs patch 2). |
| test_fake_caps | 13 | no console errors | Replaced | Not reached. Page errors on the server UI: e2e.test.ts "raised no page errors in any of the above". |
| test_compat_v1 | 1 | v1 db loaded through the shared store | Ported |  |
| test_compat_v1 | 2 | view clients renders with v1 docs | Ported |  |
| test_compat_v1 | 3 | view pages renders with v1 docs | Ported |  |
| test_compat_v1 | 4 | view keywords renders with v1 docs | Ported |  |
| test_compat_v1 | 5 | view run renders with v1 docs | Ported |  |
| test_compat_v1 | 6 | view library renders with v1 docs | Ported |  |
| test_compat_v1 | 7 | view results renders with v1 docs | Ported |  |
| test_compat_v1 | 8 | view playbook renders with v1 docs | Ported |  |
| test_compat_v1 | 9 | view settings renders with v1 docs | Ported |  |
| test_compat_v1 | 10 | settings/types renders with v1 docs | Ported |  |
| test_compat_v1 | 11 | settings/prompts renders with v1 docs | Ported |  |
| test_compat_v1 | 12 | settings/criteria renders with v1 docs | Ported |  |
| test_compat_v1 | 13 | settings/client renders with v1 docs | Ported |  |
| test_compat_v1 | 14 | settings/io renders with v1 docs | Ported |  |
| test_compat_v1 | 15 | pages/technical renders with v1 docs | Ported |  |
| test_compat_v1 | 16 | results/queries renders with v1 docs | Ported |  |
| test_compat_v1 | 17 | results/ai renders with v1 docs | Ported |  |
| test_compat_v1 | 18 | results/imports renders with v1 docs | Ported |  |
| test_compat_v1 | 19 | library/links renders with v1 docs | Ported |  |
| test_compat_v1 | 20 | v1 review prompt kept | Ported |  |
| test_compat_v1 | 21 | v1 settings (review prompt, banned list) shown in Settings | Ported |  |
| test_compat_v1 | 22 | v1 keywords: overlap decision control and 'unknown' opportunity | Ported |  |
| test_compat_v1 | 23 | v1 asset in library with derived stage 'draft' | Ported |  |
| test_compat_v1 | 24 | v1 asset tab preview | Ported |  |
| test_compat_v1 | 25 | v1 asset tab markdown | Ported |  |
| test_compat_v1 | 26 | v1 asset tab html | Ported |  |
| test_compat_v1 | 27 | v1 asset tab seo | Ported |  |
| test_compat_v1 | 28 | v1 asset tab schema | Ported |  |
| test_compat_v1 | 29 | v1 asset tab scorecard | Ported |  |
| test_compat_v1 | 30 | v1 asset tab first | Ported |  |
| test_compat_v1 | 31 | v1 asset tab export | Ported |  |
| test_compat_v1 | 32 | no Changes tab for a non-improve asset | Ported |  |
| test_compat_v1 | 33 | nothing written on load or while browsing | Ported |  |
| test_compat_v1 | 34 | asset edit: every v1 field kept | Ported |  |
| test_compat_v1 | 35 | v1 asset: another round reused the stored review, appended one revision and kept v1 fields (3) | Replaced | Jobs run in the worker, not in the page, and this suite's v1 documents exist only in its in-page fake database, so the round can't start from it. Same assertions on the server: server.test.ts "v1-shaped documents ... another round on the v1 asset reuses the stored review and keeps every v1 field". |
| test_compat_v1 | 36 | client edit: every v1 key and keyword kept | Replaced | Not reached (suite stops at the round above). Lossless client editing on the server: e2e.test.ts "form edits save to Postgres (autosave) and losslessly" and server.test.ts "keeps server-owned keyword fields ..." (profile edits kept). |
| test_compat_v1 | 37 | zero console errors | Replaced | Not reached. Page errors on the server UI: e2e.test.ts "raised no page errors in any of the above". |
| test_e2e_mock-1280-light | 1 | mock mode active | Ported |  |
| test_e2e_mock-1280-light | 2 | import preview table shown | Ported |  |
| test_e2e_mock-1280-light | 3 | imported client appears in switcher | Ported |  |
| test_e2e_mock-1280-light | 4 | client doc id is slug of name (monetize-brands) | Ported |  |
| test_e2e_mock-1280-light | 5 | imported doc keeps every fixture key and value | Ported |  |
| test_e2e_mock-1280-light | 6 | existing pages shown as url \| title | Ported |  |
| test_e2e_mock-1280-light | 7 | autosave stored the edited phone | Ported |  |
| test_e2e_mock-1280-light | 8 | editor save is lossless for every untouched field (existingPages h1/purpose, competitors objects) | Ported |  |
| test_e2e_mock-1280-light | 9 | export JSON matches fixture shape | Ported |  |
| test_e2e_mock-1280-light | 10 | fill-profile shows a diff preview | Ported |  |
| test_e2e_mock-1280-light | 11 | top-of-funnel suggestion dropped | Ported |  |
| test_e2e_mock-1280-light | 12 | suggester sameIntentAs stored | Ported |  |
| test_e2e_mock-1280-light | 13 | volume disclaimer shown above table (v2 wording) | Ported |  |
| test_e2e_mock-1280-light | 14 | same-intent warning before queueing | Ported |  |
| test_e2e_mock-1280-light | 15 | no warning for distinct keywords | Ported |  |
| test_e2e_mock-1280-light | 16 | two jobs of different types queued | Ported |  |
| test_e2e_mock-1280-light | 17 | estimated calls shown (2 + 2 x 3 = 8) | Ported |  |
| test_e2e_mock-1280-light | 18 | scaled-content standing note shown | Ported |  |
| test_e2e_mock-1280-light | 19 | streaming text visible when expanded | Ported |  |
| test_e2e_mock-1280-light | 20 | both jobs done | Ported |  |
| test_e2e_mock-1280-light | 21 | landing score track before 6.2 -> after 9.2 | Ported |  |
| test_e2e_mock-1280-light | 22 | score track rendered: 'Before\n6.2\n→\n8.1\n→\n8.9\n→\n9.1\nAfter' | Ported |  |
| test_e2e_mock-1280-light | 23 | pages-created-today counter = 2 | Ported |  |
| test_e2e_mock-1280-light | 24 | library lists two assets | Ported |  |
| test_e2e_mock-1280-light | 25 | landing status passed (passed) | Ported |  |
| test_e2e_mock-1280-light | 26 | first draft kept separately from final | Ported |  |
| test_e2e_mock-1280-light | 27 | history has per-round scores | Ported |  |
| test_e2e_mock-1280-light | 28 | final has no em dash | Ported |  |
| test_e2e_mock-1280-light | 29 | final lint has no high issues | Ported |  |
| test_e2e_mock-1280-light | 30 | tab preview has content | Ported |  |
| test_e2e_mock-1280-light | 31 | tab markdown has content | Ported |  |
| test_e2e_mock-1280-light | 32 | tab html has content | Ported |  |
| test_e2e_mock-1280-light | 33 | tab seo has content | Ported |  |
| test_e2e_mock-1280-light | 34 | tab schema has content | Ported |  |
| test_e2e_mock-1280-light | 35 | tab scorecard has content | Ported |  |
| test_e2e_mock-1280-light | 36 | tab first has content | Ported |  |
| test_e2e_mock-1280-light | 37 | HTML tab: clean fragment | Ported |  |
| test_e2e_mock-1280-light | 38 | scorecard shows 6.2 and 9.2 | Ported |  |
| test_e2e_mock-1280-light | 39 | scorecard lists | Ported |  |
| test_e2e_mock-1280-light | 40 | distinctness: nothing to compare yet | Ported |  |
| test_e2e_mock-1280-light | 41 | honesty note on scorecard | Ported |  |
| test_e2e_mock-1280-light | 42 | SEO fields with live character counts | Ported |  |
| test_e2e_mock-1280-light | 43 | schema: LocalBusiness subtype, no FAQPage block | Ported |  |
| test_e2e_mock-1280-light | 44 | publish disabled before fact-check | Ported |  |
| test_e2e_mock-1280-light | 45 | publish still disabled while | Ported |  |
| test_e2e_mock-1280-light | 46 | markdown edit saved, lint re-run, no placeholders | Ported |  |
| test_e2e_mock-1280-light | 47 | publish enabled after fact-check and placeholders filled | Ported |  |
| test_e2e_mock-1280-light | 48 | asset marked published | Ported |  |
| test_e2e_mock-1280-light | 49 | notes saved (debounced) | Ported |  |
| test_e2e_mock-1280-light | 50 | templated second landing page flagged too similar (0.96) | Ported |  |
| test_e2e_mock-1280-light | 51 | similarity issue sent to the reviser as a high lint issue | Ported |  |
| test_e2e_mock-1280-light | 52 | scorecard names the matched asset | Ported |  |
| test_e2e_mock-1280-light | 53 | rate limit pauses queue with message | Ported |  |
| test_e2e_mock-1280-light | 54 | Resume enabled after rate limit | Ported |  |
| test_e2e_mock-1280-light | 55 | job completes after Resume | Ported |  |
| test_e2e_mock-1280-light | 56 | truncated draft continued and joined | Ported |  |
| test_e2e_mock-1280-light | 57 | local pack lint clean | Ported |  |
| test_e2e_mock-1280-light | 58 | Stop halts the queue | Ported |  |
| test_e2e_mock-1280-light | 59 | run another round appended a round (rounds=3, history=5) | Ported |  |
| test_e2e_mock-1280-light | 60 | final is the best-scoring version of the round (no regression) | Ported |  |
| test_e2e_mock-1280-light | 61 | first landing page now also flagged too similar against the templated second page | Ported |  |
| test_e2e_mock-1280-light | 62 | regenerate replaced the asset, kept notes, cleared publish | Ported |  |
| test_e2e_mock-1280-light | 63 | asset deleted via in-page confirm | Ported |  |
| test_e2e_mock-1280-light | 64 | house banned list saved to settings/house | Ported |  |
| test_e2e_mock-1280-light | 65 | assets persist after reload | Ported |  |
| test_e2e_mock-1280-light | 66 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 94 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_mock-1280-light | 67 | no page-level horizontal overflow in any screenshot | Ported |  |
| test_e2e_mock-375-light | 1 | mock mode active | Ported |  |
| test_e2e_mock-375-light | 2 | import preview table shown | Ported |  |
| test_e2e_mock-375-light | 3 | imported client appears in switcher | Ported |  |
| test_e2e_mock-375-light | 4 | client doc id is slug of name (monetize-brands) | Ported |  |
| test_e2e_mock-375-light | 5 | imported doc keeps every fixture key and value | Ported |  |
| test_e2e_mock-375-light | 6 | existing pages shown as url \| title | Ported |  |
| test_e2e_mock-375-light | 7 | autosave stored the edited phone | Ported |  |
| test_e2e_mock-375-light | 8 | editor save is lossless for every untouched field (existingPages h1/purpose, competitors objects) | Ported |  |
| test_e2e_mock-375-light | 9 | export JSON matches fixture shape | Ported |  |
| test_e2e_mock-375-light | 10 | fill-profile shows a diff preview | Ported |  |
| test_e2e_mock-375-light | 11 | top-of-funnel suggestion dropped | Ported |  |
| test_e2e_mock-375-light | 12 | suggester sameIntentAs stored | Ported |  |
| test_e2e_mock-375-light | 13 | volume disclaimer shown above table (v2 wording) | Ported |  |
| test_e2e_mock-375-light | 14 | same-intent warning before queueing | Ported |  |
| test_e2e_mock-375-light | 15 | no warning for distinct keywords | Ported |  |
| test_e2e_mock-375-light | 16 | two jobs of different types queued | Ported |  |
| test_e2e_mock-375-light | 17 | estimated calls shown (2 + 2 x 3 = 8) | Ported |  |
| test_e2e_mock-375-light | 18 | scaled-content standing note shown | Ported |  |
| test_e2e_mock-375-light | 19 | streaming text visible when expanded | Ported |  |
| test_e2e_mock-375-light | 20 | both jobs done | Ported |  |
| test_e2e_mock-375-light | 21 | landing score track before 6.2 -> after 9.2 | Ported |  |
| test_e2e_mock-375-light | 22 | score track rendered: 'Before\n6.2\n→\n8.1\n→\n8.9\n→\n9.1\nAfter' | Ported |  |
| test_e2e_mock-375-light | 23 | pages-created-today counter = 2 | Ported |  |
| test_e2e_mock-375-light | 24 | library lists two assets | Ported |  |
| test_e2e_mock-375-light | 25 | landing status passed (passed) | Ported |  |
| test_e2e_mock-375-light | 26 | first draft kept separately from final | Ported |  |
| test_e2e_mock-375-light | 27 | history has per-round scores | Ported |  |
| test_e2e_mock-375-light | 28 | final has no em dash | Ported |  |
| test_e2e_mock-375-light | 29 | final lint has no high issues | Ported |  |
| test_e2e_mock-375-light | 30 | tab preview has content | Ported |  |
| test_e2e_mock-375-light | 31 | tab markdown has content | Ported |  |
| test_e2e_mock-375-light | 32 | tab html has content | Ported |  |
| test_e2e_mock-375-light | 33 | tab seo has content | Ported |  |
| test_e2e_mock-375-light | 34 | tab schema has content | Ported |  |
| test_e2e_mock-375-light | 35 | tab scorecard has content | Ported |  |
| test_e2e_mock-375-light | 36 | tab first has content | Ported |  |
| test_e2e_mock-375-light | 37 | HTML tab: clean fragment | Ported |  |
| test_e2e_mock-375-light | 38 | scorecard shows 6.2 and 9.2 | Ported |  |
| test_e2e_mock-375-light | 39 | scorecard lists | Ported |  |
| test_e2e_mock-375-light | 40 | distinctness: nothing to compare yet | Ported |  |
| test_e2e_mock-375-light | 41 | honesty note on scorecard | Ported |  |
| test_e2e_mock-375-light | 42 | SEO fields with live character counts | Ported |  |
| test_e2e_mock-375-light | 43 | schema: LocalBusiness subtype, no FAQPage block | Ported |  |
| test_e2e_mock-375-light | 44 | publish disabled before fact-check | Ported |  |
| test_e2e_mock-375-light | 45 | publish still disabled while | Ported |  |
| test_e2e_mock-375-light | 46 | markdown edit saved, lint re-run, no placeholders | Ported |  |
| test_e2e_mock-375-light | 47 | publish enabled after fact-check and placeholders filled | Ported |  |
| test_e2e_mock-375-light | 48 | asset marked published | Ported |  |
| test_e2e_mock-375-light | 49 | notes saved (debounced) | Ported |  |
| test_e2e_mock-375-light | 50 | templated second landing page flagged too similar (0.96) | Ported |  |
| test_e2e_mock-375-light | 51 | similarity issue sent to the reviser as a high lint issue | Ported |  |
| test_e2e_mock-375-light | 52 | scorecard names the matched asset | Ported |  |
| test_e2e_mock-375-light | 53 | rate limit pauses queue with message | Ported |  |
| test_e2e_mock-375-light | 54 | Resume enabled after rate limit | Ported |  |
| test_e2e_mock-375-light | 55 | job completes after Resume | Ported |  |
| test_e2e_mock-375-light | 56 | truncated draft continued and joined | Ported |  |
| test_e2e_mock-375-light | 57 | local pack lint clean | Ported |  |
| test_e2e_mock-375-light | 58 | Stop halts the queue | Ported |  |
| test_e2e_mock-375-light | 59 | run another round appended a round (rounds=3, history=5) | Ported |  |
| test_e2e_mock-375-light | 60 | final is the best-scoring version of the round (no regression) | Ported |  |
| test_e2e_mock-375-light | 61 | first landing page now also flagged too similar against the templated second page | Ported |  |
| test_e2e_mock-375-light | 62 | regenerate replaced the asset, kept notes, cleared publish | Ported |  |
| test_e2e_mock-375-light | 63 | asset deleted via in-page confirm | Ported |  |
| test_e2e_mock-375-light | 64 | house banned list saved to settings/house | Ported |  |
| test_e2e_mock-375-light | 65 | assets persist after reload | Ported |  |
| test_e2e_mock-375-light | 66 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 94 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_mock-375-light | 67 | no page-level horizontal overflow in any screenshot | Ported |  |
| test_e2e_mock-1280-dark | 1 | mock mode active | Ported |  |
| test_e2e_mock-1280-dark | 2 | import preview table shown | Ported |  |
| test_e2e_mock-1280-dark | 3 | imported client appears in switcher | Ported |  |
| test_e2e_mock-1280-dark | 4 | client doc id is slug of name (monetize-brands) | Ported |  |
| test_e2e_mock-1280-dark | 5 | imported doc keeps every fixture key and value | Ported |  |
| test_e2e_mock-1280-dark | 6 | existing pages shown as url \| title | Ported |  |
| test_e2e_mock-1280-dark | 7 | autosave stored the edited phone | Ported |  |
| test_e2e_mock-1280-dark | 8 | editor save is lossless for every untouched field (existingPages h1/purpose, competitors objects) | Ported |  |
| test_e2e_mock-1280-dark | 9 | export JSON matches fixture shape | Ported |  |
| test_e2e_mock-1280-dark | 10 | fill-profile shows a diff preview | Ported |  |
| test_e2e_mock-1280-dark | 11 | top-of-funnel suggestion dropped | Ported |  |
| test_e2e_mock-1280-dark | 12 | suggester sameIntentAs stored | Ported |  |
| test_e2e_mock-1280-dark | 13 | volume disclaimer shown above table (v2 wording) | Ported |  |
| test_e2e_mock-1280-dark | 14 | same-intent warning before queueing | Ported |  |
| test_e2e_mock-1280-dark | 15 | no warning for distinct keywords | Ported |  |
| test_e2e_mock-1280-dark | 16 | two jobs of different types queued | Ported |  |
| test_e2e_mock-1280-dark | 17 | estimated calls shown (2 + 2 x 3 = 8) | Ported |  |
| test_e2e_mock-1280-dark | 18 | scaled-content standing note shown | Ported |  |
| test_e2e_mock-1280-dark | 19 | streaming text visible when expanded | Ported |  |
| test_e2e_mock-1280-dark | 20 | both jobs done | Ported |  |
| test_e2e_mock-1280-dark | 21 | landing score track before 6.2 -> after 9.2 | Ported |  |
| test_e2e_mock-1280-dark | 22 | score track rendered: 'Before\n6.2\n→\n8.1\n→\n8.9\n→\n9.1\nAfter' | Ported |  |
| test_e2e_mock-1280-dark | 23 | pages-created-today counter = 2 | Ported |  |
| test_e2e_mock-1280-dark | 24 | library lists two assets | Ported |  |
| test_e2e_mock-1280-dark | 25 | landing status passed (passed) | Ported |  |
| test_e2e_mock-1280-dark | 26 | first draft kept separately from final | Ported |  |
| test_e2e_mock-1280-dark | 27 | history has per-round scores | Ported |  |
| test_e2e_mock-1280-dark | 28 | final has no em dash | Ported |  |
| test_e2e_mock-1280-dark | 29 | final lint has no high issues | Ported |  |
| test_e2e_mock-1280-dark | 30 | tab preview has content | Ported |  |
| test_e2e_mock-1280-dark | 31 | tab markdown has content | Ported |  |
| test_e2e_mock-1280-dark | 32 | tab html has content | Ported |  |
| test_e2e_mock-1280-dark | 33 | tab seo has content | Ported |  |
| test_e2e_mock-1280-dark | 34 | tab schema has content | Ported |  |
| test_e2e_mock-1280-dark | 35 | tab scorecard has content | Ported |  |
| test_e2e_mock-1280-dark | 36 | tab first has content | Ported |  |
| test_e2e_mock-1280-dark | 37 | HTML tab: clean fragment | Ported |  |
| test_e2e_mock-1280-dark | 38 | scorecard shows 6.2 and 9.2 | Ported |  |
| test_e2e_mock-1280-dark | 39 | scorecard lists | Ported |  |
| test_e2e_mock-1280-dark | 40 | distinctness: nothing to compare yet | Ported |  |
| test_e2e_mock-1280-dark | 41 | honesty note on scorecard | Ported |  |
| test_e2e_mock-1280-dark | 42 | SEO fields with live character counts | Ported |  |
| test_e2e_mock-1280-dark | 43 | schema: LocalBusiness subtype, no FAQPage block | Ported |  |
| test_e2e_mock-1280-dark | 44 | publish disabled before fact-check | Ported |  |
| test_e2e_mock-1280-dark | 45 | publish still disabled while | Ported |  |
| test_e2e_mock-1280-dark | 46 | markdown edit saved, lint re-run, no placeholders | Ported |  |
| test_e2e_mock-1280-dark | 47 | publish enabled after fact-check and placeholders filled | Ported |  |
| test_e2e_mock-1280-dark | 48 | asset marked published | Ported |  |
| test_e2e_mock-1280-dark | 49 | notes saved (debounced) | Ported |  |
| test_e2e_mock-1280-dark | 50 | templated second landing page flagged too similar (0.96) | Ported |  |
| test_e2e_mock-1280-dark | 51 | similarity issue sent to the reviser as a high lint issue | Ported |  |
| test_e2e_mock-1280-dark | 52 | scorecard names the matched asset | Ported |  |
| test_e2e_mock-1280-dark | 53 | rate limit pauses queue with message | Ported |  |
| test_e2e_mock-1280-dark | 54 | Resume enabled after rate limit | Ported |  |
| test_e2e_mock-1280-dark | 55 | job completes after Resume | Ported |  |
| test_e2e_mock-1280-dark | 56 | truncated draft continued and joined | Ported |  |
| test_e2e_mock-1280-dark | 57 | local pack lint clean | Ported |  |
| test_e2e_mock-1280-dark | 58 | Stop halts the queue | Ported |  |
| test_e2e_mock-1280-dark | 59 | run another round appended a round (rounds=3, history=5) | Ported |  |
| test_e2e_mock-1280-dark | 60 | final is the best-scoring version of the round (no regression) | Ported |  |
| test_e2e_mock-1280-dark | 61 | first landing page now also flagged too similar against the templated second page | Ported |  |
| test_e2e_mock-1280-dark | 62 | regenerate replaced the asset, kept notes, cleared publish | Ported |  |
| test_e2e_mock-1280-dark | 63 | asset deleted via in-page confirm | Ported |  |
| test_e2e_mock-1280-dark | 64 | house banned list saved to settings/house | Ported |  |
| test_e2e_mock-1280-dark | 65 | assets persist after reload | Ported |  |
| test_e2e_mock-1280-dark | 66 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 94 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_mock-1280-dark | 67 | no page-level horizontal overflow in any screenshot | Ported |  |
| test_e2e_mock-375-dark | 1 | mock mode active | Ported |  |
| test_e2e_mock-375-dark | 2 | import preview table shown | Ported |  |
| test_e2e_mock-375-dark | 3 | imported client appears in switcher | Ported |  |
| test_e2e_mock-375-dark | 4 | client doc id is slug of name (monetize-brands) | Ported |  |
| test_e2e_mock-375-dark | 5 | imported doc keeps every fixture key and value | Ported |  |
| test_e2e_mock-375-dark | 6 | existing pages shown as url \| title | Ported |  |
| test_e2e_mock-375-dark | 7 | autosave stored the edited phone | Ported |  |
| test_e2e_mock-375-dark | 8 | editor save is lossless for every untouched field (existingPages h1/purpose, competitors objects) | Ported |  |
| test_e2e_mock-375-dark | 9 | export JSON matches fixture shape | Ported |  |
| test_e2e_mock-375-dark | 10 | fill-profile shows a diff preview | Ported |  |
| test_e2e_mock-375-dark | 11 | top-of-funnel suggestion dropped | Ported |  |
| test_e2e_mock-375-dark | 12 | suggester sameIntentAs stored | Ported |  |
| test_e2e_mock-375-dark | 13 | volume disclaimer shown above table (v2 wording) | Ported |  |
| test_e2e_mock-375-dark | 14 | same-intent warning before queueing | Ported |  |
| test_e2e_mock-375-dark | 15 | no warning for distinct keywords | Ported |  |
| test_e2e_mock-375-dark | 16 | two jobs of different types queued | Ported |  |
| test_e2e_mock-375-dark | 17 | estimated calls shown (2 + 2 x 3 = 8) | Ported |  |
| test_e2e_mock-375-dark | 18 | scaled-content standing note shown | Ported |  |
| test_e2e_mock-375-dark | 19 | streaming text visible when expanded | Ported |  |
| test_e2e_mock-375-dark | 20 | both jobs done | Ported |  |
| test_e2e_mock-375-dark | 21 | landing score track before 6.2 -> after 9.2 | Ported |  |
| test_e2e_mock-375-dark | 22 | score track rendered: 'Before\n6.2\n→\n8.1\n→\n8.9\n→\n9.1\nAfter' | Ported |  |
| test_e2e_mock-375-dark | 23 | pages-created-today counter = 2 | Ported |  |
| test_e2e_mock-375-dark | 24 | library lists two assets | Ported |  |
| test_e2e_mock-375-dark | 25 | landing status passed (passed) | Ported |  |
| test_e2e_mock-375-dark | 26 | first draft kept separately from final | Ported |  |
| test_e2e_mock-375-dark | 27 | history has per-round scores | Ported |  |
| test_e2e_mock-375-dark | 28 | final has no em dash | Ported |  |
| test_e2e_mock-375-dark | 29 | final lint has no high issues | Ported |  |
| test_e2e_mock-375-dark | 30 | tab preview has content | Ported |  |
| test_e2e_mock-375-dark | 31 | tab markdown has content | Ported |  |
| test_e2e_mock-375-dark | 32 | tab html has content | Ported |  |
| test_e2e_mock-375-dark | 33 | tab seo has content | Ported |  |
| test_e2e_mock-375-dark | 34 | tab schema has content | Ported |  |
| test_e2e_mock-375-dark | 35 | tab scorecard has content | Ported |  |
| test_e2e_mock-375-dark | 36 | tab first has content | Ported |  |
| test_e2e_mock-375-dark | 37 | HTML tab: clean fragment | Ported |  |
| test_e2e_mock-375-dark | 38 | scorecard shows 6.2 and 9.2 | Ported |  |
| test_e2e_mock-375-dark | 39 | scorecard lists | Ported |  |
| test_e2e_mock-375-dark | 40 | distinctness: nothing to compare yet | Ported |  |
| test_e2e_mock-375-dark | 41 | honesty note on scorecard | Ported |  |
| test_e2e_mock-375-dark | 42 | SEO fields with live character counts | Ported |  |
| test_e2e_mock-375-dark | 43 | schema: LocalBusiness subtype, no FAQPage block | Ported |  |
| test_e2e_mock-375-dark | 44 | publish disabled before fact-check | Ported |  |
| test_e2e_mock-375-dark | 45 | publish still disabled while | Ported |  |
| test_e2e_mock-375-dark | 46 | markdown edit saved, lint re-run, no placeholders | Ported |  |
| test_e2e_mock-375-dark | 47 | publish enabled after fact-check and placeholders filled | Ported |  |
| test_e2e_mock-375-dark | 48 | asset marked published | Ported |  |
| test_e2e_mock-375-dark | 49 | notes saved (debounced) | Ported |  |
| test_e2e_mock-375-dark | 50 | templated second landing page flagged too similar (0.96) | Ported |  |
| test_e2e_mock-375-dark | 51 | similarity issue sent to the reviser as a high lint issue | Ported |  |
| test_e2e_mock-375-dark | 52 | scorecard names the matched asset | Ported |  |
| test_e2e_mock-375-dark | 53 | rate limit pauses queue with message | Ported |  |
| test_e2e_mock-375-dark | 54 | Resume enabled after rate limit | Ported |  |
| test_e2e_mock-375-dark | 55 | job completes after Resume | Ported |  |
| test_e2e_mock-375-dark | 56 | truncated draft continued and joined | Ported |  |
| test_e2e_mock-375-dark | 57 | local pack lint clean | Ported |  |
| test_e2e_mock-375-dark | 58 | Stop halts the queue | Ported |  |
| test_e2e_mock-375-dark | 59 | run another round appended a round (rounds=3, history=5) | Ported |  |
| test_e2e_mock-375-dark | 60 | final is the best-scoring version of the round (no regression) | Ported |  |
| test_e2e_mock-375-dark | 61 | first landing page now also flagged too similar against the templated second page | Ported |  |
| test_e2e_mock-375-dark | 62 | regenerate replaced the asset, kept notes, cleared publish | Ported |  |
| test_e2e_mock-375-dark | 63 | asset deleted via in-page confirm | Ported |  |
| test_e2e_mock-375-dark | 64 | house banned list saved to settings/house | Ported |  |
| test_e2e_mock-375-dark | 65 | assets persist after reload | Ported |  |
| test_e2e_mock-375-dark | 66 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 94 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_mock-375-dark | 67 | no page-level horizontal overflow in any screenshot | Ported |  |
| test_e2e_v2-1280-light | 1 | client imported | Ported |  |
| test_e2e_v2-1280-light | 2 | site pages: the cannot-open-websites note | Ported |  |
| test_e2e_v2-1280-light | 3 | site pages: every existing page listed before any snapshot | Ported |  |
| test_e2e_v2-1280-light | 4 | site pages: 'no snapshot' shown | Ported |  |
| test_e2e_v2-1280-light | 5 | capture: extraction shown for correction (title, noindex) | Ported |  |
| test_e2e_v2-1280-light | 6 | capture: body text and outline extracted | Ported |  |
| test_e2e_v2-1280-light | 7 | capture: snapshot saved as pages/monetize-brands--service-meta-ads | Ported |  |
| test_e2e_v2-1280-light | 8 | capture: doc has every spec field | Ported |  |
| test_e2e_v2-1280-light | 9 | capture: page facts appended to the profile's site text | Ported |  |
| test_e2e_v2-1280-light | 10 | site pages: high findings counted (3) | Ported |  |
| test_e2e_v2-1280-light | 11 | audit: findings with fixes in the snapshot view | Ported |  |
| test_e2e_v2-1280-light | 12 | hostile: nothing executed, no handler/iframe/script/img reached the live DOM | Ported |  |
| test_e2e_v2-1280-light | 13 | hostile: literal markup shown as text | Ported |  |
| test_e2e_v2-1280-light | 14 | bulk: URL guessed from canonical; blank when unknown | Ported |  |
| test_e2e_v2-1280-light | 15 | bulk: two uploaded pages saved | Ported |  |
| test_e2e_v2-1280-light | 16 | overlap set by hand | Ported |  |
| test_e2e_v2-1280-light | 17 | decision 'improve' queues an improve job directly when a snapshot exists | Ported |  |
| test_e2e_v2-1280-light | 18 | decision stored on the keyword | Ported |  |
| test_e2e_v2-1280-light | 19 | no snapshot: capture dialog opens first with the URL | Ported |  |
| test_e2e_v2-1280-light | 20 | improve job queued after the capture is saved | Ported |  |
| test_e2e_v2-1280-light | 21 | paste-text snapshot saved | Ported |  |
| test_e2e_v2-1280-light | 22 | new-page decision requires a reason | Ported |  |
| test_e2e_v2-1280-light | 23 | new-page reason stored | Ported |  |
| test_e2e_v2-1280-light | 24 | run: improve pipeline steps shown 'Brief\nReview existing page\nRewrite\nReview 1 (running)\nRevise 1\nReview 2\nRevise 2\nReview 3\nRevise  | Replaced | Timing: the suite reads the step list 0.5 s after pressing Start. On the server the job starts in the worker and its steps reach the page by polling, usually within that time but not always (this check passed in the other screen sizes of the same run). The steps themselves are checked once the job is visible: later checks in this suite (improve asset Before/After) and e2e.test.ts. |
| test_e2e_v2-1280-light | 25 | improve asset: kind, sourcePageId, sourceSnapshotAt | Ported |  |
| test_e2e_v2-1280-light | 26 | improve asset: Before = existing page review 5.2, After 9.2 | Ported |  |
| test_e2e_v2-1280-light | 27 | improve: slug kept; change listed as a 301 recommendation, not applied | Ported |  |
| test_e2e_v2-1280-light | 28 | improve: changes from the reviser plus page-computed fallback | Ported |  |
| test_e2e_v2-1280-light | 29 | improve: original page stored on the asset | Ported |  |
| test_e2e_v2-1280-light | 30 | second improve job done; keyword marked done | Ported |  |
| test_e2e_v2-1280-light | 31 | Changes tab: before/after for title, meta, H1, outline | Ported |  |
| test_e2e_v2-1280-light | 32 | Changes tab: word-level body diff | Ported |  |
| test_e2e_v2-1280-light | 33 | Changes tab: slug recommendation and why-list | Ported |  |
| test_e2e_v2-1280-light | 34 | scorecard labels the existing-page review | Ported |  |
| test_e2e_v2-1280-light | 35 | import: KP UTF-16 file read, columns auto-mapped | Ported |  |
| test_e2e_v2-1280-light | 36 | import: metrics merged onto existing keyword | Ported |  |
| test_e2e_v2-1280-light | 37 | import: new keyword added with source import | Ported |  |
| test_e2e_v2-1280-light | 38 | import: Ahrefs ranking 5-20 sets the overlap to the ranking URL | Ported |  |
| test_e2e_v2-1280-light | 39 | keywords: v2 disclaimer | Ported |  |
| test_e2e_v2-1280-light | 40 | keywords: sortable by volume (desc first) -> new keyword from planner | Ported |  |
| test_e2e_v2-1280-light | 41 | keywords: opportunity hint with tooltip | Ported |  |
| test_e2e_v2-1280-light | 42 | SERP: plain Open Google link | Ported |  |
| test_e2e_v2-1280-light | 43 | SERP: notes stored on the keyword | Ported |  |
| test_e2e_v2-1280-light | 44 | SERP: verdict shown in the table | Ported |  |
| test_e2e_v2-1280-light | 45 | settings: extra criterion saved | Ported |  |
| test_e2e_v2-1280-light | 46 | settings: four built-in asset types listed | Ported |  |
| test_e2e_v2-1280-light | 47 | settings: custom type stored case-study | Ported |  |
| test_e2e_v2-1280-light | 48 | settings: built-in edited | Ported |  |
| test_e2e_v2-1280-light | 49 | settings: reset built-in to default | Ported |  |
| test_e2e_v2-1280-light | 50 | settings: client overrides stored | Ported |  |
| test_e2e_v2-1280-light | 51 | settings: fixed guardrails shown read-only | Ported |  |
| test_e2e_v2-1280-light | 52 | exact prompt: custom type, client override, job instructions, CTA | Ported |  |
| test_e2e_v2-1280-light | 53 | exact prompt: reviewer includes the extra criterion | Ported |  |
| test_e2e_v2-1280-light | 54 | custom type job ran; instructions stored on the asset (passed) | Ported |  |
| test_e2e_v2-1280-light | 55 | extra criterion scored and stored with its name | Ported |  |
| test_e2e_v2-1280-light | 56 | custom type (checks: none) skipped keyword placement lint | Ported |  |
| test_e2e_v2-1280-light | 57 | scorecard shows the extra criterion column | Ported |  |
| test_e2e_v2-1280-light | 58 | revise with instructions: one revise + one review, history continues | Ported |  |
| test_e2e_v2-1280-light | 59 | workflow: approved, assignee, due date stored | Ported |  |
| test_e2e_v2-1280-light | 60 | publish: URL required, filled from website + slug, publishedAt set | Ported |  |
| test_e2e_v2-1280-light | 61 | publish: URL editable | Ported |  |
| test_e2e_v2-1280-light | 62 | export tab: publishing checklist | Ported |  |
| test_e2e_v2-1280-light | 63 | export tab: copy for WordPress / GoHighLevel-Webflow | Ported |  |
| test_e2e_v2-1280-light | 64 | library: stage counts '2\ndraft\n0\nreviewed\n0\napproved\n1\npublished' | Ported |  |
| test_e2e_v2-1280-light | 65 | library: filter by stage | Ported |  |
| test_e2e_v2-1280-light | 66 | library: filter by assignee; due date shown | Ported |  |
| test_e2e_v2-1280-light | 67 | library: unpublished asset past its due date flagged overdue; due filter | Ported |  |
| test_e2e_v2-1280-light | 68 | results: banner | Ported |  |
| test_e2e_v2-1280-light | 69 | results: empty state explains the export | Ported |  |
| test_e2e_v2-1280-light | 70 | results: zip upload refused with an explanation | Ported |  |
| test_e2e_v2-1280-light | 71 | results: Pages.csv detected | Ported |  |
| test_e2e_v2-1280-light | 72 | results: date range must be confirmed | Ported |  |
| test_e2e_v2-1280-light | 73 | results: dated snapshots metrics/clientId--date--kind, other sites dropped | Ported |  |
| test_e2e_v2-1280-light | 74 | results: data-triggered actions shown | Ported |  |
| test_e2e_v2-1280-light | 75 | results: published asset joined by URL with sparkline | Ported |  |
| test_e2e_v2-1280-light | 76 | results: rewrite title/meta queues a limited revise job | Ported |  |
| test_e2e_v2-1280-light | 77 | results: limited revise left the body unchanged | Ported |  |
| test_e2e_v2-1280-light | 78 | results: query export detected | Ported |  |
| test_e2e_v2-1280-light | 79 | results: queries join and cannibalisation with both URLs | Ported |  |
| test_e2e_v2-1280-light | 80 | AI checks: plain statement; prompts seeded from keywords | Ported |  |
| test_e2e_v2-1280-light | 81 | AI checks: mention rate per engine | Ported |  |
| test_e2e_v2-1280-light | 82 | AI checks: log stored on audits/{clientId} | Ported |  |
| test_e2e_v2-1280-light | 83 | links tab: suggestions per asset | Ported |  |
| test_e2e_v2-1280-light | 84 | technical: items pre-filled from snapshots | Ported |  |
| test_e2e_v2-1280-light | 85 | technical: status stored on audits/{clientId} | Ported |  |
| test_e2e_v2-1280-light | 86 | batch export: JSON, Markdown, CSV manifest | Ported |  |
| test_e2e_v2-1280-light | 87 | batch export: CSV manifest header | Ported |  |
| test_e2e_v2-1280-light | 88 | pages and metrics persist after reload | Ported |  |
| test_e2e_v2-1280-light | 89 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 128 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_v2-1280-light | 90 | no page-level horizontal overflow | Ported |  |
| test_e2e_v2-375-light | 1 | client imported | Ported |  |
| test_e2e_v2-375-light | 2 | site pages: the cannot-open-websites note | Ported |  |
| test_e2e_v2-375-light | 3 | site pages: every existing page listed before any snapshot | Ported |  |
| test_e2e_v2-375-light | 4 | site pages: 'no snapshot' shown | Ported |  |
| test_e2e_v2-375-light | 5 | capture: extraction shown for correction (title, noindex) | Ported |  |
| test_e2e_v2-375-light | 6 | capture: body text and outline extracted | Ported |  |
| test_e2e_v2-375-light | 7 | capture: snapshot saved as pages/monetize-brands--service-meta-ads | Ported |  |
| test_e2e_v2-375-light | 8 | capture: doc has every spec field | Ported |  |
| test_e2e_v2-375-light | 9 | capture: page facts appended to the profile's site text | Ported |  |
| test_e2e_v2-375-light | 10 | site pages: high findings counted (3) | Ported |  |
| test_e2e_v2-375-light | 11 | audit: findings with fixes in the snapshot view | Ported |  |
| test_e2e_v2-375-light | 12 | hostile: nothing executed, no handler/iframe/script/img reached the live DOM | Ported |  |
| test_e2e_v2-375-light | 13 | hostile: literal markup shown as text | Ported |  |
| test_e2e_v2-375-light | 14 | bulk: URL guessed from canonical; blank when unknown | Ported |  |
| test_e2e_v2-375-light | 15 | bulk: two uploaded pages saved | Ported |  |
| test_e2e_v2-375-light | 16 | overlap set by hand | Ported |  |
| test_e2e_v2-375-light | 17 | decision 'improve' queues an improve job directly when a snapshot exists | Ported |  |
| test_e2e_v2-375-light | 18 | decision stored on the keyword | Ported |  |
| test_e2e_v2-375-light | 19 | no snapshot: capture dialog opens first with the URL | Ported |  |
| test_e2e_v2-375-light | 20 | improve job queued after the capture is saved | Ported |  |
| test_e2e_v2-375-light | 21 | paste-text snapshot saved | Ported |  |
| test_e2e_v2-375-light | 22 | new-page decision requires a reason | Ported |  |
| test_e2e_v2-375-light | 23 | new-page reason stored | Ported |  |
| test_e2e_v2-375-light | 24 | run: improve pipeline steps shown 'Brief\nReview existing page\nRewrite\nReview 1 (running)\nRevise 1\nReview 2\nRevise 2\nReview 3\nRevise  | Ported |  |
| test_e2e_v2-375-light | 25 | improve asset: kind, sourcePageId, sourceSnapshotAt | Ported |  |
| test_e2e_v2-375-light | 26 | improve asset: Before = existing page review 5.2, After 9.2 | Ported |  |
| test_e2e_v2-375-light | 27 | improve: slug kept; change listed as a 301 recommendation, not applied | Ported |  |
| test_e2e_v2-375-light | 28 | improve: changes from the reviser plus page-computed fallback | Ported |  |
| test_e2e_v2-375-light | 29 | improve: original page stored on the asset | Ported |  |
| test_e2e_v2-375-light | 30 | second improve job done; keyword marked done | Ported |  |
| test_e2e_v2-375-light | 31 | Changes tab: before/after for title, meta, H1, outline | Ported |  |
| test_e2e_v2-375-light | 32 | Changes tab: word-level body diff | Ported |  |
| test_e2e_v2-375-light | 33 | Changes tab: slug recommendation and why-list | Ported |  |
| test_e2e_v2-375-light | 34 | scorecard labels the existing-page review | Ported |  |
| test_e2e_v2-375-light | 35 | import: KP UTF-16 file read, columns auto-mapped | Ported |  |
| test_e2e_v2-375-light | 36 | import: metrics merged onto existing keyword | Ported |  |
| test_e2e_v2-375-light | 37 | import: new keyword added with source import | Ported |  |
| test_e2e_v2-375-light | 38 | import: Ahrefs ranking 5-20 sets the overlap to the ranking URL | Ported |  |
| test_e2e_v2-375-light | 39 | keywords: v2 disclaimer | Ported |  |
| test_e2e_v2-375-light | 40 | keywords: sortable by volume (desc first) -> new keyword from planner | Ported |  |
| test_e2e_v2-375-light | 41 | keywords: opportunity hint with tooltip | Ported |  |
| test_e2e_v2-375-light | 42 | SERP: plain Open Google link | Ported |  |
| test_e2e_v2-375-light | 43 | SERP: notes stored on the keyword | Ported |  |
| test_e2e_v2-375-light | 44 | SERP: verdict shown in the table | Ported |  |
| test_e2e_v2-375-light | 45 | settings: extra criterion saved | Ported |  |
| test_e2e_v2-375-light | 46 | settings: four built-in asset types listed | Ported |  |
| test_e2e_v2-375-light | 47 | settings: custom type stored case-study | Ported |  |
| test_e2e_v2-375-light | 48 | settings: built-in edited | Ported |  |
| test_e2e_v2-375-light | 49 | settings: reset built-in to default | Ported |  |
| test_e2e_v2-375-light | 50 | settings: client overrides stored | Ported |  |
| test_e2e_v2-375-light | 51 | settings: fixed guardrails shown read-only | Ported |  |
| test_e2e_v2-375-light | 52 | exact prompt: custom type, client override, job instructions, CTA | Ported |  |
| test_e2e_v2-375-light | 53 | exact prompt: reviewer includes the extra criterion | Ported |  |
| test_e2e_v2-375-light | 54 | custom type job ran; instructions stored on the asset (passed) | Ported |  |
| test_e2e_v2-375-light | 55 | extra criterion scored and stored with its name | Ported |  |
| test_e2e_v2-375-light | 56 | custom type (checks: none) skipped keyword placement lint | Ported |  |
| test_e2e_v2-375-light | 57 | scorecard shows the extra criterion column | Ported |  |
| test_e2e_v2-375-light | 58 | revise with instructions: one revise + one review, history continues | Ported |  |
| test_e2e_v2-375-light | 59 | workflow: approved, assignee, due date stored | Ported |  |
| test_e2e_v2-375-light | 60 | publish: URL required, filled from website + slug, publishedAt set | Ported |  |
| test_e2e_v2-375-light | 61 | publish: URL editable | Ported |  |
| test_e2e_v2-375-light | 62 | export tab: publishing checklist | Ported |  |
| test_e2e_v2-375-light | 63 | export tab: copy for WordPress / GoHighLevel-Webflow | Ported |  |
| test_e2e_v2-375-light | 64 | library: stage counts '2\ndraft\n0\nreviewed\n0\napproved\n1\npublished' | Ported |  |
| test_e2e_v2-375-light | 65 | library: filter by stage | Ported |  |
| test_e2e_v2-375-light | 66 | library: filter by assignee; due date shown | Ported |  |
| test_e2e_v2-375-light | 67 | library: unpublished asset past its due date flagged overdue; due filter | Ported |  |
| test_e2e_v2-375-light | 68 | results: banner | Ported |  |
| test_e2e_v2-375-light | 69 | results: empty state explains the export | Ported |  |
| test_e2e_v2-375-light | 70 | results: zip upload refused with an explanation | Ported |  |
| test_e2e_v2-375-light | 71 | results: Pages.csv detected | Ported |  |
| test_e2e_v2-375-light | 72 | results: date range must be confirmed | Ported |  |
| test_e2e_v2-375-light | 73 | results: dated snapshots metrics/clientId--date--kind, other sites dropped | Ported |  |
| test_e2e_v2-375-light | 74 | results: data-triggered actions shown | Ported |  |
| test_e2e_v2-375-light | 75 | results: published asset joined by URL with sparkline | Ported |  |
| test_e2e_v2-375-light | 76 | results: rewrite title/meta queues a limited revise job | Ported |  |
| test_e2e_v2-375-light | 77 | results: limited revise left the body unchanged | Ported |  |
| test_e2e_v2-375-light | 78 | results: query export detected | Ported |  |
| test_e2e_v2-375-light | 79 | results: queries join and cannibalisation with both URLs | Ported |  |
| test_e2e_v2-375-light | 80 | AI checks: plain statement; prompts seeded from keywords | Ported |  |
| test_e2e_v2-375-light | 81 | AI checks: mention rate per engine | Ported |  |
| test_e2e_v2-375-light | 82 | AI checks: log stored on audits/{clientId} | Ported |  |
| test_e2e_v2-375-light | 83 | links tab: suggestions per asset | Ported |  |
| test_e2e_v2-375-light | 84 | technical: items pre-filled from snapshots | Ported |  |
| test_e2e_v2-375-light | 85 | technical: status stored on audits/{clientId} | Ported |  |
| test_e2e_v2-375-light | 86 | batch export: JSON, Markdown, CSV manifest | Ported |  |
| test_e2e_v2-375-light | 87 | batch export: CSV manifest header | Ported |  |
| test_e2e_v2-375-light | 88 | 390: nav collapsed behind the Menu button | Ported |  |
| test_e2e_v2-375-light | 89 | 390: menu opens | Ported |  |
| test_e2e_v2-375-light | 90 | 390: menu closes after navigating | Ported |  |
| test_e2e_v2-375-light | 91 | pages and metrics persist after reload | Ported |  |
| test_e2e_v2-375-light | 92 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 130 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_v2-375-light | 93 | no page-level horizontal overflow | Ported |  |
| test_e2e_v2-1280-dark | 1 | client imported | Ported |  |
| test_e2e_v2-1280-dark | 2 | site pages: the cannot-open-websites note | Ported |  |
| test_e2e_v2-1280-dark | 3 | site pages: every existing page listed before any snapshot | Ported |  |
| test_e2e_v2-1280-dark | 4 | site pages: 'no snapshot' shown | Ported |  |
| test_e2e_v2-1280-dark | 5 | capture: extraction shown for correction (title, noindex) | Ported |  |
| test_e2e_v2-1280-dark | 6 | capture: body text and outline extracted | Ported |  |
| test_e2e_v2-1280-dark | 7 | capture: snapshot saved as pages/monetize-brands--service-meta-ads | Ported |  |
| test_e2e_v2-1280-dark | 8 | capture: doc has every spec field | Ported |  |
| test_e2e_v2-1280-dark | 9 | capture: page facts appended to the profile's site text | Ported |  |
| test_e2e_v2-1280-dark | 10 | site pages: high findings counted (3) | Ported |  |
| test_e2e_v2-1280-dark | 11 | audit: findings with fixes in the snapshot view | Ported |  |
| test_e2e_v2-1280-dark | 12 | hostile: nothing executed, no handler/iframe/script/img reached the live DOM | Ported |  |
| test_e2e_v2-1280-dark | 13 | hostile: literal markup shown as text | Ported |  |
| test_e2e_v2-1280-dark | 14 | bulk: URL guessed from canonical; blank when unknown | Ported |  |
| test_e2e_v2-1280-dark | 15 | bulk: two uploaded pages saved | Ported |  |
| test_e2e_v2-1280-dark | 16 | overlap set by hand | Ported |  |
| test_e2e_v2-1280-dark | 17 | decision 'improve' queues an improve job directly when a snapshot exists | Ported |  |
| test_e2e_v2-1280-dark | 18 | decision stored on the keyword | Ported |  |
| test_e2e_v2-1280-dark | 19 | no snapshot: capture dialog opens first with the URL | Ported |  |
| test_e2e_v2-1280-dark | 20 | improve job queued after the capture is saved | Ported |  |
| test_e2e_v2-1280-dark | 21 | paste-text snapshot saved | Ported |  |
| test_e2e_v2-1280-dark | 22 | new-page decision requires a reason | Ported |  |
| test_e2e_v2-1280-dark | 23 | new-page reason stored | Ported |  |
| test_e2e_v2-1280-dark | 24 | run: improve pipeline steps shown 'Brief\nReview existing page\nRewrite\nReview 1 (running)\nRevise 1\nReview 2\nRevise 2\nReview 3\nRevise  | Ported |  |
| test_e2e_v2-1280-dark | 25 | improve asset: kind, sourcePageId, sourceSnapshotAt | Ported |  |
| test_e2e_v2-1280-dark | 26 | improve asset: Before = existing page review 5.2, After 9.2 | Ported |  |
| test_e2e_v2-1280-dark | 27 | improve: slug kept; change listed as a 301 recommendation, not applied | Ported |  |
| test_e2e_v2-1280-dark | 28 | improve: changes from the reviser plus page-computed fallback | Ported |  |
| test_e2e_v2-1280-dark | 29 | improve: original page stored on the asset | Ported |  |
| test_e2e_v2-1280-dark | 30 | second improve job done; keyword marked done | Ported |  |
| test_e2e_v2-1280-dark | 31 | Changes tab: before/after for title, meta, H1, outline | Ported |  |
| test_e2e_v2-1280-dark | 32 | Changes tab: word-level body diff | Ported |  |
| test_e2e_v2-1280-dark | 33 | Changes tab: slug recommendation and why-list | Ported |  |
| test_e2e_v2-1280-dark | 34 | scorecard labels the existing-page review | Ported |  |
| test_e2e_v2-1280-dark | 35 | import: KP UTF-16 file read, columns auto-mapped | Ported |  |
| test_e2e_v2-1280-dark | 36 | import: metrics merged onto existing keyword | Ported |  |
| test_e2e_v2-1280-dark | 37 | import: new keyword added with source import | Ported |  |
| test_e2e_v2-1280-dark | 38 | import: Ahrefs ranking 5-20 sets the overlap to the ranking URL | Ported |  |
| test_e2e_v2-1280-dark | 39 | keywords: v2 disclaimer | Ported |  |
| test_e2e_v2-1280-dark | 40 | keywords: sortable by volume (desc first) -> new keyword from planner | Ported |  |
| test_e2e_v2-1280-dark | 41 | keywords: opportunity hint with tooltip | Ported |  |
| test_e2e_v2-1280-dark | 42 | SERP: plain Open Google link | Ported |  |
| test_e2e_v2-1280-dark | 43 | SERP: notes stored on the keyword | Ported |  |
| test_e2e_v2-1280-dark | 44 | SERP: verdict shown in the table | Ported |  |
| test_e2e_v2-1280-dark | 45 | settings: extra criterion saved | Ported |  |
| test_e2e_v2-1280-dark | 46 | settings: four built-in asset types listed | Ported |  |
| test_e2e_v2-1280-dark | 47 | settings: custom type stored case-study | Ported |  |
| test_e2e_v2-1280-dark | 48 | settings: built-in edited | Ported |  |
| test_e2e_v2-1280-dark | 49 | settings: reset built-in to default | Ported |  |
| test_e2e_v2-1280-dark | 50 | settings: client overrides stored | Ported |  |
| test_e2e_v2-1280-dark | 51 | settings: fixed guardrails shown read-only | Ported |  |
| test_e2e_v2-1280-dark | 52 | exact prompt: custom type, client override, job instructions, CTA | Ported |  |
| test_e2e_v2-1280-dark | 53 | exact prompt: reviewer includes the extra criterion | Ported |  |
| test_e2e_v2-1280-dark | 54 | custom type job ran; instructions stored on the asset (passed) | Ported |  |
| test_e2e_v2-1280-dark | 55 | extra criterion scored and stored with its name | Ported |  |
| test_e2e_v2-1280-dark | 56 | custom type (checks: none) skipped keyword placement lint | Ported |  |
| test_e2e_v2-1280-dark | 57 | scorecard shows the extra criterion column | Ported |  |
| test_e2e_v2-1280-dark | 58 | revise with instructions: one revise + one review, history continues | Ported |  |
| test_e2e_v2-1280-dark | 59 | workflow: approved, assignee, due date stored | Ported |  |
| test_e2e_v2-1280-dark | 60 | publish: URL required, filled from website + slug, publishedAt set | Ported |  |
| test_e2e_v2-1280-dark | 61 | publish: URL editable | Ported |  |
| test_e2e_v2-1280-dark | 62 | export tab: publishing checklist | Ported |  |
| test_e2e_v2-1280-dark | 63 | export tab: copy for WordPress / GoHighLevel-Webflow | Ported |  |
| test_e2e_v2-1280-dark | 64 | library: stage counts '2\ndraft\n0\nreviewed\n0\napproved\n1\npublished' | Ported |  |
| test_e2e_v2-1280-dark | 65 | library: filter by stage | Ported |  |
| test_e2e_v2-1280-dark | 66 | library: filter by assignee; due date shown | Ported |  |
| test_e2e_v2-1280-dark | 67 | library: unpublished asset past its due date flagged overdue; due filter | Ported |  |
| test_e2e_v2-1280-dark | 68 | results: banner | Ported |  |
| test_e2e_v2-1280-dark | 69 | results: empty state explains the export | Ported |  |
| test_e2e_v2-1280-dark | 70 | results: zip upload refused with an explanation | Ported |  |
| test_e2e_v2-1280-dark | 71 | results: Pages.csv detected | Ported |  |
| test_e2e_v2-1280-dark | 72 | results: date range must be confirmed | Ported |  |
| test_e2e_v2-1280-dark | 73 | results: dated snapshots metrics/clientId--date--kind, other sites dropped | Ported |  |
| test_e2e_v2-1280-dark | 74 | results: data-triggered actions shown | Ported |  |
| test_e2e_v2-1280-dark | 75 | results: published asset joined by URL with sparkline | Ported |  |
| test_e2e_v2-1280-dark | 76 | results: rewrite title/meta queues a limited revise job | Ported |  |
| test_e2e_v2-1280-dark | 77 | results: limited revise left the body unchanged | Ported |  |
| test_e2e_v2-1280-dark | 78 | results: query export detected | Ported |  |
| test_e2e_v2-1280-dark | 79 | results: queries join and cannibalisation with both URLs | Ported |  |
| test_e2e_v2-1280-dark | 80 | AI checks: plain statement; prompts seeded from keywords | Ported |  |
| test_e2e_v2-1280-dark | 81 | AI checks: mention rate per engine | Ported |  |
| test_e2e_v2-1280-dark | 82 | AI checks: log stored on audits/{clientId} | Ported |  |
| test_e2e_v2-1280-dark | 83 | links tab: suggestions per asset | Ported |  |
| test_e2e_v2-1280-dark | 84 | technical: items pre-filled from snapshots | Ported |  |
| test_e2e_v2-1280-dark | 85 | technical: status stored on audits/{clientId} | Ported |  |
| test_e2e_v2-1280-dark | 86 | batch export: JSON, Markdown, CSV manifest | Ported |  |
| test_e2e_v2-1280-dark | 87 | batch export: CSV manifest header | Ported |  |
| test_e2e_v2-1280-dark | 88 | pages and metrics persist after reload | Ported |  |
| test_e2e_v2-1280-dark | 89 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 128 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_v2-1280-dark | 90 | no page-level horizontal overflow | Ported |  |
| test_e2e_v2-375-dark | 1 | client imported | Ported |  |
| test_e2e_v2-375-dark | 2 | site pages: the cannot-open-websites note | Ported |  |
| test_e2e_v2-375-dark | 3 | site pages: every existing page listed before any snapshot | Ported |  |
| test_e2e_v2-375-dark | 4 | site pages: 'no snapshot' shown | Ported |  |
| test_e2e_v2-375-dark | 5 | capture: extraction shown for correction (title, noindex) | Ported |  |
| test_e2e_v2-375-dark | 6 | capture: body text and outline extracted | Ported |  |
| test_e2e_v2-375-dark | 7 | capture: snapshot saved as pages/monetize-brands--service-meta-ads | Ported |  |
| test_e2e_v2-375-dark | 8 | capture: doc has every spec field | Ported |  |
| test_e2e_v2-375-dark | 9 | capture: page facts appended to the profile's site text | Ported |  |
| test_e2e_v2-375-dark | 10 | site pages: high findings counted (3) | Ported |  |
| test_e2e_v2-375-dark | 11 | audit: findings with fixes in the snapshot view | Ported |  |
| test_e2e_v2-375-dark | 12 | hostile: nothing executed, no handler/iframe/script/img reached the live DOM | Ported |  |
| test_e2e_v2-375-dark | 13 | hostile: literal markup shown as text | Ported |  |
| test_e2e_v2-375-dark | 14 | bulk: URL guessed from canonical; blank when unknown | Ported |  |
| test_e2e_v2-375-dark | 15 | bulk: two uploaded pages saved | Ported |  |
| test_e2e_v2-375-dark | 16 | overlap set by hand | Ported |  |
| test_e2e_v2-375-dark | 17 | decision 'improve' queues an improve job directly when a snapshot exists | Ported |  |
| test_e2e_v2-375-dark | 18 | decision stored on the keyword | Ported |  |
| test_e2e_v2-375-dark | 19 | no snapshot: capture dialog opens first with the URL | Ported |  |
| test_e2e_v2-375-dark | 20 | improve job queued after the capture is saved | Ported |  |
| test_e2e_v2-375-dark | 21 | paste-text snapshot saved | Ported |  |
| test_e2e_v2-375-dark | 22 | new-page decision requires a reason | Ported |  |
| test_e2e_v2-375-dark | 23 | new-page reason stored | Ported |  |
| test_e2e_v2-375-dark | 24 | run: improve pipeline steps shown 'Brief\nReview existing page\nRewrite\nReview 1 (running)\nRevise 1\nReview 2\nRevise 2\nReview 3\nRevise  | Ported |  |
| test_e2e_v2-375-dark | 25 | improve asset: kind, sourcePageId, sourceSnapshotAt | Ported |  |
| test_e2e_v2-375-dark | 26 | improve asset: Before = existing page review 5.2, After 9.2 | Ported |  |
| test_e2e_v2-375-dark | 27 | improve: slug kept; change listed as a 301 recommendation, not applied | Ported |  |
| test_e2e_v2-375-dark | 28 | improve: changes from the reviser plus page-computed fallback | Ported |  |
| test_e2e_v2-375-dark | 29 | improve: original page stored on the asset | Ported |  |
| test_e2e_v2-375-dark | 30 | second improve job done; keyword marked done | Ported |  |
| test_e2e_v2-375-dark | 31 | Changes tab: before/after for title, meta, H1, outline | Ported |  |
| test_e2e_v2-375-dark | 32 | Changes tab: word-level body diff | Ported |  |
| test_e2e_v2-375-dark | 33 | Changes tab: slug recommendation and why-list | Ported |  |
| test_e2e_v2-375-dark | 34 | scorecard labels the existing-page review | Ported |  |
| test_e2e_v2-375-dark | 35 | import: KP UTF-16 file read, columns auto-mapped | Ported |  |
| test_e2e_v2-375-dark | 36 | import: metrics merged onto existing keyword | Ported |  |
| test_e2e_v2-375-dark | 37 | import: new keyword added with source import | Ported |  |
| test_e2e_v2-375-dark | 38 | import: Ahrefs ranking 5-20 sets the overlap to the ranking URL | Ported |  |
| test_e2e_v2-375-dark | 39 | keywords: v2 disclaimer | Ported |  |
| test_e2e_v2-375-dark | 40 | keywords: sortable by volume (desc first) -> new keyword from planner | Ported |  |
| test_e2e_v2-375-dark | 41 | keywords: opportunity hint with tooltip | Ported |  |
| test_e2e_v2-375-dark | 42 | SERP: plain Open Google link | Ported |  |
| test_e2e_v2-375-dark | 43 | SERP: notes stored on the keyword | Ported |  |
| test_e2e_v2-375-dark | 44 | SERP: verdict shown in the table | Ported |  |
| test_e2e_v2-375-dark | 45 | settings: extra criterion saved | Ported |  |
| test_e2e_v2-375-dark | 46 | settings: four built-in asset types listed | Ported |  |
| test_e2e_v2-375-dark | 47 | settings: custom type stored case-study | Ported |  |
| test_e2e_v2-375-dark | 48 | settings: built-in edited | Ported |  |
| test_e2e_v2-375-dark | 49 | settings: reset built-in to default | Ported |  |
| test_e2e_v2-375-dark | 50 | settings: client overrides stored | Ported |  |
| test_e2e_v2-375-dark | 51 | settings: fixed guardrails shown read-only | Ported |  |
| test_e2e_v2-375-dark | 52 | exact prompt: custom type, client override, job instructions, CTA | Ported |  |
| test_e2e_v2-375-dark | 53 | exact prompt: reviewer includes the extra criterion | Ported |  |
| test_e2e_v2-375-dark | 54 | custom type job ran; instructions stored on the asset (passed) | Ported |  |
| test_e2e_v2-375-dark | 55 | extra criterion scored and stored with its name | Ported |  |
| test_e2e_v2-375-dark | 56 | custom type (checks: none) skipped keyword placement lint | Ported |  |
| test_e2e_v2-375-dark | 57 | scorecard shows the extra criterion column | Ported |  |
| test_e2e_v2-375-dark | 58 | revise with instructions: one revise + one review, history continues | Ported |  |
| test_e2e_v2-375-dark | 59 | workflow: approved, assignee, due date stored | Ported |  |
| test_e2e_v2-375-dark | 60 | publish: URL required, filled from website + slug, publishedAt set | Ported |  |
| test_e2e_v2-375-dark | 61 | publish: URL editable | Ported |  |
| test_e2e_v2-375-dark | 62 | export tab: publishing checklist | Ported |  |
| test_e2e_v2-375-dark | 63 | export tab: copy for WordPress / GoHighLevel-Webflow | Ported |  |
| test_e2e_v2-375-dark | 64 | library: stage counts '2\ndraft\n0\nreviewed\n0\napproved\n1\npublished' | Ported |  |
| test_e2e_v2-375-dark | 65 | library: filter by stage | Ported |  |
| test_e2e_v2-375-dark | 66 | library: filter by assignee; due date shown | Ported |  |
| test_e2e_v2-375-dark | 67 | library: unpublished asset past its due date flagged overdue; due filter | Ported |  |
| test_e2e_v2-375-dark | 68 | results: banner | Ported |  |
| test_e2e_v2-375-dark | 69 | results: empty state explains the export | Ported |  |
| test_e2e_v2-375-dark | 70 | results: zip upload refused with an explanation | Ported |  |
| test_e2e_v2-375-dark | 71 | results: Pages.csv detected | Ported |  |
| test_e2e_v2-375-dark | 72 | results: date range must be confirmed | Ported |  |
| test_e2e_v2-375-dark | 73 | results: dated snapshots metrics/clientId--date--kind, other sites dropped | Ported |  |
| test_e2e_v2-375-dark | 74 | results: data-triggered actions shown | Ported |  |
| test_e2e_v2-375-dark | 75 | results: published asset joined by URL with sparkline | Ported |  |
| test_e2e_v2-375-dark | 76 | results: rewrite title/meta queues a limited revise job | Ported |  |
| test_e2e_v2-375-dark | 77 | results: limited revise left the body unchanged | Ported |  |
| test_e2e_v2-375-dark | 78 | results: query export detected | Ported |  |
| test_e2e_v2-375-dark | 79 | results: queries join and cannibalisation with both URLs | Ported |  |
| test_e2e_v2-375-dark | 80 | AI checks: plain statement; prompts seeded from keywords | Ported |  |
| test_e2e_v2-375-dark | 81 | AI checks: mention rate per engine | Ported |  |
| test_e2e_v2-375-dark | 82 | AI checks: log stored on audits/{clientId} | Ported |  |
| test_e2e_v2-375-dark | 83 | links tab: suggestions per asset | Ported |  |
| test_e2e_v2-375-dark | 84 | technical: items pre-filled from snapshots | Ported |  |
| test_e2e_v2-375-dark | 85 | technical: status stored on audits/{clientId} | Ported |  |
| test_e2e_v2-375-dark | 86 | batch export: JSON, Markdown, CSV manifest | Ported |  |
| test_e2e_v2-375-dark | 87 | batch export: CSV manifest header | Ported |  |
| test_e2e_v2-375-dark | 88 | 390: nav collapsed behind the Menu button | Ported |  |
| test_e2e_v2-375-dark | 89 | 390: menu opens | Ported |  |
| test_e2e_v2-375-dark | 90 | 390: menu closes after navigating | Ported |  |
| test_e2e_v2-375-dark | 91 | pages and metrics persist after reload | Ported |  |
| test_e2e_v2-375-dark | 92 | zero console errors / native dialogs / network | Replaced | The v2 page made no network requests; the server page must talk to its own API. All 130 recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts "raised no page errors". |
| test_e2e_v2-375-dark | 93 | no page-level horizontal overflow | Ported |  |
