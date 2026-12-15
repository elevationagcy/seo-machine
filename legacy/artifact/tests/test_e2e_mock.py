"""End-to-end run of the whole machine with the mock sampler (#mock).

Usage: python3 test_e2e_mock.py [width] [light|dark]
Imports the monetize-brands.json fixture through the Import control, suggests keywords, queues two jobs of
different asset types, runs them, opens the results, checks every tab, the scores, the lint, the distinctness
check and the publish gate; then exercises rate-limit pause/resume, truncation continuation, same-intent
warning, run another round, regenerate, delete, fill-profile and export round trip.
"""
import json
import sys
from common import browser_page, shot, Checks, OVERFLOWS, FIXTURE

W = int(sys.argv[1]) if len(sys.argv) > 1 else 1280
SCHEME = sys.argv[2] if len(sys.argv) > 2 else "light"
TAG = f"e2e-{SCHEME}-{W}"
c = Checks()
fx = json.loads(FIXTURE.read_text())


def wait_queue_idle(page, timeout=30000):
    page.wait_for_function("() => __seoam.Runner.state !== 'running'", timeout=timeout)
    page.wait_for_timeout(300)


def nav(page, view):
    page.evaluate(f"location.hash = '#{view}'")
    page.wait_for_timeout(250)


def select_kw(page, kw):
    page.locator(f'tr[data-kw="{kw}"] input[type=checkbox]').check()
    page.wait_for_timeout(100)


