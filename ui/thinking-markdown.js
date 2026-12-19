// Thinking/tool-panel markdown: fenced code, prose, HTML fragments.
// Loaded after core-markdown.js (esc/highlightCode/MD globals).
// ---- streaming code blocks (thinking / tool panels / file writes) ----
// Split text into prose and fenced-code segments. An unclosed fence at
// end-of-text is a code segment still streaming in — it renders as a
// code block immediately, not as prose, and closes when the fence lands.
function splitCodeFences(text) {
  const src = String(text ?? "");
  const segs = [];
  // Fences may be indented up to 3 spaces (list items); the whole info
  // line is consumed (```html title="x" must not leak title into code),
  // language is its first token, code dedents by the fence indent.
  const re = /^( {0,3})([`~]{3,})([^\n]*)(?:\n|$)/gm;
  let pos = 0, m;
  while ((m = re.exec(src))) {
    const indent = m[1], fence = m[2];
    if (fence[0] === "`" && m[3].includes("`")) continue;
    const lang = (m[3].trim().split(/\s+/)[0] || "").replace(/[^A-Za-z0-9_+#.-]/g, "");
    const bodyStart = re.lastIndex;
    const closeRe = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[^\\S\\n]*$`, "gm");
    closeRe.lastIndex = bodyStart;
    const cm = closeRe.exec(src);
    if (m.index > pos) segs.push({ type: "text", text: src.slice(pos, m.index) });
    const dedent = (code) => indent ? code.split("\n").map((l) => l.startsWith(indent) ? l.slice(indent.length) : l).join("\n") : code;
    if (cm) {
      segs.push({ type: "code", lang, code: dedent(src.slice(bodyStart, cm.index).replace(/\n$/, "")), closed: true });
      pos = cm.index + cm[0].length;
      if (src[pos] === "\n") pos++;
      re.lastIndex = pos;
    } else {
      segs.push({ type: "code", lang, code: dedent(src.slice(bodyStart)), closed: false });
      pos = src.length;
      break;
    }
  }
  if (pos < src.length) segs.push({ type: "text", text: src.slice(pos) });
  return segs;
}
function langForPath(path) {
  const base = String(path ?? "").split(/[\\/]/).pop() ?? "";
  if (/^dockerfile/i.test(base)) return "dockerfile";
  if (/^makefile/i.test(base)) return "makefile";
  const ext = base.includes(".") ? base.split(".").pop().toLowerCase() : "";
  return ext || "code";
}
function codeBlockHtml(code, lang = "", label = "") {
  const shown = label || lang || "code";
  // Full text always; highlighting only bounded so a huge file cannot freeze the phone.
  const body = code.length <= 60000 && typeof highlightCode === "function" ? highlightCode(code, lang) : esc(code);
  return `<div class="code-block stream-code"><div class="code-bar"><span class="lang"><span class="code-dot"></span>${esc(shown)}</span></div><pre><code class="language-${esc(lang || "code")}">${body}</code></pre></div>`;
}
// Prose stays escaped plain text; every fenced block becomes a real
// code block (highlighted, editor theme via .code-block rules).
function codeRichHtml(text) {
  return splitCodeFences(text).map((s) => s.type === "code"
    ? codeBlockHtml(s.code, s.lang)
    : esc(s.text)).join("");
}
function hasCodeFence(text) { return /^ {0,3}[`~]{3,}/m.test(String(text ?? "")); }
// Markdown prose -> HTML, synchronous. Uses marked+DOMPurify when the
// CDN pair has loaded; otherwise a safe local parser (headings, lists,
// quotes, rules, links, bold/italic/strike/inline code) over escaped
// text, so thinking never shows raw ** or ` markers while waiting.
function mdInlineHtml(s, refs) {
  const codes = [];
  // Preserve valid entities (&lt; &amp; &#169;) instead of double-escaping
  // them into literal text; everything else is escaped (raw HTML = text).
  const escMd = (t) => esc(t).replace(/&amp;(#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]{1,31});/g, "&$1;");
  let out = escMd(String(s))
    .replace(/``([^\n]+?)``/g, (_m, c) => `\u0000${codes.push(`<code>${c.trim()}</code>`) - 1}\u0000`)
    .replace(/`([^`\n]+)`/g, (_m, c) => `\u0000${codes.push(`<code>${c}</code>`) - 1}\u0000`);
  out = out
    .replace(/\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)(?:\s+&quot;[^&]*&quot;)?\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\[([^\]\n]+)\]\[([^\]\n]*)\]/g, (m, label, id) => {
      const url = refs?.get((id || label).trim().toLowerCase());
      return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : m;
    })
    .replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>')
    // Emphasis needs non-space edges: 2 * 3 * 4 is multiplication, not italic.
    .replace(/\*\*(\S(?:[^*\n]*\S)?)\*\*/g, "<strong>$1</strong>")
    .replace(/__(\S(?:[^_\n]*\S)?)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*(\S(?:[^*\n]*\S)?)\*(?![*\w])/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(\S(?:[^_\n]*\S)?)_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~(\S(?:[^~\n]*\S)?)~~/g, "<del>$1</del>");
  return out.replace(/\u0000(\d+)\u0000/g, (_m, n) => codes[Number(n)] ?? "");
}
function mdProseHtml(text) {
  const src = String(text ?? "");
  if (typeof MD !== "undefined" && MD) {
    try {
      return MD.purify.sanitize(MD.marked.parse(src, { gfm: true, breaks: true }), {
        ADD_ATTR: ["target"],
        FORBID_TAGS: ["style", "title", "head", "meta", "link", "base", "form", "input", "button", "select", "textarea", "iframe", "object", "embed", "frame", "frameset", "script"],
      }).replace(/<a href=/g, '<a target="_blank" rel="noopener noreferrer" href=');
    } catch { /* fall through to the local parser */ }
  }
  const blocks = [];
  let list = null, para = [], quote = [], table = null, htmlFrag = [], indented = [];
  const refs = new Map();
  const lines = src.split("\n").filter((line) => {
    const m = /^ {0,3}\[([^\]]+)\]:\s*(https?:\/\/\S+)\s*$/.exec(line);
    if (m) { refs.set(m[1].trim().toLowerCase(), m[2]); return false; }
    return true;
  });
  const inline = (t) => mdInlineHtml(t, refs);
  const flushPara = () => { if (para.length) { blocks.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; } };
  const flushList = () => { if (list) { blocks.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`); list = null; } };
  const flushQuote = () => { if (quote.length) { blocks.push(`<blockquote>${quote.map(inline).join("<br>")}</blockquote>`); quote = []; } };
  const flushTable = () => {
    if (!table) return;
    const cell = (c, tag) => `<${tag}>${inline(c.trim())}</${tag}>`;
    blocks.push(`<table><thead><tr>${table.head.map((c) => cell(c, "th")).join("")}</tr></thead><tbody>${table.rows.map((r) => `<tr>${r.map((c) => cell(c, "td")).join("")}</tr>`).join("")}</tbody></table>`);
    table = null;
  };
  // Unfenced HTML fragments (thinking about markup) render as an escaped
  // code block with indentation intact, not a collapsed paragraph.
  const flushHtml = () => { if (htmlFrag.length) { blocks.push(codeBlockHtml(htmlFrag.join("\n"), "html")); htmlFrag = []; } };
  const flushIndented = () => { if (indented.length) { blocks.push(codeBlockHtml(indented.join("\n"), "")); indented = []; } };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); flushTable(); flushHtml(); flushIndented(); };
  const splitRow = (t) => t.replace(/^\||\|$/g, "").split("|");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], t = line.trim();
    const h = /^(#{1,6})\s+(.*)$/.exec(t);
    const ul = /^[-*•]\s+(.*)$/.exec(t);
    const ol = /^\d+[.)]\s+(.*)$/.exec(t);
    const next = (lines[i + 1] ?? "").trim();
    if (!t) { flushAll(); }
    else if (/^ {4}\S/.test(line) && !para.length && !list) { flushQuote(); flushTable(); flushHtml(); indented.push(line.slice(4)); }
    else if (/^(?:<!doctype|<html[\s>]|<head[\s>]|<body[\s>]|<\/?[A-Za-z][\w-]*(\s[^>]*)?\/?>)/.test(t) && (htmlFrag.length || /^(?:<!doctype|<html|<head|<body)/i.test(t) || /^(?:<\/?[A-Za-z][\w-]*(\s[^>]*)?\/?>)\s*$/.test(t) && /^(?:<\/?[A-Za-z][\w-]*(\s[^>]*)?\/?>)/.test(next))) {
      flushPara(); flushList(); flushQuote(); flushTable(); flushIndented(); htmlFrag.push(line);
    }
    else if (h) { flushAll(); blocks.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); }
    else if (/^(=+|-+)$/.test(next) && !/^\s*[-*•]\s/.test(line) && t.length > 1) {
      flushAll(); blocks.push(`<h${next[0] === "=" ? 1 : 2}>${inline(t)}</h${next[0] === "=" ? 1 : 2}>`); i++;
    }
    else if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { flushAll(); blocks.push("<hr>"); }
    else if (t.includes("|") && /^\|?[\s:|-]+\|?$/.test(next) && next.includes("-")) {
      flushPara(); flushList(); flushQuote(); flushHtml(); flushIndented();
      table = { head: splitRow(t), rows: [] }; i++;
    }
    else if (table && t.includes("|")) { table.rows.push(splitRow(t)); }
    else if (t.startsWith(">")) { flushPara(); flushList(); flushTable(); flushHtml(); flushIndented(); quote.push(t.replace(/^>\s?/, "")); }
    else if (ul || ol) {
      flushPara(); flushQuote(); flushTable(); flushHtml(); flushIndented();
      const tag = ul ? "ul" : "ol";
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((ul || ol)[1]);
    } else { flushList(); flushQuote(); flushTable(); flushHtml(); flushIndented(); para.push(line); }
  }
  flushAll();
  return blocks.join("");
}
// Thinking text parsed properly: markdown prose rendered as markdown,
// fenced code (closed or still streaming) as code blocks.
function thinkingHtml(text) {
  return splitCodeFences(text).map((s) => s.type === "code"
    ? codeBlockHtml(s.code, s.lang)
    : (s.text.trim() ? `<div class="tl-md">${mdProseHtml(s.text)}</div>` : "")).join("");
}
// Unescape a JSON string prefix (streaming arguments are partial JSON:
// the closing quote may not have arrived yet). Stops cleanly at a
// truncated escape instead of throwing.
function unescapeJsonPrefix(s) {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') break;
    if (c !== "\\") { out += c; continue; }
    const n = s[++i];
    if (n === undefined) break;
    if (n === "n") out += "\n";
    else if (n === "t") out += "\t";
    else if (n === "r") out += "\r";
    else if (n === "b") out += "\b";
    else if (n === "f") out += "\f";
    else if (n === "u") {
      const hex = s.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 4;
    } else out += n;
  }
  return out;
}
/** A file being written, extracted from tool arguments — complete or
 *  still streaming (partial JSON). Returns {path, content, lang, rest}
 *  or null when the call carries no file body. `rest` is the remaining
 *  parameters (complete calls only) so nothing is hidden. */
