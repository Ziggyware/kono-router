// =====================================================================
// VIZ · 4. Graph & hierarchy visualizations
//   tool-variant lineage DAG (Sugiyama barycenter + pan/zoom)
//   temporal icicle flamegraph (self-time hotspots + zoom + breadcrumbs)
//   critical-path extraction + log-binned span histogram
// =====================================================================
"use strict";

const VDAG_OP_COLOR = {
  original: "--dim", manual: "--ok", rewrite: "--violet", param: "--blue",
  specialize: "--ok", harden: "--warn", compose: "#e579b9", evolution: "--acc",
};
const VDAG_STATUS_COLOR = { champion: "--acc", canary: "--blue", shadow: "--warn", retired: "--dim", missing: "--bad" };
const vdagOpColor = (op) => VDAG_OP_COLOR[op]?.startsWith("--") ? vizToken(VDAG_OP_COLOR[op], "#aaa") : VDAG_OP_COLOR[op] ?? vizToken("--mid", "#aaa");
const vdagStatusColor = (st) => vizToken(VDAG_STATUS_COLOR[st] ?? "--mid", "#aaa");

/** Layered DAG for tool-variant evolution with wheel zoom, drag pan and click select. */
function vdagLineage(opts) {
  const vars = (opts.variants ?? []).filter((v) => v && v.variant_id);
  const byId = new Map(vars.map((v) => [v.variant_id, v]));
  // Depth from parent chain (falls back to reported generation if parent absent).
  const depthOf = new Map();
  const depth = (v, seen = new Set()) => {
    if (depthOf.has(v.variant_id)) return depthOf.get(v.variant_id);
    if (seen.has(v.variant_id)) return 0;
    seen.add(v.variant_id);
    const p = v.parent_id && byId.get(v.parent_id);
    const d = p ? depth(p, seen) + 1 : 0;
    depthOf.set(v.variant_id, d);
    return d;
  };
  vars.forEach((v) => depth(v));
  const maxDepth = Math.max(0, ...depthOf.values());
  const layers = Array.from({ length: maxDepth + 1 }, (_, d) => vars.filter((v) => depthOf.get(v.variant_id) === d));
  const kids = new Map();
  for (const v of vars) if (v.parent_id && byId.has(v.parent_id)) {
    if (!kids.has(v.parent_id)) kids.set(v.parent_id, []);
    kids.get(v.parent_id).push(v);
  }
  // Barycenter passes (down then up) reduce edge crossings.
  const pos = new Map();
  layers.forEach((l) => l.forEach((v, i) => pos.set(v.variant_id, i)));
  for (let pass = 0; pass < 4; pass++) {
    const seq = pass % 2 === 0 ? layers : [...layers].reverse();
    for (const l of seq) {
      const rank = new Map(l.map((v) => {
        const nb = pass % 2 === 0 ? (v.parent_id && pos.has(v.parent_id) ? [pos.get(v.parent_id)] : []) : (kids.get(v.variant_id) ?? []).map((k) => pos.get(k.variant_id));
        return [v.variant_id, nb.length ? nb.reduce((a, b) => a + b, 0) / nb.length : pos.get(v.variant_id)];
      }));
      l.sort((a, b) => rank.get(a.variant_id) - rank.get(b.variant_id));
      l.forEach((v, i) => pos.set(v.variant_id, i));
    }
  }
  const NW = 164, NH = 48, GX = 78, GY = 14;
  const worldW = Math.max(420, (maxDepth + 1) * (NW + GX) + 20);
  const worldH = Math.max(120, Math.max(...layers.map((l) => l.length)) * (NH + GY) + 20);
  const coords = new Map();
  layers.forEach((l, d) => {
    const off = (worldH - l.length * (NH + GY)) / 2;
    l.forEach((v, i) => coords.set(v.variant_id, { x: 12 + d * (NW + GX), y: Math.max(10, off + i * (NH + GY)) }));
  });

  const H = Math.max(240, Math.min(520, worldH + 30));
  const opKeys = [...new Set(vars.map((v) => v.operator ?? "original"))];
  return vizCard({
    ...opts,
    height: H + 26,
    pad: { t: 28, r: 10, b: 10, l: 10 },
    legendStatic: true,
    legend: opKeys.map((op) => ({ label: `${op} (${vars.filter((v) => (v.operator ?? "original") === op).length})`, color: vdagOpColor(op) })),
    empty: !vars.length ? (opts.emptyText ?? "select a forged tool with a lineage to inspect its variants") : null,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      let scale = Math.min(1.15, (plot.x1 - plot.x0) / worldW, (plot.y1 - plot.y0) / worldH);
      if (!(scale > 0)) scale = 1;
      let tx = plot.x0 + 4, ty = plot.y0 + 4;
      const world = vizSvgEl("g", {}, svg);
      const apply = () => world.setAttribute("transform", `translate(${tx},${ty}) scale(${scale})`);
      apply();
      for (const op of opKeys) {
        const m = vizSvgEl("marker", { id: `${ctx.uid}-${op}`, viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 5, markerHeight: 5, orient: "auto" }, ctx.defs);
        vizSvgEl("path", { d: "M0,1L7,4L0,7Z", fill: vdagOpColor(op) }, m);
      }
      layers.forEach((_, d) => {
        if (!d) return;
        vizSvgEl("text", { x: 12 + d * (NW + GX) + 2, y: 2, fill: vizToken("--dim", "#888"), class: "viz-tick" }, world).textContent = `gen ${d}`;
      });
      vizSvgEl("text", { x: 14, y: 2, fill: vizToken("--dim", "#888"), class: "viz-tick" }, world).textContent = "gen 0";
      for (const v of vars) {
        const p = v.parent_id && coords.get(v.parent_id), c = coords.get(v.variant_id);
        if (!p || !c) continue;
        const x0 = p.x + NW, y0 = p.y + NH / 2, x1 = c.x, y1 = c.y + NH / 2, mx = (x0 + x1) / 2;
        const op = v.operator ?? "original", col = vdagOpColor(op);
        vizSvgEl("path", {
          d: `M${x0},${y0}C${mx},${y0} ${mx},${y1} ${x1 - 2},${y1}`,
          fill: "none", stroke: col, "stroke-width": 1.6, "stroke-opacity": 0.8,
          "marker-end": `url(#${ctx.uid}-${op})`,
          "stroke-dasharray": v.status === "retired" ? "4 3" : null,
        }, world);
      }
      for (const v of vars) {
        const c = coords.get(v.variant_id);
        const isChamp = v.variant_id === opts.champion || v.status === "champion";
        const isSel = v.variant_id === opts.selectedId;
        const stCol = vdagStatusColor(isChamp ? "champion" : v.status);
        const comp = vizClamp(v.skill?.competence ?? 0, 0, 1);
        const shortId = v.variant_id.length > 18 ? v.variant_id.slice(0, 8) + "…" + v.variant_id.slice(-6) : v.variant_id;
        const g = vizSvgEl("g", { class: "vdag-node", style: "cursor:pointer", opacity: v.status === "retired" && !isSel ? 0.62 : 1 }, world);
        vizSvgEl("rect", {
          x: c.x, y: c.y, width: NW, height: NH, rx: 8,
          fill: vizToken("--bg-3", "#141820"), stroke: isSel ? vizToken("--fg", "#fff") : stCol,
          "stroke-width": isSel ? 2.2 : isChamp ? 1.8 : 1,
        }, g);
        if (isChamp) vizSvgEl("rect", { x: c.x - 3, y: c.y - 3, width: NW + 6, height: NH + 6, rx: 10, fill: "none", stroke: stCol, "stroke-opacity": 0.35 }, g);
        vizSvgEl("circle", { cx: c.x + 10, cy: c.y + 13, r: 3.2, fill: stCol }, g);
        vizSvgEl("text", { x: c.x + 18, y: c.y + 16, fill: vizToken("--fg", "#eee"), class: "viz-lbl", "font-weight": 600 }, g).textContent = shortId;
        vizSvgEl("text", { x: c.x + 8, y: c.y + 30, fill: vizToken("--mid", "#aaa"), class: "viz-tick" }, g)
          .textContent = `${v.operator ?? "original"} · ${v.skill?.calls ?? 0} calls · ${vizFmtPct(v.skill?.success_rate ?? 0, 0)}`;
        vizSvgEl("rect", { x: c.x + 8, y: c.y + 37, width: NW - 16, height: 4, rx: 2, fill: vizToken("--surface-3", "rgba(255,255,255,.08)") }, g);
        vizSvgEl("rect", { x: c.x + 8, y: c.y + 37, width: (NW - 16) * comp, height: 4, rx: 2, fill: stCol }, g);
        if (isChamp) vizSvgEl("text", { x: c.x + NW - 6, y: c.y + 15, "text-anchor": "end", fill: stCol, class: "viz-lbl" }, g).textContent = "★";
        g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(v.variant_id, [
          ["operator / gen", `${v.operator ?? "original"} · gen ${v.generation ?? depthOf.get(v.variant_id)}`],
          ["status", `${v.status}${isChamp ? " (champion)" : ""}`],
          ["competence", vizFmtPct(v.skill?.competence ?? 0)],
          ["success rate", `${vizFmtPct(v.skill?.success_rate ?? 0)} (${v.skill?.calls ?? 0} calls)`],
          ["p50 / p95", `${vizFmtMs(v.skill?.p50_ms)} / ${vizFmtMs(v.skill?.p95_ms)}`],
          ["probes", String(v.probes ?? 0)],
          ...(v.gauntlet_note ? [["gauntlet", v.gauntlet_note]] : []),
        ], stCol)));
        g.addEventListener("pointerleave", vizHideTip);
        g.addEventListener("click", (ev) => { ev.stopPropagation(); opts.onSelect?.(v); });
      }
      // Zoom controls + wheel/drag pan.
      const bar = vizSvgEl("g", { style: "cursor:pointer" }, svg);
      const fit = () => { scale = Math.min(1.15, (plot.x1 - plot.x0) / worldW, (plot.y1 - plot.y0) / worldH); tx = plot.x0 + 4; ty = plot.y0 + 4; apply(); };
      [["−", () => { scale = Math.max(0.35, scale / 1.2); apply(); }], ["+", () => { scale = Math.min(2.5, scale * 1.2); apply(); }], ["fit", fit]].forEach(([lbl, fn], i) => {
        const bx = plot.x0 + i * 30, by = 4;
        const bg = vizSvgEl("g", {}, bar);
        vizSvgEl("rect", { x: bx, y: by, width: 26, height: 18, rx: 4, fill: vizToken("--surface-3", "#222"), stroke: vizToken("--line-2", "#444") }, bg);
        vizSvgEl("text", { x: bx + 13, y: by + 12.5, "text-anchor": "middle", fill: vizToken("--fg", "#eee"), class: "viz-lbl" }, bg).textContent = lbl;
        bg.addEventListener("click", (e) => { e.stopPropagation(); fn(); });
      });
      let drag = null;
      svg.addEventListener("wheel", (e) => {
        if (!e.ctrlKey && !e.metaKey && worldW * scale <= plot.x1 - plot.x0 && worldH * scale <= plot.y1 - plot.y0) return;
        e.preventDefault();
        scale = vizClamp(scale * (e.deltaY < 0 ? 1.1 : 0.9), 0.35, 2.5); apply();
      }, { passive: false });
      svg.addEventListener("pointerdown", (e) => { drag = { x: e.clientX, y: e.clientY, tx, ty }; });
      svg.addEventListener("pointermove", (e) => {
        if (!drag) return;
        const k = ctx.W / (svg.getBoundingClientRect().width || ctx.W);
        tx = drag.tx + (e.clientX - drag.x) * k; ty = drag.ty + (e.clientY - drag.y) * k; apply();
      });
      svg.addEventListener("pointerup", () => { drag = null; });
      svg.addEventListener("pointerleave", () => { drag = null; });
      fit();
    },
  });
}

