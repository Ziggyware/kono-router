// ---- 8. touch code editor: symbol bar, pairs, indent, format, find -------------
const SYM_KEYS = ["undo", "redo", null, "tab", "untab", null, "{", "[", "(", "<", "=>", "=", ";", ":", ".", ",", '"', "'", "`", "comment", "$", "_", "?", "|", "&", null, "find", "snippet", "format", "save"];
const SYM_LABELS = { undo: "↶", redo: "↷", tab: "⇥", untab: "⇤", "{": "{}", "[": "[]", "(": "()", "<": "<>", comment: "//", find: "Find", snippet: "Snippets", format: "Format", save: "Save" };
const SYM_TITLES = { undo: "Undo", redo: "Redo", tab: "Indent", untab: "Outdent", comment: "Toggle line comment", find: "Find in file or project", snippet: "Insert snippet", format: "Format document", save: "Save file" };

function kitEditorBarHTML() {
  return `<div class="wsp-symbar" role="toolbar" aria-label="Code symbol and helper bar">${SYM_KEYS.map((k) => k === null
    ? `<span class="sym-sep" aria-hidden="true"></span>`
    : `<button type="button" data-sym="${esc(k)}" class="${["find", "snippet", "format"].includes(k) ? "lbl" : k === "save" ? "lbl acc" : ""}" title="${esc(SYM_TITLES[k] || `Insert ${k}`)}" aria-label="${esc(SYM_TITLES[k] || `Insert ${k}`)}">${SYM_LABELS[k] ?? esc(k)}</button>`).join("")}</div>`;
}

