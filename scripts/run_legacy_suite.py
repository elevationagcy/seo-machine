#!/usr/bin/env python3
"""Run one legacy v2 test suite, unchanged, against a different build of the page.

The suites in legacy/artifact/tests/ open common.PAGE. This runner sets common.PAGE to the
page given with --page and then runs the suite file exactly as it is (runpy), so no legacy
test is edited. Output is the suite's own PASS/FAIL lines.

Usage:
  python3 scripts/run_legacy_suite.py --page apps/web/dist/index.html test_units_v2.py [args...]
"""
import os
import pathlib
import runpy
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
TESTS = ROOT / "legacy" / "artifact" / "tests"


def main() -> None:
    args = sys.argv[1:]
    if len(args) < 3 or args[0] != "--page":
        raise SystemExit(__doc__)
    page, suite, rest = args[1], args[2], args[3:]
    target = page if "://" in page else pathlib.Path(page).resolve().as_uri()
    os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/pw-browsers")
    sys.path.insert(0, str(TESTS))
    import common  # noqa: E402  (the legacy helper module)
    common.PAGE = target
    sys.argv = [str(TESTS / suite)] + rest
    os.chdir(TESTS)
    runpy.run_path(str(TESTS / suite), run_name="__main__")


if __name__ == "__main__":
    main()
