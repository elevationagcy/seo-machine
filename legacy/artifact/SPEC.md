# SEO Asset Machine — build spec

One self-contained file: `/home/claude/machine/index.html` (markup, CSS, JS inline). It will be published as a
Claude artifact page. Internal agency tool for Monetize Brands (LA content and ad agency). The team enters a
client, picks keywords, and the page produces SEO assets that have been drafted, reviewed, scored out of 10,
revised and re-scored by Claude until they pass.

## 1. Platform rules (hard constraints — the page breaks if these are ignored)

- No `fetch`/XHR/WebSocket to other hosts. The page CANNOT read a client's website. The user pastes site text.
- No `alert`/`confirm`/`prompt`, no `window.print`, no `<a download>`, no form submits (use preventDefault),
  no remote images. Build dialogs and toasts in the page.
- Scripts only inline or from cdnjs.cloudflare.com. Fonts only via fonts.googleapis.com. Prefer zero libraries;
  write a small Markdown-to-HTML renderer yourself (headings, paragraphs, lists, bold/italic, links, tables).
- `navigator.clipboard.writeText` only inside a click handler, wrapped in try/catch, with a fallback that
  selects the text in a textarea.
- Capabilities come from `window.claude.use(name)`, which resolves LATER (never in the first script run) to a
  namespace or `null`. `window.claude` itself may be undefined when the file is opened locally: guard with
  `const use = (n) => (window.claude && window.claude.use) ? window.claude.use(n).catch(() => null) : Promise.resolve(null);`
  Render the whole UI first, then light features up.
- Everything that comes back from Claude, from the db, or from user input is untrusted text: insert with
  `textContent`, or escape `& < > " '` before it joins an HTML string. The Markdown renderer must escape first
  and only emit its own tags; links only if they start with `https://`. JSON-LD is shown as text in a `<pre>`,
  never injected as a script.

### Capability: sample (asks Claude)
```
const sample = await use("sample");            // null => show "AI is unavailable in this view" banner, disable Run
const { text, truncated } = await sample(input, opts);   // input: string or [{role, content}] ending on user
const value = await sample.json(input, opts);            // returns parsed JSON value
opts: { modelTier: "quick"|"default"|"complex", onText({text, delta}), signal: AbortSignal, cache: false }
```
- Memoryless: every call must carry full instructions + data + required output format.
- `onText.text` is the WHOLE answer so far: assign it, do not append.
- Rejections are `{code, message, text?}`. On `not_granted`: stop, show a message, hide Run. On `rate_limited`:
  pause the queue, show a "rate limited, press Resume" state. NEVER auto-retry in a loop. One retry at most for
  a JSON parse failure.
- First call triggers a consent prompt, so the first call must come from a user click.
- Use a new AbortController per call; the Stop button aborts the current call and halts the queue.
- Use `modelTier: "complex"` for draft, review and revise; `"default"` for keyword suggestions and profile extraction.
- If `truncated` is true on a draft or revision, make ONE follow-up call asking to continue from the last
  complete sentence and join the text; flag the asset "possibly truncated" if still truncated.

### Capability: db (shared, persistent storage) + user
```
const db = await use("db");                    // null => fall back to localStorage (try/catch) then in-memory
db.collection("clients").doc(id).set(obj) / .get() / .update(obj) / .delete()
db.collection("clients").onSnapshot(cb)        // subscribe ONCE per collection, never inside render
```
- Collections: `clients/{clientId}`, `assets/{assetId}`. Even path segment count = doc, odd = collection.
- Handle an empty db (first run) with a friendly empty state. Do not hardcode seed clients in the page.
- Loading state with a 10 s timeout that falls through to the fallback store; never reload the page.
- One write at a time per doc, only on change (debounce edits 800 ms). Keep each doc under ~200 KB: store
  final markdown, scores and the round history summaries, but only the FIRST draft and FINAL text in full
  (intermediate drafts are dropped after the run).
- Wrap the store behind one interface (`store.listClients, saveClient, deleteClient, listAssets(clientId),
  saveAsset, deleteAsset, subscribe`) with three implementations (db, localStorage, memory). Show which one is
  active in the footer ("Saved to shared workspace" / "Saved in this browser only" / "Not saved").