/** Heuristic latest-ending child chain; timestamps alone do not establish causality. */
function vdagCriticalPath(spans) {
  const byParent = new Map(), ids = new Set(spans.map((s) => s.id));
  const roots = [];
  for (const s of spans) {
    if (s.parent && ids.has(s.parent)) {
      if (!byParent.has(s.parent)) byParent.set(s.parent, []);
      byParent.get(s.parent).push(s);
    } else roots.push(s);
  }
  const out = new Set();
  const endOf = (s) => s.end ?? Math.max(s.start, ...spans.map((x) => x.end ?? x.start));
  const walk = (s) => {
    out.add(s.id);
    const ks = (byParent.get(s.id) ?? []).slice().sort((a, b) => endOf(b) - endOf(a));
    if (!ks.length) return;
    // Follow the child that finishes last inside this span (latest tail).
    walk(ks[0]);
  };
  roots.forEach(walk);
  return out;
}

/** Build a span tree + exact self time (subtracting union of clipped child intervals). */
function vdagSpanTree(spans, now = Date.now()) {
  const ids = new Set(spans.map((s) => s.id));
  const nodes = new Map(spans.map((s) => [s.id, { span: s, children: [], start: s.start, end: s.end ?? now }]));
  const roots = [];
  for (const n of nodes.values()) {
    const p = n.span.parent && nodes.get(n.span.parent);
    if (p) p.children.push(n); else roots.push(n);
  }
  // Process deepest nodes first so any child end extended by its descendants propagates up.
  const ordered = [...nodes.values()].sort((a, b) => {
    const dep = (x) => { let d = 0, p = x.span.parent; while (p && nodes.has(p) && d < 64) { d++; p = nodes.get(p).span.parent; } return d; };
    return dep(b) - dep(a);
  });
  for (const n of ordered) {
    n.children.sort((a, b) => a.start - b.start || b.end - a.end);
    n.end = Math.max(n.start + 0.01, n.end, ...n.children.map((c) => c.end));
    let covered = 0, curS = Infinity, curE = -Infinity;
    for (const c of n.children) {
      const cs = Math.max(n.start, c.start), ce = Math.min(n.end, c.end);
      if (ce <= cs) continue;
      if (cs > curE) { if (curE >= curS) covered += curE - curS; curS = cs; curE = ce; }
      else curE = Math.max(curE, ce);
    }
    if (curE >= curS) covered += curE - curS;
    n.self = Math.max(0, (n.end - n.start) - covered);
    n.dur = n.end - n.start;
  }
  const allMax = Math.max(1e-3, ...[...nodes.values()].map((n) => n.self));
  for (const n of nodes.values()) n.selfShare = n.self / allMax;
  return { roots, nodes };
}

