"""Shared helpers for the headless tests."""
import json
import pathlib
from contextlib import contextmanager

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
PAGE = (ROOT / "index.html").as_uri()
SHOTS = ROOT / "tests" / "shots"
SHOTS.mkdir(parents=True, exist_ok=True)
FIXTURE = pathlib.Path("/home/claude/kb/monetize-brands.json")


@contextmanager
def browser_page(width=1280, height=900, scheme="light", hash_="", init_script=None):
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": width, "height": height}, color_scheme=scheme)
        page = ctx.new_page()
        errors = []
        page.on("console", lambda m: errors.append(("console." + m.type, m.text)) if m.type in ("error",) else None)
        page.on("pageerror", lambda e: errors.append(("pageerror", str(e))))
        page.on("dialog", lambda d: errors.append(("native-dialog", d.message)))
        page.on("request", lambda r: errors.append(("network", r.url)) if not r.url.startswith(("file:", "data:", "about:")) else None)
        if init_script:
            page.add_init_script(init_script)
        page.goto(PAGE + hash_)
        page.wait_for_timeout(400)
        try:
            yield page, errors
        finally:
            b.close()


OVERFLOWS = []


def shot(page, name, full=True):
    sw, vw = page.evaluate("() => [document.documentElement.scrollWidth, window.innerWidth]")
    if sw > vw + 1:
        OVERFLOWS.append(f"{name}: page is {sw}px wide in a {vw}px viewport")
    path = SHOTS / f"{name}.png"
    page.screenshot(path=str(path), full_page=full)
    return path


class Checks:
    def __init__(self):
        self.results = []

    def ok(self, cond, label):
        self.results.append((bool(cond), label))
        print(("PASS " if cond else "FAIL ") + label)
        return cond

    def summary(self):
        failed = [l for ok, l in self.results if not ok]
        print(f"\n{len(self.results) - len(failed)}/{len(self.results)} passed")
        for l in failed:
            print("  FAILED:", l)
        return not failed
