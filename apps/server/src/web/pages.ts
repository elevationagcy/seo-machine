/** Server-rendered pages (sign-in, 2FA, account). Plain HTML forms: they work without JavaScript. */

export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CSS = `
:root { --bg:#f6f7f9; --panel:#fff; --panel-2:#f0f2f5; --fg:#1b1f24; --muted:#5b6470; --border:#d9dde3; --accent:#2456c9; --accent-fg:#fff; --accent-soft:#e6edfb; --bad:#b42318; --bad-bg:#fde8e7; --good:#1a7f37; --good-bg:#e6f4ea; --radius:8px; }
@media (prefers-color-scheme: dark) { :root { --bg:#111418; --panel:#191d23; --panel-2:#20252c; --fg:#e7eaee; --muted:#9aa4b1; --border:#2f363f; --accent:#7ea2ff; --accent-fg:#0d1220; --accent-soft:#1f2a44; --bad:#ff8a80; --bad-bg:#3a1d1b; --good:#7ee2a0; --good-bg:#16301f; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; }
a { color:var(--accent); }
.wrap { max-width: 980px; margin: 0 auto; padding: 24px 20px 64px; }
.narrow { max-width: 420px; margin: 8vh auto; padding: 0 20px; }
header.top { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:12px 20px; background:var(--panel); border-bottom:1px solid var(--border); }
header.top .brand { font-weight:600; }
.panel { background:var(--panel); border:1px solid var(--border); border-radius:var(--radius); padding:20px; margin-bottom:16px; }
h1 { font-size:1.35rem; margin:0 0 12px; } h2 { font-size:1.1rem; margin:0 0 12px; }
label { display:block; font-weight:500; margin:12px 0 4px; }
input[type=text], input[type=email], input[type=password], input[type=number], select { width:100%; padding:9px 10px; border:1px solid var(--border); border-radius:6px; background:var(--panel); color:var(--fg); font:inherit; }
input.code { font-size:1.4rem; letter-spacing:.3em; text-align:center; }
button, .btn { display:inline-block; margin-top:14px; padding:9px 16px; border:0; border-radius:6px; background:var(--accent); color:var(--accent-fg); font:inherit; font-weight:600; cursor:pointer; text-decoration:none; }
button.secondary { background:var(--panel-2); color:var(--fg); border:1px solid var(--border); }
button.danger { background:var(--bad); color:#fff; }
.msg { padding:10px 12px; border-radius:6px; margin:0 0 12px; }
.msg.err { background:var(--bad-bg); } .msg.ok { background:var(--good-bg); }
.muted { color:var(--muted); } .small { font-size:.85rem; }
table { width:100%; border-collapse:collapse; font-size:.92rem; }
th, td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--border); vertical-align:top; }
th { color:var(--muted); font-weight:500; }
code, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.codes { display:grid; grid-template-columns:repeat(2,1fr); gap:6px 18px; font-family:ui-monospace,Menlo,monospace; font-size:1.05rem; padding:12px; background:var(--panel-2); border-radius:6px; }
.qr { background:#fff; padding:12px; display:inline-block; border-radius:8px; } .qr svg { width:200px; height:200px; display:block; }
.row { display:flex; gap:12px; flex-wrap:wrap; } .row > * { flex:1 1 160px; }
.bar { height:8px; background:var(--panel-2); border-radius:4px; overflow:hidden; } .bar > span { display:block; height:100%; background:var(--accent); }
.bar.warn > span { background:#c27c0e; } .bar.over > span { background:var(--bad); }
nav.tabs a { margin-right:14px; }
@media (max-width:700px) { header.top { flex-wrap:wrap; } header.top a, header.top button { display:inline-block; min-height:40px; padding:9px 4px !important; } }
`;

export function page(title: string, body: string, opts: { user?: { email: string; role: string } | null; narrow?: boolean } = {}): string {
  const top = opts.user
    ? `<header class="top"><span class="brand"><a href="/" style="text-decoration:none;color:inherit">SEO Asset Machine</a></span><span class="small muted">${esc(opts.user.email)} (${esc(opts.user.role)}) · <a href="/inbox">Inbox</a> · <a href="/strategy">Strategy</a> · <a href="/data">Data</a> · <a href="/publishing">Publishing</a> · <a href="/account">Account</a> · <form method="post" action="/logout" style="display:inline"><button class="secondary" style="margin:0;padding:3px 10px">Sign out</button></form></span></header>`
    : "";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${esc(title)} · SEO Asset Machine</title><style>${CSS}</style></head><body>${top}<main class="${opts.narrow ? "narrow" : "wrap"}">${body}</main></body></html>`;
}

export const msg = (text: string | null | undefined, kind: "err" | "ok" = "err") => (text ? `<div class="msg ${kind}" role="${kind === "err" ? "alert" : "status"}">${esc(text)}</div>` : "");
export const hidden = (name: string, value: string) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
