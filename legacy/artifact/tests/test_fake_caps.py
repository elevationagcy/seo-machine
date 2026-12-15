"""Exercise the non-mock capability paths with fake window.claude namespaces:
- db with onSnapshot ({docs:[{id, data()}]} shape) -> "Saved to shared workspace", writes once per change, debounced
- db that never answers -> falls back to localStorage after 10 s
- sample whose first call rejects {code:'not_granted'} -> Run hidden, banner shown, no retry loop
- downloads.save is called from a click and Download buttons appear
"""
import json
import sys
from common import browser_page, Checks, FIXTURE, shot

FAKE = r"""
(() => {
  const mode = %s;
  window.__writes = []; window.__sampleCalls = 0; window.__saves = [];
  const cols = {};
  const subs = {};
  const snap = (name) => ({ docs: Object.entries(cols[name] || {}).map(([id, v]) => ({ id, data: () => JSON.parse(JSON.stringify(v)) })) });
  const fire = (name) => setTimeout(() => (subs[name] || []).forEach((cb) => cb(snap(name))), 5);
  const db = {
    collection(name) {
      return {
        doc(id) { return {
          set: async (obj) => { window.__writes.push([name, id]); (cols[name] = cols[name] || {})[id] = obj; fire(name); },
          delete: async () => { delete (cols[name] || {})[id]; fire(name); },
        }; },
        onSnapshot(cb) { if (mode.dbSilent) return () => {}; (subs[name] = subs[name] || []).push(cb); fire(name); return () => {}; },
      };
    },
  };
  const sample = async (input, opts) => { window.__sampleCalls++; throw { code: 'not_granted', message: 'User declined' }; };
  sample.json = async (input, opts) => { window.__sampleCalls++; throw { code: 'not_granted', message: 'User declined' }; };
  const downloads = { save: async (o) => { window.__saves.push(o.filename); } };
  const ns = { db, sample, downloads };
  window.claude = { use: (n) => new Promise((r) => setTimeout(() => r(ns[n] || null), 50)) };
})();
"""

c = Checks()
fx = json.loads(FIXTURE.read_text())

# 1) shared db + not_granted sample + downloads
with browser_page(init_script=FAKE % json.dumps({"dbSilent": False})) as (page, errors):
    page.wait_for_timeout(500)
    c.ok("Saved to shared workspace" in page.inner_text("#storeStatus"), "db store active in footer")
    c.ok("No clients yet" in page.inner_text("#clientSwitch") and page.locator("text=Start with a client").count() == 1, "empty db shows friendly empty state")
    page.locator("button:has-text('Import client JSON')").first.click()
    page.fill("#importText", json.dumps(fx))
    page.locator(".dialog button:has-text('Preview')").click()
    page.locator(".dialog button:has-text('Save client')").click()
    page.wait_for_timeout(400)
    w = page.evaluate("window.__writes")
    c.ok(w == [["clients", "monetize-brands"]], f"import wrote exactly one client doc {w}")
    for ch in "abc":
        page.locator("#cf_phone").type(ch, delay=50)
    page.wait_for_timeout(1300)
    w = page.evaluate("window.__writes")
    c.ok(len(w) == 2, f"three keystrokes -> one debounced write {w}")
    page.locator("#cf_phone").fill("")
    page.locator("#cf_industry").click(); page.wait_for_timeout(1200)
    # export -> download button exists and calls downloads.save
    page.locator("button:has-text('Export client JSON')").click()
    page.locator(".dialog button:has-text('Download .json')").click()
    page.wait_for_timeout(200)
    c.ok(page.evaluate("window.__saves") == ["monetize-brands.json"], "downloads.save called from click")
    page.keyboard.press("Escape")
    # keywords: add manually, queue, run -> not_granted
    page.evaluate("location.hash = '#keywords'"); page.wait_for_timeout(300)
    page.fill("#kwManual", "marketing agency for contractors los angeles")
    page.locator("button:has-text('Add keywords')").click(); page.wait_for_timeout(300)
    page.locator('tr[data-kw="marketing agency for contractors los angeles"] input[type=checkbox]').check()
    page.locator("#queueBtn").click(); page.wait_for_timeout(300)
    page.evaluate("location.hash = '#run'"); page.wait_for_timeout(300)
    c.ok(not page.locator("#startBtn").is_disabled(), "Start enabled once sample resolved")
    page.locator("#startBtn").click()
    page.wait_for_timeout(600)
    c.ok(page.evaluate("window.__sampleCalls") == 1, "not_granted: exactly one call, no retry loop")
    c.ok(page.locator("#startBtn").count() == 0 and page.locator("#resumeBtn").count() == 0, "not_granted: Run/Resume hidden")
    c.ok("not granted" in page.inner_text("#banner"), "not_granted: banner message shown")
    shot(page, "fake-not-granted")
    c.ok(not errors, f"no console errors {errors}")

# 2) db that never answers -> localStorage after 10 s
with browser_page(init_script=FAKE % json.dumps({"dbSilent": True})) as (page, errors):
    page.wait_for_timeout(1500)
    c.ok("Connecting" in page.inner_text("#storeStatus") and "Loading the workspace" in page.inner_text("main"), "loading state while db is silent")
    page.wait_for_timeout(9500)
    c.ok("Saved in this browser only" in page.inner_text("#storeStatus"), "falls back to localStorage after 10 s, no reload")
    c.ok(not errors, f"no console errors {errors}")
sys.exit(0 if c.summary() else 1)
