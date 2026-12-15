// Local code-rules engine for the editor: cheap, deterministic checks over
// the open buffer (no worker, no network). Findings render as adornment
// boxes and are listed from the status readout. Configuration comes from
// the workspace .editorconfig when present (bounded subset dialect):
// supported keys indent_style/indent_size/tab_width/max_line_length/
// insert_final_newline/trim_trailing_whitespace/end_of_line; section
// specificity is resolved per key, {a,b} brace globs expand. NOT
// supported: root=true cascading, nested .editorconfig files.
function editorConfigGlobMatch(pattern, relPath) {
  const pat = pattern.trim();
  if (!pat || pat.startsWith("#")) return false;
  const base = relPath.split("/").pop() || relPath;
  const target = pat.includes("/") ? relPath : base;
  const p = pat.replace(/^\//, "");
  let re = "^";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") { re += ".*"; i++; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const close = p.indexOf("}", i);
      if (close < 0) { re += "\\{"; continue; }
      const alts = p.slice(i + 1, close).split(",")
        .map((a) => a.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"));
      re += "(?:" + alts.join("|") + ")";
      i = close;
    } else if (c === "[") {
      const close = p.indexOf("]", i);
      if (close < 0) { re += "\\["; continue; }
      let cls = p.slice(i + 1, close);
      if (cls.startsWith("!")) cls = "^" + cls.slice(1);
      re += "[" + cls.replace(/\\/g, "\\\\") + "]";
      i = close;
    } else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  re += "$";
  return new RegExp(re).test(target);
}
function parseEditorConfig(text, targetPath) {
  const out = {};
  if (!text || !targetPath) return out;
  const rel = targetPath.replace(/^\//, "");
  let section = null;
  const bestByKey = {};
  const scoreOf = (pat) => (pat === "*" ? 0 : pat.includes("*") ? 1 : 2);
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[(.*)\]$/.exec(line);
    if (sec) { section = sec[1]; continue; }
    const kv = /^([^=:]+)[=:](.*)$/.exec(line);
    if (!kv || section === null) continue;
    if (!editorConfigGlobMatch(section, rel)) continue;
    const score = scoreOf(section);
    const key = kv[1].trim().toLowerCase(), value = kv[2].trim().toLowerCase();
    // Per-key specificity: a specific section wins keys it sets, but a
    // generic section still supplies keys the specific one never set.
    if (score < (bestByKey[key] ?? -1)) continue;
    bestByKey[key] = score;
    if (value === "unset") {
      const map = { indent_style: "indentStyle", indent_size: "indentSize", tab_width: "tabWidth",
        max_line_length: "maxLineLength", insert_final_newline: "insertFinalNewline",
        trim_trailing_whitespace: "trimTrailingWhitespace", end_of_line: "endOfLine" };
      if (map[key]) delete out[map[key]];
      continue;
    }
    if (key === "indent_style" && (value === "tab" || value === "space")) out.indentStyle = value;
    else if (key === "indent_size") { const n = value === "tab" ? NaN : parseInt(value, 10); if (Number.isFinite(n)) out.indentSize = n; }
    else if (key === "tab_width") { const n = parseInt(value, 10); if (Number.isFinite(n)) out.tabWidth = n; }
    else if (key === "max_line_length") { const n = parseInt(value, 10); if (Number.isFinite(n) && n > 0) out.maxLineLength = n; }
    else if (key === "insert_final_newline") out.insertFinalNewline = value === "true";
    else if (key === "trim_trailing_whitespace") out.trimTrailingWhitespace = value === "true";
    else if (key === "end_of_line" && ["lf", "crlf", "cr"].includes(value)) out.endOfLine = value;
  }
  return out;
}
function editorRulesRun(source, path, config = {}) {
  const findings = [];
  const text = String(source ?? "");
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  const lines = text.split("\n");
  const trimWs = config.trimTrailingWhitespace !== false;
  lines.forEach((lineText, idx) => {
    const base = starts[idx];
    const trail = /[ \t]+$/.exec(lineText);
    if (trimWs && trail) {
      findings.push({ start: base + trail.index, end: base + lineText.length, severity: "warning", rule: "trailing-whitespace", message: "trailing whitespace" });
    }
    if (config.maxLineLength && lineText.length > config.maxLineLength) {
      findings.push({ start: base + config.maxLineLength, end: base + lineText.length, severity: "warning", rule: "long-line", message: `line longer than ${config.maxLineLength} columns` });
    }
    const indent = /^[ \t]*/.exec(lineText)[0];
    if (indent.includes(" ") && indent.includes("\t")) {
      findings.push({ start: base, end: base + indent.length, severity: "error", rule: "mixed-indent", message: "mixed tabs and spaces in indentation" });
    }
    if (config.indentStyle === "space" && indent.includes("\t")) {
      findings.push({ start: base + indent.indexOf("\t"), end: base + indent.indexOf("\t") + 1, severity: "warning", rule: "tab-indentation", message: "tab indentation (EditorConfig prefers spaces)" });
    }
    const marker = /\b(TODO|FIXME|XXX)\b/.exec(lineText);
    if (marker) {
      findings.push({ start: base + marker.index, end: base + marker.index + marker[0].length, severity: "warning", rule: "todo-marker", message: `${marker[0]} marker` });
    }
  });
  if (config.insertFinalNewline && text.length && !text.endsWith("\n")) {
    findings.push({ start: text.length, end: text.length, severity: "warning", rule: "missing-final-newline", message: "file does not end with a newline" });
  }
  void path; // reserved for future per-file rules; current rules are path-independent
  return findings;
}
// Save-time transforms (EditorConfig + user prefs). Markdown keeps
// trailing double-space line breaks unless the user opted in via
// prefs; EditorConfig trim is explicit and always applies.
function editorApplySaveTransforms(text, config = {}, prefs = {}) {
  let out = String(text ?? "");
  // Code documents: smart/angled quotes normalize to straight quotes
  // on save (server enforces the same in putFile; doing it here keeps
  // the buffer identical to the stored bytes). Prose is left alone.
  if (!/\.(?:md|markdown|txt|rst|adoc)$/i.test(prefs.path || "")) {
    out = out.replace(/[“”„‟«»＂]/g, '"').replace(/[‘’‚‛‹›＇′]/g, "'");
  }
  const trim = config.trimTrailingWhitespace === true
    || (prefs.trimTrailingWhitespace && !/\.md$/i.test(prefs.path || ""));
  if (trim) out = out.replace(/[ \t]+(?=\r?$)/gm, "");
  if (config.endOfLine === "crlf") out = out.replace(/\r\n|\r|\n/g, "\r\n");
  else if (config.endOfLine === "lf") out = out.replace(/\r\n|\r/g, "\n");
  else if (config.endOfLine === "cr") out = out.replace(/\r\n|\r|\n/g, "\r");
  if ((config.insertFinalNewline === true || prefs.insertFinalNewline) && out.length) {
    const eol = config.endOfLine === "crlf" ? "\r\n" : config.endOfLine === "cr" ? "\r" : "\n";
    if (!out.endsWith(eol)) out += eol;
  }
  return out;
}
globalThis.editorRulesRun = editorRulesRun;
globalThis.parseEditorConfig = parseEditorConfig;
globalThis.editorApplySaveTransforms = editorApplySaveTransforms;
