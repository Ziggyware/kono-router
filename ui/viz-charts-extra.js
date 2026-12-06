// =====================================================================
// VIZ · 3b. Research chart primitives (part 2)
//   calibration / reliability · cumulative regret + power-law fit · heatmap · dumbbell
// =====================================================================
"use strict";

/** 4. Reliability / calibration diagram with Wilson CIs, ECE, Brier & marginal histogram. */
function vcCalibration(opts) {
  const buckets = (opts.buckets ?? []).filter((b) => b.n > 0);
  const N = buckets.reduce((a, b) => a + b.n, 0);
  const ece = opts.metrics?.ece ?? (N ? buckets.reduce((a, b) => a + (b.n / N) * Math.abs(b.realized - b.predicted), 0) : 0);
  const recs = opts.records ?? [];
  const brier = opts.metrics?.brier ?? (recs.length ? recs.reduce((a, r) => a + ((r.expectedReward ?? 0.5) - r.reward) ** 2, 0) / recs.length : null);
  const baseRate = opts.metrics?.base_rate ?? (recs.length ? recs.reduce((a, r) => a + r.reward, 0) / recs.length : null);
  const badge = `ECE ${(ece * 100).toFixed(1)}%${brier !== null ? ` · Brier ${brier.toFixed(3)}` : ""}`;
  return vizCard({
    ...opts,
    badge,
    pad: { t: 18, r: 18, b: 58, l: 46 },
    empty: !N ? (opts.emptyText ?? "no rewarded decisions with propensity predictions yet") : null,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const histTop = plot.y1 + 22, histBot = ctx.H - 14;
      const mainPlot = { ...plot, y1: plot.y1 - 4 };
      const x = vizMakeScale({ domain: [0, 1], range: [plot.x0, plot.x1] });
      const y = vizMakeScale({ domain: [0, 1], range: [mainPlot.y1, plot.y0] });
      vizDrawAxes(svg, { x, y, plot: mainPlot, xLabel: "", yLabel: "observed reward", xFmt: (v) => vizFmtPct(v, 0), yFmt: (v) => vizFmtPct(v, 0) });
      vizSvgEl("text", { x: (plot.x0 + plot.x1) / 2, y: ctx.H - 1, "text-anchor": "middle", fill: vizToken("--dim", "#888"), class: "viz-axis-title" }, svg)
        .textContent = "predicted posterior mean at decision time (bars: bin n)";
      const body = vizSvgEl("g", {}, svg);
      // Over-confidence (below parity) vs under-confidence (above parity) tint.
      vizSvgEl("path", { d: `M${plot.x0},${mainPlot.y1}L${plot.x1},${plot.y0}L${plot.x1},${mainPlot.y1}Z`, fill: vizToken("--bad", "#ff6f7d"), "fill-opacity": 0.045 }, body);
      vizSvgEl("path", { d: `M${plot.x0},${mainPlot.y1}L${plot.x1},${plot.y0}L${plot.x0},${plot.y0}Z`, fill: vizToken("--ok", "#6ee7a0"), "fill-opacity": 0.04 }, body);
      vizSvgEl("line", { x1: plot.x0, y1: mainPlot.y1, x2: plot.x1, y2: plot.y0, stroke: vizToken("--mid", "#aaa"), "stroke-dasharray": "4 4", "stroke-width": 1.2 }, body);
      if (baseRate !== null) {
        vizSvgEl("line", { x1: plot.x0, x2: plot.x1, y1: y.map(baseRate), y2: y.map(baseRate), stroke: vizToken("--blue", "#7fc4ff"), "stroke-dasharray": "2 4", "stroke-opacity": 0.7 }, body);
      }
      const maxN = Math.max(1, ...buckets.map((b) => b.n));
      const bw = (plot.x1 - plot.x0) / 5;
      for (let i = 0; i < 5; i++) {
        const n = (opts.buckets?.[i]?.n) ?? 0, h = ((histBot - histTop) * n) / maxN;
        vizSvgEl("rect", { x: plot.x0 + i * bw + 2, y: histBot - h, width: bw - 4, height: h, fill: vizToken("--mid", "#888"), "fill-opacity": 0.3 }, body);
        if (n) vizSvgEl("text", { x: plot.x0 + (i + 0.5) * bw, y: histBot - h - 2, "text-anchor": "middle", fill: vizToken("--dim", "#888"), class: "viz-tick" }, body).textContent = String(n);
      }
      for (const b of buckets) {
        const cx = x.map(b.predicted), cy = y.map(b.realized), r = 3 + Math.sqrt(b.n / maxN) * 6;
        const [wLo, wHi] = vizMath.wilson(b.realized * b.n, b.n, 1.6448536269514722);
        const color = Math.abs(b.realized - b.predicted) > 0.15 ? vizToken("--warn", "#ffc061") : vizToken("--acc", "#c9ff4a");
        const g = vizSvgEl("g", {}, body);
        vizSvgEl("line", { x1: cx, x2: cx, y1: y.map(wLo), y2: y.map(wHi), stroke: color, "stroke-width": 1.3 }, g);
        for (const wy of [y.map(wLo), y.map(wHi)]) vizSvgEl("line", { x1: cx - 4, x2: cx + 4, y1: wy, y2: wy, stroke: color, "stroke-width": 1.2 }, g);
        vizSvgEl("circle", { cx, cy, r, fill: color, "fill-opacity": 0.35, stroke: color, "stroke-width": 1.6 }, g);
        g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(`bin ${b.bucket + 1}`, [
          ["predicted mean", vizFmtPct(b.predicted)], ["observed mean", vizFmtPct(b.realized)],
          ["gap (obs − pred)", `${(b.realized - b.predicted >= 0 ? "+" : "")}${((b.realized - b.predicted) * 100).toFixed(1)} pp`],
          ["90% Wilson CI", `${vizFmtPct(wLo)} – ${vizFmtPct(wHi)}`], ["decisions", String(b.n)],
        ]), color));
        g.addEventListener("pointerleave", vizHideTip);
      }
      vizSvgEl("text", { x: plot.x1 - 4, y: mainPlot.y1 - 6, "text-anchor": "end", fill: vizToken("--dim", "#888"), class: "viz-lbl" }, body).textContent = "over-confident";
      vizSvgEl("text", { x: plot.x0 + 6, y: plot.y0 + 12, fill: vizToken("--dim", "#888"), class: "viz-lbl" }, body).textContent = "under-confident";
    },
  });
}

