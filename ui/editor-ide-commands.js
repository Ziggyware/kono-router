// IDE command registry: menu/CLI entries bound to an editor instance.
// ctx is the helper bag from editor-ide.js (applyResult, replaceAll, …).
function editorIdeCommands(ctx) {
  const { ed, core, applyResult, replaceAll, insertText, addNextOccurrence, selectAllOccurrences,
    extendColumn, expandSelection, gotoMatchingBracket, toggleBookmark, gotoBookmark,
    offsetToXY, lineHeight, showHover, showSignature, showQuickFixes, compareWithSaved,
    snapshot, restoreSnapshot, deleteLine, copyLine, insertLine, zoomFont, clearMulti, showPopup } = ctx;
  const bookmarks = ctx.bookmarks, extraCursors = ctx.extraCursors, column = ctx.column;
const s = ed.selectionStart, e = ed.selectionEnd, v = ed.value, sel = v.slice(s, e);

const ide2 = globalThis.editorIde2Core, cg = globalThis.editorCodegenCore, cx = globalThis.editorComplexCore, ide3 = globalThis.editorIde3Core, ide4 = globalThis.editorIde4Core, ide5 = globalThis.editorIde5Core, ide6 = globalThis.editorIde6Core, ide7 = globalThis.editorIde7Core, novel = globalThis.editorNovelCore;
const escHtml = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const report = (title, rows) => {
  const p = offsetToXY(s);
  const body = rows.length ? rows.slice(0, 120).join("\n") : "(none)";
  if (showPopup) showPopup(`<strong>${escHtml(title)}</strong><div class="ide-code ide-report">${escHtml(body)}</div>`, 4, Math.max(4, p.y + lineHeight()));
  else globalThis.toast?.(`${title}: ${rows[0] ?? "none"}`);
};
const transformSel = (fn) => {
  try {
    const out = fn(sel || v);
    if (out === null || out === undefined) { globalThis.toast?.("nothing to transform here"); return; }
    if (sel) replaceAll(v.slice(0, s) + out + v.slice(e), s, s + out.length);
    else replaceAll(out, 0);
  } catch (err) { globalThis.toast?.(String(err?.message ?? err), true); }
};
const insertGen = (fn, fallback) => {
  try { insertText(fn(sel || fallback)); } catch (err) { globalThis.toast?.(String(err?.message ?? err), true); }
};
const fixItem = (label, id) => [label, true, () => {
  try {
    const r = cg.cgFix(sel || v, id);
    if (!r.changed) { globalThis.toast?.("no change: " + label); return; }
    if (sel) replaceAll(v.slice(0, s) + r.text + v.slice(e), s);
    else applyResult(r);
  } catch (err) { globalThis.toast?.(String(err?.message ?? err), true); }
}];
const ide2Items = !ide2 ? [] : [
  ["IDE: Browse standard libraries", true, () => globalThis.openStdlibBrowser?.(sel.trim(), (name) => insertText(name))],
  ["IDE: GitHub: browse repos / pull class", true, () => globalThis.openGithubBrowser?.()],
  ["IDE: Symbol outline", true, () => report("Outline", ide2.ide2Outline(v).map((o) => `${"  ".repeat(o.depth)}${o.kind} ${o.name}  :${o.line + 1}`))],
  ["IDE: Breadcrumbs at caret", true, () => report("Breadcrumbs", [ide2.ide2Breadcrumbs(v, s).map((b) => b.name).join(" > ") || "(top level)"])],
  ["IDE: TODO/FIXME markers", true, () => report("Markers", ide2.ide2Markers(v).map((m) => `${m.line + 1}: ${m.kind} ${m.text}`))],
  ["IDE: Hotspots (long/deep/complex)", true, () => report("Hotspots", ide2.ide2Hotspots(v).map((h) => `${h.line + 1}: ${h.kind} ${h.detail}`))],
  ["IDE: Duplicate blocks", true, () => report("Duplicate blocks", ide2.ide2DuplicateBlocks(v).map((d) => `lines ${d.first + 1} and ${d.second + 1}: ${d.text}`))],
  ["IDE: Unused imports", true, () => report("Unused imports", ide2.ide2UnusedImports(v).map((u) => `${u.line + 1}: ${u.name} from ${u.from}`))],
  ["IDE: Unused locals", true, () => report("Unused locals", ide2.ide2UnusedLocals(v).map((u) => `${u.line + 1}: ${u.name}`))],
  ["IDE: Magic numbers", true, () => report("Magic numbers", ide2.ide2MagicNumbers(v).map((m) => `${m.line + 1}: ${m.value}`))],
  ["IDE: Complexity by function", true, () => report("Complexity", ide2.ide2Complexity(v).map((f) => `${f.name} :${f.line + 1} complexity ${f.complexity}, ${f.lines} lines`))],
  ["IDE: Identifier census", true, () => report("Identifiers", ide2.ide2IdentifierCensus(v).map((c) => `${c.name} x${c.count}`))],
  ["IDE: Hardcoded strings", true, () => report("Strings", ide2.ide2StringCensus(v).map((c) => `${c.line + 1}: ${c.value}`))],
  ["IDE: Secret scan", true, () => report("Possible secrets", ide2.ide2SecretScan(v).map((c) => `${c.line + 1}: ${c.kind}`))],
  ["IDE: JSON pretty-print selection", !!sel, () => transformSel((t) => ide2.ide2JsonTransform(t, "pretty"))],
  ["IDE: JSON minify selection", !!sel, () => transformSel((t) => ide2.ide2JsonTransform(t, "minify"))],
  ["IDE: JSON sort keys", !!sel, () => transformSel((t) => ide2.ide2JsonTransform(t, "sort"))],
  ["IDE: CSV to JSON", !!sel, () => transformSel((t) => ide2.ide2CsvToJson(t))],
  ["IDE: JSON to CSV", !!sel, () => transformSel((t) => ide2.ide2JsonToCsv(t))],
  ["IDE: HTML-entity encode selection", !!sel, () => transformSel((t) => ide2.ide2HtmlEntities(t))],
  ["IDE: HTML-entity decode selection", !!sel, () => transformSel((t) => ide2.ide2HtmlEntities(t, true))],
  ["IDE: PascalCase selection", !!sel, () => transformSel((t) => ide2.ide2CaseExtra(t, "pascal"))],
  ["IDE: CONSTANT_CASE selection", !!sel, () => transformSel((t) => ide2.ide2CaseExtra(t, "constant"))],
  ["IDE: slugify selection", !!sel, () => transformSel((t) => ide2.ide2CaseExtra(t, "slug"))],
  ["IDE: Align assignments", true, () => applyResult(ide2.ide2AlignAssignments(v, s, e))],
  ["IDE: Renumber selection 1,2,3...", !!sel, () => applyResult(ide2.ide2NumberSequence(v, s, e))],
  ["IDE: Convert color hex/rgb", !!sel, () => transformSel((t) => ide2.ide2ColorConvert(t))],
  ["IDE: Convert epoch/ISO date", !!sel, () => transformSel((t) => ide2.ide2EpochConvert(t))],
  ["IDE: Expand Emmet abbreviation", !!sel, () => transformSel((t) => ide2.ide2Emmet(t.trim()))],
  ["IDE: Generate JSDoc for function", true, () => applyResult(ide2.ide2Jsdoc(v, s))],
  ["IDE: Generate test stub for function", true, () => { const t = ide2.ide2TestStub(v, s); if (t) insertText(t); else globalThis.toast?.("no derivable test at the caret (no function, or its result cannot be locked here) — write the test or ask the agent"); }],
  ["IDE: Sort object keys", !!sel, () => transformSel((t) => ide2.ide2SortObjectKeys(t))],
];
const fixItems = !cg ? [] : [
  ["Fix generated: run safe repair pipeline", true, () => {
    const r = cg.cgFixAll(sel || v);
    if (!r.applied.length) { globalThis.toast?.("repair pipeline: no changes"); return; }
    if (sel) replaceAll(v.slice(0, s) + r.text + v.slice(e), s); else applyResult(r);
    globalThis.toast?.("repaired: " + r.applied.join(", "));
  }],
  fixItem("Fix generated: strip markdown fences", "strip-fences"),
  fixItem("Fix generated: strip AI prose lines", "strip-prose"),
  fixItem("Fix generated: smart quotes/dashes", "smart-quotes"),
  fixItem("Fix generated: invisible characters", "invisible-chars"),
  fixItem("Fix generated: line endings/blank runs", "line-endings"),
  fixItem("Fix generated: repair JSON", "json-repair"),
  fixItem("Fix generated: Python True/False/None", "python-literals"),
  fixItem("Fix generated: remove console/debugger", "remove-console"),
  fixItem("Fix generated: var to const/let", "var-to-const"),
  fixItem("Fix generated: strict equality everywhere", "strict-equality"),
  fixItem("Fix generated: require to import", "require-to-import"),
  fixItem("Fix generated: CommonJS exports to ESM", "exports-to-esm"),
  fixItem("Fix generated: close unbalanced brackets", "close-brackets"),
  fixItem("Fix generated: close HTML tags", "close-html"),
  fixItem("Fix generated: decode HTML entities in code", "decode-entities"),
  fixItem("Fix generated: literal \\n to newlines", "literal-newlines"),
  fixItem("Fix generated: merge duplicate imports", "dedupe-imports"),
  fixItem("Fix generated: remove unused imports", "remove-unused-imports"),
  fixItem("Fix generated: string concat to template", "template-concat"),
  fixItem("Fix generated: drop duplicate functions", "duplicate-functions"),
  fixItem("Fix generated: any to unknown", "any-to-unknown"),
  fixItem("Fix generated: TODO stubs throw", "placeholder-stubs"),
];
const complexItems = !cx ? [] : [
  ["Complex app: blueprint from entities", true, () => insertGen((t) => cx.cgBlueprint(t), "User\nOrder\nProduct")],
  ["Complex app: CRUD module", true, () => insertGen((t) => cx.cgCrud(t), "Item\nname string\nprice number")],
  ["Complex app: route table", true, () => insertGen((t) => cx.cgRoutes(t), "User\nOrder")],
  ["Complex app: state machine", true, () => insertGen((t) => cx.cgStateMachine(t), "draft\nreview\npublished\narchived")],
  ["Complex app: event bus", true, () => insertGen(() => cx.cgEventBus(), "")],
  ["Complex app: repository", true, () => insertGen((t) => cx.cgRepository(t), "Item")],
  ["Complex app: service layer", true, () => insertGen((t) => cx.cgService(t), "Item")],
  ["Complex app: error taxonomy", true, () => insertGen(() => cx.cgErrors(), "")],
  ["Complex app: config schema", true, () => insertGen((t) => cx.cgConfigSchema(t), "PORT number\nDATABASE_URL string\nDEBUG boolean")],
  ["Complex app: test matrix", true, () => insertGen((t) => cx.cgTestMatrix(t, v), "createItem\ngetItem")],
  ["Complex app: dependency graph (bundle)", true, () => report("Dependencies", cx.cgDependencyGraph(sel || v).trim().split("\n"))],
  ["Complex app: circular imports (bundle)", true, () => report("Import cycles", cx.cgCircularImports(sel || v).trim().split("\n"))],
  ["Complex app: bundle manifest", true, () => report("Bundle manifest", cx.cgBundleManifest(sel || v).trim().split("\n"))],
  ["Complex app: validate bundle", true, () => report("Bundle validation", cx.cgBundleValidate(sel || v).trim().split("\n"))],
  ["Complex app: API contract check", true, () => report("API contract", cx.cgApiContract(sel || v).trim().split("\n"))],
  ["Complex app: SQL DDL to types", true, () => insertGen((t) => cx.cgSqlToTypes(t), "CREATE TABLE items (\n id INTEGER PRIMARY KEY,\n name TEXT NOT NULL\n);")],
  ["Complex app: JSON sample to interface", !!sel, () => insertGen((t) => cx.cgJsonToInterface(t), "{}")],
  ["Complex app: JSON sample to validator", !!sel, () => insertGen((t) => cx.cgJsonToValidator(t), "{}")],
  ["Complex app: routes to API client", true, () => insertGen((t) => cx.cgRoutesToClient(t), "GET /items\nPOST /items\nGET /items/:id")],
  ["Complex app: form generator", true, () => insertGen((t) => cx.cgFormGenerator(t), "name string\nprice number\nactive boolean")],
  ["Complex app: retry with backoff", true, () => insertGen(() => cx.cgRetry(), "")],
  ["Complex app: pagination helpers", true, () => insertGen(() => cx.cgPagination(), "")],
  ["Complex app: TTL cache", true, () => insertGen(() => cx.cgCache(), "")],
  ["Complex app: job queue", true, () => insertGen(() => cx.cgJobQueue(), "")],
  ["Complex app: health endpoint", true, () => insertGen(() => cx.cgHealth(), "")],
  ["Complex app: permission matrix", true, () => insertGen((t) => cx.cgPermissionMatrix(t), "admin *\neditor read write\nviewer read")],
];

const ide3Items = !ide3 ? [] : [
  ...ide3.IDE3_CATALOG.ide.map(([label, fn, mode]) => [label, true, () =>
    mode === "report" ? report(label.replace(/^IDE: /, ""), ide3[fn](sel || v)) : transformSel((t) => ide3[fn](t))]),
  ["IDE: Test selection as regex on buffer", !!sel, () => report("Regex matches", ide3.ide3RegexTest(sel, v))],
  ...ide3.IDE3_CATALOG.fix.map(([label, id]) => [label, true, () => {
    const r = ide3.ide3Fix(sel || v, id);
    if (!r.changed) { globalThis.toast?.("no change: " + label); return; }
    if (sel) replaceAll(v.slice(0, s) + r.text + v.slice(e), s); else applyResult(r);
  }]),
  ...ide3.IDE3_CATALOG.gen.map(([label, id]) => [label, true, () =>
    insertGen((t) => ide3.ide3Gen(id, t), "Item\nname string\nprice number")]),
];

const ide4Items = !ide4 ? [] : [
  ...ide4.IDE4_CATALOG.ide.map(([label, fn, mode]) => [label, true, () =>
    mode === "report" ? report(label.replace(/^IDE: /, ""), ide4[fn](sel || v)) : transformSel((t) => ide4[fn](t))]),
  ...ide4.IDE4_CATALOG.fix.map(([label, id]) => [label, true, () => {
    const r = ide4.ide4Fix(sel || v, id);
    if (!r.changed) { globalThis.toast?.("no change: " + label); return; }
    if (sel) replaceAll(v.slice(0, s) + r.text + v.slice(e), s); else applyResult(r);
  }]),
  ...ide4.IDE4_CATALOG.gen.map(([label, id]) => [label, true, () =>
    insertGen((t) => ide4.ide4Gen(id, t), "Item\nname string\nprice number\nactive boolean")]),
];

const ide5Items = !ide5 ? [] : [
  ...ide5.IDE5_CATALOG.ide.map(([label, fn, mode]) => [label, true, () =>
    mode === "report" ? report(label.replace(/^IDE: /, ""), ide5[fn](sel || v)) : transformSel((t) => ide5[fn](t))]),
  ...ide5.IDE5_CATALOG.fix.map(([label, id]) => [label, true, () => {
    const r = ide5.ide5Fix(sel || v, id);
    if (!r.changed) { globalThis.toast?.("no change: " + label); return; }
    if (sel) replaceAll(v.slice(0, s) + r.text + v.slice(e), s); else applyResult(r);
  }]),
  ...ide5.IDE5_CATALOG.gen.map(([label, id]) => [label, true, () =>
    insertGen((t) => ide5.ide5Gen(id, t), "Item\nname string\nprice number\nactive boolean")]),
];

const ide6Items = !ide6 ? [] : [
  ...ide6.IDE6_CATALOG.ide.map(([label, fn, mode]) => [label, true, () =>
    mode === "report" ? report(label.replace(/^IDE: /, ""), ide6[fn](sel || v)) : transformSel((t) => ide6[fn](t))]),
  ...ide6.IDE6_CATALOG.fix.map(([label, id]) => [label, true, () => {
    const r = ide6.ide6Fix(sel || v, id);
    if (!r.changed) { globalThis.toast?.("no change: " + label); return; }
    if (sel) replaceAll(v.slice(0, s) + r.text + v.slice(e), s); else applyResult(r);
  }]),
  ...ide6.IDE6_CATALOG.gen.map(([label, id]) => [label, true, () =>
    insertGen((t) => ide6.ide6Gen(id, t), "Item\nname string\nprice number\nactive boolean")]),
];

const ide7Items = !ide7 ? [] : [
  ...ide7.IDE7_CATALOG.ide.map(([label, fn, mode]) => [label, true, () =>
    mode === "report" ? report(label.replace(/^IDE: /, ""), ide7[fn](sel || v)) : transformSel((t) => ide7[fn](t))]),
  ...ide7.IDE7_CATALOG.fix.map(([label, id]) => [label, true, () => {
    const r = ide7.ide7Fix(sel || v, id);
    if (!r.changed) { globalThis.toast?.("no change: " + label); return; }
    if (sel) replaceAll(v.slice(0, s) + r.text + v.slice(e), s); else applyResult(r);
  }]),
  ...ide7.IDE7_CATALOG.gen.map(([label, id]) => [label, true, () =>
    insertGen((t) => ide7.ide7Gen(id, t), "Item\nname string\nprice number\nactive boolean")]),
];

const lineRange = () => { const ls = v.lastIndexOf("\n", s - 1) + 1; let le = v.indexOf("\n", e); if (le < 0) le = v.length; return { ls, le }; };
return [
  ["Add next occurrence as cursor (Ctrl+D)", true, () => addNextOccurrence()],
  ["Select all occurrences (Ctrl+Shift+L)", true, () => selectAllOccurrences()],
  ["Column selection down (Ctrl+Shift+Alt+↓)", true, () => extendColumn(1)],
  ["Join lines (Ctrl+Alt+J)", true, () => applyResult(core.ideJoinLines(v, s, e))],
  ["Sort lines ascending", true, () => applyResult(core.ideSortLines(v, s, e))],
  ["Sort lines descending", true, () => applyResult(core.ideSortLines(v, s, e, true))],
  ["Reverse lines", true, () => applyResult(core.ideReverseLines(v, s, e))],
  ["Remove duplicate lines", true, () => applyResult(core.ideDedupeLines(v, s, e))],
  ["Remove empty lines", true, () => applyResult(core.ideDedupeLines(v, s, e, true))],
  ["Trim trailing whitespace", true, () => applyResult(core.ideTrimWhitespace(v))],
  ["Organize imports", true, () => applyResult(core.ideOrganizeImports(v))],
  ["Convert indentation to spaces", true, () => applyResult(core.ideConvertIndent(v, false))],
  ["Convert indentation to tabs", true, () => applyResult(core.ideConvertIndent(v, true))],
  ["Uppercase selection", !!sel, () => replaceAll(v.slice(0, s) + core.ideCaseTransform(sel, "upper") + v.slice(e), s, e)],
  ["Lowercase selection", !!sel, () => replaceAll(v.slice(0, s) + core.ideCaseTransform(sel, "lower") + v.slice(e), s, e)],
  ["Title-case selection", !!sel, () => replaceAll(v.slice(0, s) + core.ideCaseTransform(sel, "title") + v.slice(e), s, e)],
  ["camelCase selection", !!sel, () => replaceAll(v.slice(0, s) + core.ideCaseTransform(sel, "camel") + v.slice(e), s, e)],
  ["snake_case selection", !!sel, () => replaceAll(v.slice(0, s) + core.ideCaseTransform(sel, "snake") + v.slice(e), s, e)],
  ["Increment number (Alt+=)", true, () => applyResult(core.ideIncrementNumber(v, s, e, 1))],
  ["Decrement number (Alt+-)", true, () => applyResult(core.ideIncrementNumber(v, s, e, -1))],
  ["Expand selection (Shift+Alt+→)", true, () => expandSelection()],
  ["Go to matching bracket (Ctrl+Shift+\\)", true, () => gotoMatchingBracket()],
  ["Toggle bookmark (Alt+B)", true, () => toggleBookmark()],
  ["Next bookmark (Alt+])", bookmarks.length > 0, () => gotoBookmark(1)],
  ["Previous bookmark (Alt+[)", bookmarks.length > 0, () => gotoBookmark(-1)],
  ["Hover docs for word at caret", true, () => { const p = offsetToXY(s); showHover(s, p.x, p.y + lineHeight()); }],
  ["Signature help (Ctrl+Shift+Space)", true, () => showSignature()],
  ["Quick fix… (Ctrl+.)", true, () => showQuickFixes()],
  ["Compare with saved", true, () => compareWithSaved()],
  ["Snapshot to local history", true, () => { snapshot("manual"); globalThis.toast?.("snapshot saved to local history"); }],
  ["Restore latest local-history snapshot", true, () => restoreSnapshot()],
  ["Insert UUID", true, () => insertText(crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`)],
  ["Insert ISO date/time", true, () => insertText(new Date().toISOString())],
  ["URL-encode selection", !!sel, () => replaceAll(v.slice(0, s) + core.ideEncodeSelection(sel, "uri") + v.slice(e), s, s + core.ideEncodeSelection(sel, "uri").length)],
  ["Base64-encode selection", !!sel, () => { const out = core.ideEncodeSelection(sel, "b64"); replaceAll(v.slice(0, s) + out + v.slice(e), s, s + out.length); }],
  ["Base64-decode selection", !!sel, () => { const out = core.ideEncodeSelection(sel, "b64-decode"); replaceAll(v.slice(0, s) + out + v.slice(e), s, s + out.length); }],
  ["Delete line (Ctrl+Shift+K)", true, () => deleteLine()],
  ["Copy line down (Shift+Alt+↓)", true, () => copyLine(1)],
  ["Copy line up (Shift+Alt+↑)", true, () => copyLine(-1)],
  ["Insert line below (Ctrl+Enter)", true, () => insertLine(1)],
  ["Insert line above (Ctrl+Shift+Enter)", true, () => insertLine(-1)],
  ["Zoom editor font in (Ctrl+=)", true, () => zoomFont(1)],
  ["Zoom editor font out (Ctrl+-)", true, () => zoomFont(-1)],
  ["Reset editor font size (Ctrl+0)", true, () => zoomFont(0)],
  ["Clear extra cursors (Esc)", extraCursors.length > 0 || !!column, () => clearMulti()],
  ...core.ideQuickFixes(v, s).map((f) => [`Quick fix: ${f.label}`, true, () => applyResult(f.result)]),
  ...ide2Items, ...fixItems, ...complexItems, ...ide3Items, ...ide4Items, ...ide5Items, ...ide6Items, ...ide7Items,
  ...(!novel ? [] : novel.NOVEL_CATALOG.map(([label, id, kind]) => [label, true, () => {
    if (kind === "report") report(label.replace(/^Novel: /, ""), novel.novelRun(id, sel || v).split("\n"));
    else if (kind === "transform") transformSel((t) => novel.novelRun(id, t));
    else insertText(novel.novelRun(id, kind === "insert-sel" ? (sel || v) : v));
  }])),
  ...(lineRange() ? [] : []),
];
}
globalThis.editorIdeCommands = editorIdeCommands;
