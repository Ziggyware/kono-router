// ---- console ---------------------------------------------------------------
function wspConClear() {
  wsp.logs = 0; wsp.errs = 0; wsp.warns = 0;
  $("#wsp-con-b").replaceChildren();
  wspConBadge();
}
function wspConBadge() {
  const n = $("#wsp-con-n");
  n.className = wsp.errs ? "err" : wsp.warns ? "warn" : "";
  n.textContent = wsp.errs ? `${wsp.errs} error${wsp.errs > 1 ? "s" : ""}` : wsp.warns ? `${wsp.warns} warning${wsp.warns > 1 ? "s" : ""}` : wsp.logs ? String(wsp.logs) : "";
  $("#wsp-con-fix").hidden = !wsp.errs;
  // Automatic code fixes: when enabled, any new build-time or run-time error
  // is sent to the fixer once per error count (re-arms when errors clear).
  if (!wsp.errs) wsp.fixArmed = 0;
  else if (wsp.autofix && wsp.errs !== wsp.fixArmed && !chatCtl) { wsp.fixArmed = wsp.errs; wspFix(); }
  globalThis.wspKit?.onConsole?.();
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
  if (d.loc) return d.loc;
  for (const src of [d.file && d.line ? `${d.file}:${d.line}:${d.col || 0}` : "", d.stack || "", d.site || "", d.text || ""]) {
    const m = WSP_LOC.exec(src);
    if (m) return { path: decodeURIComponent(m[2]), line: Number(m[3]) + (m[1] ? Number(m[1]) - 1 : 0), col: Number(m[4]) || 0 };
  }
  if (d.kind === "resource" && d.ref) {
    if (wsp.cache.has(d.ref)) return { path: d.ref, line: 0, col: 0 };
    // A missing file: point at the page line that references it.
    const page = wsp.run?.page, html = page && wsp.cache.get(page)?.content;
    const at = html ? html.indexOf(d.ref) : -1;
    if (at >= 0) { const before = html.slice(0, at); return { path: page, line: before.split("\n").length, col: at - before.lastIndexOf("\n") }; }
  }
  return null;
}
const wspLocText = (l) => l ? `${l.path}${l.line ? ":" + l.line + (l.col ? ":" + l.col : "") : ""}` : "";
function wspRecord(d, loc) {
  const run = wsp.run;
  if (!run || d.static) return;
  if (d.level !== "error" && d.level !== "warn") { run.logs++; return; }
  const bag = d.level === "error" ? run.errors : run.warnings;
  const key = d.text + "|" + wspLocText(loc);
  const prev = bag.get(key);
  if (prev) { prev.count++; return; }
  if (bag.size >= 40) return;
  bag.set(key, { message: String(d.text).slice(0, 600), ...(loc ? { path: loc.path, line: loc.line || undefined, col: loc.col || undefined } : {}), kind: d.kind || (d.level === "error" ? "console" : "warn"), ...(d.stack ? { stack: String(d.stack).replace(/data:text\/javascript;base64,[\w+/=]+/g, "module").slice(0, 1200) } : {}), count: 1 });
  wspReportSoon();
}
// The run's outcome goes to the router once the app settles, stamped with the
// workspace sig it was built from; app_debug compares it against the current one.
function wspReportSoon() { clearTimeout(wsp.repTimer); wsp.repTimer = setTimeout(wspReport, 1500); }
async function wspReport() {
  const run = wsp.run;
  if (!run || !run.sig) return;
  const body = { sig: run.sig, page: run.page, entry: run.entry || run.page, errors: [...run.errors.values()], warnings: [...run.warnings.values()], logs: run.logs, ms: Math.round(performance.now() - run.t0) };
  const key = JSON.stringify([body.sig, body.page, body.errors, body.warnings]);
  if (key === wsp.repKey) return;
  wsp.repKey = key;
  try { await wsExec("app_report", body); } catch { wsp.repKey = ""; }
}
// Static diagnostics for the files just built, listed under the runtime output.
function wspCheckSoon() { clearTimeout(wsp.chkTimer); wsp.chkTimer = setTimeout(wspCheck, 600); }
async function wspCheck() {
  const run = wsp.run;
  if (!run) return;
  let r;
  try { r = await wsExec("ws_check", { limit: 40 }); } catch { return; }
  if (wsp.run !== run) return;
  run.static = (r.diagnostics ?? []).filter((d) => d.severity === "error" || d.severity === "warning");
  for (const d of run.static) wspLog({ level: d.severity === "error" ? "error" : "warn", text: `[check] ${d.message}`, static: true, loc: { path: d.path, line: d.line, col: d.col } });
}
function wspGoto(loc) {
  if (!loc?.path || !wsFiles.some((f) => f.path === loc.path)) { toast(`${loc?.path || "that file"} is not in the workspace`, true); return; }
  wspEdit(loc.path, false, loc.line ? { line: loc.line, col: loc.col } : null);
}
function wspFixPrompt() {
  const run = wsp.run;
  const rt = run ? [...run.errors.values()] : [];
  const st = run ? run.static.filter((d) => d.severity === "error") : [];
  const line = (e) => `- ${e.path ? `${e.path}${e.line ? ":" + e.line + (e.col ? ":" + e.col : "") : ""} ` : ""}\`${String(e.message).replace(/`/g, "'")}\`${e.count > 1 ? ` (×${e.count})` : ""}`;
  return [
    `Fix every error in the workspace app${run?.page ? ` (${run.page})` : ""}.`,
    ...(rt.length ? ["", "The live preview reported:", ...rt.slice(0, 20).map(line)] : []),
    ...(st.length ? ["", "Static check (ws_check):", ...st.slice(0, 20).map(line)] : []),
    "",
    "Use app_debug to see the code around each error, fix the cause with fs_patch, then call app_debug with wait_ms until it reports no errors.",
  ].join("\n");
}
async function wspFix() {
  if (chatCtl) { toast("wait for the current reply to finish", true); return; }
  if (!wsp.errs) { toast("no errors to fix"); return; }
  $("#pauto").checked = true;
  $("#cinput").value = wspFixPrompt();
  gateAlways = true;
  await sendChat();
}
// After an agent round that touched the workspace: refresh, and run the app
// (even with the live view hidden) so its runtime report is ready for app_debug.
async function wspProbe() {
  await wsRefresh(true);
  if (!wsp.ssig || wsp.ssig === wsp.builtSig) return;
  wsp.probe = true;
  try { await wspBuild(); } finally { wsp.probe = false; }
}
const WSP_TOUCH = /^(fs_write|fs_patch|fs_move|fs_delete|app_debug|ws_check|app_test|agent_team)$/;