/** Temporal icicle flamegraph: x = true start time, width = inclusive duration, heat = self time. */
function vdagFlamegraph(opts) {
  const spans = opts.spans ?? [];
  if (!spans.length) return vizCard({ ...opts, empty: "no spans recorded for this trace yet" });
  const { roots, nodes } = vdagSpanTree(spans);
  const t0 = Math.min(...roots.map((r) => r.start)), t1 = Math.max(...roots.map((r) => r.end));
  const crit = vdagCriticalPath(spans);
  let focusId = opts.focusId ?? null;
  let maxDepth = 0;
  const depthCache = new Map();
  const depthOf = (n, d = 0) => {
    depthCache.set(n.span.id, d);
    maxDepth = Math.max(maxDepth, d);
    n.children.forEach((c) => depthOf(c, d + 1));
  };
  roots.forEach((r) => depthOf(r, 0));
  const ROW_H = 23;
  const H = Math.min(560, 56 + (maxDepth + 1) * ROW_H);

  const renderInto = (hostEl) => {
    const focusRoot = focusId && nodes.get(focusId) ? [nodes.get(focusId)] : roots;
    let zMaxDepth = 0;
    const inSubtree = new Set();
    const mark = (n, d) => { inSubtree.add(n.span.id); zMaxDepth = Math.max(zMaxDepth, d); n.children.forEach((c) => mark(c, d + 1)); };
    focusRoot.forEach((r) => mark(r, 0));
    const z0 = Math.min(...focusRoot.map((r) => r.start)), z1 = Math.max(...focusRoot.map((r) => r.end), z0 + 0.01);
    const zH = Math.min(560, 56 + (zMaxDepth + 1) * ROW_H);
    // Breadcrumb trail from root to focus.
    const trail = [];
    if (focusId && nodes.has(focusId)) {
      let cur = nodes.get(focusId);
      while (cur) { trail.unshift(cur); const p = cur.span.parent; cur = p && nodes.get(p); }
    }
    const crumbHtml = trail.length
      ? `<button type="button" class="chip" data-fg-crumb="">all spans</button>` + trail.map((n) => `<button type="button" class="chip" data-fg-crumb="${vizEsc(n.span.id)}">${vizEsc(n.span.name)}</button>`).join("")
      : `<span class="dim" style="font:11px var(--mono)">click a frame to zoom & inspect · heat = self time · underline = latest-ending child chain</span>`;
    return vizCard({
      ...opts,
      host: hostEl,
      height: zH,
      pad: { t: 18, r: 12, b: 26, l: 12 },
      controls: `<div class="row" style="gap:4px;flex-wrap:wrap">${crumbHtml}</div>`,
      onControl: (fig) => {
        fig.addEventListener("click", (e) => {
          const b = e.target.closest("[data-fg-crumb]");
          if (!b) return;
          focusId = b.dataset.fgCrumb || null;
          opts.onFocusChange?.(focusId);
          renderInto(hostEl);
        });
      },
      draw: (ctx) => {
        const { svg, plot } = ctx;
        const x = vizMakeScale({ type: "linear", domain: [z0, z1], range: [plot.x0, plot.x1] });
        vizDrawAxes(svg, { x, y: vizMakeScale({ domain: [0, 1], range: [plot.y1, plot.y0] }), plot: { ...plot, y0: plot.y1 - 2, y1: plot.y1 - 2 }, xFmt: (v) => `${vizFmtMs(v - z0)}`, hideY: true });
        vizSvgEl("text", { x: (plot.x0 + plot.x1) / 2, y: ctx.H - 2, "text-anchor": "middle", fill: vizToken("--dim", "#888"), class: "viz-axis-title" }, svg)
          .textContent = `relative time from ${focusId ? "focused span" : "trace start"} · window ${vizFmtMs(z1 - z0)}`;
        for (const n of nodes.values()) {
          if (!inSubtree.has(n.span.id)) continue;
          const s = n.span;
          const d = depthCache.get(s.id) - (focusId ? depthCache.get(focusId) : 0);
          const cs = Math.max(z0, n.start), ce = Math.min(z1, n.end);
          if (ce <= cs) continue;
          const x0 = x.map(cs), w = Math.max(0.75, x.map(ce) - x0), y0 = plot.y0 + d * ROW_H;
          const outcome = s.attrs?.outcome;
          const hue = s.status === "error" || outcome === "failed" ? 25 : outcome === "won" ? 95 : outcome === "timeout" ? 65 : s.end === null ? 235 : 210;
          const L = (vizIsLight() ? 0.82 : 0.36) + (vizIsLight() ? -0.18 : 0.30) * Math.sqrt(n.selfShare);
          const fill = vizOklch(L, 0.07 + 0.09 * Math.sqrt(n.selfShare), hue);
          const g = vizSvgEl("g", { style: "cursor:pointer" }, svg);
          vizSvgEl("rect", { x: x0, y: y0, width: w, height: ROW_H - 2, rx: 2, fill, stroke: vizToken("--bg-2", "#0b0d11"), "stroke-width": 0.6 }, g);
          if (crit.has(s.id)) vizSvgEl("line", { x1: x0 + 1, x2: x0 + w - 1, y1: y0 + ROW_H - 3.5, y2: y0 + ROW_H - 3.5, stroke: vizToken("--acc", "#c9ff4a"), "stroke-width": 1.6 }, g);
          if (w > 34) {
            const label = `${s.name}${w > 110 ? ` · ${vizFmtMs(n.dur)}` : ""}`;
            const cpId = `${ctx.uid}-fc-${s.id}`;
            const cp = vizSvgEl("clipPath", { id: cpId }, ctx.defs);
            vizSvgEl("rect", { x: x0 + 3, y: y0, width: w - 6, height: ROW_H - 2 }, cp);
            vizSvgEl("text", { x: x0 + 4, y: y0 + 13.5, fill: vizIsLight() ? "#0b1220" : "#f2f5fa", class: "viz-lbl", "clip-path": `url(#${cpId})` }, g).textContent = label;
          }
          const select = () => { focusId = s.id; opts.onSelect?.(s.id); opts.onFocusChange?.(s.id); renderInto(hostEl); };
          g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(s.name, [
            ["inclusive", vizFmtMs(n.dur)], ["self time", `${vizFmtMs(n.self)} (${vizFmtPct(n.self / Math.max(1e-6, n.dur), 0)})`],
            ["children", String(n.children.length)], ["status / outcome", `${s.status}${outcome ? " · " + outcome : ""}`],
            ...(s.attrs?.tuple ? [["tuple", String(s.attrs.tuple)]] : []),
            ...(crit.has(s.id) ? [["latest-ending child chain", "yes"]] : []),
          ], fill)));
          g.addEventListener("pointerleave", vizHideTip);
          g.addEventListener("click", (e) => { e.stopPropagation(); select(); });
        }
      },
    });
  };
  return renderInto(opts.host);
}

