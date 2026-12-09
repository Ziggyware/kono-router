// =====================================================================
// TRACES · research views: self-time icicle flamegraph + cross-trace
//          span-kind latency distributions & critical-path waterfall
// =====================================================================
"use strict";

let tvCritOnly = false;
let tvFocusId = null;

function tvSpanInspector(hostSel, span, treeNode, crit) {
  const el = $(hostSel);
  if (!el) return;
  if (!span) {
    el.innerHTML = `<div class="viz-empty">click any frame in the flamegraph (or a bar in the waterfall) to inspect inclusive time, self time, events and attributes</div>`;
    return;
  }
  const inclusive = treeNode?.dur ?? ((span.end ?? Date.now()) - span.start);
  const self = treeNode?.self ?? inclusive;
  const attrs = span.attrs ?? {};
  el.innerHTML = `
    <div class="viz-kpis" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr));margin:0 0 8px">
      <div class="viz-kpi"><b>${vizFmtMs(inclusive)}</b><span>inclusive duration</span></div>
      <div class="viz-kpi"><b>${vizFmtMs(self)}</b><span>self time (${vizFmtPct(self / Math.max(1e-6, inclusive), 0)})</span></div>
      <div class="viz-kpi"><b>${span.events?.length ?? 0}</b><span>events · ${treeNode?.children?.length ?? 0} children</span></div>
      <div class="viz-kpi"><b class="${span.status === "error" ? "no" : crit?.has(span.id) ? "ok" : ""}">${span.status === "error" ? "error" : crit?.has(span.id) ? "latest-ending chain" : span.end === null ? "running" : "ok"}</b><span>${vizEsc(attrs.outcome ?? span.status)}</span></div>
    </div>
    <pre class="viz-pre" style="max-height:260px;overflow:auto"><code>${highlightCode(JSON.stringify(span, null, 2), "json")}</code></pre>`;
}

function renderTraceFlame(out, t, id) {
  const spans = [...(t?.values() ?? [])];
  if (!spans.length) { out.innerHTML = `<div class="dim trx-empty">no spans recorded for this trace yet</div>`; return; }
  if (tvFocusId && !t.has(tvFocusId)) tvFocusId = null;
  const crit = vdagCriticalPath(spans);
  const { nodes } = vdagSpanTree(spans);
  const sel = tspan && t.get(tspan) ? t.get(tspan) : (tvFocusId && t.get(tvFocusId) ? t.get(tvFocusId) : null);
  out.innerHTML = `
    <div class="row" style="padding:8px 10px 0;flex-wrap:wrap;gap:8px">
      <span class="dim" style="font-size:11px">width = wall-clock span · color heat = exclusive self time (union-clipped children subtracted) · lime underline = latest-ending child chain (not a causal critical path) · click = zoom</span>
      <span class="grow"></span>
      ${tvFocusId ? `<button type="button" class="btn q" data-tv-reset>reset zoom</button>` : ""}
      <button type="button" class="btn q" data-tv-goto="spans">waterfall</button>
    </div>
    <div id="tv-flame"></div>
    <div id="tv-fspan" style="padding:0 10px 10px"></div>`;
  vdagFlamegraph({
    host: "#tv-flame",
    title: `Temporal icicle flamegraph — ${id.slice(0, 16)}…`,
    sub: `${spans.length} spans · ${crit.size} in latest-ending chain`,
    slug: `trace-${id}-flamegraph`,
    spans,
    focusId: tvFocusId,
    onFocusChange: (fid) => { tvFocusId = fid; const b = $("[data-tv-reset]", out); if (b) b.hidden = !fid; },
    onSelect: (sid) => { tspan = sid; tvSpanInspector("#tv-fspan", t.get(sid), nodes.get(sid), crit); },
  });
  tvSpanInspector("#tv-fspan", sel, sel ? nodes.get(sel.id) : null, crit);
}

/** Aggregate span durations by semantic kind across all loaded traces. */
function tvAggregateByKind() {
  const byKind = new Map();
  const roots = [];
  for (const t of traces.values()) {
    for (const s of t.values()) {
      if (s.end === null || s.end === undefined) continue;
      const dur = s.end - s.start;
      if (!(dur >= 0)) continue;
      if (!t.has(s.parent)) { roots.push({ id: s.id, trace: s, dur }); continue; }
      const kind = s.name === "attempt" ? "attempt" : s.name === "tier" ? `tier:${s.attrs?.tier ?? "?"}` : s.name;
      let a = byKind.get(kind);
      if (!a) { a = { kind, durs: [], errors: 0 }; byKind.set(kind, a); }
      a.durs.push(dur);
      if (s.status === "error") a.errors++;
    }
  }
  const quant = (arr, p) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
  };
  const kinds = [...byKind.values()].map((a) => ({
    ...a, n: a.durs.length, p50: quant(a.durs, 0.5), p95: quant(a.durs, 0.95),
  })).filter((a) => a.p50 > 0).sort((a, b) => b.n - a.n);
  return { kinds, roots };
}