- I am not certain of the exact snapshot payload shape. Write a tolerant adapter: accept an array of docs, or an
  object with `.docs`, where each doc may expose `.data()` or `.data` and `.id`. Log the shape once with
  `console.debug`.

### Capability: downloads
```
const downloads = await use("downloads");      // null => hide Download buttons (Copy buttons stay)
await downloads.save({ filename, data });      // data: string or Blob; only on a click; catch rejection
```

## 2. Knowledge base (embed as JS string constants, verbatim from files)

Read these files and embed their content as constants near the top of the script (use template literals; escape
backticks and `${`):
- `/home/claude/kb/playbook.md`        -> KB.playbook      (the Compact Keywords method, on-page rules)
- `/home/claude/kb/asset-templates.md` -> KB.templates
- `/home/claude/kb/keyword-method.md`  -> KB.keywords
- `/home/claude/kb/aeo-2026.md`        -> KB.aeo           (2026 SEO/AEO rules + "Reviewer rubric")
Add a "Playbook" view in the app that renders these four documents read-only, so the team can read the
fundamentals the machine is using.

## 3. Views (single page, hash-routed: #clients, #keywords, #run, #library, #playbook)

Left rail or top bar with: client switcher, the five views, store status. Works at 380 px wide and on desktop.

### 3.1 Clients (#clients)
List + editor. Fields (all saved on the client doc):
name*, website, industry*, description, services (one per line), serviceAreas (one per line), audience,
address, phone, email, founders/people (name + role + credentials, one per line), yearsInBusiness,
differentiators (one per line), proofPoints (one per line: real results, numbers, awards, named clients — the
form says "Only real, verifiable facts. The writer is forbidden to invent anything not listed here."),
tone/voice notes, bannedPhrases (client-specific), siteText (large textarea: "Paste the homepage, About and
Services copy here. The machine cannot open websites itself."), competitors (one per line), existingPages
(url | title, one per line — used for internal link suggestions and to avoid duplicating a page).
Button "Fill profile from pasted site text": one `sample.json` call that extracts ONLY facts present in the
pasted text into the fields above, leaving unknown fields empty; show the result as a diff-style preview the
user accepts field by field (or "accept all") before saving.
A profile-completeness meter (how many of the fact fields are filled) with the note that thin profiles produce
generic pages that score low.

### 3.2 Keywords (#keywords)
- "Suggest keywords" -> `sample.json` using KB.keywords + KB.playbook (keyword section) + client profile. Ask for
  25-40 keywords as `[{keyword, pattern, funnel:"bottom"|"middle"|"top", intent, assetType, priority:1-5,
  rationale (<=20 words), cannibalizes: ""|existing page url}]`. Options before running: focus (services /
  locations / audiences / comparisons & cost / questions), and a free-text "seed ideas" box.
- "Add my own keywords" textarea (one per line) — added with funnel/priority blank, assetType default landing page.
- Table: checkbox, keyword, funnel, priority, suggested asset type (editable select), status (new / queued /
  done with best score), rationale. Sort by priority; filter by funnel and status. Bulk "Queue selected".
- State plainly above the table: "Suggestions come from the client's profile and the playbook's keyword
  patterns. There is no search-volume data here; check volume and difficulty in Search Console, Google Ads
  Keyword Planner or Ahrefs before committing to a large batch."
- Keywords are stored on the client doc (`keywords: [...]`).

### 3.3 Run (#run) — the machine
Queue of jobs (keyword x asset type). Controls: target score (default 9.0, range 8-10), max revision rounds
(default 3, range 1-5), Start, Stop, Resume, Clear finished. Jobs run strictly one at a time.
For the running job show the pipeline as steps with live status and the streaming text (collapsed by default,
expandable): Brief -> Draft -> Review 1 -> Revise 1 -> Review 2 -> ... -> Final. Show the score moving:
"Before 6.4 -> 7.9 -> 9.1 After". Estimated calls per job shown up front (2 + 2 x rounds).

### 3.4 Library (#library)
All assets for the current client: keyword, type, before score, after score, rounds, date, status
(passed / below target / needs facts / truncated), and a "published" checkbox + notes field the team can edit.
Filter by type and status. Opening an asset shows tabs:
- Preview (rendered Markdown)
- Markdown (copy, download .md)
- HTML (clean semantic HTML body fragment generated from the Markdown by the page's renderer: h1/h2/h3, p, ul,
  ol, table, a — no classes, no inline styles; copy, download .html)
- SEO fields (title tag, meta description, URL slug, H1, primary + secondary keywords, suggested internal
  links, image suggestions with alt text — each with its own copy button and a live character count)
- Schema (JSON-LD blocks as text, copy each)
- Scorecard (per-round table of the five criterion scores and overall; the issues list for each round; the
  reviewer's remaining concerns; the lint results; the list of `[ADD: ...]` placeholders the team must fill
  with real facts before publishing)
- First draft (for comparing before and after)
Buttons: "Run another round" (one more review+revise on the current final), "Regenerate", "Delete".

### 3.5 Playbook (#playbook)
The four KB documents rendered, plus the editable house review prompt (section 5.3) and the banned-phrase list
(section 6), both stored in a `settings/house` doc... use collection `settings`, doc `house`.

## 4. Asset types (exactly four)

Each asset's draft output is ONE JSON object (via `sample.json`) with a `markdown` body plus fields. If
`sample.json` proves unreliable for long bodies, fall back to a plain `sample` call using this delimiter
format and parse it yourself: sections introduced by lines `===FIELD:name===`. Implement the delimiter format
as the primary path for draft and revise (long text streams well and cannot break JSON), and use `sample.json`
only for review, keyword and extraction calls.

1. `landing` — Bottom-of-funnel SEO landing page for one keyword (service / service+city / "best X in Y" /
   "X for [audience]"). Follow KB.templates section (a) and KB.playbook on-page rules.
   Fields: titleTag (<=60 chars), metaDescription (<=155), slug, h1, markdown (the page body, H1 included,
   question-style H2s where natural, answer-first paragraph directly under the H1 that answers the query in
   40-60 words and names the business and city, FAQ section of 4-6 questions at the end), internalLinks
   [{anchor, targetUrlOrPageIdea}], images [{placement, description, altText}], schema: LocalBusiness-or-
   ProfessionalService + Service + FAQPage + BreadcrumbList JSON-LD built ONLY from profile facts.
2. `article` — Long-tail SEO/AEO article (question, cost, comparison, how-to-choose, "what to expect").
   900-1,500 words unless the query needs less. Answer in the first 2-3 sentences, then depth; first-hand
   detail drawn from the client's proof points and process; one comparison table or checklist where it helps;
   "Key takeaways" list near the top; FAQ of 3-5; a CTA to the relevant landing page. Fields as above with
   schema: Article + FAQPage + BreadcrumbList, author from profile founders/people if present.
3. `faq` — AEO answer pack for a topic/keyword: 10-12 real customer questions, each with a 40-70 word
   self-contained answer that names the business where natural and can be lifted verbatim by an AI answer
   engine; grouped under 3-4 H2s; plus FAQPage JSON-LD and a 120-word "about the business" entity paragraph
   (who, what, where, for whom, since when) for use on About/Home pages.
4. `local` — Local presence pack for the keyword/service: Google Business Profile description (<=750 chars),
   GBP service description (<=300 chars), 4 GBP posts (each 80-150 words with a CTA label), 3 directory
   listing descriptions (short ~150 chars, medium ~350, long ~750) following KB.templates section (b), and 5
   review-request prompts that ask customers to mention the service and city naturally (never scripted or
   incentivized reviews, never fake reviews). Markdown holds all of it under clear H2s.

## 5. Prompts (write them well — they are the product)

All prompts are plain prose instructions followed by clearly delimited data blocks
(`<client_profile>`, `<keyword>`, `<playbook>`, `<aeo_rules>`, `<template>`, `<draft>`, `<review>`).

### 5.1 Brief (no API call)
Built in JS: keyword, asset type, the client's profile serialized compactly, existing pages, the other keywords
already done for this client (so pages stay distinct and can link to each other).

### 5.2 Writer prompt (draft)
Must include, in this order: role (senior SEO copywriter writing for this specific business, in the client's
voice); the brief; KB.playbook; the matching part of KB.templates; KB.aeo minus the rubric; the output format;
then the rules:
- Use only facts in the client profile. Never invent statistics, prices, years, licences, awards, reviews,
  testimonials, client names, team members or guarantees. Where a concrete fact would make the page stronger
  and the profile lacks it, insert a visible placeholder `[ADD: what is needed]` instead of making it up.
- This page must be useful on its own and clearly different from the client's other pages: build it around
  what is specific to THIS keyword (the service, the place, the audience, the question), with details that
  would be wrong if the keyword were swapped for another city or service. No find-and-replace city pages.
- Write the way a knowledgeable owner talks to a customer: specific, plain, varied sentence length, second
  person where natural. No em dashes or en dashes used as punctuation. No "it's not X, it's Y" / "don't do X,
  do Y" contrast constructions. No rhetorical-question hooks, no three-item lists by reflex, no sentences that
  announce what the next sentence will say. None of the banned phrases (section 6 list + client list).
- Keyword placement per KB.playbook; never stuff. Use the exact keyword in title tag, H1, first 100 words and
  slug; variations elsewhere.

### 5.3 Reviewer prompt (house review prompt — default text, editable in Playbook view)
The reviewer is a separate call that sees the draft cold (it is NOT given the writer's instructions verbatim,
only the brief, the client profile, KB.aeo "Reviewer rubric" and this prompt). Default text, derived from the
owner's own wording:

"You are the strictest editor at an SEO agency. Review this asset for (1) correct grammar and clarity,
(2) accuracy of content and information, (3) whether it reads as written by a person rather than by AI,
(4) SEO best practice for the target keyword, and (5) AEO best practice: would Google AI Overviews, ChatGPT
or Perplexity lift an answer from it, and would they name this brand. Check accuracy against the client
profile: any fact, number, name or claim that is not in the profile is an invented claim and must be listed.
AI tells to look for: 'don't do this, do this' and 'it's not this, it's this' statements, em dashes, words
like 'unlock', 'elevate', 'seamless', stacked triplets, generic openers and closers, paragraphs that could
appear on any competitor's site unchanged. Also check that the page is specific to this keyword and would
not read as a doorway page if the city or service were swapped. Score each of the five criteria out of 10
and be very critical: 10 means a senior editor would publish it untouched; a typical competent first draft is
a 6. Do not round up. Then list every issue with the exact offending text and the fix."

Output via `sample.json` (state the schema in the prompt):
`{scores:{grammar, accuracy, human, seo, aeo}, overall (one decimal — the page computes its own overall as the
mean of the five, with accuracy capped: if accuracy < 8 the overall cannot exceed accuracy + 1),
issues:[{criterion, severity:"high"|"medium"|"low", quote, fix}], inventedClaims:[...], missingFacts:[...things
the team should add to the profile...], verdict (<=40 words)}`.
The page also runs the deterministic lint (section 6) on the same text and appends its findings to the issues
list sent to the reviser, and shows both. The page's computed overall is the score of record; if lint finds any
high-severity hit (em dash, banned phrase, contrast construction, over-length title/meta, keyword missing from
H1/title), the human criterion or seo criterion is capped at 8 for that round.

### 5.4 Reviser prompt
Given: brief, profile, the current draft, the full issues list (reviewer + lint). Instructions: fix every
issue; keep what was already good; do not introduce new claims; replace any invented claim with an
`[ADD: ...]` placeholder or cut it; return the complete asset in the same delimiter format.

### 5.5 Loop
```
draft = write()
r = review(draft); before = r.overall
round = 0
while (r.overall < target && round < maxRounds) { draft = revise(draft, r.issues + lint); r = review(draft); round++ }
after = r.overall
```
Keep the best-scoring version as final (a revision can score lower; do not let the final regress).
Status: `passed` if after >= target; `needs facts` if after < target and the remaining high issues are mostly
missing facts / placeholders; else `below target`.

### 5.6 Honesty note in the UI
Under every score: "Scores are Claude grading Claude's own draft against the rubric, plus automatic checks.
They catch a lot and are not a substitute for a person reading the page before it goes live." Short, once
per screen, small text.

## 6. Deterministic lint (pure JS, runs on every draft and on the final; results shown in Scorecard)

- Em dash / en dash used as punctuation (— or – between words). High.
- Banned phrases, case-insensitive, default list (editable in settings): unlock, unleash, elevate, seamless,
  seamlessly, game-changer, game changer, in today's, fast-paced, ever-evolving, landscape, delve, dive in,
  deep dive, navigate the, realm, tapestry, testament to, harness, leverage, robust, cutting-edge, top-notch,
  world-class, one-stop shop, look no further, take your * to the next level, when it comes to, it's important
  to note, in conclusion, at the end of the day, whether you're, not only * but also, revolutionize, supercharge,
  empower, transformative, holistic, synergy, bespoke, crucial, pivotal, moreover, furthermore. High.
- Contrast constructions (regex, case-insensitive): `\b(it'?s|this is|that'?s|we'?re|they'?re) not (just |only |about )?[^.?!]{1,60}[,;.] ?(it'?s|this is|that'?s|we'?re|they'?re)\b`,
  `\bdon'?t (just )?[^.?!]{1,50}[.,;] ?(do|instead)\b`, `\bnot (just|only) [^.?!]{1,60}\bbut\b`,
  `\bisn'?t (just |only )?about [^.?!]{1,60}[.,;] ?it'?s\b`. High.
- Title tag > 60 chars; meta description > 155 or < 110; slug not lowercase-hyphenated or > 6 words. High/medium.
- Exact keyword (case-insensitive, ignoring punctuation) missing from: title tag, H1, first 100 words. High.
  Keyword density of the exact phrase > 2.5% of words. Medium.
- More than one H1; no H2s; an H3 before any H2. Medium.
- Leftover `[ADD: ...]` placeholders: listed (not a score cap, but status hint and a clear list for the team).
- Any paragraph > 120 words; any sentence > 40 words. Low.
- Three or more consecutive sentences starting with the same word. Low.
- Schema JSON-LD blocks parse as JSON; `@type` present. High if not.
- Word count vs the asset type's target range. Low.

## 7. Design

Clean working tool, not a marketing page. Follows the viewer's light/dark preference via
`prefers-color-scheme` with CSS custom properties; one accent colour; system font stack; generous spacing;
tables that scroll horizontally on small screens; visible focus states; buttons disabled with a reason
(title attribute) when a prerequisite is missing. Score chips coloured by band (<7, 7-8.9, >=9) AND labelled
with the number (never colour alone). No emoji. No lorem ipsum. Title: "SEO Asset Machine".

## 8. Quality bar for the code

- One file, no build step, no frameworks. Plain JS modules-in-a-file: store, kb, prompts, lint, pipeline, views.
- The page must load and be fully navigable with every capability null (run it in a headless browser from
  file:// and confirm zero console errors; all AI buttons disabled with an explanation; clients can still be
  created and are kept in localStorage or memory).
- Write a mock: if the URL hash contains `mock` OR `window.__MOCK_SAMPLE__` is true, use a fake `sample` that
  returns canned draft/review/revise outputs after 200 ms (review scores rising 6.2 -> 8.1 -> 9.2) so the whole
  pipeline, the lint, the library and the scorecard can be exercised end to end without Claude. Test the full
  loop with it in headless Chromium (Playwright for Python is likely installed; `pip install playwright
  --break-system-packages` and `playwright install chromium` if not) and fix what breaks. Unit-test the lint
  regexes against at least 12 positive and 12 negative sentences and the Markdown renderer against an XSS
  string (`<img src=x onerror=1>`, `[x](javascript:1)`).
- Report back: file size, what you tested and the results, anything in this spec you could not implement or
  chose to do differently and why. Do not publish anything; just write the file.

## 9. ADDENDUM — reconciling the course with current Google guidance (this section overrides anything above)

Read all of /home/claude/kb/*.md before writing prompts. Where the course playbook and KB.aeo disagree, KB.aeo
(Google/Bing documentation) wins. Put this precedence sentence in the writer and reviewer prompts.

- **Landing page** follows the course shape: about 400-500 words of body before the FAQ, short sentences, mostly
  one-to-two sentence paragraphs, neutral tone with no superlatives about the business (a keyword containing
  "best" may appear in the six keyword slots but the copy proves it with facts and never just claims it), page
  order H1 -> 2-3 sentence intro that answers the query -> CTA -> H2 sections -> same CTA. Exact keyword in exactly
  the course's six places (slug, start of title, start of meta description, H1, first sentence, first image alt
  text); variants elsewhere. Title format "Keyword | benefit or CTA | Brand". Lint checks these six places.
  Word counts are guidance only (lint severity low, never a score cap).
- **Article** is restricted to middle-of-funnel commercial questions a buyer asks right before hiring (cost,
  timeline, how to choose, X vs Y, what to expect, permits/rules). The course advises against informational
  pages; the keyword suggester must therefore label funnel honestly, keep top-of-funnel how-to topics OUT of the
  suggestions, and suggest `article` only when the client profile holds first-hand facts to answer it.
- **Schema**: FAQ rich results were retired in 2026, so do NOT emit FAQPage JSON-LD. Keep FAQs as visible
  content. Emit: LocalBusiness with the most specific subtype that fits the industry (ProfessionalService for
  agencies) built only from profile facts (omit any property the profile lacks; never placeholder values),
  Service, BreadcrumbList, and Article (articles only, with author Person only if a named person is in the
  profile). Never emit Review/AggregateRating markup. The `faq` asset outputs no FAQPage either; replace it with
  an Organization JSON-LD block with `sameAs` left as an `[ADD: profile URLs]` note outside the JSON.
- **Scaled-content guard (important — the owner wants 15-20 pages a day and Google's scaled content abuse
  policy targets exactly that when pages are templated):**
  1. Distinctness check in JS: 5-word shingle Jaccard similarity between the new asset's body and every other
     asset of the same client and type, with the keyword terms and client name stripped first. Show the highest
     similarity and which asset it matched in the Scorecard. >= 0.35 is a high lint issue ("reads like a variant
     of <keyword>"), sent to the reviser; >= 0.5 sets status `too similar` regardless of score.
  2. Client-fact count: the reviewer JSON also returns `clientFactsUsed: [...]` (specific profile facts present
     in the text). Fewer than 3 is a high issue and caps `accuracy`-independent overall at 8.
  3. Keyword view: when two selected keywords look like the same intent (same words after removing stop words,
     city names from serviceAreas, and "best/top/near me"), warn "one page can serve both" before queueing.
     The suggester returns `sameIntentAs` for such keywords too.
  4. Run view: a small counter "pages created for this client today / this week" and a standing note:
     "Google penalises sites for mass-produced pages that add nothing new. Publish only pages a person has
     read and fact-checked, ramp up gradually, and watch Search Console for 'Crawled - currently not indexed'."
  5. Library: an asset cannot be ticked "published" until "A person has read and fact-checked this" is ticked
     and no `[ADD: ...]` placeholders remain in the final text (the team edits the final Markdown in an
     editable textarea on the Markdown tab; edits re-run lint, not the AI review).
- **Local pack asset**: GBP rules from KB.aeo section 5 go into its prompt (real business name only, no keyword
  stuffing in the name, review requests never gated, incentivised or scripted).
- **Client seed**: do not embed /home/claude/kb/monetize-brands.json in the page. It will be written to the db
  after publishing. But DO add an "Import client JSON" control in the Clients view (paste JSON in the same
  shape as that file -> preview -> save) and "Export client JSON", so profiles can move in and out.
- Also embed /home/claude/kb/audit-checklist.md as KB.audit and show it in the Playbook view.
- db doc shapes must be plain JSON (strings, numbers, booleans, arrays, objects). Client doc id: slug of the
  name. The seeded client doc will have exactly the keys of monetize-brands.json (arrays of strings, arrays of
  objects for existingPages and competitors, and string fields); the client editor must load that shape
  without loss (e.g. existingPages objects {url,title,h1,purpose} <-> "url | title" lines must round-trip the
  extra keys).
