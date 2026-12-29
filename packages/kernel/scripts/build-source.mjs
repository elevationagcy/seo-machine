// Assemble the v2 core into one script, exactly as v2's build.py did for the browser,
// so the server runs the same code the artifact ran.
//
// Inputs (copied verbatim from legacy/artifact; a test proves they are byte-identical):
//   legacy/00-kb.js ... legacy/70-pipeline.js   the nine core files (no UI, no store)
//   kb/*.md                                      the five knowledge files
// Output:
//   dist/kernel-source.js       the assembled script (classic-script semantics, loaded with new Function)
//   dist/kernel-manifest.json   sha256 of every input and of the output
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CORE_FILES = [
  "00-kb.js", "10-util.js", "15-types.js", "30-md.js", "40-lint.js",
  "45-data.js", "50-prompts.js", "60-sampler.js", "70-pipeline.js",
];
// Same keys and files, in the same order, as legacy/artifact/src/build.py
export const KB_FILES = [
  ["playbook", "playbook.md"],
  ["templates", "asset-templates.md"],
  ["keywords", "keyword-method.md"],
  ["aeo", "aeo-2026.md"],
  ["audit", "audit-checklist.md"],
];

const sha = (s) => createHash("sha256").update(s).digest("hex");

// Port of build.py tl(): escape text for a JS template literal inside an HTML <script>.
function tl(text) {
  text = text.replaceAll("\\", "\\\\").replaceAll("`", "\\`").replaceAll("${", "\\${");
  text = text.replaceAll("</script", "<\\/script").replaceAll("<!--", "<\\!--");
  return "`" + text + "`";
}

function kbJs(kb) {
  const parts = ["const KB = Object.freeze({"];
  for (const [key, fname] of KB_FILES) parts.push(`  ${key}: ${tl(kb[fname])},`);
  parts.push("});");
  return parts.join("\n");
}

const manifest = { inputs: {}, kb: {} };
const kb = {};
for (const [, fname] of KB_FILES) {
  kb[fname] = readFileSync(join(ROOT, "kb", fname), "utf8");
  manifest.kb[fname] = sha(kb[fname]);
}
const parts = [];
for (const f of CORE_FILES) {
  let body = readFileSync(join(ROOT, "legacy", f), "utf8");
  manifest.inputs[f] = sha(body);
  if (body.includes("/*__KB__*/")) body = body.replace("/*__KB__*/", kbJs(kb));
  parts.push(`// ---- ${f.replace(/\.js$/, "")} ----\n${body}`);
}
const source = parts.join("\n");
manifest.output = sha(source);
manifest.kbVersion = sha(KB_FILES.map(([, f]) => manifest.kb[f]).join(""));
mkdirSync(join(ROOT, "dist"), { recursive: true });
writeFileSync(join(ROOT, "dist", "kernel-source.js"), source);
writeFileSync(join(ROOT, "dist", "kernel-manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`kernel-source.js: ${source.length} chars, sha256 ${manifest.output.slice(0, 16)}..., kb ${manifest.kbVersion.slice(0, 12)}`);

// Scoring v3 (docs/SCORING-V3.md): the v3 variant's added source is read at runtime from next to
// the compiled index.js, so ship it in dist/. It is not part of kernel-source.js or the manifest:
// the v2 variant and its hashes stay exactly as above.
copyFileSync(join(ROOT, "src", "scoring-v3.js"), join(ROOT, "dist", "scoring-v3.js"));
console.log("scoring-v3.js copied to dist/");

// Job context (docs/PHASE-3-SPEC.md Part K): the added source of each feature, read at runtime the same way.
for (const f of ["job-context-serp.js", "job-context-competitors.js", "job-context-ymyl.js"]) copyFileSync(join(ROOT, "src", f), join(ROOT, "dist", f));
console.log("job-context-*.js copied to dist/");
