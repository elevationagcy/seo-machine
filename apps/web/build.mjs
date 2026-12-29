#!/usr/bin/env node
/**
 * Build the server web UI from the v2 artifact's own source files.
 *
 * Exactly like v2's build.py (legacy/artifact/src/build.py): the numbered JS parts are joined
 * in order, the KB is embedded at the /*__KB__*\/ marker, and the result is placed in
 * head.html at the /*__SCRIPT__*\/ marker. Differences, all listed here and checked:
 *   1. claude-shim.js is added first: it serves the v2 host capabilities (db, sample,
 *      downloads) from the API, so 20-store.js and 80-app.js run unchanged.
 *   2. 70-pipeline.js is replaced by 70-runner-remote.js: same Runner interface, but jobs run
 *      in the background worker (with the unchanged 70-pipeline.js) instead of in the page.
 *   3. PATCHES below: small text replacements, each of which must match exactly once.
 * dist/build-manifest.json records the SHA-256 of every input.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const SRC = join(ROOT, "legacy", "artifact", "src");
const KB_DIR = join(ROOT, "packages", "kernel", "kb");
const OUT = join(HERE, "dist");
const KB_FILES = [["playbook", "playbook.md"], ["templates", "asset-templates.md"], ["keywords", "keyword-method.md"], ["aeo", "aeo-2026.md"], ["audit", "audit-checklist.md"]];

export const PATCHES = [
  {
    file: "80-app.js",
    why: "Keyword status is owned by the server (a job may finish while this page is open), so 'mark them new' goes through the keyword endpoint instead of saving the client document.",
    find: `onclick: () => { const cur2 = clone(asArray(c.keywords)); cur2.forEach((k) => { if (k.status === "queued" && !live.has(k.id)) k.status = k.assetId ? "done" : "new"; }); saveKeywords(c, cur2); }`,
    replace: `onclick: () => { asArray(c.keywords).forEach((k) => { if (k.status === "queued" && !live.has(k.id)) Runner.setKeywordStatus(c.id, k.id, (x) => { x.status = x.assetId ? "done" : "new"; }); }); }`,
  },

  {
    file: "20-store.js",
    why: "On the server, never fall back to keeping work in one browser: wait (up to 10 minutes) for the API instead of switching to localStorage after 10 seconds.",
    find: `const deadline = Date.now() + 10000;`,
    replace: `const deadline = Date.now() + (window.__seoServer ? 600000 : 10000);`,
  },

  {
    file: "80-app.js",
    why: "The Library's ticks are notes from the old tool. On the server the approval that counts is signed in the Approval Inbox (D-054), so the Library says so and links there. Added after the existing line; nothing is removed.",
    find: `"Flow: draft, then reviewed (fact-check ticked), approved, published. The fact-check and placeholder gate is fixed and cannot be switched off."));`,
    replace: `"Flow: draft, then reviewed (fact-check ticked), approved, published. The fact-check and placeholder gate is fixed and cannot be switched off."),
      window.__seoServer ? h("p", { class: "small", id: "inboxNote", style: "margin:6px 0 0" }, "These ticks are notes only. The approval that allows publishing is given in the ", h("a", { href: "/inbox" }, "Approval Inbox"), ", where the text is checked and signed.") : null);`,
  },
];

const sha = (s) => createHash("sha256").update(s).digest("hex");
function tl(text) {
  text = text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
  text = text.replace(/<\/script/g, "<\\/script").replace(/<!--/g, "<\\!--");
  return "`" + text + "`";
}
function kbJs() {
  const parts = ["const KB = Object.freeze({"];
  for (const [key, f] of KB_FILES) parts.push(`  ${key}: ${tl(readFileSync(join(KB_DIR, f), "utf8"))},`);
  parts.push("});");
  return parts.join("\n");
}

/** pure: build exactly as v2 did (no shim, no replacement, no patches), to prove the assembly matches. */
export function build({ pure = false } = {}) {
  const inputs = {};
  const head = readFileSync(join(SRC, "head.html"), "utf8"); inputs["legacy/head.html"] = sha(head);
  const parts = readdirSync(SRC).filter((f) => /^\d\d-.*\.js$/.test(f)).sort();
  const applied = [];
  const script = [];
  const shim = readFileSync(join(HERE, "src", "claude-shim.js"), "utf8"); inputs["web/claude-shim.js"] = sha(shim);
  if (!pure) script.push(`// ---- claude-shim (server) ----\n${shim}`);
  for (const f of parts) {
    let body; let label = f.replace(/\.js$/, "");
    if (f === "70-pipeline.js" && !pure) { body = readFileSync(join(HERE, "src", "70-runner-remote.js"), "utf8"); inputs["web/70-runner-remote.js"] = sha(body); label += " (replaced by 70-runner-remote)"; }
    else { body = readFileSync(join(SRC, f), "utf8"); inputs["legacy/" + f] = sha(body); }
    for (const p of pure ? [] : PATCHES.filter((x) => x.file === f)) {
      const n = body.split(p.find).length - 1;
      if (n !== 1) throw new Error(`patch for ${f} matched ${n} times (must be 1): ${p.find.slice(0, 80)}`);
      body = body.replace(p.find, () => p.replace);
      applied.push({ file: f, why: p.why });
    }
    if (body.includes("/*__KB__*/")) body = body.replace("/*__KB__*/", () => kbJs());
    script.push(`// ---- ${label} ----\n${body}`);
  }
  if (pure) return { html: head.replace("/*__SCRIPT__*/", () => script.join("\n")) };
  if (applied.length !== PATCHES.length) throw new Error("not every patch was applied");
  const joined = script.join("\n");
  if (/<\/script/i.test(joined) || joined.includes("<!--")) throw new Error("script contains '</script' or '<!--'; escape it");
  const html = head.replace("/*__SCRIPT__*/", () => joined);
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "index.html"), html);
  for (const [, f] of KB_FILES) inputs["kb/" + f] = sha(readFileSync(join(KB_DIR, f), "utf8"));
  const manifest = { output: "index.html", outputSha256: sha(html), bytes: Buffer.byteLength(html), inputs, patches: applied };
  writeFileSync(join(OUT, "build-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const m = build();
  console.log(`wrote apps/web/dist/index.html (${m.bytes} bytes, ${m.patches.length} patches)`);
}