/** 5. Cumulative pseudo-regret + OLS log-log power-law fit R(t) = a·t^β (linear / log-log). */
function vcRegret(opts) {
  const curve = (opts.curve ?? []).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.regret));
  const pos = curve.filter((p) => p.t > 1 && p.regret > 0);
  const beta = opts.exponent ?? 0;
  let a = 1;
  if (pos.length >= 2) {
    const mx = pos.reduce((s, p) => s + Math.log(p.t), 0) / pos.length;
    const my = pos.reduce((s, p) => s + Math.log(p.regret), 0) / pos.length;
    a = Math.exp(my - beta * mx);
  } else if (pos.length === 1) a = pos[0].regret / Math.pow(pos[0].t, beta || 1);
  const regime = curve.length < 5 ? "collecting evidence" : beta < 0.55 ? "√T-class sublinear" : beta < 0.95 ? "sublinear" : "~linear (exploring)";
  const mode = opts.mode ?? "linear";
  return vizCard({
    ...opts,
    mode,
    modes: [["linear", "linear"], ["loglog", "log–log"]],
    badge: `β = ${Number(beta).toFixed(3)} · ${regime}`,
    empty: curve.length < 2 ? (opts.emptyText ?? "at least 2 rewarded decisions are needed for a regret curve") : null,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const tMax = curve[curve.length - 1].t, rMax = Math.max(1e-3, ...curve.map((p) => p.regret));
      const loglog = ctx.mode === "loglog" && pos.length >= 2;
      const rMinPos = Math.max(1e-4, Math.min(...pos.map((p) => p.regret), a));
      const x = vizMakeScale({ type: loglog ? "log" : "linear", domain: [loglog ? 1 : 0, tMax], range: [plot.x0, plot.x1] });
      const y = vizMakeScale({ type: loglog ? "log" : "linear", domain: [loglog ? rMinPos * 0.7 : 0, rMax * 1.15], range: [plot.y1, plot.y0] });
      vizDrawAxes(svg, { x, y, plot, xLabel: "rewarded decisions t", yLabel: "cumulative pseudo-regret", xFmt: vizFmtNum, yFmt: vizFmtNum });
      const body = vizSvgEl("g", { "clip-path": `url(#${ctx.clipId})` }, svg);
      const pts = curve.filter((p) => !loglog || (p.t >= 1 && p.regret > 0)).map((p) => [x.map(p.t), y.map(p.regret)]);
      if (pts.length > 1) {
        const area = vcPath(pts) + `L${pts[pts.length - 1][0]},${plot.y1}L${pts[0][0]},${plot.y1}Z`;
        vizSvgEl("path", { d: area, fill: vizToken("--acc", "#c9ff4a"), "fill-opacity": 0.1 }, body);
        vizSvgEl("path", { d: loglog ? vcPath(pts) : vizMath.monotonePath(pts), fill: "none", stroke: vizToken("--acc", "#c9ff4a"), "stroke-width": 2.2 }, body);
      }
      if (pos.length >= 2) {
        const t0 = pos[0].t, anchor = a * Math.pow(t0, beta);
        for (const [slope, lbl, col] of [[1, "O(t) no-learning", "--bad"], [0.5, "O(√t)", "--blue"]]) {
          const ref = [[x.map(t0), y.map(anchor)], [x.map(tMax), y.map(anchor * Math.pow(tMax / t0, slope))]];
          vizSvgEl("line", { x1: ref[0][0], y1: ref[0][1], x2: ref[1][0], y2: ref[1][1], stroke: vizToken(col, "#888"), "stroke-dasharray": "2 4", "stroke-opacity": 0.55 }, body);
          vizSvgEl("text", { x: ref[1][0] - 2, y: vizClamp(ref[1][1] - 4, plot.y0 + 10, plot.y1), "text-anchor": "end", fill: vizToken(col, "#888"), class: "viz-lbl" }, body).textContent = lbl;
        }
        const fit = curve.filter((p) => p.t >= pos[0].t && a * Math.pow(p.t, beta) > 0).map((p) => [x.map(p.t), y.map(a * Math.pow(p.t, beta))]);
        vizSvgEl("path", { d: vcPath(fit), fill: "none", stroke: vizToken("--violet", "#c3a6ff"), "stroke-width": 1.5, "stroke-dasharray": "6 3" }, body);
      }
      vizCrosshair(ctx, x, (tv) => {
        const idx = vizClamp(Math.round(tv) - 1, 0, curve.length - 1);
        const p = curve[idx];
        const rows = [["empirical regret", p.regret.toFixed(3)], ["per-decision avg", (p.regret / p.t).toFixed(3)]];
        if (pos.length >= 2) rows.push([`fit ${a.toFixed(3)}·t^${beta.toFixed(2)}`, (a * Math.pow(p.t, beta)).toFixed(3)]);
        return { ys: [y.map(p.regret)], html: vizTipRows(`decision t = ${p.t}`, rows, vizToken("--acc", "#c9ff4a")) };
      }, [vizToken("--acc", "#c9ff4a")]);
    },
  });
}

