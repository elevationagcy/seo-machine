"""Load from file:// with every capability null (window.claude undefined). Zero console errors,
every view navigable, AI buttons disabled with a reason, clients can be created (localStorage)."""
import sys
from common import browser_page, shot, Checks, OVERFLOWS

c = Checks()
for scheme in ("light", "dark"):
    for width in (1280, 390):
        tag = f"null-{scheme}-{width}"
        with browser_page(width=width, scheme=scheme) as (page, errors):
            page.wait_for_timeout(300)
            c.ok("Saved in this browser only" in page.inner_text("#storeStatus"), f"{tag}: footer shows localStorage store")
            c.ok("unavailable" in page.inner_text("#aiStatus").lower(), f"{tag}: footer shows AI unavailable")
            # create a client by hand
            if page.locator("text=New client").count():
                page.locator("button:has-text('New client')").first.click()
                page.fill("#cf_name", "Test Plumbing Co")
                page.fill("#cf_industry", "Plumber")
                page.fill("#cf_services", "Drain cleaning\nWater heater repair")
                page.locator("button:has-text('Create client')").click()
                page.wait_for_timeout(300)
            c.ok("Test Plumbing Co" in page.inner_text("#clientSwitch"), f"{tag}: client created and in switcher")
            fill = page.locator("#fillBtn")
            c.ok(fill.is_disabled() and (fill.get_attribute("title") or ""), f"{tag}: fill-profile disabled with reason '{fill.get_attribute('title')}'")
            shot(page, f"{tag}-clients")
            for v in ("pages", "keywords", "run", "library", "results", "playbook", "settings"):
                if page.locator("#menuBtn").is_visible():
                    page.click("#menuBtn")
                page.click(f".nav a[data-view={v}]")
                page.wait_for_timeout(250)
                c.ok(page.locator("main .panel").count() > 0, f"{tag}: view {v} renders")
                if v == "keywords":
                    b = page.locator("#suggestBtn")
                    c.ok(b.is_disabled() and b.get_attribute("title"), f"{tag}: Suggest disabled with reason")
                if v == "run":
                    b = page.locator("#startBtn")
                    c.ok(b.count() and b.is_disabled() and b.get_attribute("title"), f"{tag}: Start disabled with reason '{b.get_attribute('title')}'")
                shot(page, f"{tag}-{v}")
            # reload: client persists in localStorage
            page.reload(); page.wait_for_timeout(500)
            c.ok("Test Plumbing Co" in page.inner_text("#clientSwitch"), f"{tag}: client persisted after reload")
            c.ok(not errors, f"{tag}: zero console errors / native dialogs / network requests {errors}")
c.ok(not OVERFLOWS, f"no page-level horizontal overflow in any screenshot {OVERFLOWS}")
sys.exit(0 if c.summary() else 1)
