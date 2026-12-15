/* ===== md: small Markdown-to-HTML renderer. Escapes first, emits only its own tags. ===== */
const MD = (() => {
  const SAFE_URL = /^https:\/\/[^\s<>"'`]+$/;
  function inline(raw, opt) {
    let s = esc(raw);
    const tokens = [];
    const keep = (html) => { tokens.push(html); return "\u0000" + (tokens.length - 1) + "\u0000"; };
    // code spans
    s = s.replace(/`([^`]+)`/g, (m, c) => keep("<code>" + c + "</code>"));
    // links: [text](url) — only https:// becomes a link; anything else renders as its text
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, text, url) => {
      const inner = emph(text, opt);
      const decoded = url.replace(/&amp;/g, "&");
      if (SAFE_URL.test(decoded) && !/&(quot|#39|lt|gt);/.test(url)) return keep('<a href="' + url + '">' + inner + "</a>");
      return keep(inner);
    });
    s = emph(s, opt);
    return s.replace(/\u0000(\d+)\u0000/g, (m, i) => tokens[+i]);
  }
  function emph(s, opt) {
    s = s.replace(/\*\*(?=\S)([^*]+?)(?<=\S)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__(?=\S)([^_]+?)(?<=\S)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)(?<=\S)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^_\w])_(?=\S)([^_\n]+?)(?<=\S)_(?![_\w])/g, "$1<em>$2</em>");
    if (opt && opt.highlightAdd) s = s.replace(/\[ADD:[^\]\n]*\]/g, (m) => "<mark>" + m + "</mark>");
    return s;
  }
  const RE = {
    blank: /^\s*$/,
    fence: /^\s*(```|~~~)/,
    heading: /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
    hr: /^\s{0,3}([-*_])(\s*\1){2,}\s*$/,
    tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
    quote: /^\s{0,3}>\s?/,
    list: /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/,
  };
  function splitRow(line) {
    let t = line.trim();
    if (t.startsWith("|")) t = t.slice(1);
    if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
    return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
  }
  function isBlockStart(lines, i) {
    const l = lines[i];
    return RE.fence.test(l) || RE.heading.test(l) || RE.hr.test(l) || RE.quote.test(l) || RE.list.test(l) ||
      (l.includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1]));
  }
  function parseList(lines, i, opt) {
    const first = RE.list.exec(lines[i]);
    const indent = first[1].length;
    const ordered = /\d/.test(first[2]);
    const items = [];
    while (i < lines.length) {
      const m = RE.list.exec(lines[i]);
      if (!m || m[1].length < indent) break;
      if (m[1].length > indent) { // nested list belongs to previous item
        const sub = parseList(lines, i, opt);
        if (items.length) items[items.length - 1].sub += sub.html; else items.push({ text: "", sub: sub.html });
        i = sub.next; continue;
      }
      if (/\d/.test(m[2]) !== ordered) break;
      let text = m[3];
      i++;
      while (i < lines.length && !RE.blank.test(lines[i]) && !RE.list.test(lines[i]) && !isBlockStart(lines, i)) { text += " " + lines[i].trim(); i++; }
      items.push({ text, sub: "" });
      // allow a single blank line between items of the same list
      if (i < lines.length - 1 && RE.blank.test(lines[i]) && RE.list.test(lines[i + 1])) {
        const n = RE.list.exec(lines[i + 1]);
        if (n[1].length >= indent && /\d/.test(n[2]) === ordered) i++;
      }
    }
    const tag = ordered ? "ol" : "ul";
    return { html: "<" + tag + ">" + items.map((it) => "<li>" + inline(it.text, opt) + it.sub + "</li>").join("") + "</" + tag + ">", next: i };
  }
  function render(src, opt = {}) {
    const lines = String(src == null ? "" : src).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (RE.blank.test(line)) { i++; continue; }
      if (RE.fence.test(line)) {
        const fence = RE.fence.exec(line)[1];
        const buf = []; i++;
        while (i < lines.length && !lines[i].trim().startsWith(fence)) { buf.push(lines[i]); i++; }
        i++;
        out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>");
        continue;
      }
      let m;
      if ((m = RE.heading.exec(line))) { const n = m[1].length; out.push("<h" + n + ">" + inline(m[2], opt) + "</h" + n + ">"); i++; continue; }
      if (RE.hr.test(line)) { out.push("<hr>"); i++; continue; }
      if (line.includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) {
        const head = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes("|") && !RE.blank.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
        out.push("<table><thead><tr>" + head.map((c) => "<th>" + inline(c, opt) + "</th>").join("") + "</tr></thead><tbody>" +
          rows.map((r) => "<tr>" + head.map((_, j) => "<td>" + inline(r[j] || "", opt) + "</td>").join("") + "</tr>").join("") + "</tbody></table>");
        continue;
      }
      if (RE.quote.test(line)) {
        const buf = [];
        while (i < lines.length && RE.quote.test(lines[i])) { buf.push(lines[i].replace(RE.quote, "")); i++; }
        out.push("<blockquote>" + render(buf.join("\n"), opt) + "</blockquote>");
        continue;
      }
      if (RE.list.test(line)) { const r = parseList(lines, i, opt); out.push(r.html); i = r.next; continue; }
      const buf = [line.trim()]; i++;
      while (i < lines.length && !RE.blank.test(lines[i]) && !isBlockStart(lines, i)) { buf.push(lines[i].trim()); i++; }
      out.push("<p>" + inline(buf.join(" "), opt) + "</p>");
    }
    return out.join("\n");
  }
  /** Strip inline markdown to plain text (for lint and similarity). */
  function plain(s) {
    return String(s || "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|\W)[*_](\S[^*_]*?)[*_](?=\W|$)/g, "$1$2");
  }
  /** Block structure for lint. */
  function blocks(src) {
    const lines = String(src == null ? "" : src).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0, inFence = false;
    let para = [];
    const flushPara = () => { if (para.length) { out.push({ type: "p", text: plain(para.join(" ")) }); para = []; } };
    while (i < lines.length) {
      const line = lines[i];
      if (RE.fence.test(line)) { flushPara(); inFence = !inFence; i++; continue; }
      if (inFence) { i++; continue; }
      let m;
      if (RE.blank.test(line)) { flushPara(); i++; continue; }
      if ((m = RE.heading.exec(line))) { flushPara(); out.push({ type: "h", level: m[1].length, text: plain(m[2]) }); i++; continue; }
      if (RE.hr.test(line)) { flushPara(); i++; continue; }
      if (line.includes("|") && (RE.tableSep.test(line) || (i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) || /^\s*\|/.test(line))) {
        flushPara(); if (!RE.tableSep.test(line)) out.push({ type: "row", text: plain(splitRow(line).join(" ")) }); i++; continue;
      }
      if ((m = RE.list.exec(line))) { flushPara(); out.push({ type: "li", text: plain(m[3]) }); i++; continue; }
      if (RE.quote.test(line)) { flushPara(); out.push({ type: "p", text: plain(line.replace(RE.quote, "")) }); i++; continue; }
      para.push(line.trim()); i++;
    }
    flushPara();
    return out;
  }
  return { render, inline, plain, blocks };
})();
