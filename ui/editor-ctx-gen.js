// Editor context menu, part 2: signature/move/generate/implement/
// surround plans and the pure menu model. Loaded after editor-ctx-core.js;
// shares its helpers via global scope (classic scripts).
function ctxPlanChangeSignature(files, path, caret, paramName, defaultValue) {
  const src = files.get(path);
  const sym = ctxSymbolAt(src, caret);
  if (!sym) throw new Error("Put the caret on a function name first.");
  if (!ctxValidName(paramName)) throw new Error("Enter a valid parameter name.");
  const def = new RegExp(`\\bfunction\\s+${sym.name}\\s*\\(([^)]*)\\)`).exec(src)
    || new RegExp(`\\b(?:const|let|var)\\s+${sym.name}\\s*=\\s*(?:async\\s*)?\\(([^)]*)\\)\\s*=>`).exec(src);
  if (!def) throw new Error(`No function declaration for ${sym.name} in this file.`);
  const params = def[1].trim();
  if (new RegExp(`\\b${paramName}\\b`).test(params)) throw new Error(`${paramName} is already a parameter.`);
  const newParams = params ? `${params}, ${paramName} = ${defaultValue}` : `${paramName} = ${defaultValue}`;
  const changes = [];
  for (const [p, content] of files) {
    if (ctxLang(p) !== "js") continue;
    let after = content;
    const edits = [];
    if (p === path) edits.push({ start: def.index + def[0].indexOf("(") + 1, end: def.index + def[0].indexOf(")"), text: newParams });
    // Call sites: name( ... ) with balanced parens, append default arg.
    for (const ref of ctxReferences(new Map([[p, content]]), sym.name, "plain")) {
      if (p === path && ref.start >= def.index && ref.start < def.index + def[0].length) continue;
      let i = ref.end; while (content[i] === " " || content[i] === "\t") i++;
      if (content[i] !== "(") continue;
      let depth = 0, j = i;
      for (; j < content.length; j++) { if (content[j] === "(") depth++; else if (content[j] === ")" && --depth === 0) break; }
      if (j >= content.length) continue;
      const args = content.slice(i + 1, j).trim();
      edits.push({ start: j, end: j, text: args ? `, ${defaultValue}` : defaultValue });
    }
    if (!edits.length) continue;
    for (const e of edits.sort((a, b) => b.start - a.start)) after = after.slice(0, e.start) + e.text + after.slice(e.end);
    changes.push({ path: p, before: content, after });
  }
  return ctxPlan(`Add parameter ${paramName} = ${defaultValue} to ${sym.name} (+ call sites)`,
    "Name-based call-site matching; aliased/destructured calls are not updated — review the preview.", changes);
}
function ctxPlanMoveToFile(files, path, caret, targetPath) {
  const src = files.get(path);
  const sym = ctxSymbolAt(src, caret);
  if (!sym) throw new Error("Put the caret on a top-level function/class/const first.");
  const declRe = new RegExp(`^(export\\s+)?(async\\s+function|function|class|const|let|var)\\s+${sym.name}\\b`, "m");
  const decl = declRe.exec(src);
  if (!decl) throw new Error(`${sym.name} is not a top-level declaration in this file.`);
  const span = ctxBodySpan(src, decl.index);
  let end;
  if (span && (decl[2].includes("function") || decl[2] === "class")) end = span.close + 1;
  else { const semi = src.indexOf(";", decl.index); if (semi < 0) throw new Error("Could not find the end of the declaration."); end = semi + 1; }
  let block = src.slice(decl.index, end);
  if (!decl[1]) block = "export " + block;
  const targetBefore = files.get(targetPath) ?? "";
  const targetAfter = (targetBefore ? targetBefore.replace(/\n*$/, "\n\n") : "") + block + "\n";
  let sourceAfter = src.slice(0, decl.index) + src.slice(end).replace(/^\n+/, "\n");
  const rel = ctxRelativeImport(path, targetPath);
  if (!new RegExp(`from\\s+["']${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(sourceAfter)) {
    sourceAfter = `import { ${sym.name} } from "${rel}";\n` + sourceAfter;
  }
  return ctxPlan(`Move ${sym.name} to ${targetPath}`,
    "Declaration moved verbatim with export added; import added to source. Other importers still point at the old file — rename/repoint them via References.",
    [{ path, before: src, after: sourceAfter }, { path: targetPath, before: targetBefore, after: targetAfter }]);
}
function ctxRelativeImport(fromPath, toPath) {
  const from = fromPath.split("/").slice(0, -1), to = toPath.split("/");
  let i = 0; while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  const parts = [...Array(from.length - i).fill(".."), ...to.slice(i)];
  let rel = parts.join("/").replace(/\.(m?js|tsx?|mts|cjs)$/, "");
  if (!rel.startsWith(".")) rel = "./" + rel;
  return rel;
}
function ctxClassInfo(src, name) {
  const re = new RegExp(`\\bclass\\s+${name}\\b([^\\{]*)\\{`);
  const m = re.exec(src);
  if (!m) return null;
  const span = ctxBodySpan(src, m.index);
  if (!span) return null;
  const body = src.slice(span.open + 1, span.close);
  const methods = [...body.matchAll(/^\s*(?:async\s+|static\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/gm)]
    .map((x) => ({ name: x[1], params: x[2] })).filter((x) => !CTX_KEYWORDS.has(x.name));
  const fields = [...body.matchAll(/^\s*(?:this\.)?([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?(?:=[^;]+)?;/gm)].map((x) => x[1]);
  const ctorThis = [...body.matchAll(/this\.([A-Za-z_$][\w$]*)\s*=/g)].map((x) => x[1]);
  return { header: m[1].trim(), span, methods, fields: [...new Set([...fields, ...ctorThis])] };
}
function ctxPlanGenerate(files, path, caret, what) {
  const src = files.get(path);
  const sym = ctxSymbolAt(src, caret);
  const className = sym && ctxClassInfo(src, sym.name) ? sym.name
    : (/\bclass\s+([A-Za-z_$][\w$]*)/.exec(src.slice(0, caret + 200)) || [])[1];
  if (!className) throw new Error("Put the caret on or inside a class first.");
  const info = ctxClassInfo(src, className);
  const indent = "  ";
  let stub = "";
  if (what === "constructor") {
    if (info.methods.some((m) => m.name === "constructor")) throw new Error(`${className} already has a constructor.`);
    const fields = info.fields.length ? info.fields : ["value"];
    stub = `${indent}constructor(${fields.join(", ")}) {\n${fields.map((f) => `${indent}  this.${f} = ${f};`).join("\n")}\n${indent}}\n`;
  } else if (what === "accessors") {
    const fields = info.fields.filter((f) => !info.methods.some((m) => m.name === f));
    if (!fields.length) throw new Error("No fields without accessors found.");
    stub = fields.map((f) => `${indent}get ${f}() { return this._${f}; }\n${indent}set ${f}(v) { this._${f} = v; }`).join("\n") + "\n";
  } else if (what === "interface") {
    const methods = info.methods.filter((m) => m.name !== "constructor");
    if (!methods.length) throw new Error("No methods to extract an interface from.");
    stub = null;
    const iface = `interface I${className} {\n${methods.map((m) => `  ${m.name}(${m.params}): unknown;`).join("\n")}\n}\n\n`;
    const at = src.indexOf(`class ${className}`);
    const after = src.slice(0, at) + iface + src.slice(at);
    return ctxPlan(`Generate interface I${className}`, "Method signatures copied lexically; return types are unknown — refine them.",
      [{ path, before: src, after }]);
  }
  const insertAt = info.span.open + 1;
  const after = src.slice(0, insertAt) + "\n" + stub + src.slice(insertAt);
  return ctxPlan(`Generate ${what} for ${className}`, "Inserted at the top of the class body; review the preview.",
    [{ path, before: src, after }]);
}
function ctxPlanImplement(files, path, caret, mode) {
  const src = files.get(path);
  const sym = ctxSymbolAt(src, caret);
  const className = sym && ctxClassInfo(src, sym.name) ? sym.name : (/\bclass\s+([A-Za-z_$][\w$]*)/.exec(src) || [])[1];
  if (!className) throw new Error("Put the caret on or inside a class first.");
  const info = ctxClassInfo(src, className);
  const bases = [...info.header.matchAll(/\b(?:extends|implements)\s+([\w$.,\s]+)/g)]
    .flatMap((m) => m[1].split(/[.,\s]+/).filter(Boolean));
  if (!bases.length) throw new Error(`${className} has no base class or interface.`);
  const wanted = [];
  for (const base of bases) {
    for (const def of ctxDefinitions(files, base)) {
      const content = files.get(def.path);
      const baseInfo = ctxClassInfo(content, base);
      const ifaceMethods = [...content.matchAll(new RegExp(`interface\\s+${base}\\s*\\{([\\s\\S]*?)\\n\\}`))][0];
      const methods = baseInfo ? baseInfo.methods
        : ifaceMethods ? [...ifaceMethods[1].matchAll(/^\s*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/gm)].map((x) => ({ name: x[1], params: x[2] })) : [];
      for (const m of methods) {
        if (m.name === "constructor") continue;
        const exists = info.methods.some((x) => x.name === m.name);
        if (mode === "implement" && !exists) wanted.push({ ...m, base, viaClass: !!baseInfo });
        if (mode === "override" && baseInfo && !exists) wanted.push({ ...m, base, viaClass: true });
      }
    }
  }
  if (!wanted.length) throw new Error(mode === "implement" ? "Nothing missing to implement." : "No base methods left to override.");
  // Only forwarding bodies are real code: a base-class member has an
  // implementation to call. Interface members have nothing to forward to —
  // their behavior must be written (by the author or the agent), and stub
  // bodies ("not implemented" throws) are never written to files.
  const ifaceOnly = wanted.filter((m) => !m.viaClass);
  if (ifaceOnly.length) {
    throw new Error(`${className}: implementing ${ifaceOnly.map((m) => m.name).join(", ")} needs real behavior — no stub code is written to files. Ask the agent in chat to implement ${ifaceOnly.length === 1 ? "it" : "them"}, or write ${ifaceOnly.length === 1 ? "it" : "them"} by hand.`);
  }
  const stub = wanted.map((m) => `  ${m.name}(${m.params}) {\n    return super.${m.name}(${m.params.split(",").map((p) => p.trim().split(/[:=]/)[0]).filter(Boolean).join(", ")});\n  }`).join("\n") + "\n";
  const after = src.slice(0, info.span.close) + stub + src.slice(info.span.close);
  return ctxPlan(`${mode === "implement" ? "Implement" : "Override"} ${wanted.length} member(s) in ${className}`,
    "Forwarding bodies generated from the base class implementations found in the workspace.", [{ path, before: src, after }]);
}
function ctxPlanSurround(files, path, selStart, selEnd, wrapper, expr) {
  const src = files.get(path);
  const body = src.slice(selStart, selEnd);
  if (!body.trim()) throw new Error("Select code to surround first.");
  const indent = ctxIndentOf(src, selStart);
  const inner = body.split("\n").map((l) => (l.trim() ? "  " + l : l)).join("\n");
  // Every inserted line is real code: conditions/iterables/names come from
  // the reader (the menu prompts for them), the catch body wraps and
  // rethrows, and no placeholder identifiers or comment bodies are written.
  const need = { if: "condition", while: "condition", for: "iterable" };
  if (need[wrapper] && !(expr ?? "").trim()) throw new Error(`Surround with ${wrapper} needs the ${need[wrapper]} to use.`);
  const ex = (expr ?? "").trim();
  const templates = {
    if: `if (${ex}) {\n${inner}\n${indent}}`,
    try: `try {\n${inner}\n${indent}} catch (err) {\n${indent}  throw new Error("surrounded code failed", { cause: err });\n${indent}}`,
    for: `for (const item of ${ex}) {\n${inner}\n${indent}}`,
    while: `while (${ex}) {\n${inner}\n${indent}}`,
    function: `function ${ex || "wrapped"}() {\n${inner}\n${indent}}`,
  };
  const text = templates[wrapper];
  if (!text) throw new Error(`Unknown wrapper ${wrapper}.`);
  const after = src.slice(0, selStart) + text + src.slice(selEnd);
  return ctxPlan(`Surround with ${wrapper}`, `${need[wrapper] ? "Condition/iterable" : wrapper === "function" ? "Function name" : "Catch body"} provided at insert; the catch wraps and rethrows with context.`, [{ path, before: src, after }]);
}
// ---- menu model (pure; DOM layer renders it) ------------------------------
function ctxMenuModel(ctx) {
  const js = ctx.lang === "js" || ctx.lang === "python" || ctx.lang === "htmljs";
  const sym = ctx.symbol;
  const hasSym = Boolean(sym && !sym.keyword);
  const sel = ctx.hasSelection;
  const item = (id, label, enabled = true, hint = "") => ({ id, label, enabled, hint });
  const sub = (id, label, children, enabled = true) => ({ id, label, enabled, children });
  return [
    sub("goto", "Go to", [
      item("def", "Definition", hasSym && js, "F12"),
      item("peek", "Peek definition", hasSym && js),
      item("refs", "References / instances", hasSym && js),
      item("impl", "Implementation", hasSym && js),
      item("typedef", "Type definition", hasSym && js),
      item("callh", "Call hierarchy", hasSym && js),
      item("typeh", "Type hierarchy", hasSym && js),
      item("line", "Line…", true, "Ctrl+G"),
      item("symfile", "Symbol in file…", js),
      item("symws", "Symbol in workspace…", js),
    ]),
    sub("refactor", "Refactor", [
      item("rename", "Rename symbol (multi-file)…", hasSym && js, "F2"),
      item("rename-local", "Rename local (semantic)…", hasSym && ctx.lang === "js"),
      item("extract-fn", "Extract function…", sel && js),
      item("extract-var", "Extract variable/const…", sel && js),
      item("inline", "Inline variable", hasSym && js),
      item("signature", "Change signature (add parameter)…", hasSym && js),
      item("move-file", "Move to file…", hasSym && js),
      item("organize", "Organize imports", ctx.lang === "js"),
      sub("surround", "Surround with", [
        item("surround-if", "if", sel), item("surround-try", "try/catch", sel),
        item("surround-for", "for loop", sel), item("surround-while", "while", sel),
        item("surround-function", "function", sel),
      ], sel && js),
    ]),
    sub("generate", "Generate", [
      item("gen-ctor", "Constructor", js), item("gen-accessors", "Getters/setters", js),
      item("gen-interface", "Interface from class", js),
      item("implement", "Implement interface members", js),
      item("override", "Override base members", js),
    ], js),
    item("quickfix", ctx.diagnosticsAtCursor ? `Quick fix (${ctx.diagnosticsAtCursor} at cursor)` : "Quick fix / code actions", js),
    item("format-doc", "Format document"),
    item("format-sel", "Format selection", sel),
    item("comment", "Comment / uncomment", true, "Ctrl+/"),
    item("duplicate", "Duplicate line(s)"),
    sub("ai", "Ask AI", [
      item("ai-explain", sel ? "Explain selection" : "Explain symbol/file"),
      item("ai-fix", "Fix problems here"),
      item("ai-tests", "Generate tests"),
      item("ai-doc", "Document selection/symbol"),
      item("ai-refactor", "Refactor selection", sel),
      item("ai-run-tests", "Run tests for this file"),
    ]),
    item("copy-ref", "Copy reference (path:line)"),
    item("reveal", "Reveal in explorer"),
    item("find", "Find in file / workspace", true, "Ctrl+F"),
  ];
}
globalThis.ctxCore = {
  ctxHash, ctxLineCol, ctxLang, ctxLangAt, ctxScriptRegions, ctxSymbolAt, ctxDefinitions, ctxReferences,
  ctxImplementations, ctxTypeOf, ctxCallHierarchy, ctxTypeHierarchy,
  ctxPlan, ctxVerifyPlan, ctxDiffLines, ctxPlanRename, ctxPlanExtractFunction,
  ctxPlanInlineVariable, ctxPlanOrganizeImports, ctxPlanChangeSignature,
  ctxPlanMoveToFile, ctxPlanGenerate, ctxPlanImplement, ctxPlanSurround,
  ctxMenuModel, ctxValidName, ctxRelativeImport,
};
