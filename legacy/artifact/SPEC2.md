# SEO Asset Machine v2 — build spec

You are extending an existing, working, published tool. Read first: `/home/claude/machine/SPEC.md` (v1 spec, all
platform rules in section 1 and the addendum in section 9 still apply in full), the sources in
`/home/claude/machine/src/` with `src/build.py` (edit the sources, rebuild `index.html`), and the tests in
`/home/claude/machine/tests/`. Keep every v1 behaviour and every existing db document readable (a client doc
and asset docs already exist in production; new fields must be optional with defaults; never rename or drop
existing fields). Keep all existing tests passing and add tests for everything below.

Owner's request, restated: the tool should work the way a senior SEO works. That means it must be able to
(a) pull in an existing page and improve it instead of only writing new ones, (b) be customised without code,
(c) take in real market data, and (d) track what happened after publishing. The page still cannot fetch other
websites or call Google; do not fake any of that. Where data has to come from outside, the tool takes a paste,
a file, or a snapshot written into its database, and says so plainly.

Capabilities declared stay exactly: sample, db, user, downloads. Do NOT use the `mcp` capability in this
version (connector wiring comes later, once the owner chooses a data provider). File inputs and drag-and-drop
work without any capability.

## A. Page snapshots and the Page Improver (highest priority)

### A1. Snapshots — collection `pages/{pageId}`
Doc shape (plain JSON):
`{clientId, url, title, metaDescription, h1, headings:[{level:2|3, text}], text (body text, paragraphs
separated by blank lines, headings as markdown #/##/###, max 20,000 chars), wordCount, schemaTypes:[string],
internalLinks:[{anchor, href}], images:[{alt}], capturedAt (ISO), source:"paste-html"|"paste-text"|"upload"|
"claude-chat", note}`. `pageId` = clientId + "--" + slug of the URL path ("home" for "/"), max 150 chars.
Snapshots with source "claude-chat" are written from outside the page (by Claude in a chat that fetched the
live site); the page must render them like any other.

### A2. "Site pages" view (#pages) per client
Table of every URL in the client's `existingPages` plus any snapshot not in that list: URL, title, H1, words,
snapshot date + source (or "no snapshot"), target keyword(s) mapped to it (see A4), actions: Capture / Update,
View, Improve, Remove snapshot. A note at the top: "This tool cannot open websites. Capture a page by pasting
its HTML or text, or uploading the saved .html file. In a Claude chat you can also ask Claude to fetch a
client's pages and load them here."
Capture dialog: URL field + three tabs:
- Paste HTML (View Source -> copy) and Upload .html: parse with `new DOMParser().parseFromString(html,
  "text/html")` (the parsed document is inert: never insert it into the live DOM, never innerHTML it). Extract:
  `<title>`, meta description, canonical, first h1, h2/h3 outline, main body text (prefer `<main>`/`<article>`,
  else body minus nav/header/footer/aside/script/style/noscript/form), word count, JSON-LD `@type`s (parse each
  `script[type="application/ld+json"]` with try/catch, including `@graph`), internal links (same host as URL),
  image alts, and whether robots meta says noindex. Show the extraction for the user to correct before saving.
- Paste text: user pastes visible copy; user fills title/meta/H1 by hand (optional).
Bulk capture: accept several .html files at once; each asks for (or guesses from canonical/og:url) its URL.
Also on capture, offer "add this page's facts to the client profile's site text" (append, with size cap).

### A3. Instant on-page audit of a snapshot (pure JS, no AI call)
Reuse and extend the lint: title/meta lengths, one H1, heading order, thin content (< 250 words), title==H1
mismatch in intent is not checkable in JS so skip, missing meta description, noindex present, no JSON-LD or
no LocalBusiness/Organization type, retired schema types present (FAQPage/HowTo), self-serving review markup,
images without alt, fewer than 2 internal links, slogan-style headings (heading contains none of the client's
service/area/industry words), duplicate H2 sets across the client's snapshots (same H2 list on 3+ pages =
"templated headings", high), near-duplicate body between snapshots (the existing shingle check), and the
banned-phrase/em-dash/contrast checks. Each finding has severity and a one-line fix. The Site pages table
shows the count of high findings per page.