/** Log-binned span duration histogram + p50 / p95 summary. */
function vdagSpanHistogram(spans, opts = {}) {
  const durs = spans.map((s) => (s.end ?? Date.now()) - s.start).filter((d) => Number.isFinite(d) && d >= 0);
  const pos = durs.filter((d) => d > 0).sort((a, b) => a - b);
  if (!pos.length) return vizCard({ ...opts, empty: "no completed spans" });
  const q = (p) => pos[Math.min(pos.length - 1, Math.floor(p * (pos.length - 1)))];
  const p50 = q(0.5), p95 = q(0.95);
  const lo = Math.max(0.05, pos[0] / 1.2), hi = Math.max(lo * 10, pos[pos.length - 1] * 1.2);
  const B = 18, edges = Array.from({ length: B + 1 }, (_, i) => lo * Math.pow(hi / lo, i / B));
  const bins = Array.from({ length: B }, (_, i) => ({ lo: edges[i], hi: edges[i + 1], n: 0, err: 0 }));
  spans.forEach((s) => {
    const d = Math.max(lo, (s.end ?? Date.now()) - s.start);
    const bi = vizClamp(Math.floor((Math.log(d / lo) / Math.log(hi / lo)) * B), 0, B - 1);
    bins[bi].n++;
    if (s.status === "error") bins[bi].err++;
  });
  return vizCard({
    ...opts,
    height: opts.height ?? 170,
    badge: `p50 ${vizFmtMs(p50)} · p95 ${vizFmtMs(p95)}`,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const x = vizMakeScale({ type: "log", domain: [lo, hi], range: [plot.x0, plot.x1] });
      const maxN = Math.max(1, ...bins.map((b) => b.n));
      const y = vizMakeScale({ domain: [0, maxN * 1.1], range: [plot.y1, plot.y0] });
      vizDrawAxes(svg, { x, y, plot, xLabel: "span duration (log ms)", yLabel: "spans", xFmt: vizFmtMs, yFmt: (v) => v.toFixed(0), yMaxTicks: 3 });
      bins.forEach((b, i) => {
        const x0 = x.map(b.lo) + 0.5, x1 = x.map(b.hi) - 0.5, y0 = y.map(b.n), yErr = y.map(b.err);
        if (!b.n) return;
        const g = vizSvgEl("g", {}, svg);
        vizSvgEl("rect", { x: x0, y: y0, width: Math.max(1, x1 - x0), height: plot.y1 - y0, fill: vizSeq(0.25 + 0.6 * (i / Math.max(1, B - 1))), "fill-opacity": 0.78 }, g);
        if (b.err) vizSvgEl("rect", { x: x0, y: yErr, width: Math.max(1, x1 - x0), height: y0 - yErr, fill: vizToken("--bad", "#ff6f7d") }, g);
        g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(`${vizFmtMs(b.lo)} – ${vizFmtMs(b.hi)}`, [["spans", String(b.n)], ["errors", String(b.err)], ["share", vizFmtPct(b.n / spans.length)]])));
        g.addEventListener("pointerleave", vizHideTip);
      });
      for (const [v, lbl, col] of [[p50, "p50", "--acc"], [p95, "p95", "--warn"]]) {
        const vx = x.map(v);
        vizSvgEl("line", { x1: vx, x2: vx, y1: plot.y0, y2: plot.y1, stroke: vizToken(col, "#fff"), "stroke-dasharray": "3 3" }, svg);
        vizSvgEl("text", { x: vx + 3, y: plot.y0 + 9, fill: vizToken(col, "#fff"), class: "viz-lbl" }, svg).textContent = lbl;
      }
    },
  });
}
if (typeof globalThis !== "undefined") {
  globalThis.vdagCriticalPath = vdagCriticalPath;
  globalThis.vdagSpanTree = vdagSpanTree;
}
