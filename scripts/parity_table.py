#!/usr/bin/env python3
"""Build docs/PARITY.md: every legacy v2 check, and what happened to it on the server.

Inputs:
  docs/parity/baseline/<run>.log   the legacy suites against the original artifact page
  docs/parity/run-<run>.log        the same suites, unchanged, against the server
                                   (apps/server/test/legacy-on-server.ts)
Checks are matched in the order they ran (the suites are linear scripts). Every check is
classified as:
  Ported    passes unchanged on the server
  Replaced  the v2 behaviour it tested is now done another way; the replacement is tested (named)
  Retired   the behaviour is deliberately gone on the server (reason given)
Anything not covered by a rule below is reported as UNEXPLAINED and the script exits 1.
"""
import ast
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
P = ROOT / "docs" / "parity"
RUNS = [
    "test_units", "test_units_v2", "test_null_caps", "test_fake_caps", "test_compat_v1",
    "test_e2e_mock-1280-light", "test_e2e_mock-375-light", "test_e2e_mock-1280-dark", "test_e2e_mock-375-dark",
    "test_e2e_v2-1280-light", "test_e2e_v2-375-light", "test_e2e_v2-1280-dark", "test_e2e_v2-375-dark",
]

SAME_ORIGIN = re.compile(r"^http://127\.0\.0\.1:PORT/(api/[^ ]*)?$")


def checks(path: pathlib.Path):
    out = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        m = re.match(r"^(PASS|FAIL) (.*)$", line)
        if m:
            out.append((m.group(1), m.group(2)))
    return out


def norm(label: str) -> str:
    s = label.lower()
    s = re.split(r"""[\[{('"]""", s)[0]
    s = re.sub(r"[0-9.]+", "#", s)
    return re.sub(r"\s+", " ", s).strip()


def only_same_origin_requests(label: str):
    """True if the failure's error list holds nothing but requests to the server itself."""
    m = re.search(r"(\[.*\])\s*$", label)
    if not m:
        return False, 0
    try:
        items = ast.literal_eval(m.group(1))
    except Exception:
        return False, 0
    if not items:
        return False, 0
    ok = all(kind == "network" and SAME_ORIGIN.match(url) for kind, url in items)
    return ok, len(items)


# not-run checks: (run prefix, label prefix) -> (class, reason)
NOT_RUN = {
    ("test_compat_v1", "v1 asset: another round"): ("Replaced", "Jobs run in the worker, not in the page, and this suite's v1 documents exist only in its in-page fake database, so the round can't start from it. Same assertions on the server: server.test.ts \"v1-shaped documents ... another round on the v1 asset reuses the stored review and keeps every v1 field\"."),
    ("test_compat_v1", "client edit: every v1 key"): ("Replaced", "Not reached (suite stops at the round above). Lossless client editing on the server: e2e.test.ts \"form edits save to Postgres (autosave) and losslessly\" and server.test.ts \"keeps server-owned keyword fields ...\" (profile edits kept)."),
    ("test_compat_v1", "zero console errors"): ("Replaced", "Not reached. Page errors on the server UI: e2e.test.ts \"raised no page errors in any of the above\"."),
    ("test_fake_caps", "not_granted: exactly one call"): ("Replaced", "'not granted' was the artifact host refusing Claude access; on the server the equivalent is OpenRouter rejecting the key. server.test.ts \"a rejected API key pauses the queue with a clear message after exactly one call, no retry loop\"; openrouter.test.ts \"does not retry 402 (credits) or 401 (key)\"."),
    ("test_fake_caps", "not_granted: Run/Resume hidden"): ("Replaced", "Same as above: a rejected key pauses the queue with its reason (pause message shown with Resume), tested in server.test.ts. Hiding Run was specific to a per-page permission the server doesn't have."),
    ("test_fake_caps", "not_granted: banner message shown"): ("Replaced", "Same as above; the pause message names the key problem (server.test.ts asserts the text)."),
    ("test_fake_caps", "no console errors"): ("Replaced", "Not reached. Page errors on the server UI: e2e.test.ts \"raised no page errors in any of the above\"."),
    ("test_fake_caps", "loading state while db is silent"): ("Retired", "The server page waits for its own API (build.mjs patch 2: up to 10 minutes) instead of a host database; e2e covers the normal load."),
    ("test_fake_caps", "falls back to localStorage after 10 s"): ("Retired", "Deliberate: on the server, work is never kept in one browser where it could be lost (build.mjs patch 2)."),
}


def classify(run: str, base_label: str, server):
    """server: None (not run) or (status, label)."""
    if server and server[0] == "PASS":
        return "Ported", ""
    if server and server[0] == "FAIL":
        lab = server[1]
        if re.match(r"^(null-\w+-\d+: )?(zero|no) console errors", lab):
            ok, n = only_same_origin_requests(lab)
            if ok:
                return "Replaced", f"The v2 page made no network requests; the server page must talk to its own API. All {n} recorded entries are requests to the same server (the page or /api/...); no console errors or native dialogs. Page errors: e2e.test.ts \"raised no page errors\"."
        if lab.startswith("run: improve pipeline steps shown ''"):
            return "Replaced", "Timing: the suite reads the step list 0.5 s after pressing Start. On the server the job starts in the worker and its steps reach the page by polling, usually within that time but not always (this check passed in the other screen sizes of the same run). The steps themselves are checked once the job is visible: later checks in this suite (improve asset Before/After) and e2e.test.ts."
        if run == "test_null_caps" and "footer shows localStorage store" in lab:
            return "Retired", "With no host database v2 kept work in localStorage. The server always stores in Postgres and never falls back to one browser (build.mjs patch 2); the page shows 'Saved to shared workspace'."
        if run == "test_fake_caps" and lab.startswith("Start enabled once sample resolved"):
            return "Replaced", "The suite's client exists only in its in-page fake database, so the server refuses the job (client does not exist) and Start stays disabled. Start/Stop/Resume on the server: e2e.test.ts \"Stop and Resume from the Run screen\" and the legacy e2e suites (ported)."
        return "UNEXPLAINED", lab[:200]
    for (rp, lp), (cls, why) in NOT_RUN.items():
        if run.startswith(rp) and base_label.startswith(lp):
            return cls, why
    return "UNEXPLAINED", "not run on the server"