function extractStreamingFile(request) {
  let obj = null;
  if (request && typeof request === "object") obj = request;
  else if (typeof request === "string") { try { obj = JSON.parse(request); } catch {} }
  if (obj && typeof obj === "object") {
    const key = ["content", "text", "code", "body"].find((k) => typeof obj[k] === "string" && obj[k]);
    const path = typeof obj.path === "string" ? obj.path : typeof obj.file === "string" ? obj.file : typeof obj.filename === "string" ? obj.filename : "";
    // A bare "text" argument is not a file; content/code/body are file
    // bodies even before a path arrives (arguments stream key-by-key —
    // the model may send the body first, the path last).
    if (!key || (!path && key === "text")) return null;
    const rest = { ...obj }; delete rest[key];
    return { path, content: obj[key], lang: langForPath(path), rest: Object.keys(rest).length ? rest : null, partial: false };
  }
  if (typeof request !== "string") return null;
  const pathM = /"(?:path|file|filename)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(request);
  const bodyM = /"(content|text|code|body)"\s*:\s*"/.exec(request);
  if (!bodyM) return null;
  const path = pathM ? unescapeJsonPrefix(pathM[1]) : "";
  if (!path && bodyM[1] === "text") return null;
  return { path, content: unescapeJsonPrefix(request.slice(bodyM.index + bodyM[0].length)), lang: langForPath(path), rest: null, partial: true };
}

