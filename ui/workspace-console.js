// ---- console ---------------------------------------------------------------
function wspConClear() {
  wsp.logs = 0; wsp.errs = 0; wsp.warns = 0;
  wsp.conRows = new Map();
  $("#wsp-con-b").replaceChildren();
  // Deliberately keep wsp.fixSig / wsp.autoChain across rebuilds: clearing the
  // console is not evidence that the underlying errors changed.
  wspConBadge();
}
function wspEnsureRun(sig) {
  if (wsp.run && (!sig || wsp.run.sig === sig)) return wsp.run;
  const page = wsp.page || wspEntry();
  wsp.run = { id: (wsp.run?.id ?? 0) + 1, sig: sig || wsp.ssig || "", page, entry: wspEntry() || page, t0: performance.now(), errors: new Map(), warnings: new Map(), logs: 0, console: [], static: [], tests: [], built: false, settled: true, loaded: null };
  return wsp.run;
}
// Adopt findings from toolkit runs (ws_check / app_debug / app_test) so "Fix with
// AI" and auto-fix see them even when the visible preview was not rebuilt.
function wspAdoptStatic(diagnostics, sig) {
  const list = (diagnostics || []).filter((d) => d && (d.severity === "error" || d.severity === "warning"))
    .map((d) => ({ path: d.path || "", line: Number(d.line) || 0, col: Number(d.col) || 0, severity: d.severity, source: d.source || "", message: String(d.message || d.text || ""), excerpt: String(d.excerpt || "") }));
  if (!list.length && sig && wsp.run && wsp.run.sig !== sig) return;
  wspEnsureRun(sig).static = list;
  wspConBadge();
}
function wspAdoptTests(results, sig) {
  const failed = (results || []).filter((r) => r && r.ok === false).map((r) => ({
    name: String(r.name || r.kind || "test"),
    message: String(r.failure?.message || (r.tests || []).filter((t) => !t.ok).map((t) => `${t.name}: ${t.message}`).join("; ") || "failed"),
    step: r.failure?.step,
    action: r.failure?.action,
  }));
  wspEnsureRun(sig).tests = failed;
  wspConBadge();
}
// Every actionable error across static check, live runtime and browser tests.
function wspDedupeItems(items) {
  const byKey = new Map();
  for (const item of items) {
    const key = wspConsoleKey({ level: "error", kind: item.kind, text: item.message, shaderLine: item.shaderLine },
      item.path ? { path: item.path, line: item.line } : null);
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, { ...item }); continue; }
    prev.count = (prev.count || 1) + (item.count || 1);
    if (prev.source !== "static" && item.source === "static") {
      Object.assign(prev, item, { count: prev.count });
    } else if (!prev.path && item.path) {
      prev.path = item.path; prev.line = item.line; prev.col = item.col;
    }
  }
  return [...byKey.values()];
}
function wspErrorItems(run = wsp.run) {
  if (!run) return [];
  const out = [];
  for (const d of run.static || []) if (d.severity === "error") out.push({ source: "static", path: d.path, line: d.line, col: d.col, message: d.message });
  for (const e of run.errors ? [...run.errors.values()] : []) out.push({ source: "runtime", path: e.path, line: e.line, col: e.col, message: e.message, kind: e.kind, count: e.count, shaderLine: e.shaderLine });
  for (const t of run.tests || []) out.push({ source: "test", message: `${t.name}${t.step ? ` (step ${t.step}${t.action ? " " + t.action : ""})` : ""}: ${t.message}` });
  return wspDedupeItems(out);
}
function wspHasErrors() { return Boolean(wsp.errs || wspErrorItems().length); }
function wspErrorCount() { return Math.max(wsp.errs || 0, wspErrorItems().length); }
function wspWarningItems(run = wsp.run) {
  if (!run) return [];
  const out = [];
  for (const d of run.static || []) if (d.severity === "warning") out.push({ source: "static warning", path: d.path, line: d.line, col: d.col, message: d.message });
  for (const e of run.warnings ? [...run.warnings.values()] : []) out.push({ source: "runtime warning", path: e.path, line: e.line, col: e.col, message: e.message, kind: e.kind, count: e.count, shaderLine: e.shaderLine });
  return wspDedupeItems(out);
}
function wspWarningCount() { return Math.max(wsp.warns || 0, wspWarningItems().length); }
function wspHasFindings() { return wspHasErrors() || wspWarningCount() > 0; }
function wspFindingCount() { return wspErrorCount() + wspWarningCount(); }
// Content signature — NOT a count. Rebuilding unchanged findings yields the
// same signature, so warning-aware auto-fix never loops on unchanged output.
function wspFindingSig() {
  const items = [...wspErrorItems(), ...wspWarningItems()];
  if (items.length) return items.map((e) => `${e.source}|${e.path || ""}:${e.line || 0}:${e.col || 0}|${e.message}`).sort().join("\n");
  const rows = [...$("#wsp-con-b").querySelectorAll(".cl.error,.cl.warn")].map((el) => el.classList.contains("warn") ? "warning|" + el.textContent : "error|" + el.textContent);
  return rows.sort().join("\n");
}
function wspErrorSig() { return wspFindingSig(); }
function wspConBadge() {
  const errs = wspErrorCount(), warns = wspWarningCount();
  const n = $("#wsp-con-n");
  n.className = errs ? "err" : warns ? "warn" : "";
  n.textContent = errs ? `${errs} error${errs > 1 ? "s" : ""}` : warns ? `${warns} warning${warns > 1 ? "s" : ""}` : wsp.logs ? String(wsp.logs) : "";
  $("#wsp-con-fix").hidden = !wspHasFindings();
  clearTimeout(wsp.fixTimer);
  if (wspHasFindings() && wsp.autofix && !chatCtl && !wsp.holdFix) {
    // Debounce so a build's runtime errors and ws_check results land together
    // before composing the fix prompt.
    wsp.fixTimer = setTimeout(wspAutoFix, wsp.fixDelay ?? (globalThis.konoTiming?.('timing_autofix_delay') ?? 700));
  }
  globalThis.wspKit?.onConsole?.();
}
const WSP_AUTOFIX_MAX_CHAIN = 3;
function wspAutoFix() {
  if (!wsp.autofix || chatCtl || wsp.holdFix) return;
  if (wsp.building) return; // wspBuild's finally calls wspConBadge once settled
  // Never fire before the current run's settle window + static check finish:
  // wspRunSettled re-arms via wspConBadge once both runtime and static are in.
  if (wsp.run?.built && !wsp.run.settled) return;
  if (!wspFindingCount()) { wsp.autoChain = 0; return; }
  const sig = wspFindingSig();
  if (!sig || sig === wsp.fixSig) return; // already sent for this exact error set
  if ((wsp.autoChain || 0) >= WSP_AUTOFIX_MAX_CHAIN) {
    if (!wsp.chainWarned) { wsp.chainWarned = true; toast(`auto-fix paused after ${WSP_AUTOFIX_MAX_CHAIN} attempts without a clean build — review the console or click Fix`, true); }
    return;
  }
  wsp.fixSig = sig;
  wsp.autoChain = (wsp.autoChain || 0) + 1;
  wspFix({ auto: true });
}
function wspConOpen(on) {
  $("#wsp-con-b").hidden = !on;
  $("#wsp-con-h").setAttribute("aria-expanded", String(on));
}
// Where a console entry came from, as workspace path:line:col. Module frames
// carry their sourceURL (ws.local/<path>); inline page scripts are named
// ws.local/__inline/<first line>/<page>, so their lines are offset back.
const WSP_LOC = /https:\/\/ws\.local\/(?:__inline\/(\d+)\/)?([^\s:()?#]+)[^\s:()]*:(\d+)(?::(\d+))?/;
function wspLocate(d) {
  if (d.loc) return wspShaderLocate(d, d.loc);
  for (const src of [d.file && d.line ? `${d.file}:${d.line}:${d.col || 0}` : "", d.stack || "", d.site || "", d.text || ""]) {
    const m = WSP_LOC.exec(src);
    if (m) return wspShaderLocate(d, { path: decodeURIComponent(m[2]), line: Number(m[3]) + (m[1] ? Number(m[1]) - 1 : 0), col: Number(m[4]) || 0 });
  }
  if (wspShaderLineOf(d.text)) { const mapped = wspShaderLocate(d, null); if (mapped) return mapped; }
  if (d.kind === "resource" && d.ref) {
    try {
      const page = wsp.run?.page || "index.html";
      const path = decodeURIComponent(new URL(String(d.ref), WSP_HOST + page).pathname.slice(1));
      if (wsp.cache.has(path)) return { path, line: 0, col: 0 };
    } catch { /* fall back to the referencing HTML tag */ }
    // A missing file: point at the page line that references it.
    const page = wsp.run?.page, html = page && wsp.cache.get(page)?.content;
    const at = html ? html.indexOf(d.ref) : -1;
    if (at >= 0) { const before = html.slice(0, at); return { path: page, line: before.split("\n").length, col: at - before.lastIndexOf("\n") }; }
  }
  return null;
}
const wspLocText = (l) => l ? `${l.path}${l.line ? ":" + l.line + (l.col ? ":" + l.col : "") : ""}${l.shaderLine ? ` (shader line ${l.shaderLine})` : ""}` : ""; // proper filename first, shader line second
function wspRecord(d, loc) {
  const run = wsp.run;
  if (!run || d.static || d.noFix) return; // noFix: shown in the console, never reported as an app error
  const level = d.level === "error" || d.level === "warn" || d.level === "info" ? d.level : "log";
  const delta = Math.max(1, Math.min(100000, Number(d.count) || 1));
  const kind = d.kind || (wspIsShaderText(d.text, d.kind) ? "shader" : undefined);
  const shaderLine = d.shaderLine || wspShaderLineOf(d.text) || undefined;
  run.console ||= [];
  wspDedupePush(run.console, {
    level, message: String(d.text || "").slice(0, kind === "shader" ? 1200 : 500),
    ...(loc ? { path: loc.path, line: loc.line || undefined, col: loc.col || undefined } : {}),
    ...(kind ? { kind: String(kind).slice(0, 40) } : {}),
    ...(shaderLine ? { shaderLine } : {}), count: delta,
  }, 20);
  if (d.level !== "error" && d.level !== "warn") {
    run.logs += delta;
    wspReportSoon();
    return;
  }
  const bag = d.level === "error" ? run.errors : run.warnings;
  const key = wspConsoleKey({ ...d, level, kind, shaderLine }, loc);
  const prev = bag.get(key);
  if (prev) {
    prev.count += delta;
    if (!prev.path && loc?.path) { prev.path = loc.path; prev.line = loc.line || undefined; prev.col = loc.col || undefined; }
    wspReportSoon();
    return;
  }
  if (bag.size >= 40) { wspReportSoon(); return; }
  bag.set(key, { message: String(d.text).slice(0, kind === "shader" ? 1200 : 600), ...(loc ? { path: loc.path, line: loc.line || undefined, col: loc.col || undefined } : {}), kind: kind || (d.level === "error" ? "console" : "warn"), ...(shaderLine ? { shaderLine } : {}), ...(d.stack ? { stack: String(d.stack).replace(/data:text\/javascript;base64,[\w+/=]+/g, "module").slice(0, 1200) } : {}), count: delta });
  wspReportSoon();
}
// The run's outcome goes to the router once the app settles, stamped with the
// workspace sig it was built from; app_debug compares it against the current one.
function wspReportSoon() { clearTimeout(wsp.repTimer); wsp.repTimer = setTimeout(wspReport, wsp.repDelay ?? (globalThis.konoTiming?.('timing_report_delay') ?? 1500)); }
function wspReport(run = wsp.run) {
  if (!run || !run.sig) return Promise.resolve();
  if (run.reporting) return run.reporting;
  const body = { ...(globalThis.pixelReportFor ? { pixels: globalThis.pixelReportFor(run) } : {}), ...(run.visual ? { visual: run.visual } : {}), sig: run.sig, page: run.page, entry: run.entry || run.page, errors: [...run.errors.values()], warnings: [...run.warnings.values()], logs: run.logs, console: (run.console || []).slice(-20).map(({ _key, ...rest }) => rest), ms: Math.round(performance.now() - run.t0) };
  const key = JSON.stringify([body.sig, body.page, body.errors, body.warnings, body.console, body.pixels, body.visual]);
  if (key === wsp.repKey) return Promise.resolve();
  wsp.repKey = key;
  run.reporting = wsExec("app_report", body)
    .catch(() => { if (wsp.repKey === key) wsp.repKey = ""; })
    .finally(() => { run.reporting = null; });
  return run.reporting;
}
// Static diagnostics for the files just built, listed under the runtime output.
function wspCheckSoon() { clearTimeout(wsp.chkTimer); wsp.chkTimer = setTimeout(() => wspCheck(), wsp.chkDelay ?? (globalThis.konoTiming?.('timing_check_delay') ?? 600)); }
// One check per run: a wspCheckSoon timer overlapping wspRunSettled shares the
// same promise instead of running ws_check twice and double-logging [check] rows.
function wspCheck(run = wsp.run) {
  if (!run) return Promise.resolve();
  if (run.checking) return run.checking;
  run.checking = (async () => {
    let r;
    try { r = await wsExec("ws_check", { limit: 40 }); } catch { return; }
    if (wsp.run !== run) return;
    run.static = (r.diagnostics ?? []).filter((d) => d.severity === "error" || d.severity === "warning");
    for (const d of run.static) wspLog({ level: d.severity === "error" ? "error" : "warn", text: `[check] ${d.message}`, static: true, loc: { path: d.path, line: d.line, col: d.col } });
  })();
  return run.checking;
}
function wspGoto(loc) {
  if (!loc?.path || !wsFiles.some((f) => f.path === loc.path)) { toast(`${loc?.path || "that file"} is not in the workspace`, true); return; }
  const editor = $("#wi-ed");
  // Navigating inside the open buffer must never discard its unsaved changes.
  if (wsp.editing === loc.path && editor) {
    wspTab("edit");
    const lines = editor.value.split("\n"), line = Math.max(1, Math.min(lines.length, Math.floor(Number(loc.line) || 1)));
    const start = lines.slice(0, line - 1).reduce((n, text) => n + text.length + 1, 0);
    const column = Math.max(0, Math.min(Math.floor(Number(loc.col) || 1) - 1, lines[line - 1].length));
    editor.focus(); editor.setSelectionRange(start + column, start + column);
    const lh = parseFloat(getComputedStyle(editor).lineHeight) || 18;
    editor.scrollTop = Math.max(0, (line - 4) * lh);
    editor.dispatchEvent(new Event("scroll"));
    return;
  }
  wspEdit(loc.path, false, loc.line ? { line: loc.line, col: loc.col } : null);
}
// Resolve once a build's frame load + first effects, static check and runtime
// report have all landed — what probes and kitOnTurnDone await (no fixed timers).
async function wspRunSettled(run) {
  if (!run || wsp.run !== run) return run;
  if (run.built) await Promise.all([run.loaded, new Promise((r) => setTimeout(r, wsp.settleMs ?? (globalThis.konoTiming?.('timing_preview_settle') ?? 900)))]);
  if (wsp.run !== run) return run;
  clearTimeout(wsp.repTimer); clearTimeout(wsp.chkTimer);
  await Promise.all([wspCheck(), wspReport()]);
  if (wsp.run === run) {
    run.settled = true;
    if (!wspHasFindings()) { wsp.autoChain = 0; wsp.chainWarned = false; wsp.fixSig = ""; }
    wspConBadge();
  }
  return run;
}
function wspFixPrompt(opts = {}) {
  const run = wsp.run;
  const st = run ? (run.static || []).filter((d) => d.severity === "error").map((d) => ({ ...d })) : [];
  const sw = run ? (run.static || []).filter((d) => d.severity === "warning").map((d) => ({ ...d })) : [];
  // Runtime repeats of a static finding (shaderLoadFailed: TS2304 +
  // ReferenceError) are one error, listed once with the repeat count.
  const dedupeAgainst = (items, against) => {
    const byKey = new Map(against.map((e) => [wspConsoleKey({ level: "error", kind: e.kind, text: e.message, shaderLine: e.shaderLine }, e.path ? { path: e.path, line: e.line } : null), e]));
    return items.filter((e) => {
      const hit = byKey.get(wspConsoleKey({ level: "error", kind: e.kind, text: e.message, shaderLine: e.shaderLine }, e.path ? { path: e.path, line: e.line } : null));
      if (hit) hit.count = (hit.count || 1) + (e.count || 1);
      return !hit;
    });
  };
  const rt = dedupeAgainst(run ? [...run.errors.values()].map((e) => ({ ...e })) : [], st);
  const rw = dedupeAgainst(run ? [...run.warnings.values()].map((e) => ({ ...e })) : [], sw);
  let tests = run?.tests || [];
  const lastTests = typeof kit !== "undefined" ? kit.lastTestResults : null;
  if (!tests.length && lastTests?.results && (!lastTests.sig || lastTests.sig === wsp.ssig)) {
    tests = lastTests.results.filter((r) => !r.ok).map((r) => ({ name: r.name, message: r.failure?.message || "failed", step: r.failure?.step, action: r.failure?.action }));
  }
  const sourceExcerpt = (e) => {
    if (e.excerpt) return e.excerpt;
    const content = e.path && wsp.cache.get(e.path)?.content;
    if (!content) return "";
    const lines = content.split("\n");
    if (!e.line && e.kind === "resource") {
      const imports = lines.map((text, i) => ({ text, n: i + 1 })).filter((x) => /(?:^|\s)(?:import|export)\b|\bimport\s*\(/.test(x.text)).slice(0, 8);
      return imports.map((x) => ` ${String(x.n).padStart(String(lines.length).length)}| ${x.text.slice(0, 180)}`).join("\n");
    }
    if (!e.line) return "";
    const from = Math.max(1, e.line - 1), to = Math.min(lines.length, e.line + 1), width = String(to).length;
    return lines.slice(from - 1, to).map((text, i) => { const n = from + i; return `${n === e.line ? ">" : " "}${String(n).padStart(width)}| ${text.slice(0, 180)}`; }).join("\n");
  };
  const line = (e) => `- ${e.path ? `${e.path}${e.line ? ":" + e.line + (e.col ? ":" + e.col : "") : ""} ` : ""}\`${String(e.message).replace(/`/g, "'")}\`${e.count > 1 ? ` (×${e.count})` : ""}${sourceExcerpt(e) ? `\n  ${sourceExcerpt(e)}` : ""}${wspConsoleHint(e) ? `\n  hint: ${wspConsoleHint(e)}` : ""}`;
  const testLine = (t) => `- ${t.name}${t.step ? ` (step ${t.step}${t.action ? " " + t.action : ""})` : ""}: ${String(t.message).replace(/`/g, "'")}`;
  const rawRows = !rt.length && !rw.length && !st.length && !sw.length && !tests.length
    ? [...$("#wsp-con-b").querySelectorAll(".cl.error,.cl.warn")].slice(0, 20).map((el) => `- ${el.textContent.slice(0, 400)}`)
    : [];
  const verify = tests.length && !rt.length && !rw.length && !st.length && !sw.length
    ? "Inspect the app and test files with fs_read, fix the underlying app bug (or a wrong test assumption) with fs_patch, then re-run app_test {all: true} until green."
    : "Use app_debug { wait_ms: 6000 } to inspect the current diagnostics, fix errors and actionable warnings with fs_patch (read before patching), and re-run app_debug. Do not suppress a warning just to make the report clean; if a finding is intentionally server-only or an unavailable external dependency, explain that and keep it out of the browser entry path." + (tests.length ? " Then run app_test { all: true } until both pass." : " until errors are cleared and remaining warnings are fixed or justified.");
  return [
    opts.tests && tests.length ? "Fix the failing workspace browser tests." : `Fix every error and actionable warning in the workspace app${run?.page ? ` (${run.page})` : ""}.`,
    ...(st.length ? ["", "Static errors (ws_check):", ...st.slice(0, 20).map(line)] : []),
    ...(sw.length ? ["", "Static warnings (review and fix real type/API issues; explain intentional server-only or external findings):", ...sw.slice(0, 30).map(line)] : []),
    ...(rt.length ? ["", "The live preview reported errors:", ...rt.slice(0, 20).map(line)] : []),
    ...(rw.length ? ["", "The live preview reported warnings:", ...rw.slice(0, 20).map(line)] : []),
    ...(tests.length ? ["", "Browser tests (app_test):", ...tests.slice(0, 20).map(testLine)] : []),
    ...(rawRows.length ? ["", "Console errors/warnings:", ...rawRows] : []),
    "",
    verify,
  ].join("\n");
}
async function wspFix(opts = {}) {
  if (chatCtl || wsp.holdFix) { if (!opts.auto) toast("wait for the current reply to finish", true); return; }
  clearTimeout(wsp.fixTimer);
  // Never send stale errors from an older build: probe the current files first.
  if (!opts.tests && wsp.ssig && (!wsp.run || wsp.run.sig !== wsp.ssig)) await wspProbe({ force: true });
  if (opts.tests && !(wsp.run?.tests?.length) && typeof kit !== "undefined" && kit.lastTestResults) wspAdoptTests(kit.lastTestResults.results, kit.lastTestResults.sig);
  if (!wspHasFindings()) {
    try {
      const r = await wsExec("ws_check", { limit: 60 });
      wspAdoptStatic(r.diagnostics ?? [], r.sig);
    } catch { /* fall through to the toast below */ }
  }
  if (!wspHasFindings()) { if (!opts.auto) toast("no errors or actionable warnings to fix"); return; }
  wsp.fixSig = wspFindingSig() || wsp.fixSig;
  const inp = $("#cinput");
  const cur = inp.value;
  if (cur.trim() && cur !== wsp.lastFixPrompt) wsp.draftStash = cur;
  const prompt = wspFixPrompt(opts);
  wsp.lastFixPrompt = prompt;
  $("#pauto").checked = true;
  inp.value = prompt; store.set("draft", prompt); autosize(inp);
  gateAlways = true;
  const sending = sendChat({ auto: Boolean(opts.auto) });
  // sendChat consumed the fix prompt synchronously; hand the user back any draft
  // they were typing instead of destroying it.
  const draft = wsp.draftStash; wsp.draftStash = "";
  if (draft) setTimeout(() => { if (!inp.value.trim()) { inp.value = draft; store.set("draft", draft); autosize(inp); } }, 0);
  queueMicrotask(() => { if (!chatCtl) gateAlways = false; });
  await sending;
}
// After an agent round that touched the workspace — or an explicit app_debug /
// buildGate probe request — refresh and run the app even with the preview hidden,
// resolving once static + runtime results are in.
async function wspProbe(opts = {}) {
  const o = typeof opts === "boolean" ? { force: opts } : (opts || {});
  await wsRefresh(true, o.maxAgeMs ? { maxAgeMs: o.maxAgeMs } : {});
  if (!wsp.ssig || !wspEntry()) return null;
  const blank = !$("#wsp-frame").srcdoc;
  if (!o.force && wsp.ssig === wsp.builtSig && !blank) return wsp.run;
  const prev = wsp.probe; wsp.probe = true;
  try { return await wspBuild(true, o.page || ""); } finally { wsp.probe = prev; }
}
const WSP_TOUCH = /^(fs_write|fs_patch|fs_patch_symbol|fs_move|fs_delete|ws_replace|ws_restore|app_debug|ws_check|app_test|agent_team)$/;