with browser_page(width=W, scheme=SCHEME, hash_="#mock") as (page, errors):
    page.wait_for_timeout(400)
    c.ok("mock" in page.inner_text("#aiStatus").lower(), "mock mode active")
    shot(page, f"{TAG}-01-empty")

    # ---- import the fixture through the Import control ----
    page.locator("button:has-text('Import client JSON')").first.click()
    page.fill("#importText", json.dumps(fx, indent=2))
    page.locator(".dialog button:has-text('Preview')").click()
    page.wait_for_timeout(200)
    c.ok(page.locator("#importPreview table").count() == 1, "import preview table shown")
    shot(page, f"{TAG}-02-import-preview", full=False)
    page.locator(".dialog button:has-text('Save client')").click()
    page.wait_for_timeout(400)
    c.ok("Monetize Brands" in page.inner_text("#clientSwitch"), "imported client appears in switcher")
    stored = page.evaluate("() => __seoam.store.getClient('monetize-brands')")
    c.ok(stored is not None, "client doc id is slug of name (monetize-brands)")
    c.ok(all(stored.get(k) == v for k, v in fx.items()), "imported doc keeps every fixture key and value")
    c.ok(page.locator("#cf_existingPages").input_value().splitlines()[0] == "https://monetizebrands.com/ | Monetize Brands | One Marketing System, Los Angeles", "existing pages shown as url | title")
    shot(page, f"{TAG}-03-client")

    # edit one field via the form, let autosave run, check nothing else changed (lossless)
    page.fill("#cf_phone", "(818) 555-0100")
    page.locator("#cf_industry").click()
    page.wait_for_timeout(1200)
    stored = page.evaluate("() => __seoam.store.getClient('monetize-brands')")
    c.ok(stored["phone"] == "(818) 555-0100", "autosave stored the edited phone")
    c.ok(all(stored.get(k) == v for k, v in fx.items() if k != "phone"), "editor save is lossless for every untouched field (existingPages h1/purpose, competitors objects)")
    page.fill("#cf_phone", "")  # restore so the [ADD: phone] path stays realistic
    page.locator("#cf_industry").click()
    page.wait_for_timeout(1200)

    # export round trip
    page.locator("button:has-text('Export client JSON')").click()
    exported = json.loads(page.locator(".dialog textarea").input_value())
    c.ok(all(exported.get(k) == v for k, v in fx.items()), "export JSON matches fixture shape")
    page.keyboard.press("Escape")

    # fill profile from site text (mock extraction) -> diff dialog
    page.locator("#fillBtn").click()
    page.wait_for_selector(".dialog:has-text('Facts found')", timeout=5000)
    c.ok(page.locator(".dialog .diff-new").count() > 0, "fill-profile shows a diff preview")
    shot(page, f"{TAG}-04-fill-diff", full=False)
    page.locator(".dialog button:has-text('Cancel')").click()

    # ---- keywords ----
    nav(page, "keywords")
    page.locator("#suggestBtn").click()
    page.wait_for_function("() => (__seoam.store.getClient('monetize-brands').keywords || []).length > 10", timeout=8000)
    page.wait_for_timeout(300)
    kws = page.evaluate("() => __seoam.store.getClient('monetize-brands').keywords")
    c.ok(not any(k["keyword"] == "what is marketing" for k in kws), "top-of-funnel suggestion dropped")
    c.ok(any(k.get("sameIntentAs") for k in kws), "suggester sameIntentAs stored")
    c.ok("Volume and difficulty appear here only after you import them. Nothing in this table is estimated by AI." in page.inner_text("main"), "volume disclaimer shown above table (v2 wording)")
    shot(page, f"{TAG}-05-keywords")

    # same-intent warning
    select_kw(page, "meta ads agency los angeles")
    select_kw(page, "best meta ads agency in los angeles")
    page.locator("#queueBtn").click()
    page.wait_for_timeout(200)
    c.ok(page.locator(".dialog:has-text('one page can serve both')").count() == 1, "same-intent warning before queueing")
    shot(page, f"{TAG}-06-same-intent", full=False)
    page.locator(".dialog button:has-text('Cancel')").click()
    page.locator('tr[data-kw="best meta ads agency in los angeles"] input[type=checkbox]').uncheck()

    # queue two jobs of different asset types
    select_kw(page, "how much does google ads management cost")
    page.locator("#queueBtn").click()
    page.wait_for_timeout(300)
    c.ok(page.locator(".dialog").count() == 0, "no warning for distinct keywords")
    jobs = page.evaluate("() => __seoam.Runner.jobs.map(j => [j.keyword, j.assetType])")
    c.ok(sorted(j[1] for j in jobs) == ["article", "landing"], f"two jobs of different types queued {jobs}")

    # ---- run ----
    nav(page, "run")
    c.ok("Each job makes up to" in page.inner_text("main") and "8" in page.inner_text("main"), "estimated calls shown (2 + 2 x 3 = 8)")
    c.ok("Google penalises sites for mass-produced pages" in page.inner_text("main"), "scaled-content standing note shown")
    page.locator("#startBtn").click()
    page.wait_for_timeout(450)
    shot(page, f"{TAG}-07-running")
    page.locator("#pipeline summary").click()
    page.wait_for_timeout(200)
    c.ok(len(page.inner_text("#streamText")) > 0, "streaming text visible when expanded")
    wait_queue_idle(page)
    shot(page, f"{TAG}-08-run-done")
    jobs = page.evaluate("() => __seoam.Runner.jobs.map(j => ({k: j.keyword, s: j.status, r: j.result}))")
    print(jobs)
    c.ok(all(j["s"] == "done" for j in jobs), "both jobs done")
    land = next(j for j in jobs if "los angeles" in j["k"])
    c.ok(land["r"]["before"] == 6.2 and land["r"]["after"] >= 9.0, f"landing score track before 6.2 -> after {land['r']['after']}")
    track = page.inner_text("#scoreTrack")
    c.ok("Before" in track and "After" in track, f"score track rendered: {track!r}")
    c.ok(page.evaluate("() => document.querySelectorAll('#cntToday')[0].textContent") == "2", "pages-created-today counter = 2")

    # ---- library ----
    nav(page, "library")
    c.ok(page.locator("#libTable tbody tr").count() == 2, "library lists two assets")
    shot(page, f"{TAG}-09-library")
    aid = page.evaluate("() => __seoam.store.listAssets('monetize-brands').find(a => a.assetType==='landing').id")
    a = page.evaluate(f"() => __seoam.store.getAsset('{aid}')")
    c.ok(a["status"] == "passed", f"landing status passed ({a['status']})")
    c.ok(a["firstDraft"]["markdown"] != a["final"]["markdown"], "first draft kept separately from final")
    c.ok(len(a["history"]) >= 2 and a["history"][0]["overall"] == 6.2, "history has per-round scores")
    c.ok("—" not in a["final"]["markdown"], "final has no em dash")
    c.ok(all(i["severity"] != "high" for i in a["lint"]), f"final lint has no high issues {[i['message'] for i in a['lint'] if i['severity']=='high']}")
    nav(page, "library/" + aid)
    for tab in ("preview", "markdown", "html", "seo", "schema", "scorecard", "first"):
        page.locator(f"#tab_{tab}").click()
        page.wait_for_timeout(150)
        c.ok(page.locator("[role=tabpanel]").inner_text().strip() != "", f"tab {tab} has content")
        shot(page, f"{TAG}-10-tab-{tab}")
    page.locator("#tab_html").click()
    html_out = page.inner_text("#htmlOut")
    c.ok(html_out.startswith("<h1>") and "class=" not in html_out and "style=" not in html_out, "HTML tab: clean fragment")
    page.locator("#tab_scorecard").click()
    sc = page.inner_text("[role=tabpanel]")
    c.ok("6.2" in sc and "9.2" in sc, "scorecard shows 6.2 and 9.2")
    c.ok("[ADD: business phone number]" in page.inner_text("#placeholderList"), "scorecard lists [ADD] placeholders")
    c.ok("No other landing page" in page.inner_text("#distinctness"), "distinctness: nothing to compare yet")
    c.ok("not a substitute for a person" in sc, "honesty note on scorecard")
    page.locator("#tab_seo").click()
    c.ok(page.locator("#seo_titleTag").count() == 1 and "characters" in page.inner_text("[role=tabpanel]"), "SEO fields with live character counts")
    page.locator("#tab_schema").click()
    sch_txt = page.inner_text("[role=tabpanel]")
    c.ok("ProfessionalService" in sch_txt and "FAQPage" not in sch_txt.split("FAQPage and self-review")[0], "schema: LocalBusiness subtype, no FAQPage block")

    # ---- publish gate ----
    pub = page.locator(f"#pbd_{aid}")
    c.ok(pub.is_disabled(), "publish disabled before fact-check")
    page.locator(f"#fcd_{aid}").check(); page.wait_for_timeout(250)
    pub = page.locator(f"#pbd_{aid}")
    c.ok(pub.is_disabled() and "placeholder" in (pub.get_attribute("title") or ""), "publish still disabled while [ADD] placeholders remain")
    page.locator("#tab_markdown").click()
    md = page.locator("#mdEdit").input_value().replace("[ADD: business phone number]", "(818) 555-0100")
    page.locator("#mdEdit").fill(md)
    page.locator("#saveMd").click(); page.wait_for_timeout(300)
    a = page.evaluate(f"() => __seoam.store.getAsset('{aid}')")
    c.ok(a["edited"] and not a["placeholders"], "markdown edit saved, lint re-run, no placeholders")
    pub = page.locator(f"#pbd_{aid}")
    c.ok(not pub.is_disabled(), "publish enabled after fact-check and placeholders filled")
    pub.check(); page.wait_for_timeout(250)
    c.ok(page.evaluate(f"() => __seoam.store.getAsset('{aid}').published") is True, "asset marked published")
    shot(page, f"{TAG}-11-published")

    # notes field
    nav(page, "library")
    page.locator(f"#note_{aid}").fill("Sent to client for review")
    page.wait_for_timeout(1100)
    c.ok(page.evaluate(f"() => __seoam.store.getAsset('{aid}').notes") == "Sent to client for review", "notes saved (debounced)")

    # ---- distinctness: a second landing page built from the same template ----
    nav(page, "keywords")
    select_kw(page, "seo for home service businesses")
    page.locator("#queueBtn").click(); page.wait_for_timeout(200)
    if page.locator(".dialog button:has-text('Queue anyway')").count():
        page.locator(".dialog button:has-text('Queue anyway')").click()
    nav(page, "run")
    page.locator("#startBtn").click()
    wait_queue_idle(page)
    a3 = page.evaluate("() => __seoam.store.listAssets('monetize-brands').find(a => a.keyword==='seo for home service businesses')")
    print("similarity", a3["similarity"], a3["status"])
    c.ok(a3["similarity"]["score"] >= 0.5 and a3["status"] == "too similar", f"templated second landing page flagged too similar ({a3['similarity']['score']})")
    c.ok(any(i.get("rule") == "distinct" for i in a3["history"][0]["lintIssues"]), "similarity issue sent to the reviser as a high lint issue")
    nav(page, "library/" + a3["id"])
    page.locator("#tab_scorecard").click()
    c.ok("too similar" in page.inner_text("#distinctness") and "meta ads agency los angeles" in page.inner_text("#distinctness"), "scorecard names the matched asset")
    shot(page, f"{TAG}-12-too-similar")

    # ---- rate limit pause / resume ----
    nav(page, "keywords")
    select_kw(page, "seo questions")
    page.locator("#queueBtn").click(); page.wait_for_timeout(200)
    nav(page, "run")
    page.evaluate("window.__MOCK_RATE_LIMIT_ONCE__ = true")
    page.locator("#startBtn").click()
    wait_queue_idle(page)
    c.ok(page.evaluate("__seoam.Runner.state") == "paused" and "Rate limited" in page.inner_text("#pauseMsg"), "rate limit pauses queue with message")
    c.ok(not page.locator("#resumeBtn").is_disabled(), "Resume enabled after rate limit")
    shot(page, f"{TAG}-13-rate-limited")
    page.locator("#resumeBtn").click()
    wait_queue_idle(page)
    c.ok(page.evaluate("__seoam.Runner.jobs.find(j => j.keyword==='seo questions').status") == "done", "job completes after Resume")

    # ---- truncation continuation (local pack) ----
    nav(page, "keywords")
    select_kw(page, "meta ads services glendale")
    page.locator("#queueBtn").click(); page.wait_for_timeout(200)
    if page.locator(".dialog button:has-text('Queue anyway')").count():
        page.locator(".dialog button:has-text('Queue anyway')").click()
    nav(page, "run")
    page.evaluate("window.__MOCK_TRUNCATE__ = true")
    page.locator("#startBtn").click()
    wait_queue_idle(page)
    loc = page.evaluate("() => __seoam.store.listAssets('monetize-brands').find(a => a.assetType==='local')")
    c.ok(loc and not loc["possiblyTruncated"] and "## Review request prompts" in loc["firstDraft"]["markdown"], "truncated draft continued and joined")
    c.ok(loc and not any(i["severity"] == "high" for i in loc["lint"]), f"local pack lint clean {[i['message'] for i in (loc or {}).get('lint', []) if i['severity']!='low']}")

    # ---- stop mid-run then resume ----
    nav(page, "library/" + aid)
    page.locator("button:has-text('Run another round')").click()
    page.wait_for_timeout(200)
    page.locator("#startBtn").click()
    page.wait_for_timeout(120)
    page.locator("#stopBtn").click()
    wait_queue_idle(page)
    c.ok(page.evaluate("__seoam.Runner.state") == "paused" and "Stopped" in page.inner_text("#pauseMsg"), "Stop halts the queue")
    page.locator("#resumeBtn").click()
    wait_queue_idle(page)
    a = page.evaluate(f"() => __seoam.store.getAsset('{aid}')")
    c.ok(a["rounds"] >= 3 and len(a["history"]) >= 4, f"run another round appended a round (rounds={a['rounds']}, history={len(a['history'])})")
    print("ROUND", a["after"], [(h["kind"], h["overall"], h["scores"], h["caps"], [i["message"] for i in h["lintIssues"] if i["severity"]=="high"]) for h in a["history"]], a["bestRound"])
    c.ok(a["after"] == max(h["overall"] for h in a["history"][3:]) and a["history"][a["bestRound"]]["overall"] == a["after"], "final is the best-scoring version of the round (no regression)")
    c.ok(a["status"] == "too similar", "first landing page now also flagged too similar against the templated second page")

    # ---- regenerate + delete ----
    nav(page, "library/" + aid)
    page.locator("button:has-text('Regenerate')").click()
    page.locator(".dialog button:has-text('Regenerate')").click()
    page.wait_for_timeout(200)
    page.locator("#startBtn").click()
    wait_queue_idle(page)
    a = page.evaluate(f"() => __seoam.store.getAsset('{aid}')")
    c.ok(a and a["published"] is False and a["notes"] == "Sent to client for review" and a["history"][0]["overall"] == 6.2, "regenerate replaced the asset, kept notes, cleared publish")
    nav(page, "library/" + aid)
    page.locator("button.danger:has-text('Delete')").click()
    page.locator(".dialog button:has-text('Delete')").click()
    page.wait_for_timeout(300)
    c.ok(page.evaluate(f"() => __seoam.store.getAsset('{aid}')") is None, "asset deleted via in-page confirm")

    # ---- other views for screenshots ----
    nav(page, "playbook"); shot(page, f"{TAG}-14-playbook")
    nav(page, "settings/prompts")  # v2: house settings moved from Playbook to Settings
    page.locator("#houseBanned").fill("unlock\nsynergy\nlorem")
    page.wait_for_timeout(1100)
    c.ok(page.evaluate("() => __seoam.store.getSettings().bannedPhrases") == ["unlock", "synergy", "lorem"], "house banned list saved to settings/house")
    shot(page, f"{TAG}-15-house")
    nav(page, "keywords"); shot(page, f"{TAG}-16-keywords-after")
    nav(page, "run"); shot(page, f"{TAG}-17-run-after")
    nav(page, "library"); shot(page, f"{TAG}-18-library-after")

    # reload keeps data (localStorage)
    page.reload(); page.wait_for_timeout(600)
    c.ok(page.evaluate("() => __seoam.store.listAssets('monetize-brands').length") == 4, "assets persist after reload")
    c.ok(not errors, f"zero console errors / native dialogs / network {errors}")

c.ok(not OVERFLOWS, f"no page-level horizontal overflow in any screenshot {OVERFLOWS}")
sys.exit(0 if c.summary() else 1)
