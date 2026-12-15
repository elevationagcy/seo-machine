#!/usr/bin/env python3
"""Assemble /home/claude/machine/index.html from src parts and embed the KB verbatim.

The output is a single self-contained HTML file; this script is only a convenience for editing.
"""
import pathlib

SRC = pathlib.Path(__file__).parent
OUT = SRC.parent / "index.html"
KB_DIR = pathlib.Path("/home/claude/kb")

KB_FILES = [
    ("playbook", "playbook.md"),
    ("templates", "asset-templates.md"),
    ("keywords", "keyword-method.md"),
    ("aeo", "aeo-2026.md"),
    ("audit", "audit-checklist.md"),
]


def tl(text: str) -> str:
    """Escape text for a JS template literal inside an HTML <script>."""
    text = text.replace("\\", "\\\\").replace("`", "\\`").replace("${", "\\${")
    text = text.replace("</script", "<\\/script").replace("<!--", "<\\!--")
    return "`" + text + "`"


def kb_js() -> str:
    parts = ["const KB = Object.freeze({"]
    for key, fname in KB_FILES:
        parts.append(f"  {key}: {tl((KB_DIR / fname).read_text(encoding='utf-8'))},")
    parts.append("});")
    return "\n".join(parts)


def main():
    head = (SRC / "head.html").read_text(encoding="utf-8")
    js_parts = sorted(SRC.glob("[0-9][0-9]-*.js"))
    script = []
    for p in js_parts:
        body = p.read_text(encoding="utf-8")
        if "/*__KB__*/" in body:
            body = body.replace("/*__KB__*/", kb_js())
        script.append(f"// ---- {p.stem} ----\n{body}")
    joined = "\n".join(script)
    if "</script" in joined.lower() or "<!--" in joined:
        raise SystemExit("script contains '</script' or '<!--'; escape it")
    html = head.replace("/*__SCRIPT__*/", joined)
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size} bytes, {html.count(chr(10)) + 1} lines)")


if __name__ == "__main__":
    main()