### A4. Improve job (new job kind `improve`, runs in the same queue)
Inputs: a snapshot, a target keyword (chosen, or "keep current focus" where the tool asks the reviewer to
infer the page's current target query), and optional extra instructions. Pipeline:
1. Review the EXISTING page as it is (same reviewer prompt and rubric, with the instant-audit findings
   appended). This score is "Before".
2. Rewrite with a dedicated prompt: preserve every true fact, number, name and claim on the existing page
   (facts on the existing page count as allowed facts alongside the client profile, but the writer marks
   nothing new as fact); keep what already works; keep the URL slug unless it is broken (changing URLs loses
   rankings, so slug changes are listed as a recommendation with "needs a 301 redirect", never silently
   applied); fix what the review and audit found; restructure to the asset type that fits (landing by
   default; user can pick).
3. Normal review/revise loop to the target score. "After" = final review.
Output = a normal asset doc with `kind:"improve"`, `sourcePageId`, `sourceSnapshotAt`, plus `changes:
[{area:"title"|"meta"|"h1"|"headings"|"body"|"schema"|"links", before, after, why}]` (requested from the
reviser's final output as an extra delimiter field `changes`, and for title/meta/H1/heading outline computed
by the page itself as a fallback). Library gets a "Changes" tab: before/after table for title, meta, H1 and
heading outline, a word-level diff of the body (implement a simple LCS word diff; cap at 6,000 words, fall
back to paragraph-level), and the why-list.

### A5. Overlap decisions in the Keywords view
Where a keyword has `cannibalizes` (an existing page URL) or `sameIntentAs`, the row shows a decision control
with three choices, stored on the keyword as `decision`: **Improve the existing page for this keyword**
(queues an `improve` job; if that URL has no snapshot, opens the capture dialog first and queues after
saving) / **Create a new page anyway** (requires a one-line reason, stored, shown in the Library) /
**Skip this keyword**. Also allow the user to set or clear the overlap by hand (pick any existing page URL),
because the suggester can be wrong in both directions. Keywords mapped to a page appear in the Site pages
table for that page.

## B. Customisation without code (#settings; replaces the house-settings part of the Playbook view)

Stored in `settings/house` (existing doc; add fields) and per client on the client doc under `overrides`.
- **Asset types are data.** The four built-ins become default records `{id, name, description, instructions
  (the type-specific part of the writer prompt), fields: which of titleTag/metaDescription/slug/h1/
  internalLinks/images/schema it outputs, schemaTypes, wordRange:[min,max], lintProfile:"landing"|"article"|
  "none"}`. The user can edit a built-in (with "Reset to default"), duplicate it, and create new types (for
  example: service-area page, case study, comparison page, About page, press release, email, video script).
  The pipeline, lint and library must work off these records. Custom types use lintProfile "none" unless set.
- **Prompt layers, each editable with reset:** house writer rules, house reviewer prompt (exists), banned
  phrases (exists), and up to 3 extra review criteria `{name, description}` that are scored 1-10 alongside the
  five built-in ones and included in the mean. Show the fully assembled prompt for any job in a read-only
  "View the exact prompt" dialog so the team can see what a change does.
- **Per-client overrides:** extra writer instructions, extra reviewer instructions, target score, max rounds,
  client banned phrases (exists), default CTA text and CTA URL, preferred asset type.
- **Per-job instructions:** a free-text box when queueing ("extra instructions for this job"), stored on the
  asset.
- **Free-form revise:** on any asset, "Revise with instructions" — the user types what to change; one revise
  call + one review; score history continues.
- **Guardrails stay fixed and say so in the UI:** the no-invented-facts rule, the `[ADD: ...]` placeholder
  rule, the read-and-fact-checked publish gate and the no-review-markup rule cannot be edited away; custom
  instructions are appended after them with a sentence saying the fixed rules win on conflict.
- Export / import all settings as JSON.

## C. Real market data in (Keywords view)

- **Import keyword data**: paste or upload CSV/TSV exported from Google Ads Keyword Planner, Google Search
  Console (Queries), Ahrefs, Semrush or Ubersuggest. Write a tolerant CSV parser (quotes, commas, tabs, BOM,
  UTF-16 Keyword Planner exports with leading title rows). Column mapping step: auto-detect by header name
  (keyword/query/"top queries", volume/"avg. monthly searches"/"search volume", difficulty/KD, CPC/"top of
  page bid", clicks, impressions, position, URL) with manual override. Merge onto existing keywords by
  normalised text; new ones are added as `source:"import"`. Store `metrics:{volume, difficulty, cpc, clicks,
  impressions, position, rankingUrl, source, importedAt}`.
- Table gains sortable columns for those metrics and an "Opportunity" hint computed in JS and explained in a
  tooltip: e.g. already ranking 5-20 with impressions = "improve the ranking page" (and sets the overlap to
  that URL); no data = "unknown, check manually"; high difficulty for a new site = "later". Keep the course
  rule visible: low or missing volume is not a reason to skip a bottom-of-funnel keyword.
- **SERP check notes**: per keyword, a small form the team fills after looking at the results page by hand
  (who ranks top 3, are they targeting the phrase in title/URL, result type: local pack / lists / forums /
  AI Overview present yes/no, verdict go / later / skip). The "Open Google" link is a plain `<a href>` to
  `https://www.google.com/search?q=...`. Stored on the keyword; verdict shown in the table.
- Replace the v1 disclaimer with: "Volume and difficulty appear here only after you import them. Nothing in
  this table is estimated by AI."

## D. Results tracking (#results)

- Each asset gains `publishedUrl`, `publishedAt` (set when "Published" is ticked; URL required then).
- **Import Search Console performance**: upload/paste the Pages and Queries CSV exports (or the zip is not
  supported: say so) with a date-range label the user confirms. Stored as dated snapshots in
  `metrics/{clientId--YYYY-MM-DD--kind}` (kind pages|queries; keep rows for the client's site only; cap 2,000
  rows per snapshot, top by impressions). 
- Results view per client: table of published assets and captured site pages joined to the latest snapshot by
  URL: clicks, impressions, CTR, average position, change vs the previous snapshot, a tiny inline SVG
  sparkline across snapshots, days since published. Queries tab: tracked keywords joined to query data.
- **Actions the data triggers (computed in JS, each with a one-click follow-up):** published 90+ days with
  zero impressions -> "merge or remove" flag; average position 5-20 with impressions -> "Improve this page"
  (queues an improve job; needs a snapshot); high impressions and CTR under 1.5% at position <= 5 -> "rewrite
  title and meta" (queues a revise-with-instructions job limited to title/meta); two of the client's URLs
  receiving impressions for the same query -> "possible cannibalisation" with both URLs.
- **AI answer checks log**: a list of test prompts per client (seeded from tracked keywords, editable), and a
  log form: date, engine (ChatGPT / Google AI Overview / AI Mode / Perplexity / Gemini / Claude / Copilot),
  prompt, was the brand mentioned (yes/no), was the site cited (yes/no), who was recommended instead, notes.
  Summary: mention rate per engine over time. State plainly that these are manual spot checks.
- Empty states explain exactly which export to download and from where in Search Console.
- A banner on Results: "Live tracking needs a data connection (Search Console, Ahrefs or Semrush through a
  Claude connector). Until one is connected, this view shows what you import."

## E. Workflow and output

- Asset status flow: draft -> reviewed (person ticked fact-check) -> approved -> published; assignee (free
  text); due date; filter by these in the Library; counts on the Library header.
- **Internal link map** per client (#library, tab "Links"): from all assets' and snapshots' internalLinks and
  URLs, list orphan pages (no inbound links), hub pages, and for each new asset 3-5 suggested inbound links
  from existing pages (pure JS: keyword-term overlap), so publishing a page also yields "add these links on
  these existing pages".
- **Export**: per asset "Copy for WordPress" (HTML fragment), "Copy for GoHighLevel/Webflow" (same fragment),
  and a publishing checklist text (title, meta, slug, schema, images to make with alt text, internal links to
  add, redirects needed). Batch export of selected assets as one JSON file and one combined Markdown file via
  downloads; and a CSV manifest (keyword, type, url slug, title, meta, scores, status).
- **Technical checklist** per client (#pages, tab "Technical"): KB.audit rendered as a checklist with
  status (pass / fail / not checked), note and date per item, stored on `audits/{clientId}`; items the tool
  can answer from snapshots (schema present, titles unique, noindex) are pre-filled and marked "from
  snapshots".
- Navigation becomes: Clients, Site pages, Keywords, Run, Library, Results, Playbook, Settings. Must remain
  usable at 390 px (collapse nav to a menu).

## F. Quality bar

Same as v1 section 8. In addition: unit tests for the HTML extractor (a realistic page with nav/footer/
JSON-LD @graph/noindex; a hostile page with `<script>`, `<img onerror>`, and a `javascript:` link — confirm
nothing executes and nothing unescaped reaches the DOM), the CSV parser (Keyword Planner UTF-16 with title
rows, Search Console Pages.csv, an Ahrefs export, quoted commas), the word diff, the opportunity rules and the
results joins. End-to-end mock test: capture a snapshot from HTML, see audit findings, queue an improve job
from an overlap decision, run it, open the Changes tab, import keyword CSV and a Search Console CSV, see the
Results actions, create a custom asset type and run it, export. Load a v1-shaped client doc and v1 asset doc
(no new fields) and confirm nothing breaks. Zero console errors with all capabilities null. Screenshots at
1280 and 390, light and dark; look at them.

Report back: file size; tests run and results; every deviation from this spec and why; anything not finished.
If time or complexity forces a cut, cut from the END of this list (E, then D's AI-check log) and say so; A, B
and C must be complete. Do not publish; I will.
