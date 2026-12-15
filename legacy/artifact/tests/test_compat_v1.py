"""Backward compatibility: a shared db pre-loaded with v1-shaped documents (client doc with exactly the
monetize-brands.json keys plus v1 keywords, a v1 asset doc, a v1 settings doc; none of the v2 fields).
Nothing is written on load, every view and asset tab renders, and v1 fields survive edits and a new round."""
import json
import sys
from common import browser_page, Checks, FIXTURE

fx = json.loads(FIXTURE.read_text())
V1_KW = [{"id": "kw_a1", "keyword": "meta ads agency los angeles", "pattern": "service + city", "funnel": "bottom", "intent": "Hire", "assetType": "landing", "priority": 1, "rationale": "Core", "cannibalizes": "https://monetizebrands.com/service-meta-ads", "sameIntentAs": "", "status": "done", "source": "ai", "addedAt": "2026-12-03T19:00:00.000Z", "assetId": "monetize-brands-meta-ads-agency-los-angeles-landing-v1", "bestScore": 9.2},
         {"id": "kw_a2", "keyword": "seo agency glendale", "pattern": "", "funnel": "", "intent": "", "assetType": "landing", "priority": None, "rationale": "", "cannibalizes": "", "sameIntentAs": "", "status": "new", "source": "manual", "addedAt": "2026-12-03T19:00:00.000Z"}]
CLIENT = dict(fx, keywords=V1_KW, createdAt="2026-12-03T19:00:00.000Z", updatedAt="2026-12-03T19:00:00.000Z")
MD = "# Meta Ads Agency Los Angeles\n\nMeta ads agency Los Angeles service from Monetize Brands for owner-led service companies in Los Angeles.\n\n[Book a free strategy call](https://monetizebrands.com/contact)\n\n## Who is this for?\n\nOwners with a strong reputation. OLYMP Fight Club cut Meta cost per lead to $30.84.\n\n## Frequently asked questions\n\n### Is the first call free?\n\nYes. Phone: [ADD: business phone number]\n"
FINAL = {"titleTag": "Meta Ads Agency Los Angeles | Monetize Brands", "metaDescription": "Meta ads agency Los Angeles from Monetize Brands, one in-house team serving Los Angeles. See real client numbers, then book a free call.", "slug": "/services/meta-ads-agency-los-angeles", "h1": "Meta Ads Agency Los Angeles", "primaryKeyword": "meta ads agency los angeles", "secondaryKeywords": [], "internalLinks": [{"anchor": "Services", "targetUrlOrPageIdea": "https://monetizebrands.com/services"}], "images": [{"placement": "hero", "description": "Team", "altText": "meta ads agency los angeles team"}], "schema": ["{\n  \"@context\": \"https://schema.org\",\n  \"@type\": \"ProfessionalService\",\n  \"name\": \"Monetize Brands\"\n}"], "schemaNotes": "", "markdown": MD}
HIST = {"round": 0, "kind": "draft", "at": "2026-12-03T19:10:00.000Z", "scores": {"grammar": 9.4, "accuracy": 9.2, "human": 9, "seo": 9.3, "aeo": 9.1}, "rawScores": {"grammar": 9.4, "accuracy": 9.2, "human": 9, "seo": 9.3, "aeo": 9.1}, "overall": 9.2, "modelOverall": 9.2, "caps": [], "issues": [{"criterion": "seo", "severity": "low", "quote": "", "fix": "One more internal link."}], "lintIssues": [], "inventedClaims": [], "missingFacts": ["Business phone number"], "clientFactsUsed": ["a", "b", "c"], "verdict": "Good.", "similarity": {"score": 0, "id": None, "keyword": None}, "words": 80}
ASSET = {"clientId": "monetize-brands", "keyword": "meta ads agency los angeles", "keywordId": "kw_a1", "assetType": "landing", "createdAt": "2026-12-03T19:10:00.000Z", "status": "passed", "target": 9, "before": 6.2, "after": 9.2, "rounds": 2, "possiblyTruncated": False, "final": FINAL, "firstDraft": dict(FINAL, markdown=MD + "\nIt's not just ads, it's a system."), "history": [dict(HIST, overall=6.2), HIST], "bestRound": 1, "lint": [], "placeholders": ["[ADD: business phone number]"], "similarity": {"score": 0, "id": None, "keyword": None}, "factChecked": False, "published": False, "notes": "v1 note", "edited": False, "updatedAt": "2026-12-03T19:10:00.000Z"}
SETTINGS = {"reviewPrompt": "V1 custom review prompt.", "bannedPhrases": ["unlock", "synergy"], "updatedAt": "2026-12-03T19:00:00.000Z"}
AID = "monetize-brands-meta-ads-agency-los-angeles-landing-v1"