function renderTraceLatency(out, t, id) {
  const spans = [...(t?.values() ?? [])];
  const { kinds, roots } = tvAggregateByKind();
  out.innerHTML = `
    <div class="viz-grid" style="padding:10px;margin:0">
      <div id="tv-hist-trace"></div>
      <div id="tv-hist-all"></div>
      <div class="viz-span-2" id="tv-kinds"></div>
    </div>`;
  vdagSpanHistogram(spans, {
    host: "#tv-hist-trace",
    title: "Selected trace — span duration spectrum",
    sub: `${id.slice(0, 14)}… · log-binned inclusive durations · red = errored spans`,
    slug: `trace-${id}-span-hist`,
    height: 200,
    cols: [{ key: "id", label: "span_id" }, { key: "name", label: "name" }, { key: "dur_ms", label: "duration_ms" }, { key: "status", label: "status" }],
    rows: spans.map((s) => ({ id: s.id, name: s.name, dur_ms: (s.end ?? Date.now()) - s.start, status: s.status })),
  });
  vdagSpanHistogram(roots.map((r) => r.trace), {
    host: "#tv-hist-all",
    title: `Cross-trace e2e latency — ${roots.length} loaded requests`,
    sub: "root-span wall time across all traces in memory · red = request errors",
    slug: "traces-e2e-hist",
    height: 200,
    cols: [{ key: "trace", label: "trace_id" }, { key: "name", label: "root" }, { key: "dur_ms", label: "e2e_ms" }, { key: "tuple", label: "tuple" }],
    rows: roots.map((r) => ({ trace: r.trace.trace ?? r.trace.id, name: r.trace.name, dur_ms: r.dur, tuple: r.trace.attrs?.tuple ?? "" })),
  });
  vcDumbbell({
    host: "#tv-kinds",
    title: "Span-kind latency distributions across loaded traces — p50 → p95",
    sub: "empirical quantiles per span name (attempts, hedge tiers, tool calls, guardrails) · click to filter trace list",
    items: kinds.slice(0, 14).map((k, i) => ({
      label: `${k.kind} (n=${k.n})`,
      kind: k.kind.split(":")[0],
      a: Math.max(0.05, k.p50),
      b: Math.max(0.05, k.p95),
      color: k.errors / k.n > 0.25 ? vizToken("--bad", "#ff6f7d") : vizColor(i % 5),
      calls: k.n,
      errorRate: k.errors / k.n,
    })),
    leftPad: 150,
    onSelect: (r) => { $("#trfilter").value = r.kind; renderTraces(); toast(`filtered traces by "${r.kind}"`); },
    cols: [{ key: "kind", label: "span_kind" }, { key: "n", label: "n" }, { key: "errors", label: "errors" }, { key: "p50", label: "p50_ms" }, { key: "p95", label: "p95_ms" }],
    rows: kinds.map(({ durs: _d, ...k }) => k),
    emptyText: "load traces to compare span-kind latency distributions",
  });
}

/** Waterfall upgrade: critical-path badges + filter + self-time readout. */
function tvWaterfallBar(id, spans, crit) {
  const tree = vdagSpanTree(spans);
  const rootSelf = tree.roots.reduce((sum, node) => sum + node.self, 0);
  return `<div class="row" style="padding:8px 10px;gap:8px;border-bottom:1px solid var(--line);flex-wrap:wrap">
    <label class="row" style="gap:5px;font:400 11px var(--mono);color:var(--mid);cursor:pointer">
      <input type="checkbox" id="tv-crit-only" ${tvCritOnly ? "checked" : ""}> latest-ending chain only (${crit.size}/${spans.length})
    </label>
    <span class="viz-badge">${vizFmtMs(rootSelf)} root time outside child spans</span>
    <span class="grow"></span>
    <button type="button" class="btn q" data-tv-goto="flame">open flamegraph</button>
  </div>`;
}

$("#trx-out")?.addEventListener("click", (e) => {
  const gotoBtn = e.target.closest("[data-tv-goto]");
  if (gotoBtn) { ttab = gotoBtn.dataset.tvGoto; renderTraceDetail(true); return; }
  if (e.target.closest("[data-tv-reset]")) { tvFocusId = null; renderTraceDetail(true); }
});
$("#trx-out")?.addEventListener("change", (e) => {
  if (e.target.id === "tv-crit-only") { tvCritOnly = e.target.checked; renderTraceDetail(true); }
});
vizOnTheme(() => {
  if (current === "traces" && tsel && (ttab === "flame" || ttab === "latency")) renderTraceDetail(true);
});
