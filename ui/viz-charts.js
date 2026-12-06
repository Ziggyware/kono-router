// =====================================================================
// VIZ · 3. Research chart primitives
//   density / survival (CCDF) · forest (credible intervals) · Pareto frontier
//   part 1/2 — part 2 lives in viz-charts-extra.js
// =====================================================================
"use strict";

const vcGrid = (s, n = 160) => {
  const out = [];
  for (let i = 0; i <= n; i++) out.push(s.invert(s.range[0] + (i / n) * (s.range[1] - s.range[0])));
  return out;
};
const vcPath = (pts) => pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)},${p[1].toFixed(2)}`).join("");

/** 1. Distribution density / survival (CCDF) / CDF with 90% CI shading & quantile markers. */
function vcDensity(opts) {
  const mode = opts.mode ?? "pdf";
  const visible = (opts.series ?? []).filter((s) => Number.isFinite(s.mu ?? 0) || typeof s.pdf === "function");
  return vizCard({
    ...opts,
    mode,
    modes: opts.modes ?? [["pdf", "density"], ["sf", "survival"], ["cdf", "CDF"]],
    legend: (opts.series ?? []).map((s, i) => ({
      label: s.label, color: s.color ?? vizColor(i),
      note: s.quantile ? `p50 ${(opts.xFmt ?? vizFmtMs)(s.quantile(0.5))}` : s.note,
    })),
    empty: !visible.length ? (opts.emptyText ?? "no fitted distributions yet — waiting for probes") : null,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const x = vizMakeScale({ type: opts.xType ?? "log", domain: opts.xDomain, range: [plot.x0, plot.x1] });
      const xs = vcGrid(x, 180);
      const val = (s, t) => mode === "sf" ? (s.sf ? s.sf(t) : 1 - s.cdf(t)) : mode === "cdf" ? s.cdf(t) : s.pdf(t);
      const curves = opts.series.map((s, i) => ({ s, i, color: s.color ?? vizColor(i), pts: ctx.isHidden(i) ? [] : xs.map((t) => [t, Math.max(0, val(s, t))]) }));
      const yMax = mode === "pdf"
        ? Math.max(1e-6, ...curves.flatMap((c) => c.pts.map((p) => p[1]))) * 1.12
        : 1;
      const y = vizMakeScale({ type: "linear", domain: [0, yMax], range: [plot.y1, plot.y0 + 10] });
      const xFmt = opts.xFmt ?? vizFmtMs;
      vizDrawAxes(svg, {
        x, y, plot, xLabel: opts.xLabel ?? "first-token latency (log ms)",
        yLabel: mode === "pdf" ? (opts.yLabel ?? "density") : mode === "sf" ? "P(T > t)" : "P(T ≤ t)",
        xFmt, yFmt: mode === "pdf" ? (opts.yFmt ?? vizFmtNum) : (v) => vizFmtPct(v, 0),
      });
      const body = vizSvgEl("g", { "clip-path": `url(#${ctx.clipId})` }, svg);
      if (Number.isFinite(opts.threshold)) {
        const tx = x.map(opts.threshold);
        vizSvgEl("line", { x1: tx, x2: tx, y1: plot.y0, y2: plot.y1, stroke: vizToken("--warn", "#ffc061"), "stroke-dasharray": "4 3", "stroke-width": 1.2 }, body);
        vizSvgEl("text", { x: Math.min(tx + 4, plot.x1 - 4), y: plot.y0 + 9, fill: vizToken("--warn", "#ffc061"), class: "viz-lbl", "text-anchor": tx > plot.x1 - 90 ? "end" : "start" }, body)
          .textContent = opts.thresholdLabel ?? `deadline ${xFmt(opts.threshold)}`;
      }
      for (const c of curves) {
        if (c.pts.length < 2) continue;
        const xy = c.pts.map(([t, v]) => [x.map(t), y.map(v)]);
        if (mode === "pdf") {
          const area = vcPath(xy) + `L${plot.x1},${plot.y1}L${plot.x0},${plot.y1}Z`;
          vizSvgEl("path", { d: area, fill: c.color, "fill-opacity": 0.12 }, body);
          if (c.s.quantile) {
            const q5 = c.s.quantile(0.05), q95 = c.s.quantile(0.95);
            const mid = c.pts.filter(([t]) => t >= q5 && t <= q95).map(([t, v]) => [x.map(t), y.map(v)]);
            if (mid.length > 1) {
              const ci = vcPath(mid) + `L${mid[mid.length - 1][0]},${plot.y1}L${mid[0][0]},${plot.y1}Z`;
              vizSvgEl("path", { d: ci, fill: c.color, "fill-opacity": 0.24 }, body);
            }
          }
        }
        vizSvgEl("path", { d: vcPath(xy), fill: "none", stroke: c.color, "stroke-width": c.i === 0 ? 2.1 : 1.6, "stroke-linejoin": "round" }, body);
        if (c.s.quantile && mode !== "pdf") {
          for (const q of [0.5, 0.9, 0.95]) {
            const t = c.s.quantile(q);
            if (t < x.domain[0] || t > x.domain[1]) continue;
            vizSvgEl("circle", { cx: x.map(t), cy: y.map(mode === "sf" ? 1 - q : q), r: q === 0.5 ? 3 : 2.2, fill: c.color }, body);
          }
        }
      }
      // Quantile ruler along the bottom of the plot (p50 diamond, p90/p95 ticks).
      if (mode === "pdf") {
        curves.forEach((c, k) => {
          if (ctx.isHidden(c.i) || !c.s.quantile) return;
          const ry = plot.y1 - 3 - (k % 2) * 5;
          const q5 = x.map(c.s.quantile(0.05)), q95 = x.map(c.s.quantile(0.95)), q50 = x.map(c.s.quantile(0.5));
          vizSvgEl("line", { x1: q5, x2: q95, y1: ry, y2: ry, stroke: c.color, "stroke-width": 2.5, "stroke-opacity": 0.8 }, body);
          vizSvgEl("rect", { x: q50 - 2.5, y: ry - 2.5, width: 5, height: 5, transform: `rotate(45 ${q50} ${ry})`, fill: c.color }, body);
        });
      }
      vizCrosshair(ctx, x, (xv, ev) => {
        const rows = curves.filter((c) => !ctx.isHidden(c.i)).map((c) => {
          const pLe = c.s.cdf ? c.s.cdf(xv) : NaN;
          return [`${c.s.label}`, mode === "pdf" && Number.isFinite(pLe) ? `P≤t ${vizFmtPct(pLe)} · f ${vizFmtNum(c.s.pdf(xv))}` : vizFmtPct(val(c.s, xv))];
        });
        return {
          ys: curves.filter((c) => !ctx.isHidden(c.i)).map((c) => y.map(val(c.s, xv))),
          html: vizTipRows(`${opts.xName ?? "t"} = ${xFmt(xv)}`, rows),
        };
      }, curves.filter((c) => !ctx.isHidden(c.i)).map((c) => c.color));
    },
  });
}