// Replace the current selection while preserving the native undo stack when focused.
function edReplace(ed, text, selStart, selEnd, focus = false) {
  if (focus) ed.focus({ preventScroll: true });
  let ok = false;
  if (focus && typeof document.execCommand === "function") {
    try { ok = document.execCommand("insertText", false, text); } catch { ok = false; }
  }
  if (!ok) {
    ed.setRangeText(text, ed.selectionStart, ed.selectionEnd, "end");
    ed.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (selStart !== undefined) ed.setSelectionRange(selStart, selEnd ?? selStart);
}

function kitInsertToken(ed, tok) {
  const pairs = { "{": "}", "[": "]", "(": ")", "<": ">", '"': '"', "'": "'", "`": "`" };
  const s = ed.selectionStart, e = ed.selectionEnd;
  const selected = ed.value.slice(s, e);
  if (pairs[tok]) {
    const wrapped = tok + selected + pairs[tok];
    const at = s + 1;
    edReplace(ed, wrapped, selected ? s + wrapped.length : at, selected ? s + wrapped.length : at, true);
  } else {
    edReplace(ed, tok, s + tok.length, s + tok.length, true);
  }
}

function kitCommentToken(path) {
  if (/\.py$|\.(sh|bash|zsh|ya?ml|toml|rb)$/i.test(path)) return ["# ", ""];
  if (/\.css$/i.test(path)) return ["/* ", " */"];
  if (/\.html?$|\.xml$|\.svg$/i.test(path)) return ["<!-- ", " -->"];
  return ["// ", ""];
}

function kitToggleComment(ed, path) {
  const [open, close] = kitCommentToken(path);
  const s = ed.selectionStart, e = ed.selectionEnd;
  const v = ed.value;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  let le = v.indexOf("\n", e); if (le < 0) le = v.length;
  if (e > ls && v[e - 1] === "\n") le = e - 1;
  const block = v.slice(ls, le);
  const lines = block.split("\n");
  const allMarked = lines.every((l) => !l.trim() || l.trimStart().startsWith(open.trim()));
  const next = lines.map((l) => {
    if (!l.trim()) return l;
    if (allMarked) {
      let out = l.replace(new RegExp("^(\\s*)" + open.trim().replace(/[/*<>&!-]/g, "\\$&") + "\\s?"), "$1");
      if (close && out.trimEnd().endsWith(close.trim())) out = out.replace(new RegExp("\\s?" + close.trim().replace(/[/*<>&!-]/g, "\\$&") + "\\s*$"), "");
      return out;
    }
    return close ? open + l + close : l.replace(/^(\s*)/, "$1" + open);
  }).join("\n");
  // edReplace replaces the current selection; widen it to the full block first.
  ed.setSelectionRange(ls, le);
  edReplace(ed, next, ls, ls + next.length, true);
}

function kitIndentUnit() {
  const override = globalThis.editorIndentUnitOverride;
  if (Number.isFinite(override) && override >= 1) return " ".repeat(Math.min(8, override | 0) || 2);
  const n = typeof preferences !== "undefined" ? preferences.editorTabSize : 2;
  return " ".repeat(Math.min(8, Math.max(1, n | 0)) || 2);
}

function kitIndent(ed, outdent = false) {
  const s = ed.selectionStart, e = ed.selectionEnd, v = ed.value;
  const multi = v.slice(s, e).includes("\n");
  if (!multi && !outdent) return false;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  let le = v.indexOf("\n", e); if (le < 0) le = v.length;
  // A selection ending at column 0 does not include that line.
  if (e > ls && v[e - 1] === "\n") le = e - 1;
  const unit = kitIndentUnit();
  const block = v.slice(ls, le);
  const next = block.split("\n").map((l) => outdent ? l.replace(new RegExp("^(?: {1," + unit.length + "}|\\t)"), "") : unit + l).join("\n");
  // edReplace replaces the current selection; widen it to the full block first.
  ed.setSelectionRange(ls, le);
  edReplace(ed, next, ls, ls + next.length, true);
  if (!multi && outdent) {
    // Single-line outdent: keep a collapsed caret, shifted by the removed indent.
    const removed = Math.min(block.length - next.length, Math.max(0, s - ls));
    ed.setSelectionRange(Math.max(ls, s - removed), Math.max(ls, s - removed));
  }
  return true;
}

function kitAutoIndentEdit(ed) {
  const s = ed.selectionStart, e = ed.selectionEnd;
  if (s !== e) return false;
  const v = ed.value;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  const line = v.slice(ls, s);
  if (!line.trim() && ls === s) return false;
  const base = (line.match(/^\s*/) || [""])[0];
  const before = v[s - 1] || "", after = v[s] || "";
  const opens = /[{([]\s*$/.test(line) || /:\s*$/.test(line) && !/:\s*\/\//.test(line);
  const pair = (before === "{" && after === "}") || (before === "[" && after === "]") || (before === "(" && after === ")");
  const indent = base + (opens ? kitIndentUnit() : "");
  const text = pair ? `\n${indent}\n${base}` : `\n${indent}`;
  const caret = s + 1 + indent.length;
  edReplace(ed, text, caret, caret, false);
  return true;
}

function kitEditorKeydown(e, ed) {
  if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    e.preventDefault();
    kitMoveLines(ed, e.key === "ArrowUp" ? -1 : 1);
    return true;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "d") {
    e.preventDefault();
    kitDuplicateLines(ed);
    return true;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return false;
  const s = ed.selectionStart, en = ed.selectionEnd, v = ed.value;
  if (e.key === "Enter" && s === en && (typeof preferences === "undefined" || preferences.editorAutoIndent)) {
    if (kitAutoIndentEdit(ed)) { e.preventDefault(); return true; }
    return false;
  }
  if (typeof preferences !== "undefined" && !preferences.editorAutoPairs) return false;
  if (e.key === "Backspace" && s === en && s > 0) {
    const pairs = { "{": "}", "[": "]", "(": ")", "<": ">", '"': '"', "'": "'", "`": "`" };
    if (pairs[v[s - 1]] && pairs[v[s - 1]] === v[s]) {
      e.preventDefault();
      let ok = false;
      if (typeof document.execCommand === "function") {
        ed.setSelectionRange(s - 1, s + 1);
        try { ok = document.execCommand("delete"); } catch { ok = false; }
      }
      if (!ok) {
        ed.setRangeText("", s - 1, s + 1, "start");
        ed.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return true;
    }
  }
  if (s === en && ["}", "]", ")"].includes(e.key) && v[s] === e.key) {
    e.preventDefault();
    ed.setSelectionRange(s + 1, s + 1);
    return true;
  }
  if (s === en && ['"', "'", "`"].includes(e.key) && v[s] === e.key) {
    e.preventDefault();
    ed.setSelectionRange(s + 1, s + 1);
    return true;
  }
  const openPairs = { "(": ")", "[": "]", "{": "}" };
  if (s === en && openPairs[e.key] && (!v[s] || /[\s)\]},;.]/.test(v[s]))) {
    e.preventDefault();
    kitInsertToken(ed, e.key);
    return true;
  }
  return false;
}

// ---- smart actions (context transforms, undo-preserving) -------------------
function kitReplaceRange(ed, a, b, text, caretAfter) {
  ed.setSelectionRange(a, b);
  const caret = caretAfter ?? a + text.length;
  edReplace(ed, text, caret, caret, true);
}
function kitLineRange(ed) {
  const s = ed.selectionStart, e = ed.selectionEnd, v = ed.value;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  let le = v.indexOf("\n", e); if (le < 0) le = v.length;
  if (e > ls && v[e - 1] === "\n") le = e - 1;
  return { ls, le, s, e, v };
}
function kitDuplicateLines(ed) {
  const { ls, le, s, e, v } = kitLineRange(ed);
  const block = v.slice(ls, le);
  kitReplaceRange(ed, ls, le, `${block}\n${block}`, s);
  ed.setSelectionRange(s, e);
}
function kitMoveLines(ed, dir) {
  const { ls, le, s, e, v } = kitLineRange(ed);
  const block = v.slice(ls, le);
  if (dir < 0) {
    if (ls === 0) return false;
    const prevEnd = ls - 1, prevStart = v.lastIndexOf("\n", prevEnd - 1) + 1;
    const prev = v.slice(prevStart, prevEnd);
    const delta = -(prev.length + 1);
    kitReplaceRange(ed, prevStart, le, `${block}\n${prev}`, s + delta);
    ed.setSelectionRange(s + delta, e + delta);
  } else {
    if (le >= v.length) return false;
    const nextStart = le + 1;
    let nextEnd = v.indexOf("\n", nextStart); if (nextEnd < 0) nextEnd = v.length;
    const next = v.slice(nextStart, nextEnd);
    const delta = next.length + 1;
    kitReplaceRange(ed, ls, nextEnd, `${next}\n${block}`, s + delta);
    ed.setSelectionRange(s + delta, e + delta);
  }
  return true;
}
function kitExtractToConst(ed) {
  const s = ed.selectionStart, e = ed.selectionEnd;
  if (s === e) { toast("select an expression to extract", true); return; }
  const expr = ed.value.slice(s, e).trim().replace(/;$/, "").trim();
  if (!expr) { toast("empty selection", true); return; }
  const name = (window.prompt("Extract to const name:", "value") || "").trim();
  if (!name) return;
  if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name)) { toast("invalid identifier", true); return; }
  const ls = ed.value.lastIndexOf("\n", s - 1) + 1;
  const indent = /^[ \t]*/.exec(ed.value.slice(ls))[0];
  const text = `const ${name} = ${expr};\n${indent}${name}`;
  kitReplaceRange(ed, s, e, text, s + text.length);
}
function kitToggleQuotes(ed) {
  const tok = globalThis.editorStringAt?.(ed.value, ed.selectionStart);
  if (!tok) { toast("put the caret inside a string literal", true); return; }
  const other = tok.quote === "'" ? '"' : "'";
  const inner = ed.value.slice(tok.start + 1, tok.end - 1);
  if (inner.includes(other) || inner.includes("\\")) { toast("string contains escapes or the other quote; not toggling", true); return; }
  kitReplaceRange(ed, tok.start, tok.end, `${other}${inner}${other}`, tok.start + 1 + inner.length);
}
function kitWrapTry(ed, path) {
  const s = ed.selectionStart, e = ed.selectionEnd;
  if (s === e) { toast("select code to wrap", true); return; }
  const ls = ed.value.lastIndexOf("\n", s - 1) + 1;
  const indent = /^[ \t]*/.exec(ed.value.slice(ls))[0];
  const unit = kitIndentUnit();
  const body = ed.value.slice(s, e).split("\n").map((l) => l.trim() ? unit + l : l).join("\n");
  const text = `try {\n${indent}${body}\n${indent}} catch (err) {\n${indent}${unit}// handle\n${indent}}`;
  kitReplaceRange(ed, s, e, text, s + text.length);
}
function kitSmartActions(ed, path) {
  document.querySelector(".wi-smart-menu")?.remove();
  const menu = document.createElement("div");
  menu.className = "wi-smart-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Editor actions");
  const hasSel = ed.selectionStart !== ed.selectionEnd;
  const isJs = /\.[cm]?[jt]sx?$/i.test(path || "");
  const items = [
    ["Extract selection to const", hasSel, () => kitExtractToConst(ed)],
    ["Toggle quotes", true, () => kitToggleQuotes(ed)],
    ["Wrap selection in try/catch", hasSel && isJs, () => kitWrapTry(ed, path)],
    ["Duplicate line(s)", true, () => kitDuplicateLines(ed)],
    ["Move line(s) up", true, () => kitMoveLines(ed, -1)],
    ["Move line(s) down", true, () => kitMoveLines(ed, 1)],
  ];
  for (const [label, enabled, run] of items) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label; b.disabled = !enabled;
    b.addEventListener("click", () => { menu.remove(); ed.focus({ preventScroll: true }); run(); });
    menu.append(b);
  }
  ed.parentElement.append(menu);
  const close = (ev) => {
    if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener("pointerdown", close, true); }
  };
  document.addEventListener("pointerdown", close, true);
  menu.querySelector("button:not(:disabled)")?.focus();
}
globalThis.kitSmartActions = kitSmartActions;

// Pure formatter: exact JSON; string/comment-aware brace formatting for JS/TS/CSS;
// block-tag indentation for HTML that leaves <pre>/<script>/<style> bodies intact.
// JSON.parse silently drops duplicate object keys; detect them with a
// string-aware scan so formatting never loses data without telling the user.
function jsonHasDuplicateKeys(src) {
  const stack = [];
  let i = 0;
  const skipWs = () => { while (i < src.length && /[\s]/.test(src[i])) i++; };
  const readString = () => {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") { j += 2; continue; }
      if (src[j] === '"') break;
      j++;
    }
    const token = src.slice(i, j + 1);
    i = j + 1;
    try { return JSON.parse(token); } catch { return token; }
  };
  while (i < src.length) {
    const ch = src[i];
    if (/\s|,|:/.test(ch)) { i++; continue; }
    if (ch === "{") { stack.push({ keys: new Set(), key: true }); i++; continue; }
    if (ch === "[") { stack.push({ keys: null, key: false }); i++; continue; }
    if (ch === "}" || ch === "]") {
      stack.pop(); i++;
      const parent = stack[stack.length - 1];
      if (parent?.keys) parent.key = true;
      continue;
    }
    if (ch === '"') {
      const value = readString();
      const top = stack[stack.length - 1];
      if (top?.keys && top.key) {
        if (top.keys.has(value)) return true;
        top.keys.add(value); top.key = false;
      } else if (top?.keys) top.key = true;
      continue;
    }
    // Numbers/literals: consume the token, then (in an object) a value just ended.
    while (i < src.length && !/[\s,\]}]/.test(src[i])) i++;
    const top = stack[stack.length - 1];
    if (top?.keys) top.key = true;
  }
  return false;
}

