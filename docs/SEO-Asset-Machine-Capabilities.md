# SEO Asset Machine: complete capability reference

**What it is:** an internal tool for Monetize Brands that turns a client profile into SEO and AEO assets. Each asset is drafted, reviewed and scored out of 10 by Claude, checked by automatic rules, revised and re-scored until it hits a target score. It also captures and improves existing pages, imports real keyword and Search Console data, tracks results over time, and manages the path from draft to published.

**Where it lives:** a private Claude artifact page (claude.ai/artifact/DuMTjAYQuzmtiGwWVCYSEX), version 2, published 4 December 2026.

**How this document was written:** from the tool's own source code, not from the plan. Every rule, number and label below is what the code does.

---

## Contents

1. [How it works in one paragraph](#1-how-it-works-in-one-paragraph)
2. [Where it runs and what it can and cannot reach](#2-where-it-runs-and-what-it-can-and-cannot-reach)
3. [Navigation and screens](#3-navigation-and-screens)
4. [Clients](#4-clients)
5. [Site pages (capture, audit, improve)](#5-site-pages)
6. [Keywords](#6-keywords)
7. [Run (the machine)](#7-run-the-machine)
8. [The pipeline step by step](#8-the-pipeline-step-by-step)
9. [Scoring: how the number is calculated](#9-scoring)
10. [Automatic checks (lint)](#10-automatic-checks-lint)
11. [Instant page audit](#11-instant-page-audit)
12. [Asset types](#12-asset-types)
13. [What the prompts contain](#13-what-the-prompts-contain)
14. [Library](#14-library)
15. [Results](#15-results)
16. [Playbook](#16-playbook)
17. [Settings](#17-settings)
18. [Fixed guardrails](#18-fixed-guardrails)
19. [Export formats](#19-export-formats)
20. [Storage and data model](#20-storage-and-data-model)
21. [Security](#21-security)
22. [Limits and what it does not do](#22-limits-and-what-it-does-not-do)
23. [Quick reference tables](#23-quick-reference-tables)

---

## 1. How it works in one paragraph

You add a client and give it facts (services, areas, proof points, pasted site copy). You get keywords three ways: Claude suggests them from the profile, you type them, or you import a CSV from Keyword Planner, Search Console, Ahrefs, Semrush or Ubersuggest. You queue keyword and asset-type pairs. The machine runs them one at a time: it writes a draft, has a separate Claude call review it cold against a five-part rubric, runs automatic checks, computes a score, and revises until the score reaches the target or the round limit is hit. It keeps the best-scoring version. For existing pages, it captures the page, scores it as it stands (the "Before"), rewrites it while keeping its facts and URL, and loops to the target. A person must tick "fact-checked" and clear every `[ADD: ...]` placeholder before a page can be marked published. Search Console exports imported over time show how published pages perform and suggest what to fix next.

---

## 2. Where it runs and what it can and cannot reach

### What it uses

| Capability | What it does in the tool | If unavailable |
|---|---|---|
| **Claude (sample)** | Every AI call: drafts, reviews, revisions, keyword suggestions, profile extraction. Runs on the viewer's own Claude account and usage. The first call asks the viewer for consent. | All AI buttons are disabled with a reason shown on hover. Everything else still works. |
| **Shared database (db)** | Stores clients, assets, page snapshots, Search Console snapshots, audits and settings so everyone with access sees the same data. | Falls back to the browser's local storage ("Saved in this browser only"), then to memory ("Not saved"; lost on reload). |
| **User** | Knows who is viewing. | Not needed for core use. |
| **Downloads** | Download buttons for `.md`, `.html`, `.json`, `.csv`, `.txt` files. | Download buttons are hidden; every output still has a Copy button. |

The footer always shows which storage is active and the AI status.

### What it cannot do (by platform design)

- **It cannot open websites.** It cannot fetch a client's site, Google results, or any external page. Pages come in by pasting HTML, uploading a saved `.html` file, pasting text, or being loaded by Claude in a chat.
- **It cannot call Google, Ahrefs, Semrush or any API directly.** Market and performance data come in by CSV import. Live connectors are not wired in this version.
- **It does not publish to WordPress, GoHighLevel or Webflow.** It produces copy-ready HTML, Markdown, schema and a publishing checklist.

### Model tiers used

| Call | Tier |
|---|---|
| Draft, review, revise, rewrite (improve) | Complex (most capable) |
| Keyword suggestions, profile extraction | Default |

---

## 3. Navigation and screens

Top bar: app name, **client switcher** (remembered per browser), and eight views. On narrow screens (phone) the views collapse into a menu button.

| View | Address | Purpose |
|---|---|---|
| Clients | `#clients` | Create, edit, import and export client profiles |
| Site pages | `#pages`, `#pages/technical` | Capture existing pages, instant audit, Improve, technical checklist |
| Keywords | `#keywords` | Suggest, add, import keywords; overlap decisions; queue jobs |
| Run | `#run` | The queue and live pipeline |
| Library | `#library`, `#library/links`, `#library/<asset id>` | Every produced asset, workflow, link map |
| Results | `#results/pages`, `/queries`, `/ai`, `/imports` | Search Console data, actions, AI answer checks |
| Playbook | `#playbook` | The SEO knowledge the machine uses (read-only) |
| Settings | `#settings/types`, `/prompts`, `/criteria`, `/client`, `/io` | Asset types, prompts, criteria, client overrides, import/export |

Every view is linkable by its address. Light and dark mode follow the device setting. Score chips are colour-coded and always show the number: 9.0 and above "strong" (green), 7.0 to 8.9 "fair" (amber), below 7.0 "weak" (red).

**Mock mode:** adding the word `mock` anywhere in the address after the `#` (for example `#run?mock`) replaces Claude with canned responses after 200 ms, so the whole pipeline can be demonstrated without spending usage. A banner says nothing on screen was written by Claude.

---

## 4. Clients

### Client list
Each client shows its name, industry, profile completeness (for example "profile 14/16") and keyword count. Buttons: **New client**, **Import client JSON**.

### Client profile fields

The writer may use only facts in these fields. Fields marked "fact" count toward completeness.

| Group | Field | Format | Fact |
|---|---|---|---|
| Basics | Business name | text, required | |
| | Website | text | yes |
| | Industry | text, required | yes |
| | Years in business | text | yes |
| | Description | paragraph | yes |
| Offer | Services | one per line | yes |
| | Service areas | one per line | yes |
| | Audience | one per line | yes |
| | Differentiators | one per line | yes |
| Contact | Address, Phone, Email | text | yes |
| People and proof | Founders and people | "Name, role, credentials", one per line | yes |
| | Proof points | one per line: real results, numbers, awards, named clients | yes |
| Voice | Tone and voice notes | paragraph | |
| | Banned phrases for this client | one per line; added to the house list | |
| Website | Site text | large paste of homepage, About, Services copy (used up to 16,000 characters in prompts) | yes |
| | Existing pages | `url \| title`, one per line (extra details like H1 and purpose are kept when imported) | yes |
| | Competitors | `name \| url \| note`, one per line; used only to keep pages different, never named in copy | yes |

### Profile features
- **Completeness meter:** "Profile completeness: N of 16 fact fields" with the missing fields named. Note under it: thin profiles produce generic pages that score low.
- **Autosave:** edits save automatically after a short pause and on leaving a field. A "Saved / Unsaved changes" indicator shows state.
- **Fill profile from pasted site text:** one Claude call reads the Site text and proposes values. It extracts only facts explicitly stated; empty is preferred to guessed. Results appear in a review table: list fields show only new items (added, never replacing), single fields show old versus new. You tick which to apply, or **Accept all**.
- **Export client JSON:** the full profile as JSON (copy or download).
- **Import client JSON:** paste or choose a `.json` file, **Preview** shows every field and flags unknown fields ("kept as extra data"), a missing industry, or an existing client with the same id (which is then updated, keeping its keywords unless the file has its own). Then **Save client**.
- **Delete client:** asks for confirmation and deletes the client and all its assets.

---

## 5. Site pages

Header note on screen: the tool cannot open websites; capture a page by pasting HTML or text, uploading a saved `.html` file, or asking Claude in a chat to fetch pages and load them.

### Pages tab: the table
Lists every URL in the client's Existing pages plus every captured snapshot.

| Column | Shows |
|---|---|
| URL | The page; flagged if it is not in the profile's existing pages |
| Title, H1 | From the snapshot, or from the profile |
| Words | Body word count |
| Snapshot | Capture date and source (pasted HTML, pasted text, uploaded file, loaded by Claude in chat) or "no snapshot" |
| Keywords mapped | Keywords whose overlap or ranking URL points to this page, and improve assets made from it |
| High findings | Count of high-severity instant-audit findings |
| Actions | **Capture / Update**, **View**, **Improve**, **Remove snapshot** |

Above the table: **Capture a page** button, snapshot and URL counts, and a **drop zone** for dragging in saved `.html` files (or "choose files").

### Capturing a page
Dialog with a URL field (full URL, or a path like `/services/meta-ads` joined to the client's website) and three tabs:

1. **Paste HTML:** paste View Source output.
2. **Upload .html:** choose a file saved from the browser.
3. **Paste text:** visible copy, with `##` and `###` marking headings; title, H1 and meta can be typed by hand.

Press **Extract**. From HTML the tool reads:
- title tag, meta description, canonical, og:url
- first H1 and how many H1s exist
- every H2 and H3 in order
- main body text: prefers `<main>` or a single `<article>`, otherwise the body minus navigation, header, footer, sidebars, scripts and forms; capped at 20,000 characters
- word count
- JSON-LD types (including `@graph`), and how many JSON-LD blocks fail to parse
- internal links (same domain only, up to 300) with anchor text
- every image and whether it has alt text
- whether robots meta says noindex

If the URL is empty it is filled from the canonical or og:url. **Check the extraction** then shows every field as editable (title, H1, meta, heading outline, body text, JSON-LD types, noindex tick) so you correct anything before saving. An optional tick appends the page's text to the client's Site text (up to 6,000 characters per page; Site text is capped at 40,000). **Save snapshot**.

**Bulk capture:** drop or choose up to 50 `.html` files. Each gets a URL guessed from its canonical or og:url, editable in a table, then **Save all**. Files without a URL are skipped and counted.

### View a snapshot
Shows capture date and source, title, meta, H1, words, JSON-LD types, robots status, link and image counts, the full **instant audit** with a fix for each finding, the heading outline, the body text and the internal links. Buttons: **Update snapshot**, **Improve this page**.

### Improve a page
Dialog options:
- **Target keyword:** "Keep current focus" (the reviewer infers the page's target query), any keyword in the plan (mapped ones listed first), or "Another keyword..." typed in.
- **Restructure as:** any asset type (landing page by default).
- **Extra instructions for this job.**

Then **Queue improve job**. What happens is described in section 8.

### Technical tab
The site audit checklist from the playbook, grouped into sections (Search engine setup, Crawl, Audit template pass, Architecture, Speed, Page-level QA, Trust, Re-audit), plus one extra item for structured data. Each item has a status (not checked, pass, fail), a note, and the date it was set. Counters show pass, fail and not checked.

Items the tool can answer from captured snapshots are pre-filled and marked "from snapshots" until someone sets them by hand:
- no captured page has noindex
- every page has a unique title
- meta descriptions are present and 120 to 158 characters
- every non-home page has exactly one H1
- every image has alt text
- no orphan pages (needs at least 2 snapshots)
- LocalBusiness or Organization JSON-LD present, with no FAQPage, HowTo or self-review markup

---

## 6. Keywords

### Suggest keywords (Claude)
- **Focus** checkboxes: Services, Locations, Audiences, Comparisons and cost, Questions.
- **Seed ideas** box for phrases the team wants considered.
- Returns 25 to 40 keywords using the course's keyword method. Rules given to Claude:
  - bottom of funnel first; middle of funnel allowed; **top-of-funnel keywords are never included** (any that come back are dropped and counted)
  - only services, audiences and places the profile supports
  - location keywords only for listed service areas, and only where something specific can be said about the place
  - one intent per keyword; duplicates of the same intent are flagged with "same intent as"
  - an existing page already targeting the intent is flagged as an overlap
  - existing keywords are never repeated
  - asset type chosen per rules: landing for service, service + place, service + audience and "best X in Y"; article only for a pre-hire commercial question the profile can answer first-hand; FAQ pack at most one per main service; local pack one to three at most
  - priority 1 (do first) to 5 (later), rationale of 20 words or fewer, and the course pattern used
- A **Stop** button cancels a running suggestion.

### Add my own keywords
One per line. Added with the client's preferred asset type, blank funnel and priority. Duplicates (by normalised text) are skipped.

### Import keyword data (CSV)
Accepts pasted text or a file (`.csv`, `.tsv`, `.txt`). Handles:
- commas, tabs or semicolons (detected automatically)
- quoted cells, doubled quotes, line breaks inside quotes, byte-order marks
- **Keyword Planner's UTF-16 files with title rows** (the header row is found automatically and can be changed)
- number formats like `1,200`, `1.2K`, `$3.40`, `12%`, ranges like `100 - 1K` (takes the low end)
- refuses zip files with a plain explanation

The data source is guessed from the header (Keyword Planner, Search Console, Ahrefs, Semrush, Ubersuggest, other) and can be changed. A **column-mapping** step auto-detects Keyword/query, URL/page, Search volume, Difficulty (KD), CPC, Clicks, Impressions and Position, each changeable, with a 5-row preview.

On import:
- rows merge onto existing keywords by normalised text; duplicates within the file are combined (clicks and impressions summed, position taken from the row with most impressions)
- new keywords can be added (tick box; up to 300 per import, highest impressions and volume first), marked "added from [source]"
- metrics are stored on each keyword with source and date
- **automatic overlap:** if a keyword already ranks in position 5 to 20 with impressions on a URL, that URL is set as its overlap (unless one was set by hand)

The table header always says: volume and difficulty appear only after you import them; nothing is estimated by AI.

### The keyword plan table

| Column | Content |
|---|---|
| (select) | Checkbox; header box selects all shown |
| Keyword | Text, pattern and intent, import source, overlap block (see below) |
| Funnel | bottom, middle or blank |
| Priority | 1 to 5 |
| Volume, KD, CPC, Clicks, Impr., Pos. | Imported metrics |
| Opportunity | Hint chip with the reason on hover |
| SERP check | Verdict chip (go, later, skip) and a check/edit link |
| Asset type | Dropdown of all asset types, including custom ones |
| Status | new, queued, running, done (with best score and an "open" link), skipped |
| Rationale | Why it was suggested |

Sortable by keyword, priority and every metric. Filters: Funnel (all, bottom, middle, unset), Status (all, new, queued, done, skipped), Site (new site or established site, which changes the difficulty threshold).

### Opportunity hints (computed, no AI)

| Hint | Rule |
|---|---|
| Improve the ranking page | Position 5 to 20 with impressions (or with a position from a tool that has no impressions column) |
| Ranking top 4: protect it | Position 1 to 4 |
| Unknown, check manually | No imported data |
| Later | Difficulty 30 or more for a new site, 60 or more for an established site |
| Go (bottom of funnel) | Bottom-of-funnel keyword with low or missing volume (course rule: low volume is not a reason to skip) |
| Go | No blocker |

### Overlaps and decisions
A keyword shows "Same intent as: ..." and/or "Overlaps existing page: ..." (labelled as set by hand or from imported ranking data). When either exists, a decision dropdown appears:

- **Improve the existing page for this keyword:** queues an improve job on that page. If the page has no snapshot, the capture dialog opens first and the job queues as soon as you save.
- **Create a new page anyway:** requires a one-line reason, stored on the keyword and shown in the Library on the resulting asset.
- **Skip this keyword:** marks it skipped; it will not be queued.

**set overlap / change overlap** lets you pick any known URL (from Existing pages and snapshots) or clear it, because the suggester can be wrong in both directions.

### SERP check (manual)
Per keyword: a link to open Google for that phrase, then fields for who ranks in the top 3, whether they target the exact phrase (yes, some, no), which result types appear (local pack, list articles, forums, AI Overview), a verdict (go, later, skip) and notes. Saved with the date.

### Queueing
Select keywords, optionally write **Extra instructions for this job** (stored on every asset queued), then **Queue selected**. Before queueing, the tool warns in a dialog if:
- two selected keywords look like the same intent (same words after removing stop words, service-area names, "near me", "best", "top")
- a keyword has "same intent as" another that is selected or already done
- a keyword matches the intent of one that already has an asset
- a keyword overlaps an existing page and no "new page anyway" decision was made

You can cancel or **Queue anyway**. Keywords marked Skip are never queued. **Delete selected** removes keywords (assets stay in the Library).

---

## 7. Run (the machine)

### Scaled-content guard
Counters for assets created **today** and **this week** for the current client, with a standing warning: Google penalises mass-produced pages that add nothing new; publish only pages a person has read and fact-checked, ramp up gradually, and watch Search Console for "Crawled - currently not indexed".

### Controls
- **Target score:** 8 to 10 (default 9.0)
- **Max revision rounds:** 1 to 5 (default 3)
- Shows the call budget: up to 2 + 2 × rounds Claude calls per job (8 at the defaults). Improve jobs add one review of the existing page.
- A client's own target score and max rounds (Settings, Client overrides) take priority over these.
- These two settings are remembered per browser.
- Buttons: **Start**, **Stop**, **Resume**, **Clear finished**. Each is disabled with a reason when it cannot be used.

### Live pipeline panel
For the running job: keyword, asset type, mode and client; the step list with live status (waiting, running, done, stopped, skipped); the **score track** ("Before 6.2 → 8.1 → 9.2 After"); the honesty note; and an expandable **Live output** box that streams the text as Claude writes it. **Open result** appears when it finishes.

### Queue list
Each job shows status, keyword (or "Improve [URL] (keep current focus)"), type, mode, client, whether it has extra instructions, Before/After/status when done, any error, and buttons **Open**, **View prompt**, **Remove**.

### Pausing and errors
Jobs run strictly one at a time and never retry in a loop.

| Event | Behaviour |
|---|---|
| Stop | Current call is cancelled; job pauses. Resume continues from where it stopped. |
| Rate limited | Queue pauses with "wait a minute or two, then press Resume". |
| Claude access not granted | Queue stops; Start and Resume are hidden; banner explains. |
| Any other error | Queue pauses with the message; Resume retries that step once. |
| JSON from the reviewer can't be parsed | Retried once automatically, then treated as an error. |

**Note:** the queue lives only in the open page. If the page is closed, keywords stay marked "queued"; on return, Run offers **Queue them again** or **mark them new**.

### Finish notifications
A toast on each finish: "Finished: [keyword] ([status], [score])".

---

## 8. The pipeline step by step

### Job modes

| Mode | Started from | Steps | Max calls |
|---|---|---|---|
| **New** | Queue selected | Brief → Draft → Review 1 → (Revise k → Review k+1) × rounds → Final | 2 + 2 × rounds |
| **Improve** | Improve dialog, overlap decision, or Results action | Brief → Review existing page → Rewrite → Review 1 → (Revise → Review) × rounds → Final | 3 + 2 × rounds |
| **Another round** | Library: Run another round | Brief → (Review current, if needed) → Revise → Review → Final | 2, or 3 if the text was edited since its last review |
| **Revise with instructions** | Library: Revise with instructions, or Results "Rewrite title and meta" | Brief → Revise with instructions → Review → Final | 2 |
| **Regenerate** | Library: Regenerate | Same as New (or Improve for improve assets), from scratch, cache bypassed | as New |

### The loop (New and Improve)
1. **Brief** is assembled in code (no AI call).
2. **Draft** (or **Rewrite** for improve) is written in a fixed field format.
3. **Review** is a separate Claude call that sees the asset cold and returns JSON scores and issues.
4. **Automatic checks** run on the same version; the page computes its own score (section 9).
5. If the score is at or above target, stop. Otherwise, if rounds remain, **Revise** with every reviewer issue plus every high and medium automatic finding, then review again.
6. **Final:** the **best-scoring version** is kept, even if a later revision scored lower.

### Improve specifics
- Step 1 reviews the **existing page exactly as captured** with the same rubric and strictness, plus the instant-audit findings. This is the "Before" score.
- If no keyword was chosen, the reviewer infers the one query the page is built for, and the asset is marked "keyword inferred".
- The rewrite must preserve every true fact on the existing page (those facts count as allowed alongside the profile), keep what works, fix everything found, restructure into the chosen asset type, and list every change with a reason.
- **The URL is never changed.** If Claude proposes a different slug, the original is kept and the new one is stored as a recommendation "needs a 301 redirect". URL-related automatic findings become informational, not penalties.
- The asset keeps a full copy of the original page, so the Changes tab works even if the snapshot is later removed.

### Truncated output
If Claude's answer is cut off, the tool makes **one** follow-up call asking it to continue from the last complete sentence, and joins the text. If it is still cut off, the asset is flagged "possibly truncated".

### Final statuses

| Status | Meaning |
|---|---|
| **passed** | Best score at or above target |
| **below target** | Rounds ran out below target |
| **needs facts** | Below target, and most remaining high issues are about missing facts or placeholders |
| **truncated** | The best version was cut off |
| **too similar** | 0.5 or more similarity to another asset of the same type (overrides every other status) |

When a job finishes, its keyword is marked done with the asset link and best score.

---

## 9. Scoring

The **score of record is calculated by the page**, not taken from Claude.

### Criteria
Five built-in, each 0 to 10 with one decimal, plus up to three custom ones from Settings:

| Criterion | What the reviewer judges |
|---|---|
| Grammar | Grammar, spelling and clarity |
| Accuracy | Every fact traceable to the profile (or existing page); invented claims listed |
| Human | Reads as written by a person; AI tells penalised |
| SEO | Asset-type requirements, keyword placement, title, meta, slug, headings, links, alt text, valid and allowed schema, not a doorway page |
| AEO | Would AI Overviews, ChatGPT or Perplexity lift an answer and name the business |

The reviewer is told a typical competent first draft is a 6, 9 or more means a senior editor would publish it untouched, and not to round up. `[ADD: ...]` placeholders are not counted as accuracy errors; the fact each needs goes into "missing facts".

### The calculation
1. Start with the reviewer's criterion scores.
2. **Human capped at 8** if any automatic check finds a high-severity "human" problem (em dash, banned phrase, contrast construction).
3. **SEO capped at 8** if any automatic check finds a high-severity SEO problem.
4. **Overall = average** of all criteria (five plus any custom).
5. **If accuracy is below 8, overall cannot exceed accuracy + 1.**
6. **If fewer than 3 specific client facts are used, overall is capped at 8**, and a high accuracy issue is added.

Capped scores are marked with `*` in the Scorecard, with the reviewer's original score on hover. The reviewer's own overall is shown alongside for comparison.

### What the reviewer returns
Scores, its own overall, issues (criterion, severity high/medium/low, exact quote, fix), invented claims, missing facts, client facts used, a verdict of 40 words or fewer, and (for improve with no keyword) the inferred keyword.

---

## 10. Automatic checks (lint)

Run on every draft and revision, and again whenever the team edits the final text. No AI involved.

### On every text field (body, title, meta, H1, image descriptions and alt text, link anchors)

| Check | Severity |
|---|---|
| Em dash, or en dash used as punctuation | high (human) |
| Any banned phrase (house list plus client list; `*` matches a few words) | high (human) |
| Contrast constructions: "it's not X, it's Y", "don't (just) X, do Y", "not just/only X but", "isn't about X, it's" | high (human) |

### Structure (pages)
| Check | Severity |
|---|---|
| More than one H1, or no H1 | medium |
| No H2 sections | medium |
| An H3 before any H2 | medium |
| Paragraph over 120 words | low |
| Sentence over 40 words | low |
| Three or more consecutive sentences starting with the same word | low |
| `[ADD: ...]` placeholders present (listed for the team) | info |

### Title, meta, slug (page types)
| Check | Severity |
|---|---|
| Title missing | high |
| Title over 60 characters | high (medium when keyword + brand alone exceed 60 and the title starts with the keyword) |
| Title does not end with " \| Brand" | medium |
| Meta missing, or over 155 characters | high |
| Meta under 110 characters | medium |
| Slug missing, or not lowercase and hyphenated | high |
| Slug last segment over 6 words | medium |

### Keyword placement
Exact match is checked first; if every keyword word is present but reworded, the finding drops to medium.

| Asset | Checked places |
|---|---|
| Landing page | Start of title, start of meta, H1, slug, first sentence, first image alt text (medium); exact keyword repeated more than 2 extra times in the body (medium); superlatives outside the keyword slots such as best, #1, leading, top-rated, premier, world-class (medium) |
| Article, FAQ pack | Anywhere in title, H1, slug, first 100 words |
| All page types | Keyword density over 2.5% (medium) |

### Schema
| Check | Severity |
|---|---|
| A JSON-LD block does not parse | high |
| A block has no `@type` | high |
| A placeholder inside JSON-LD | high |
| FAQPage, HowTo, Review or AggregateRating present | high |
| An expected type for the asset type is missing (LocalBusiness matches any subtype) | medium |

### Length (guidance only)
Outside the asset type's word range is **low** and never caps a score. Landing pages count body words before the FAQ.

### Local presence pack
Checks that every section exists: GBP description (750 characters max), GBP service description (300 max), exactly 4 posts of 80 to 150 words each with a CTA label, short/medium/long directory descriptions near 150/350/750 characters, exactly 5 review requests. **Any review request that looks incentivised or gated** (discount, gift card, "only if you loved it", "5-star" and similar) is **high**.

### Distinctness (scaled-content guard)
Compares the asset's text with every other asset of the **same type for the same client**, using 5-word sequences with the keyword words and client name removed.

| Similarity | Result |
|---|---|
| Below 0.35 | Distinct enough |
| 0.35 or more | High issue "reads like a variant of [keyword]", sent to the reviser |
| 0.5 or more | Status "too similar", regardless of score |

The check works both ways: re-reviewing an older page after a near-copy exists also flags the older page.

---

## 11. Instant page audit

Runs on every captured snapshot, no AI call. Sorted high to low, each with a one-line fix.

| Finding | Severity |
|---|---|
| No title tag | high |
| Title over 60 characters / under 25 | medium / low |
| No meta description | high |
| Meta over 158 / under 110 characters | medium / low |
| No H1 (except homepage) | high |
| More than one H1 | medium |
| H3 before any H2; no H2 on a page over 150 words | medium |
| Thin content: under 250 words | high |
| Robots noindex | high |
| No JSON-LD; no LocalBusiness or Organization type | medium |
| Retired FAQPage or HowTo markup | medium |
| Self-serving Review or AggregateRating markup | high |
| JSON-LD that does not parse | high |
| Images without alt text | medium |
| Fewer than 2 internal links | medium |
| **Slogan-style headings** (H1 or H2 containing none of the client's service, area or industry words) | medium if the H1, else low |
| **Templated headings** (the same H2 list on 3 or more of the client's pages) | high |
| Near-duplicate of another captured page: 0.5+ / 0.35+ | high / medium |
| Em dashes, banned phrases, contrast constructions (counted per type) | medium |

Schema, alt text and link checks run only on pages captured from HTML (pasted text has none of that data).

---

## 12. Asset types

Asset types are **data, not code**. The four built-ins can be edited (and reset), duplicated, and new types created in Settings. The pipeline, checks and Library all work from the type record.

### Built-in types

#### Landing page (`landing`)
Bottom-of-funnel page for one keyword. **Order:** H1 (exact keyword, title case) → 2 to 3 sentence intro that opens with the keyword, names the business and area, and answers the search alone → a CTA link line → at least four H2 sections phrased as customer questions, each opening with a 1 to 2 sentence answer → "Frequently asked questions" with 4 to 6 H3 questions → the same CTA line again. About 400 to 500 body words before the FAQ. Short sentences, one or two sentence paragraphs, neutral tone, **no superlatives about the business**. Exact keyword in exactly six places: slug, start of title, start of meta, H1, first sentence, first image alt text. Title format "Keyword | short benefit or CTA | Brand", 60 characters max. Meta 120 to 155 characters starting with the keyword and ending with a CTA. Slug under a hub folder like `/services/`, 6 words max. 2 to 4 image suggestions (real photos only; first is the hero with the keyword as alt). 2 to 5 internal links. **Schema:** LocalBusiness (most specific subtype), Service, BreadcrumbList.

#### Article (`article`)
Middle-of-funnel commercial question a buyer asks right before hiring (cost, timeline, how to choose, X vs Y, what to expect, permits). Not a generic explainer. Byline under the H1 if the profile names a person. Answer in the first 2 to 3 sentences, a "Key takeaways" list of 3 to 5, H2s that are real follow-up questions, one comparison table or checklist where it helps, FAQ of 3 to 5, closing CTA to the relevant service page. 900 to 1,500 words unless the question needs less. **Schema:** Article (author only if a person is named) and BreadcrumbList.

#### FAQ answer pack (`faq`)
10 to 12 real pre-hire questions grouped under 3 to 4 themed H2s. Each answer 40 to 70 words, self-contained so an AI engine can lift it alone, first sentence answers directly, names the business where natural. Ends with an "About [business]" entity paragraph of about 120 words (who, what, where, for whom, since when) for reuse on About and Home pages. **Schema:** Organization only, with a note to add `sameAs` profile links. **No FAQPage markup** (FAQ rich results were retired in 2026).

#### Local presence pack (`local`)
Copy used off the website, in fixed sections: Google Business Profile description (750 characters max), GBP service description (300 max), four GBP posts (80 to 150 words each, different angles, each with a Google CTA label), three directory descriptions (short, medium, long), and five review-request messages that never offer anything, never target only happy customers, never script the review and never suggest a star rating. Business name exactly as in the profile, no keywords added. No title, meta, slug or schema.

### Editable type fields
Name, short label, one-line description, **instructions** (the type-specific part of the writer prompt), which fields it outputs (title tag, meta description, slug, H1, internal links, image suggestions, JSON-LD), expected JSON-LD types, min and max words, which **automatic checks** apply (landing, article, FAQ pack, local pack, or text checks only), and which **playbook template** is included in the prompt.

Tokens in instructions: `{brand}` (business name), `{keyword}`, `{byline}` and `{author}` (filled only when the profile names a person).

New types start with sensible default instructions and "text checks only". Deleting a custom type keeps existing assets, which show the type id.

---

## 13. What the prompts contain

Every call is self-contained (Claude remembers nothing between calls). **View the exact prompt** (on any job, asset, or in Settings) shows the fully assembled text and its character count.

### The brief (built in code, shared by writer, reviewer and reviser)
- the target keyword
- the asset type specification with tokens filled in
- the client's default CTA, if set
- the team's extra instructions for this job, if any
- the existing page (for improve jobs): URL, title, meta, H1, heading outline, JSON-LD types, internal links, and up to 14,000 characters of text
- keyword notes: pattern, funnel stage, intent, rationale, same-intent and overlap pages
- today's date
- the full client profile (every field, "[not provided]" where empty, site text up to 16,000 characters)
- the client's existing pages, with an instruction not to duplicate them
- every other asset already produced for this client (keyword, type, title, URL, published or not), with an instruction to be clearly different and link where relevant

### Writer
Role (senior SEO copywriter writing in the business's own voice, from supplied facts only), the precedence rule (2026 Google/Bing rules beat the course where they disagree), the brief, the full course playbook, the template for the asset type, the 2026 SEO/AEO rules, the output format, then the rules: **fixed rules first**, then house writer rules, then the banned list, then client and job instructions (with a line saying fixed rules win on conflict).

### Reviewer
The house review prompt, precedence rule, any extra criteria, any client reviewer instructions, scoring instructions, the JSON schema, the brief, the reviewer rubric from the 2026 rules, audit findings (improve only), and the draft. It does **not** see the writer's instructions, so it judges cold.

### Reviser
Fix every listed issue, keep what was not flagged, introduce no new facts, replace invented claims with `[ADD: ...]` or cut them, rewrite "variant" sections around what is specific to this keyword, return the complete asset. For improve: keep the slug and list changes against the existing page.

### Default house writer rules
1. At least three specific profile facts; generic claims do not count.
2. Useful on its own and clearly different from the client's other assets; details that would be wrong if the city or service were swapped; no find-and-replace pages, no shared boilerplate.
3. Write like a knowledgeable owner talking to a customer: specific, plain, varied rhythm; define terms.
4. No em dashes or en dashes as punctuation (overrides any tone note about dashes).
5. No contrast constructions.
6. No rhetorical-question hooks, reflexive three-item lists, signposting sentences, generic openers or closers.
7. Keyword placement per the playbook and type; never stuff.
8. Never name or disparage competitors; never promise rankings, AI citations or results.
9. US spelling; fix all grammar, including title, meta and alt text.
10. Profile tone notes are followed except where they conflict with these rules.

### Default banned phrases (44)
unlock, unleash, elevate, seamless, seamlessly, game-changer, game changer, in today's, fast-paced, ever-evolving, landscape, delve, dive in, deep dive, navigate the, realm, tapestry, testament to, harness, leverage, robust, cutting-edge, top-notch, world-class, one-stop shop, look no further, take your * to the next level, when it comes to, it's important to note, in conclusion, at the end of the day, whether you're, not only * but also, revolutionize, supercharge, empower, transformative, holistic, synergy, bespoke, crucial, pivotal, moreover, furthermore.

### Default house review prompt
Strictest editor at an SEO agency; review grammar, accuracy, human, SEO and AEO; anything not in the profile is an invented claim; listed AI tells; check the page is specific to the keyword and not a doorway page; score each out of 10, a typical first draft is a 6, do not round up; list every issue with the exact text and the fix.

### Output format
Assets come back as plain text fields marked `===FIELD:name===`: titleTag, metaDescription, slug, h1, primaryKeyword, secondaryKeywords (0 to 2), internalLinks (`anchor | target`), images (`placement | what the photo shows | alt text`), schema (JSON array), schemaNotes, markdown (body), and for improve jobs, changes (`area | before | after | why`). Ends with `===END===`. This format streams well and cannot break the way long JSON can.

---

## 14. Library

### Assets tab
Header counters: draft, reviewed, approved, published.

**Filters:** type, status (passed, below target, needs facts, truncated, too similar), stage (draft, reviewed, approved, published), assignee (anyone, unassigned, or a name), due (any, overdue, within 7 days, no date).

**Table columns:** select, keyword (with "Improves [URL]" or "New page despite overlap: [reason]" where relevant), type, Before, After, rounds, date, status (and "possibly truncated"), stage, assignee, due date (overdue highlighted), fact-checked tick, published tick, notes (autosaved).

**Export selected:** batch export of ticked assets (section 19).

### Workflow and the publish gate
Stage is derived: **draft → reviewed** (fact-check ticked) **→ approved → published**.

- **"A person has read and fact-checked this"**: unticking it also clears approved and published.
- **Approved**: available only after fact-check.
- **Published**: blocked until fact-check is ticked **and** no `[ADD: ...]` placeholders remain anywhere in the final text (body, title, meta, H1, schema notes, image text). The reason is shown beside the box. When ticked, the published URL is taken from the asset (or website + slug) or asked for; it must start with `https://`. The publish date is recorded.
- **This gate is fixed and cannot be switched off.**

Also per asset: **assignee**, **due date**, **published URL**, **notes**, all autosaved.

### Asset detail
Header: keyword, type, "improves an existing page" chip, status, Before → After, rounds, date, client, "possibly truncated" and "edited" chips, honesty note, overlap reason, job instructions, inferred-keyword note, the gate controls, workflow fields and notes.

**Actions:** **Run another round**, **Revise with instructions** (free text, with an option to change only the title and meta), **Regenerate** (from scratch; keeps notes, clears ticks), **View the exact prompt**, **Delete**.

**Tabs:**

| Tab | Content |
|---|---|
| Preview | A search-result preview (title, URL, meta) and the rendered page, with `[ADD: ...]` highlighted |
| Markdown | Editable final text. **Save edits** re-runs automatic checks (not the AI review) and marks the asset "edited". Copy, Download `.md` |
| HTML | Clean semantic body fragment (headings, paragraphs, lists, tables, links; no classes or styles). Copy, Download `.html` |
| SEO fields | Editable title (live count, 60 max), meta (110 to 155), slug (words in last segment, 6 max), H1, primary keyword; secondary keywords, suggested internal links, image suggestions with alt text and a suggested file name (`folder_slug_description.webp`). Each with Copy. Edits save and re-run checks |
| Schema | Each JSON-LD block formatted, with **Copy with script tag** and **Copy JSON**; schema notes; reminder to validate in Google's Rich Results Test |
| Scorecard | See below |
| First draft | The original draft before any review, for comparison |
| Changes | Improve assets only. See below |
| Export | HTML fragment buttons and the publishing checklist (section 19) |

**Scorecard tab:**
- explanation of how the overall is calculated
- per-round table: every criterion (custom ones included), overall, reviewer's own overall; capped scores marked `*`
- remaining concerns on the final version (verdict and issues with fixes)
- facts to add to the client profile
- client facts used (count and list)
- distinctness: highest similarity, which asset, the verdict, a link to open it
- automatic checks on the final text
- `[ADD: ...]` placeholders to fill before publishing
- round history: each round expandable with verdict, caps applied, reviewer issues, invented claims, automatic findings

**Changes tab (improve assets):**
- the original URL and capture date, Before and After scores
- the slug recommendation, if any ("URL kept as X. Recommended slug: Y (needs a 301 redirect). Not applied.")
- before/after table for title, meta, H1 and heading outline (changed rows highlighted)
- "Why" list: every change Claude reported, by area (title, meta, h1, headings, body, schema, links), with before → after and reason; any change to title, meta, H1 or headings that Claude did not mention is added automatically
- body diff: word-level (struck-through removed, highlighted added) up to 6,000 words per side, paragraph-level beyond that

### Links tab
Built from internal links in snapshots and assets, plus existing pages. No AI call.
- **Orphan pages:** known pages with no inbound link from any captured page
- **Hub pages:** pages linking to 5 or more known pages
- **Links to add for new assets:** for each asset, 3 to 5 existing pages that should link to it (ranked by keyword-term overlap; hub pages fill in if fewer than 3 match), with the anchor text to use
- **Copy link to-do list**

---

## 15. Results

Banner: live tracking needs a data connection; until then the view shows what you import.

### Import Search Console CSV
Instructions on screen: Performance → Search results → choose range → Export → Download CSV → unzip → upload `Pages.csv` or `Queries.csv`. Zip files are refused with an explanation.
- Kind: Pages or Queries (guessed from the columns)
- **Snapshot date** (required) and **date range** (required, must be typed to confirm)
- Column mapping with preview (same mapper as keyword import)
- Keeps only the client's own site rows (other sites counted and left out), top 2,000 by impressions, trimmed further if needed to fit storage
- Same kind and date replaces the earlier snapshot

### Pages tab
Published assets and captured pages joined by URL (www and trailing slashes ignored) to the latest Pages snapshot.

Columns: URL, page (link to the asset, or "captured page"), clicks, impressions, CTR, position, change since the previous snapshot (clicks and position, coloured), **sparkline** of impressions across snapshots, days live, actions.

**Data-triggered actions:**

| Action | Rule | One click does |
|---|---|---|
| Merge or remove | Published asset, 90+ days live, no impressions in the latest snapshot | Flag only |
| Improve this page | Position 5 to 20 with impressions | Queues an improve job (captures the page first if needed), with the reason as instructions |
| Rewrite title and meta | 200+ impressions, position 5 or better, CTR under 1.5% | For an asset: queues a revision limited to title and meta (the body is copied back unchanged). For a captured page: queues an improve job with that instruction |

**Possible cannibalisation:** queries where two or more of the client's URLs got impressions in the latest snapshot. Needs query data that includes a page column (Search Console's standard `Queries.csv` does not; the screen says so and suggests the Search Console API, Looker Studio, or an Ahrefs/Semrush organic keywords export).

### Queries tab
Every tracked keyword joined by normalised text to the query snapshots: clicks, impressions, CTR, position (impression-weighted average), change in position, and a position sparkline.

### AI answer checks tab
Manual spot-check log, clearly labelled as a rough signal because answers vary by run, account and location.
- **Test prompts:** editable list, seeded with "Who should I hire for [keyword]?" for the top 8 keywords by priority
- **Log a check:** date, engine (ChatGPT, Google AI Overview, AI Mode, Perplexity, Gemini, Claude, Copilot), prompt, brand mentioned (yes/no), site cited (yes/no), who was recommended instead, notes
- **Mention rate per engine:** a table by month and all time, showing % mentioned and number cited
- Full log with delete; keeps the latest 500 entries

### Imports tab
Every imported snapshot (date, kind, range, rows kept, rows in file, import date) with **Delete**.

---

## 16. Playbook

Read-only. Five documents, all embedded in the prompts:

| Tab | Source | Content |
|---|---|---|
| Playbook | Compact Keywords course (45 files) | What a compact keyword is, funnel stages, keyword patterns, when to deprioritize, on-page rules for a landing page, information architecture, after publishing, fixing underperforming pages |
| Asset templates | Course templates | Landing page skeleton, directory listing set, FAQ guidance |
| Keyword method | Course | 7-step procedure from website text to a prioritised keyword list, plus skip rules |
| 2026 SEO/AEO rules | Google, Bing, OpenAI, Perplexity documentation and studies (sources listed) | Page structure for extraction, E-E-A-T, current structured data status, scaled content and doorway rules, local signals, brand mentions, title/meta/URL, crawler access, and the **reviewer rubric** |
| Site audit checklist | Course | The checklist behind the Technical tab |

**Precedence:** where the course and the 2026 rules disagree, the 2026 rules win. This sentence is in every writer, reviewer and reviser prompt.

---

## 17. Settings

A callout at the top lists the fixed guardrails (section 18).

### Asset types tab
List of all types (built-in, built-in edited, custom, with their check profile). Editor for the selected type (section 12). Buttons: **Save type**, **Duplicate**, **Reset to default** (built-ins, only if edited), **Delete type** (custom only), **New type**.

### Prompts tab
- **Fixed rules (read-only)**, listed
- **House writer rules:** one per line, numbered automatically, Reset to default
- **House review prompt:** Reset to default
- **Banned phrases:** one per line, Reset to default
- **View the exact prompt:** pick an asset type and a keyword to see the full writer, reviewer and reviser prompts for the current client
- Autosaves with a Saved indicator

### Review criteria tab
Up to **three extra criteria** (name and what the reviewer checks), scored 0 to 10 alongside the five and included in the overall average. Automatic caps still apply. Save or Clear all.

### Client overrides tab (per client)
| Override | Effect |
|---|---|
| Extra writer instructions | Added after fixed and house rules for every job |
| Extra reviewer instructions | Added to the review prompt |
| Target score (8 to 10) | Replaces the Run setting for this client |
| Max revision rounds (1 to 5) | Replaces the Run setting for this client |
| Default CTA text and URL | Used wherever an asset needs a CTA |
| Preferred asset type | Default for added and imported keywords |
| Client banned phrases | Added to the house list |

The keyword view's "new site / established site" choice is also stored here.

### Import / export tab
**Export** all house settings (prompts, banned phrases, asset types, criteria) plus every client's overrides and banned phrases, as JSON (copy or download). **Import** a settings JSON: Preview shows what it contains, then Apply.

---

## 18. Fixed guardrails

These cannot be edited, switched off or overridden by any setting or instruction:

1. **No invented facts.** Only facts in the client profile (and, for improve jobs, on the existing page). Never invent statistics, prices, years, licences, certifications, awards, reviews, testimonials, client names, team members, guarantees or response times. Copy numbers exactly with their period and basis.
2. **The placeholder rule.** Where a fact would help and the profile lacks it, write `[ADD: what is needed]` instead of making it up.
3. **Schema rules.** Build every property only from profile facts; omit what is missing; no placeholders inside JSON; never FAQPage, HowTo, Review or AggregateRating markup.
4. **The publish gate.** A person must tick fact-checked and every placeholder must be filled before an asset can be marked published.

Custom instructions are always added after these, with a line saying the fixed rules win on conflict.

---

## 19. Export formats

| Where | Output |
|---|---|
| Client | Client JSON (copy, download) |
| Asset: Markdown tab | `.md` |
| Asset: HTML tab | `.html` body fragment |
| Asset: Schema tab | Each block with or without the `<script type="application/ld+json">` wrapper |
| Asset: SEO fields | Each field copied individually |
| Asset: Export tab | **Copy for WordPress**, **Copy for GoHighLevel/Webflow** (same clean fragment), Download `.html`; **publishing checklist** (copy or `.txt`) |
| Library: Export selected | **JSON** (full asset documents), **Markdown** (all pages in one file with title and meta), **CSV manifest** (keyword, type, slug, URL, title, meta, before, after, status, stage, assignee, due) |
| Library: Links | Link to-do list |
| Settings | Settings JSON |

**The publishing checklist contains:** title and meta with character counts, slug and full URL, H1, each schema block and its types (or "DOES NOT PARSE"), images to shoot (real photos only) with alt text, internal links on the page, links to add on existing pages pointing to it, redirects needed, and tick boxes for fact-check, placeholders cleared, Rich Results Test, and requesting indexing in Search Console.

---

## 20. Storage and data model

### How saving works
- Shared database first (10-second connection timeout), then browser storage, then memory.
- One write at a time per document, only when the content changed. Typing is saved after an 800 ms pause and on leaving a field. Pending writes are flushed when the page closes.
- Asset documents over about 190 KB are trimmed (older issue lists shortened, then first draft trimmed) to fit storage.
- Intermediate drafts are not stored; the first draft, final text and every round's scores and issues are.

### Collections

| Collection | Document id | Holds |
|---|---|---|
| `clients` | slug of the name | Profile fields, keywords (with metrics, decisions, SERP notes), overrides |
| `assets` | `client-keyword-type-timestamp` | Final asset, first draft, scores, full round history, lint, placeholders, similarity, workflow fields; for improve: the original page, changes, slug recommendation |
| `pages` | `client--url-path` | Page snapshots |
| `metrics` | `client--date--pages\|queries` | Search Console snapshots |
| `audits` | client id | Technical checklist statuses and notes, AI test prompts and check log |
| `settings` | `house` | Review prompt, writer rules, banned phrases, extra criteria, asset types |

Stored only in the browser (not shared): the current client, the Run target and rounds, and the queue itself.

Documents can also be written into the database from outside the page by Claude in a chat (this is how the Monetize Brands profile and its page snapshots were loaded).

---

## 21. Security

- Everything from Claude, the database, pasted HTML and users is treated as untrusted text and inserted as text, never as markup.
- Pasted or uploaded HTML is parsed as inert data. Nothing in it runs, loads or is displayed as HTML.
- The Markdown renderer escapes everything first and only creates its own tags. Links become clickable only if they start with `https://`.
- JSON-LD is displayed as text, never injected into the page.
- No external network requests are made by the page.
- Tested against hostile input (`<script>`, `<img onerror>`, `javascript:` links, iframes, SVG scripts): nothing executed.

---

## 22. Limits and what it does not do

| Limit | Detail |
|---|---|
| No live data | No live Google, Search Console, Ahrefs or Semrush connection. Data is imported by CSV. Recommended next step: Windsor.ai (Search Console, Business Profile, GA4) and Ahrefs connectors. |
| No search-volume estimates | Volume and difficulty appear only when imported. |
| No results-page reading | The SERP check is manual. Writers do not see what currently ranks. |
| No competitor page analysis | Competitors in the profile are used only to keep copy different. |
| No website fetching | Pages are captured by paste, upload, or by Claude in a chat. |
| No auto-publishing | Output is copy-ready; publishing is manual and gated. |
| AI grades AI | Scores are Claude reviewing Claude, plus automatic checks. The honesty note on every scoring screen says so. They are not a ranking prediction. |
| Queue is per page | Closing the page stops the queue; it is not a background service. |
| Usage | Each job uses the viewer's own Claude usage (up to 8 calls at defaults). Heavy batches can hit rate limits; the queue pauses and resumes. |
| Keyword imports | Up to 300 new keywords per import. |
| Search Console snapshots | Top 2,000 rows by impressions per snapshot. |
| Cannibalisation | Needs query data with a page column. |
| Testing status | As of 4 December 2026 the full test suite (763 checks) passes in a headless browser against simulated AI responses and a stand-in database, at desktop and phone widths, light and dark. The first live runs against real Claude are where tuning will happen. |

---

## 23. Quick reference tables

### Numbers that matter

| Thing | Value |
|---|---|
| Default target score | 9.0 (range 8 to 10) |
| Default max rounds | 3 (range 1 to 5) |
| Calls per job at defaults | up to 8 (improve: up to 9) |
| Human / SEO cap on high-severity findings | 8 |
| Accuracy rule | overall ≤ accuracy + 1 when accuracy < 8 |
| Client facts required | 3 (else overall ≤ 8) |
| Similarity: variant / too similar | 0.35 / 0.5 |
| Title / meta | ≤ 60 / 110 to 155 characters |
| Slug last segment | ≤ 6 words |
| Keyword density | ≤ 2.5% |
| Paragraph / sentence | ≤ 120 / ≤ 40 words |
| Thin page | under 250 words |
| Landing body before FAQ | about 400 to 500 words (guide 350 to 650) |
| Article | 900 to 1,500 words (guide 700 to 1,600) |
| FAQ pack answers | 40 to 70 words each, 10 to 12 questions |
| GBP description / service description | ≤ 750 / ≤ 300 characters |
| Difficulty "later" threshold | 30 new site, 60 established |
| Results: improve / retitle / merge | position 5 to 20 / 200+ impressions, position ≤ 5, CTR < 1.5% / 90+ days, no impressions |
| Site text in prompts | up to 16,000 characters |
| Snapshot text | up to 20,000 characters |

### Statuses at a glance

| Thing | Values |
|---|---|
| Keyword status | new, queued, running, done, skipped |
| Keyword decision | improve, new (with reason), skip |
| SERP verdict | go, later, skip |
| Opportunity | improve, protect, unknown, later, go |
| Asset status | passed, below target, needs facts, truncated, too similar |
| Asset stage | draft, reviewed, approved, published |
| Job status | waiting, running, paused, done |
| Checklist item | not checked, pass, fail |
| Storage | Saved to shared workspace, Saved in this browser only, Not saved |