/** 6. Matrix heatmap with OkLCh sequential/diverging scale + continuous color bar. */
function vcHeatmap(opts) {
  const R = opts.rowKeys ?? [], C = opts.colKeys ?? [];
  const dom = opts.domain ?? [0, 1];
  const colorOf = (v) => {
    const u = vizClamp((v - dom[0]) / (dom[1] - dom[0] || 1), 0, 1);
    return opts.diverging ? vizDiv(u * 2 - 1) : vizSeq(u);
  };
  return vizCard({
    ...opts,
    height: Math.max(150, 66 + R.length * (opts.cellH ?? 26)),
    pad: { t: 28, r: 18, b: 34, l: opts.leftPad ?? 92 },
    empty: !R.length || !C.length ? (opts.emptyText ?? "no cells yet") : null,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const gradId = `${ctx.uid}-grad`;
      const lg = vizSvgEl("linearGradient", { id: gradId, x1: "0%", x2: "100%", y1: "0%", y2: "0%" }, ctx.defs);
      for (let k = 0; k <= 8; k++) vizSvgEl("stop", { offset: `${k * 12.5}%`, "stop-color": colorOf(dom[0] + (k / 8) * (dom[1] - dom[0])) }, lg);
      const gw = Math.min(150, (plot.x1 - plot.x0) * 0.4), gx = plot.x1 - gw;
      vizSvgEl("rect", { x: gx, y: 2, width: gw, height: 7, rx: 2, fill: `url(#${gradId})` }, svg);
      const fmt = opts.fmt ?? ((v) => vizFmtPct(v, 0));
      vizSvgEl("text", { x: gx, y: 20, fill: vizToken("--dim", "#888"), class: "viz-tick" }, svg).textContent = fmt(dom[0]);
      vizSvgEl("text", { x: gx + gw, y: 20, "text-anchor": "end", fill: vizToken("--dim", "#888"), class: "viz-tick" }, svg).textContent = fmt(dom[1]);
      if (opts.scaleLabel) vizSvgEl("text", { x: gx - 6, y: 9, "text-anchor": "end", fill: vizToken("--dim", "#888"), class: "viz-lbl" }, svg).textContent = opts.scaleLabel;
      const cw = (plot.x1 - plot.x0) / C.length, ch = (plot.y1 - plot.y0) / R.length;
      C.forEach((c, j) => {
        vizSvgEl("text", { x: plot.x0 + (j + 0.5) * cw, y: plot.y1 + 13, "text-anchor": "middle", fill: vizToken("--mid", "#aaa"), class: "viz-lbl" }, svg)
          .textContent = c.length > 11 ? c.slice(0, 10) + "…" : c;
      });
      R.forEach((r, i) => {
        vizSvgEl("text", { x: plot.x0 - 6, y: plot.y0 + (i + 0.5) * ch + 3.5, "text-anchor": "end", fill: vizToken("--mid", "#aaa"), class: "viz-lbl" }, svg).textContent = r;
        C.forEach((c, j) => {
          const cell = opts.cell(r, c, i, j);
          const cx = plot.x0 + j * cw, cy = plot.y0 + i * ch;
          if (!cell || !Number.isFinite(cell.v)) {
            vizSvgEl("rect", { x: cx + 1, y: cy + 1, width: cw - 2, height: ch - 2, rx: 3, fill: vizToken("--surface-2", "rgba(255,255,255,.04)") }, svg);
            return;
          }
          const g = vizSvgEl("g", {}, svg);
          vizSvgEl("rect", { x: cx + 1, y: cy + 1, width: cw - 2, height: ch - 2, rx: 3, fill: colorOf(cell.v) }, g);
          if (cw >= 44 && ch >= 18) {
            const u = (cell.v - dom[0]) / (dom[1] - dom[0] || 1);
            const ink = opts.diverging ? (Math.abs(u - 0.5) > 0.32 ? "#fff" : "#111") : (u > 0.62 ? "#0b0d11" : "#f5f7fa");
            vizSvgEl("text", { x: cx + cw / 2, y: cy + ch / 2 + 3.5, "text-anchor": "middle", fill: ink, class: "viz-lbl", "font-weight": 600 }, g).textContent = fmt(cell.v);
          }
          g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(`${r} × ${c}`, opts.cellTip ? opts.cellTip(cell) : [[opts.scaleLabel ?? "value", fmt(cell.v)]])));
          g.addEventListener("pointerleave", vizHideTip);
        });
      });
    },
  });
}