/** 2. Forest plot — posterior means / policy values with 50% & 90% (or 95%) intervals. */
function vcForest(opts) {
  const { items: _items, rows: tableRows, ...rest } = opts;
  const rows = (_items ?? tableRows ?? []).filter((r) => Number.isFinite(r.mean));
  const rowH = opts.rowH ?? 24;
  const H = Math.max(120, 30 + 34 + Math.min(rows.length, opts.maxRows ?? 40) * rowH);
  const lo = Math.min(...rows.map((r) => r.lo ?? r.mean), opts.refLine ?? Infinity);
  const hi = Math.max(...rows.map((r) => r.hi ?? r.mean), opts.refLine ?? -Infinity);
  const span = Math.max(1e-6, hi - lo);
  const dom = opts.xDomain ?? [Math.max(opts.floor ?? -Infinity, lo - span * 0.06), Math.min(opts.ceil ?? Infinity, hi + span * 0.06)];
  return vizCard({
    ...rest,
    cols: rest.cols ?? [{ key: "label", label: "item" }, { key: "mean", label: "estimate" }, { key: "lo", label: "lo" }, { key: "hi", label: "hi" }, { key: "n", label: "n" }],
    rows: tableRows ?? rows,
    height: H,
    pad: { t: 18, r: opts.rightPad ?? 108, b: 34, l: opts.leftPad ?? 132 },
    empty: !rows.length ? (opts.emptyText ?? "no observations yet") : null,
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const x = vizMakeScale({ type: opts.xType ?? "linear", domain: dom, range: [plot.x0, plot.x1] });
      const xFmt = opts.xFmt ?? ((v) => vizFmtPct(v, 0));
      vizDrawAxes(svg, { x, y: vizMakeScale({ domain: [0, 1], range: [plot.y1, plot.y0] }), plot, xLabel: opts.xLabel ?? "", xFmt, hideY: true });
      if (Number.isFinite(opts.refLine) && opts.refLine >= dom[0] && opts.refLine <= dom[1]) {
        const rx = x.map(opts.refLine);
        vizSvgEl("line", { x1: rx, x2: rx, y1: plot.y0, y2: plot.y1, stroke: vizToken("--dim", "#777"), "stroke-dasharray": "3 3", "stroke-opacity": 0.7 }, svg);
        if (opts.refLabel) vizSvgEl("text", { x: rx + 3, y: plot.y0 + 9, fill: vizToken("--dim", "#777"), class: "viz-lbl" }, svg).textContent = opts.refLabel;
      }
      const step = (plot.y1 - plot.y0) / Math.max(1, rows.length);
      rows.forEach((r, i) => {
        const cy = plot.y0 + step * (i + 0.5);
        const color = r.color ?? vizColor(i);
        const g = vizSvgEl("g", { class: "vc-row", style: opts.onSelect ? "cursor:pointer" : "" }, svg);
        if (i % 2 === 0) vizSvgEl("rect", { x: 2, y: cy - step / 2, width: ctx.W - 4, height: step, fill: vizToken("--fg", "#fff"), "fill-opacity": 0.018 }, g);
        const lbl = r.label.length > 22 ? r.label.slice(0, 21) + "…" : r.label;
        vizSvgEl("text", { x: plot.x0 - 8, y: cy + 3.5, "text-anchor": "end", fill: r.dim ? vizToken("--dim", "#888") : vizToken("--fg", "#eee"), class: "viz-lbl" }, g).textContent = lbl;
        if (Number.isFinite(r.lo) && Number.isFinite(r.hi)) {
          const xLo = x.map(r.lo), xHi = x.map(r.hi);
          vizSvgEl("line", { x1: xLo, x2: xHi, y1: cy, y2: cy, stroke: color, "stroke-width": 1.4, "stroke-opacity": 0.85 }, g);
          for (const xe of [xLo, xHi]) vizSvgEl("line", { x1: xe, x2: xe, y1: cy - 4, y2: cy + 4, stroke: color, "stroke-width": 1.2 }, g);
          if (Number.isFinite(r.lo50) && Number.isFinite(r.hi50)) {
            vizSvgEl("line", { x1: x.map(r.lo50), x2: x.map(r.hi50), y1: cy, y2: cy, stroke: color, "stroke-width": 4, "stroke-linecap": "round" }, g);
          }
        }
        if (Number.isFinite(r.lcb) && r.lcb >= dom[0]) {
          const lx = x.map(r.lcb);
          vizSvgEl("path", { d: `M${lx},${cy + 6}l-3,4h6Z`, fill: vizToken("--mid", "#aaa") }, g);
        }
        vizSvgEl("circle", { cx: x.map(r.mean), cy, r: 3.4, fill: color, stroke: vizToken("--bg-2", "#0b0d11"), "stroke-width": 1 }, g);
        const readout = opts.rowText ? opts.rowText(r) : `${xFmt(r.mean)}${Number.isFinite(r.lo) ? ` [${xFmt(r.lo)}, ${xFmt(r.hi)}]` : ""}`;
        vizSvgEl("text", { x: plot.x1 + 8, y: cy + 3.5, fill: vizToken("--mid", "#aaa"), class: "viz-lbl" }, g).textContent = readout;
        g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(r.title ?? r.label, opts.tipRows ? opts.tipRows(r) : [
          ["estimate", xFmt(r.mean)],
          ...(Number.isFinite(r.lo) ? [[`${Math.round((opts.level ?? 0.9) * 100)}% interval`, `${xFmt(r.lo)} – ${xFmt(r.hi)}`]] : []),
          ...(Number.isFinite(r.lcb) ? [["lower bound ▲", xFmt(r.lcb)]] : []),
          ...(r.n !== undefined ? [["pulls / n", String(r.n)]] : []),
          ...(r.note ? [["note", r.note]] : []),
        ]), color));
        g.addEventListener("pointerleave", vizHideTip);
        if (opts.onSelect) g.addEventListener("click", () => opts.onSelect(r));
      });
    },
  });
}

