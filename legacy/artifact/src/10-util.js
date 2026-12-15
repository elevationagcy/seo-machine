/* ===== util: DOM helpers, escaping, dialogs, toasts, capabilities ===== */
const use = (n) => (window.claude && window.claude.use) ? window.claude.use(n).catch(() => null) : Promise.resolve(null);

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const PROP_ATTRS = new Set(["value", "checked", "disabled", "selected", "open", "indeterminate", "readOnly", "multiple"]);
/** Create an element. Strings in children become text nodes (never HTML). `html` attr is only used with
 *  output of our own escaping Markdown renderer or static strings. */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false && !PROP_ATTRS.has(k)) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k === "html") el.innerHTML = v;
      else if (k === "dataset") Object.assign(el.dataset, v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (PROP_ATTRS.has(k)) el[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  appendKids(el, kids);
  return el;
}
function appendKids(el, kids) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) appendKids(el, k);
    else if (k instanceof Node) el.appendChild(k);
    else el.appendChild(document.createTextNode(String(k)));
  }
}
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function slugify(s, maxWords = 0) {
  let out = String(s || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (maxWords) out = out.split("-").slice(0, maxWords).join("-");
  return out;
}
function uid(prefix = "") { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function nowIso() { return new Date().toISOString(); }
function todayStr() { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }
function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso); if (isNaN(d)) return "";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
function debounce(fn, ms) {
  let t = null;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => { t = null; fn(...a); }, ms); };
  d.flush = (...a) => { if (t) { clearTimeout(t); t = null; fn(...a); } };
  d.cancel = () => { clearTimeout(t); t = null; };
  return d;
}
function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
function asArray(v) {
  if (Array.isArray(v)) return v;
  if (v == null || v === "") return [];
  if (typeof v === "string") return v.split("\n").map((s) => s.trim()).filter(Boolean);
  return [v];
}
function wordCount(s) { const m = String(s || "").match(/[A-Za-z0-9À-ɏ$%][\w'’$%.,-]*/g); return m ? m.length : 0; }
function round1(n) { return Math.round(n * 10) / 10; }
function fmtScore(n) { return (typeof n === "number" && isFinite(n)) ? n.toFixed(1) : "-"; }

function scoreChip(n, label) {
  if (typeof n !== "number" || !isFinite(n)) return h("span", { class: "chip neutral" }, label ? label + " -" : "-");
  const band = n >= 9 ? "score-good" : n >= 7 ? "score-mid" : "score-bad";
  const word = n >= 9 ? "strong" : n >= 7 ? "fair" : "weak";
  return h("span", { class: "chip " + band, title: "Score " + n.toFixed(1) + " of 10 (" + word + ")" }, (label ? label + " " : "") + n.toFixed(1));
}
const STATUS_LABEL = { passed: "passed", "below target": "below target", "needs facts": "needs facts", truncated: "truncated", "too similar": "too similar" };
function statusChip(st) { return h("span", { class: "chip st-" + slugify(st || "none") }, st || "none"); }

const HONESTY = "Scores are Claude grading Claude's own draft against the rubric, plus automatic checks. They catch a lot and are not a substitute for a person reading the page before it goes live.";
function honestyNote() { return h("p", { class: "honesty" }, HONESTY); }

/* ---- toasts ---- */
function toast(msg, kind = "") {
  const box = $("#toasts");
  const t = h("div", { class: "toast " + kind }, msg);
  box.appendChild(t);
  setTimeout(() => t.remove(), kind === "err" ? 7000 : 3500);
}

/* ---- dialogs (no alert/confirm/prompt) ---- */
let dialogStack = [];
function openDialog({ title, body, actions = [], wide = false, onClose }) {
  const prevFocus = document.activeElement;
  const titleId = uid("dlg");
  const close = () => {
    overlay.remove();
    dialogStack = dialogStack.filter((d) => d !== overlay);
    document.removeEventListener("keydown", onKey, true);
    if (onClose) onClose();
    if (prevFocus && prevFocus.focus && document.contains(prevFocus)) prevFocus.focus();
  };
  const onKey = (e) => { if (e.key === "Escape" && dialogStack[dialogStack.length - 1] === overlay) { e.preventDefault(); close(); } };
  const actionEls = actions.map((a) => h("button", {
    type: "button", class: "btn " + (a.primary ? "primary " : "") + (a.danger ? "danger " : ""), disabled: !!a.disabled, title: a.title,
    onclick: async (e) => { if (a.onClick) { const r = await a.onClick(e, close); if (r === false) return; } close(); },
  }, a.label));
  const dlg = h("div", { class: "dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": titleId, style: wide ? "max-width:980px" : null },
    h("h2", { id: titleId }, title), body, actionEls.length ? h("div", { class: "actions" }, actionEls) : null);
  const overlay = h("div", { class: "overlay", onmousedown: (e) => { if (e.target === overlay) close(); } }, dlg);
  document.body.appendChild(overlay);
  dialogStack.push(overlay);
  document.addEventListener("keydown", onKey, true);
  const first = dlg.querySelector("textarea, input, select, button.primary, button");
  if (first) first.focus();
  return { close, el: dlg, actions: actionEls };
}
function confirmDialog(message, { okLabel = "OK", danger = false, title = "Please confirm" } = {}) {
  return new Promise((resolve) => {
    let done = false;
    openDialog({
      title, body: h("p", {}, message),
      actions: [
        { label: "Cancel", onClick: () => { done = true; resolve(false); } },
        { label: okLabel, primary: !danger, danger, onClick: () => { done = true; resolve(true); } },
      ],
      onClose: () => { if (!done) resolve(false); },
    });
  });
}

/* ---- clipboard: only inside click handlers ---- */
async function copyText(text) {
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("no clipboard");
    await navigator.clipboard.writeText(text);
    toast("Copied");
  } catch (e) {
    const ta = h("textarea", { class: "code big", readOnly: true, "aria-label": "Text to copy" });
    ta.value = text;
    openDialog({
      title: "Copy manually", body: h("div", {}, h("p", { class: "small muted" }, "The browser blocked direct copying here. The text is selected: press Ctrl+C (Cmd+C on a Mac)."), ta),
      actions: [{ label: "Done", primary: true }],
    });
    setTimeout(() => { ta.focus(); ta.select(); }, 30);
  }
}
function copyBtn(getText, label = "Copy") {
  return h("button", { type: "button", class: "btn small", onclick: () => copyText(typeof getText === "function" ? getText() : getText) }, label);
}

/* ---- capabilities ---- */
const caps = { sample: undefined, downloads: undefined, aiState: "checking", aiReason: "Checking AI access", mock: false };
function downloadBtn(filename, getData, label) {
  if (!caps.downloads) return null;
  return h("button", { type: "button", class: "btn small", onclick: async () => {
    try { await caps.downloads.save({ filename: typeof filename === "function" ? filename() : filename, data: getData() }); toast("Download started"); }
    catch (e) { toast("Download failed: " + ((e && e.message) || "unknown error"), "err"); }
  } }, label || "Download");
}
function aiDisabledReason() {
  if (caps.aiState === "ready") return "";
  return caps.aiReason || "AI is unavailable in this view";
}