function wspFormatCode(text, lang = "") {
  const src = String(text || "").replace(/\r\n/g, "\n");
  const l = String(lang || "").toLowerCase();
  if (!src.trim()) return { code: src };
  if (l === "json" || (!l && /^[\[{]/.test(src.trim()))) {
    try {
      const parsed = JSON.parse(src);
      if (jsonHasDuplicateKeys(src)) return { code: src, error: "duplicate JSON keys would be dropped by formatting; left unchanged" };
      return { code: JSON.stringify(parsed, null, 2) + "\n" };
    }
    catch (e) { if (l === "json") return { code: src, error: e.message }; }
  }
  if (["js", "ts", "jsx", "tsx", "css"].includes(l)) {
    let out = "", depth = 0, paren = 0, i = 0, lineStart = true;
    const nl = () => {
      out = out.replace(/[ \t]+$/g, "");
      if (!out.endsWith("\n")) out += "\n";
      lineStart = true;
    };
    const put = (chunk) => {
      if (lineStart && chunk !== "\n") { out += "  ".repeat(Math.max(0, depth)); lineStart = false; }
      out += chunk;
    };
    while (i < src.length) {
      const ch = src[i], nx = src[i + 1] || "";
      if (ch === "/" && nx === "/" && l !== "css") {
        const end = src.indexOf("\n", i); const stop = end < 0 ? src.length : end;
        put(src.slice(i, stop)); nl(); i = stop; continue;
      }
      if (ch === "/" && nx === "*") {
        const end = src.indexOf("*/", i + 2); const stop = end < 0 ? src.length : end + 2;
        put(src.slice(i, stop)); i = stop; continue;
      }
      // Regex literals (/[{}]/, /a\/b/g) are opaque, like strings: never count their braces.
      if (ch === "/" && l !== "css" && /(?:^|[=(,:!&|?;{[\n]\s*|\breturn\s*|=>\s*)$/.test(out)) {
        let j = i + 1, inClass = false, closed = false;
        while (j < src.length && src[j] !== "\n") {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === "[") inClass = true;
          else if (src[j] === "]") inClass = false;
          else if (src[j] === "/" && !inClass) { closed = true; j++; while (/[a-z]/i.test(src[j] || "")) j++; break; }
          j++;
        }
        if (closed) { put(src.slice(i, j)); i = j; continue; }
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        let j = i + 1;
        while (j < src.length) {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === ch) { j++; break; }
          j++;
        }
        put(src.slice(i, j)); i = j; continue;
      }
      if (/\s/.test(ch)) {
        if (ch === "\n") { if (!lineStart) put(" "); i++; continue; }
        if (!lineStart && !out.endsWith(" ")) out += " ";
        i++; continue;
      }
      if (ch === "{") { put(lineStart || out.endsWith(" ") || out.endsWith("(") || out.endsWith("[") ? "{" : " {"); depth++; nl(); i++; continue; }
      if (ch === "}") {
        if (l === "css") {
          if (!lineStart && !/[;{]\s*$/.test(out)) put(";");
          if (!lineStart) nl();
          depth = Math.max(0, depth - 1);
          put("}"); nl(); i++; continue;
        }
        if (!lineStart) nl();
        depth = Math.max(0, depth - 1);
        put("}");
        const rest = src.slice(i + 1).match(/^(\s*)([;,)\].]|(?:else|catch|finally|while)\b)/);
        if (rest && /^[;,)\].]$/.test(rest[2])) { /* keep trailing ; , ) ] . on this line */ }
        else if (rest) { put(" " + rest[2]); i += 1 + rest[1].length + rest[2].length; continue; }
        else nl();
        i++; continue;
      }
      if (ch === ":" && l === "css" && depth > 0) {
        put(":");
        if (!/\s/.test(nx)) out += " ";
        i++; continue;
      }
      if (ch === "(" && l !== "css" && /\b(?:if|for|while|switch|catch)$/.test(out)) out += " ";
      if (ch === "(" || ch === "[") paren++;
      if (ch === ")" || ch === "]") paren = Math.max(0, paren - 1);
      if (ch === ";" && (l === "css" || paren === 0)) { put(";"); nl(); i++; continue; }
      if (ch === "," && l === "css" && depth === 0) { put(","); nl(); i++; continue; }
      put(ch); i++;
    }
    const code = out.split("\n").map((x) => x.replace(/[ \t]+$/g, "").replace(/\{\s+$/, "{")).join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
    return { code };
  }
  if (l === "html") {
    const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "!doctype", "!--"]);
    const tokens = src.match(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g) || [];
    let depth = 0;
    const lines = [];
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k];
      if (!t.trim()) continue;
      if (t.startsWith("<")) {
        const close = /^<\//.test(t);
        const name = (t.match(/^<\/?\s*([\w!-]+)/)?.[1] || "").toLowerCase();
        if (close) depth = Math.max(0, depth - 1);
        const textTok = tokens[k + 1] && !tokens[k + 1].startsWith("<") && !tokens[k + 1].includes("\n") && tokens[k + 1].trim().length < 80 ? tokens[k + 1].trim() : "";
        const closeTok = textTok && tokens[k + 2]?.toLowerCase() === `</${name}>` ? tokens[k + 2] : "";
        if (!close && textTok && closeTok && !["script", "style", "pre", "textarea"].includes(name)) {
          lines.push("  ".repeat(depth) + t + textTok + closeTok);
          k += 2; continue;
        }
        lines.push("  ".repeat(depth) + t.trim());
        if (!close && !/\/>$/.test(t) && !voidTags.has(name)) depth++;
        if (!close && (name === "pre" || name === "textarea") && tokens[k + 1] && !tokens[k + 1].startsWith("<")) {
          lines.push(tokens[++k].replace(/\n$/, ""));
          if (/^<\/(pre|textarea)>/i.test(tokens[k + 1] || "")) { depth = Math.max(0, depth - 1); lines.push("  ".repeat(depth) + tokens[++k].trim()); }
        }
      } else {
        const raw = t.trim();
        if (raw) for (const row of raw.split("\n")) if (row.trim()) lines.push("  ".repeat(depth) + row.trim());
      }
    }
    return { code: lines.join("\n") + "\n" };
  }
  return { code: src.replace(/[ \t]+$/gm, "") };
}