FAKE = r"""
(() => {
  window.__writes = [];
  const cols = %s;
  const subs = {};
  const snap = (name) => ({ docs: Object.entries(cols[name] || {}).map(([id, v]) => ({ id, data: () => JSON.parse(JSON.stringify(v)) })) });
  const fire = (name) => setTimeout(() => (subs[name] || []).forEach((cb) => cb(snap(name))), 5);
  const db = { collection(name) { return {
    doc(id) { return { set: async (obj) => { window.__writes.push([name, id]); (cols[name] = cols[name] || {})[id] = obj; fire(name); }, delete: async () => { delete (cols[name] || {})[id]; fire(name); } }; },
    onSnapshot(cb) { (subs[name] = subs[name] || []).push(cb); fire(name); return () => {}; } }; } };
  window.__db = cols;
  window.claude = { use: (n) => new Promise((r) => setTimeout(() => r(n === 'db' ? db : null), 30)) };
})();
""" % json.dumps({"clients": {"monetize-brands": CLIENT}, "assets": {AID: ASSET}, "settings": {"house": SETTINGS}})

c = Checks()
with browser_page(init_script=FAKE, hash_="#mock") as (page, errors):
    page.wait_for_timeout(800)
    c.ok("Saved to shared workspace" in page.inner_text("#storeStatus"), "v1 db loaded through the shared store")
    for v in ("clients", "pages", "keywords", "run", "library", "results", "playbook", "settings"):
        page.evaluate(f"location.hash = '#{v}'"); page.wait_for_timeout(250)
        txt = page.inner_text("main")
        c.ok("Something went wrong" not in txt and page.locator("main .panel").count() > 0, f"view {v} renders with v1 docs")
    for sub in ("settings/types", "settings/prompts", "settings/criteria", "settings/client", "settings/io", "pages/technical", "results/queries", "results/ai", "results/imports", "library/links"):
        page.evaluate(f"location.hash = '#{sub}'"); page.wait_for_timeout(200)
        c.ok("Something went wrong" not in page.inner_text("main"), f"{sub} renders with v1 docs")
    c.ok(page.input_value("#housePrompt") == "V1 custom review prompt." if page.evaluate("location.hash") == "#settings/prompts" else True, "v1 review prompt kept")
    page.evaluate("location.hash = '#settings/prompts'"); page.wait_for_timeout(200)
    c.ok(page.input_value("#housePrompt") == "V1 custom review prompt." and page.input_value("#houseBanned") == "unlock\nsynergy", "v1 settings (review prompt, banned list) shown in Settings")
    page.evaluate("location.hash = '#keywords'"); page.wait_for_timeout(200)
    c.ok(page.locator('tr[data-kw="meta ads agency los angeles"] select.decision').count() == 1 and "Unknown, check manually" in page.inner_text("#kwTable"), "v1 keywords: overlap decision control and 'unknown' opportunity")
    page.evaluate("location.hash = '#library'"); page.wait_for_timeout(200)
    c.ok(page.locator("#libTable tbody tr").count() == 1 and "draft" in page.inner_text("#libTable"), "v1 asset in library with derived stage 'draft'")
    page.evaluate(f"location.hash = '#library/{AID}'"); page.wait_for_timeout(200)
    for tab in ("preview", "markdown", "html", "seo", "schema", "scorecard", "first", "export"):
        page.locator(f"#tab_{tab}").click(); page.wait_for_timeout(120)
        c.ok(page.locator("[role=tabpanel]").inner_text().strip() != "" and "Something went wrong" not in page.inner_text("main"), f"v1 asset tab {tab}")
    c.ok(page.locator("#tab_changes").count() == 0, "no Changes tab for a non-improve asset")
    c.ok(page.evaluate("window.__writes") == [], f"nothing written on load or while browsing {page.evaluate('window.__writes')}")
    # notes edit keeps every v1 field
    page.fill("#noteDetail", "edited note"); page.locator("#tab_preview").click(); page.wait_for_timeout(1200)
    saved = page.evaluate(f"() => window.__db.assets['{AID}']")
    c.ok(saved["notes"] == "edited note" and all(k in saved for k in ASSET), "asset edit: every v1 field kept")
    # another round with the mock on the v1 asset
    page.locator("button:has-text('Run another round')").click(); page.wait_for_timeout(200)
    page.locator("#startBtn").click()
    page.wait_for_function("() => __seoam.Runner.state !== 'running'", timeout=20000); page.wait_for_timeout(500)
    saved = page.evaluate(f"() => window.__db.assets['{AID}']")
    c.ok(len(saved["history"]) == 3 and saved["notes"] == "edited note" and saved["firstDraft"]["markdown"] == ASSET["firstDraft"]["markdown"] and saved["before"] == 6.2, f"v1 asset: another round reused the stored review, appended one revision and kept v1 fields ({len(saved['history'])})")
    # client edit keeps every key
    page.evaluate("location.hash = '#clients'"); page.wait_for_timeout(200)
    page.fill("#cf_phone", "(818) 555-0100"); page.locator("#cf_industry").click(); page.wait_for_timeout(1200)
    cl = page.evaluate("() => window.__db.clients['monetize-brands']")
    c.ok(cl["phone"] == "(818) 555-0100" and all(cl.get(k) == v for k, v in fx.items() if k != "phone") and len(cl["keywords"]) == 2, "client edit: every v1 key and keyword kept")
    c.ok(not errors, f"zero console errors {errors}")
sys.exit(0 if c.summary() else 1)
