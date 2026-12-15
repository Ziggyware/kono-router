// Editor smart actions (context transforms): extract-to-const,
// toggle quotes, wrap try/catch, and the actions menu. Line
// duplicate/move stays in workspace-kit-editor.js with its keybindings.
// Helpers (edReplace, kitReplaceRange, kitIndentUnit) resolve at call time.
function kitCanExtract(ed) {
  const s = ed.selectionStart, e = ed.selectionEnd, v = ed.value;
  if (s === e) return false;
  const expr = v.slice(s, e);
  if (!expr.trim() || expr.includes("\n")) return false;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  const before = v.slice(ls, s).trimEnd();
  // Only at a statement boundary: line start, or after ; { } on this line.
  // Mid-expression (return x, x = a+b) would produce invalid code.
  return before === "" || /[;{}]$/.test(before);
}
function kitExtractWithName(ed, name) {
  const s = ed.selectionStart, e = ed.selectionEnd;
  if (!kitCanExtract(ed)) { toast("extract needs a whole statement-boundary expression on one line", true); return false; }
  const expr = ed.value.slice(s, e).trim().replace(/;$/, "").trim();
  if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name || "")) { toast("invalid identifier", true); return false; }
  if (/\b(const|let|var|function|return)\b/.test(expr.split(/[()\[\]{}]/)[0]) && /^\s*(const|let|var|function)\b/.test(expr)) { toast("selection already declares a binding", true); return false; }
  const words = globalThis.editorScanTokens ? globalThis.editorScanTokens(ed.value).filter((t) => t.kind === "word" && t.text === name) : [];
  const dup = words.length > 0 || new RegExp(`(^|[^\\p{L}\\p{N}_$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\p{N}_$]|$)`).test(ed.value);
  if (dup) { toast(`“${name}” already occurs in this file`, true); return false; }
  const ls = ed.value.lastIndexOf("\n", s - 1) + 1;
  const indent = /^[ \t]*/.exec(ed.value.slice(ls))[0];
  const text = `const ${name} = ${expr};\n${indent}${name}`;
  kitReplaceRange(ed, s, e, text, s + text.length);
  return true;
}
function kitExtractToConst(ed) {
  if (!kitCanExtract(ed)) { toast("select a whole expression at a statement boundary first", true); return; }
  const apply = (name) => kitExtractWithName(ed, name);
  if (typeof wsp !== "undefined" && typeof wspInspect === "function") {
    wsp.ask = { kind: "extract", label: "const name", verb: "extract", value: "value", onApply: apply };
    wspInspect();
    return;
  }
  const name = (window.prompt("Extract to const name:", "value") || "").trim();
  if (name) apply(name);
}
function kitToggleQuotes(ed) {
  let tok = null;
  for (const off of [0, -1, 1]) tok = globalThis.editorStringAt?.(ed.value, ed.selectionStart + off) ?? tok;
  if (!tok) { toast("put the caret inside a string literal", true); return; }
  const other = tok.quote === "'" ? '"' : "'";
  const inner = ed.value.slice(tok.start + 1, tok.end - 1);
  if (inner.includes(other) || inner.includes("\\")) { toast("string contains escapes or the other quote; not toggling", true); return; }
  kitReplaceRange(ed, tok.start, tok.end, `${other}${inner}${other}`, tok.start + 1 + inner.length);
}
function kitWrapTry(ed) {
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
  const trigger = document.querySelector('[data-e="actions"]');
  const menu = document.createElement("div");
  menu.className = "wi-smart-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Editor actions");
  const hasSel = ed.selectionStart !== ed.selectionEnd;
  const isJs = /\.[cm]?[jt]sx?$/i.test(path || "");
  const items = [
    ["Extract selection to const", hasSel && kitCanExtract(ed), () => kitExtractToConst(ed)],
    ["Toggle quotes", true, () => kitToggleQuotes(ed)],
    ["Wrap selection in try/catch", hasSel && isJs, () => kitWrapTry(ed)],
    ["Duplicate line(s)", true, () => kitDuplicateLines(ed)],
    ["Move line(s) up", true, () => kitMoveLines(ed, -1)],
    ["Move line(s) down", true, () => kitMoveLines(ed, 1)],
    ...(globalThis.editorIdeMenuItems?.(ed) ?? []),
  ];
  const filter = document.createElement("input");
  filter.type = "search"; filter.className = "wi-smart-filter";
  filter.placeholder = `Filter ${items.length} actions...`;
  filter.setAttribute("aria-label", "Filter editor actions");
  menu.append(filter);
  filter.addEventListener("input", () => {
    const q = filter.value.trim().toLowerCase();
    for (const b of menu.querySelectorAll("button")) b.hidden = !!q && !b.textContent.toLowerCase().includes(q);
  });
  filter.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown") { ev.preventDefault(); menu.querySelector("button:not(:disabled):not([hidden])")?.focus(); }
    if (ev.key === "Enter") { ev.preventDefault(); menu.querySelector("button:not(:disabled):not([hidden])")?.click(); }
  });
  let closed = false;
  const close = (restoreFocus = true) => {
    if (closed) return;
    closed = true;
    menu.remove();
    document.removeEventListener("pointerdown", onPointer, true);
    document.removeEventListener("keydown", onKey, true);
    trigger?.setAttribute("aria-expanded", "false");
    if (restoreFocus) ed.focus({ preventScroll: true });
  };
  const onPointer = (ev) => { if (!menu.contains(ev.target) && ev.target !== trigger) close(true); };
  const onKey = (ev) => {
    const buttons = [...menu.querySelectorAll("button:not(:disabled):not([hidden])")];
    const idx = buttons.indexOf(document.activeElement);
    if (ev.key === "Escape") { ev.preventDefault(); close(true); }
    else if (ev.key === "Home") { ev.preventDefault(); buttons[0]?.focus(); }
    else if (ev.key === "End") { ev.preventDefault(); buttons[buttons.length - 1]?.focus(); }
    else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const next = buttons[(idx + (ev.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length];
      next?.focus();
    }
  };
  for (const [label, enabled, run] of items) {
    const b = document.createElement("button");
    b.type = "button"; b.role = "menuitem"; b.textContent = label; b.disabled = !enabled;
    b.addEventListener("click", () => { close(false); ed.focus({ preventScroll: true }); run(); });
    menu.append(b);
  }
  trigger?.setAttribute("aria-haspopup", "menu");
  trigger?.setAttribute("aria-expanded", "true");
  ed.parentElement.append(menu);
  document.addEventListener("pointerdown", onPointer, true);
  document.addEventListener("keydown", onKey, true);
  filter.focus();
  menu._closeSmartMenu = close;
}
globalThis.kitSmartActions = kitSmartActions;