function kitFormatEditor() {
  const ed = $("#wi-ed");
  if (!ed || !wsp.editing) { toast("open a file to format", true); return; }
  const r = wspFormatCode(ed.value, langOf(wsp.editing));
  if (r.error) { toast("format: " + r.error, true); return; }
  if (r.code === ed.value) { toast("already formatted"); return; }
  const top = ed.scrollTop;
  const caret = ed.selectionStart, caretEnd = ed.selectionEnd;
  let native = false;
  if (typeof document.execCommand === "function") {
    ed.focus({ preventScroll: true });
    ed.setSelectionRange(0, ed.value.length);
    try { native = document.execCommand("insertText", false, r.code); } catch { native = false; }
  }
  if (!native) {
    ed.setRangeText(r.code, 0, ed.value.length, "start");
    ed.dispatchEvent(new Event("input", { bubbles: true }));
  }
  // Formatting must not teleport the caret to the end (execCommand) or 0.
  try { ed.setSelectionRange(Math.min(caret, r.code.length), Math.min(caretEnd, r.code.length)); } catch { /* detached */ }
  ed.scrollTop = top;
  toast("formatted " + wsp.editing);
}

function kitAskAboutFile(recipe = "") {
  const path = wsp.editing || wsp.sel || "";
  const ed = $("#wi-ed");
  const sel = ed && ed.selectionEnd > ed.selectionStart ? ed.value.slice(ed.selectionStart, ed.selectionEnd).slice(0, 3500) : "";
  const beforeCaret = ed ? ed.value.slice(0, ed.selectionStart) : '';
  const line = ed ? beforeCaret.split("\n").length : 0;
  const column = ed ? beforeCaret.length - beforeCaret.lastIndexOf("\n") : 0;
  const semanticHint = ed && /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)
    ? wsp.dirty ? " The editor has unsaved changes: fs_semantic sees only the saved workspace, so its positions and results may differ." : ` For symbol-level investigation, fs_semantic can inspect the saved workspace at line ${line}, column ${column}; verify its limitations and workspace signature.`
    : "";
  const ctx = path && !path.endsWith("/")
    ? `\n\nContext: workspace file \`${path}\`${line ? ` (caret at line ${line}, column ${column})` : ""}.${semanticHint}${sel ? `\n\nSelected code:\n\`\`\`${langOf(path)}\n${sel}\n\`\`\`` : " Read it with fs_read first, then edit it in place with fs_patch."}`
    : "";
  const base = recipe || (sel ? "Explain this selected code, point out any bugs or edge cases, and suggest concrete improvements" : `Review \`${path || "this project"}\` for bugs, edge cases and clarity, and apply safe improvements with fs_patch`);
  stagePrompt(base + ctx);
}

function stagePrompt(text, sendNow = false) {
  closeSheets();
  if (!wsp.open) openWorkspace(null, "chat");
  else kitTab("chat", { user: true });
  const inp = $("#cinput");
  const busy = Boolean(chatCtl);
  const prev = inp.value;
  // Never silently destroy a half-typed draft (busy reply or manual click):
  // keep displaced text in draft.prev so it survives the turn and reloads.
  const displaced = Boolean(prev.trim() && prev !== text && prev !== wsp.lastFixPrompt);
  if (displaced) store.set("draft.prev", prev);
  inp.value = text;
  store.set("draft", text);
  autosize(inp);
  if (sendNow) {
    if (busy) { toast(displaced ? "agent is still replying — prompt staged (previous draft saved)" : "staged in composer — agent is still replying", true); return; }
    if (!$("#pauto").checked) { $("#pauto").checked = true; saveParams(); }
    sendChat();
  } else {
    inp.focus();
    inp.setSelectionRange(inp.value.length, inp.value.length);
    toast(busy ? (displaced ? "prompt staged (previous draft saved) — agent is still replying" : "prompt staged — agent is still replying") : "prompt staged — edit or send");
  }
}