/** 7. Latency dumbbell (p50 -> p95) on a log-time axis. */
function vcDumbbell(opts) {
  const { items: _items, rows: tableRows, ...rest } = opts;
  const rows = (_items ?? tableRows ?? []).filter((r) => Number.isFinite(r.a) && r.a > 0);
  const H = Math.max(120, 50 + rows.length * 24);
  const lo = Math.min(...rows.map((r) => r.a)), hi = Math.max(...rows.map((r) => Math.max(r.b ?? r.a, r.a)));
  return vizCard({
    ...rest,
    cols: rest.cols ?? [{ key: "label", label: "item" }, { key: "a", label: rest.aName ?? "p50_ms" }, { key: "b", label: rest.bName ?? "p95_ms" }],
    rows: tableRows ?? rows,
    height: H,
    pad: { t: 18, r: 104, b: 34, l: opts.leftPad ?? 120 },
    empty: !rows.length ? (opts.emptyText ?? "no latency samples yet") : null,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const x = vizMakeScale({ type: "log", domain: [lo / 1.4, hi * 1.4], range: [plot.x0, plot.x1] });
      vizDrawAxes(svg, { x, y: vizMakeScale({ domain: [0, 1], range: [plot.y1, plot.y0] }), plot, xLabel: opts.xLabel ?? "latency (log ms)", xFmt: vizFmtMs, hideY: true });
      const step = (plot.y1 - plot.y0) / Math.max(1, rows.length);
      rows.forEach((r, i) => {
        const cy = plot.y0 + step * (i + 0.5), color = r.color ?? vizColor(i);
        const xa = x.map(r.a), xb = x.map(r.b ?? r.a);
        const g = vizSvgEl("g", { style: opts.onSelect ? "cursor:pointer" : "" }, svg);
        vizSvgEl("text", { x: plot.x0 - 8, y: cy + 3.5, "text-anchor": "end", fill: vizToken("--fg", "#eee"), class: "viz-lbl" }, g).textContent = r.label.length > 22 ? r.label.slice(0, 21) + "…" : r.label;
        vizSvgEl("line", { x1: xa, x2: xb, y1: cy, y2: cy, stroke: color, "stroke-width": 3, "stroke-opacity": 0.45 }, g);
        vizSvgEl("circle", { cx: xa, cy, r: 4, fill: color }, g);
        vizSvgEl("circle", { cx: xb, cy, r: 4, fill: "none", stroke: color, "stroke-width": 1.8 }, g);
        vizSvgEl("text", { x: plot.x1 + 8, y: cy + 3.5, fill: vizToken("--mid", "#aaa"), class: "viz-lbl" }, g).textContent = `${vizFmtMs(r.a)} → ${vizFmtMs(r.b ?? r.a)}`;
        g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(r.label, [
          [opts.aName ?? "p50", vizFmtMs(r.a)], [opts.bName ?? "p95", vizFmtMs(r.b ?? r.a)],
          ["tail ratio", `${((r.b ?? r.a) / r.a).toFixed(2)}×`],
          ...(Number.isFinite(r.sigma) ? [["σ ln(T)", Number(r.sigma).toFixed(3)]] : []),
          ...(r.reliability !== undefined ? [["reliability", vizFmtPct(r.reliability)]] : r.calls !== undefined ? [["calls", String(r.calls)]] : []),
          ...(opts.onSelect ? [["action", "click to use in chat"]] : []),
        ], color)));
        g.addEventListener("pointerleave", vizHideTip);
        if (opts.onSelect) g.addEventListener("click", () => opts.onSelect(r));
      });
    },
  });
}