/** 3. Pareto frontier scatter with dominated-region shading. */
function vcPareto(opts) {
  const clean = (arr) => (arr ?? []).filter((p) => Number.isFinite(p.x) && p.x > ((opts.xType ?? "log") === "log" ? 0 : -Infinity) && Number.isFinite(p.y));
  const initPts = clean(opts.getPoints ? opts.getPoints(opts.mode) : opts.points);
  return vizCard({
    ...opts,
    empty: !initPts.length ? (opts.emptyText ?? "no candidates in this lane yet") : null,
    draw: (ctx) => {
      const pts = clean(opts.getPoints ? opts.getPoints(ctx.mode) : opts.points);
      if (!pts.length) return;
      const { svg, plot } = ctx;
      const padX = 0.12, padY = 0.12;
      let xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
      const isLog = (opts.xType ?? "log") === "log";
      const xDom = opts.xDomain ?? (isLog
        ? [Math.min(...xs) / 1.25, Math.max(...xs) * 1.25]
        : [Math.min(...xs) * (1 - padX), Math.max(...xs) * (1 + padX) || 1]);
      const yMin = Math.min(...ys), yMax = Math.max(...ys), ySpan = Math.max(1e-6, yMax - yMin);
      const yDom = opts.yDomain ?? [Math.max(0, yMin - ySpan * padY), Math.min(opts.yCeil ?? Infinity, yMax + ySpan * padY || 1)];
      const x = vizMakeScale({ type: opts.xType ?? "log", domain: xDom, range: [plot.x0, plot.x1] });
      const y = vizMakeScale({ type: "linear", domain: yDom[1] > yDom[0] ? yDom : [0, 1], range: [plot.y1, plot.y0] });
      const xFmt = opts.xFmt ?? vizFmtMs, yFmt = opts.yFmt ?? ((v) => vizFmtPct(v, 0));
      vizDrawAxes(svg, { x, y, plot, xLabel: opts.xLabel ?? "", yLabel: opts.yLabel ?? "", xFmt, yFmt });
      const betterX = (a, b) => opts.xHigherBetter ? a >= b : a <= b;
      const betterY = (a, b) => opts.yLowerBetter ? a <= b : a >= b;
      const frontier = pts.filter((p) => !pts.some((q) => q !== p && betterX(q.x, p.x) && betterY(q.y, p.y) && (q.x !== p.x || q.y !== p.y)))
        .sort((a, b) => a.x - b.x);
      const body = vizSvgEl("g", { "clip-path": `url(#${ctx.clipId})` }, svg);
      if (frontier.length && opts.frontier !== false) {
        let d = `M${x.map(frontier[0].x)},${plot.y0}`;
        for (let i = 0; i < frontier.length; i++) {
          const fx = x.map(frontier[i].x), fy = y.map(frontier[i].y);
          d += `L${fx},${fy}`;
          if (i + 1 < frontier.length) d += `L${x.map(frontier[i + 1].x)},${fy}`;
        }
        const shade = d + `L${plot.x1},${y.map(frontier[frontier.length - 1].y)}L${plot.x1},${plot.y1}L${plot.x0},${plot.y1}Z`;
        vizSvgEl("path", { d: shade, fill: vizToken("--bad", "#ff6f7d"), "fill-opacity": 0.045 }, body);
        vizSvgEl("path", { d: d.replace(`M${x.map(frontier[0].x)},${plot.y0}`, `M${x.map(frontier[0].x)},${y.map(frontier[0].y)}`), fill: "none", stroke: vizToken("--acc", "#c9ff4a"), "stroke-width": 1.4, "stroke-dasharray": "5 3", "stroke-opacity": 0.8 }, body);
      }
      const nodes = pts.map((p, i) => {
        const cx = x.map(p.x), cy = y.map(p.y), r = p.r ?? 5, color = p.color ?? vizColor(i);
        const g = vizSvgEl("g", { style: opts.onSelect ? "cursor:pointer" : "" }, body);
        if (p.champion) vizSvgEl("circle", { cx, cy, r: r + 4, fill: "none", stroke: vizToken("--acc", "#c9ff4a"), "stroke-width": 1.3 }, g);
        vizSvgEl("circle", { cx, cy, r, fill: color, "fill-opacity": 0.72, stroke: color, "stroke-width": 1.4 }, g);
        if (pts.length <= 14 || p.champion) {
          vizSvgEl("text", { x: cx + r + 4, y: cy - r - 1, fill: vizToken("--mid", "#aaa"), class: "viz-lbl" }, g).textContent = p.short ?? p.label;
        }
        g.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(p.label, opts.tipRows ? opts.tipRows(p) : [[opts.xLabel ?? "x", xFmt(p.x)], [opts.yLabel ?? "y", yFmt(p.y)]], color)));
        g.addEventListener("pointerleave", vizHideTip);
        if (opts.onSelect) g.addEventListener("click", () => opts.onSelect(p));
        return { p, cx, cy };
      });
      // Crosshair snaps to the nearest point in pixel space.
      vizCrosshair(ctx, x, (_xv, ev, dots) => {
        const rect = svg.getBoundingClientRect();
        const mx = ((ev.clientX - rect.left) / (rect.width || 1)) * ctx.W;
        const my = ((ev.clientY - rect.top) / (rect.height || 1)) * ctx.H;
        let best = null, bd = Infinity;
        for (const n of nodes) { const d = (n.cx - mx) ** 2 + (n.cy - my) ** 2; if (d < bd) { bd = d; best = n; } }
        if (!best) return null;
        if (dots[0]) { dots[0].setAttribute("cx", best.cx); dots[0].setAttribute("cy", best.cy); }
        return { ys: [], html: vizTipRows(best.p.label, opts.tipRows ? opts.tipRows(best.p) : [[opts.xLabel ?? "x", xFmt(best.p.x)], [opts.yLabel ?? "y", yFmt(best.p.y)]], best.p.color) };
      }, [vizToken("--fg", "#fff")]);
    },
  });
}

