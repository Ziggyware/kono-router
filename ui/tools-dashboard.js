// ---- tabs ----
let ttabCur = store.get("tools.tab", "tools");
function showToolsTab(name) {
  ttabCur = name;
  store.set("tools.tab", name);
  for (const b of $$("#v-tools [data-ttab]")) {
    const on = b.dataset.ttab === name;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  for (const p of $$("#v-tools [data-tpage]")) p.hidden = p.dataset.tpage !== name;
  const ts = $("#tools-side");
  if (name === "tools" && matchMedia("(max-width: 860px)").matches && ts?.classList.contains("folded")) foldSet(ts, false, false);
  if (name === "dashboard") renderToolDashboard();
  if (name === "evolution" && typeof loadSpeciation === "function") loadSpeciation();
}
$("#v-tools .ttabs").addEventListener("click", (e) => { const b = e.target.closest("[data-ttab]"); if (b) showToolsTab(b.dataset.ttab); });

// ---- dashboard: statistics from the plane's learned skill memory ----
function renderToolDashboard() {
  const box = $("#tdash");
  if (!box) return;
  const rows = toolList.map((t) => ({ t, s: toolSkills[t.name], cat: toolCategoryOf(t) }));
  const used = rows.filter((r) => r.s?.calls);
  const calls = used.reduce((a, r) => a + r.s.calls, 0);
  const errs = used.reduce((a, r) => a + r.s.errors, 0);
  const comp = calls ? used.reduce((a, r) => a + r.s.competence * r.s.calls, 0) / calls : 0;
  const bars = (title, list, val, fmt, color) => {
    const max = Math.max(1e-9, ...list.map(val));
    return `<div class="td-card"><h4>${title}</h4>${list.length ? list.map((r) => `<div class="td-bar"><span class="td-n">${esc(r.t?.name ?? r.name)}</span><span class="td-track"><i style="width:${(val(r) / max * 100).toFixed(1)}%;background:var(${typeof color === "function" ? color(r) : color})"></i></span><span class="td-v">${fmt(r)}</span></div>`).join("") : `<div class="dim">no data yet</div>`}</div>`;
  };
  const byCat = Object.entries(rows.reduce((m, r) => { m[r.cat] = (m[r.cat] ?? 0) + (r.s?.calls ?? 0); return m; }, {})).map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  const errAgg = {};
  for (const r of used) for (const e of r.s.top_errors ?? []) errAgg[e.code] = (errAgg[e.code] ?? 0) + e.count;
  const errList = Object.entries(errAgg).map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  const top = [...used].sort((a, b) => b.s.calls - a.s.calls).slice(0, 10);
  const failing = used.filter((r) => r.s.success_rate < 0.9).sort((a, b) => a.s.success_rate - b.s.success_rate).slice(0, 10);
  const slow = [...used].sort((a, b) => (b.s.p95_ms ?? 0) - (a.s.p95_ms ?? 0)).slice(0, 10);
  const untested = rows.filter((r) => !r.s?.calls).map((r) => r.t.name);
  box.innerHTML = `<div class="td-sum"><span><b>${calls}</b> calls</span><span><b class="${errs / Math.max(1, calls) > 0.1 ? "no" : "ok"}">${(errs / Math.max(1, calls) * 100).toFixed(1)}%</b> error rate</span><span><b>${(comp * 100).toFixed(1)}%</b> call-weighted competence</span><span><b>${used.length}/${rows.length}</b> tools exercised</span></div>
    <div class="td-grid">
      ${bars("Most used", top, (r) => r.s.calls, (r) => r.s.calls, (r) => CAT_COLOR[r.cat])}
      ${bars("Competence", top, (r) => r.s.competence, (r) => pct(r.s.competence), (r) => r.s.competence >= 0.8 ? "--ok" : r.s.competence < 0.5 ? "--bad" : "--warn")}
      ${bars("Slowest (p95)", slow, (r) => r.s.p95_ms ?? 0, (r) => ms(r.s.p95_ms ?? 0), "--blue")}
      ${bars("Lowest success", failing, (r) => 1 - r.s.success_rate, (r) => pct(r.s.success_rate) + (r.s.last_error ? " · " + r.s.last_error.slice(0, 40) : ""), "--bad")}
      ${bars("Calls by category", byCat, (r) => r.n, (r) => r.n, (r) => CAT_COLOR[r.name] ?? "--mid")}
      ${bars("Error codes", errList, (r) => r.n, (r) => r.n, "--bad")}
    </div>
    <div class="td-card"><h4>Not exercised yet (${untested.length})</h4><div class="td-tags">${untested.map((n) => `<button class="ex-chip" data-goto-tool="${esc(n)}">${esc(n)}</button>`).join("") || '<span class="dim">every tool has been called</span>'}</div></div>`;
  if (typeof renderToolViz === "function") renderToolViz();
}
$("#tdash")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-goto-tool]");
  if (!b) return;
  const t = toolList.find((x) => x.name === b.dataset.gotoTool);
  if (t) { showToolsTab("tools"); renderActiveTool(t); renderTools(); }
});
enter.tools = () => { showToolsTab(ttabCur); if (!toolList.length) loadTools(); else renderTools(); };