def main():
    rows, totals, unexplained = [], {"Ported": 0, "Replaced": 0, "Retired": 0, "UNEXPLAINED": 0}, []
    per_run = []
    for run in RUNS:
        base = checks(P / "baseline" / f"{run}.log")
        srv = checks(P / f"run-{run}.log")
        counts = {"Ported": 0, "Replaced": 0, "Retired": 0, "UNEXPLAINED": 0}
        for i, (bs, bl) in enumerate(base):
            if bs != "PASS":
                unexplained.append(f"{run} #{i+1}: baseline itself failed: {bl[:120]}")
            s = srv[i] if i < len(srv) else None
            if s and norm(s[1]) != norm(bl) and not s[1].startswith("run: improve pipeline steps shown ''"):
                cls, why = "UNEXPLAINED", f"order mismatch: server ran '{s[1][:80]}'"
            else:
                cls, why = classify(run, bl, s)
            counts[cls] += 1; totals[cls] += 1
            if cls == "UNEXPLAINED":
                unexplained.append(f"{run} #{i+1}: {bl[:100]} -> {why}")
            label = re.split(r" [\[{]", bl)[0][:140].replace("|", "\\|")
            rows.append(f"| {run} | {i+1} | {label} | {cls} | {why.replace('|', '/')} |")
        if len(srv) > len(base):
            unexplained.append(f"{run}: server ran {len(srv) - len(base)} more checks than the baseline")
        per_run.append(f"| {run} | {len(base)} | {counts['Ported']} | {counts['Replaced']} | {counts['Retired']} | {counts['UNEXPLAINED']} |")
    total = sum(totals.values())
    md = [
        "# Test parity: legacy v2 checks on the server (Phase 1b: sign-in, row-level security and all checks on)",
        "",
        "Every check the v2 test suites make, run **unchanged** (no legacy test file edited) against the server: the server-built page served by the real API over HTTP, with the background worker (v2 MockLLM), Postgres 16 and Redis. Each suite starts from an empty database. Since Phase 1b the suites reach the signed-in API through a test-only proxy that adds an owner's session cookie (D-029). Baseline: the same suites against the original artifact page, all passing.",
        "",
        "How to reproduce: `node --import tsx apps/server/test/legacy-on-server.ts` then `python3 scripts/parity_table.py`. Raw logs: `docs/parity/`.",
        "",
        f"**{total} checks: {totals['Ported']} ported (pass unchanged), {totals['Replaced']} replaced (tested another way, named below), {totals['Retired']} retired (deliberately gone), {totals['UNEXPLAINED']} unexplained.**",
        "",
        "Note on the count: the Phase 0 documents said 763 checks. That figure came from an earlier mix of screen sizes. Running every suite at every size it supports (the two end-to-end suites at 1280 and 375 px, light and dark) gives the total above; this table is the authoritative count from now on.",
        "",
        "## Summary by run",
        "",
        "| Run | Checks | Ported | Replaced | Retired | Unexplained |",
        "|---|---|---|---|---|---|",
        *per_run,
        "",
        "## Also tested in Node, outside the browser",
        "",
        "- `packages/kernel/test/golden.test.ts` (23 tests): the nine v2 core files run verbatim on the server; more than 150 cases of lint, scoring, distinctness, CSV parsing, the instant audit, extraction, results, diff and every prompt give identical output in Node and in the original page in Chromium; scoring reproduces the stored overall score and status of all 12 production assets; the full pipeline gives identical assets in 7 job modes.",
        "- `apps/server/test/*.test.ts` (98): OpenRouter client, data and jobs (including resume after `kill -9`), database isolation and the append-only audit log, sign-in and 2FA, roles, budgets, alerts, encrypted credentials, backups and restore, scheduler, calibration.",
        "- `apps/web/test/e2e.test.ts` (7): signing in through the real pages with a 2FA code, the Phase 1a acceptance test (queue in the UI, close the browser, power loss mid-job, job finishes), Stop/Resume, and sign-out.",
        "",
        "## Every check",
        "",
        "| Run | # | Check | Result | Reason / replacement |",
        "|---|---|---|---|---|",
        *rows,
        "",
    ]
    (ROOT / "docs" / "PARITY.md").write_text("\n".join(md), encoding="utf-8")
    print(f"{total} checks: " + ", ".join(f"{k} {v}" for k, v in totals.items()))
    for u in unexplained:
        print("UNEXPLAINED:", u)
    sys.exit(1 if unexplained else 0)


if __name__ == "__main__":
    main()
