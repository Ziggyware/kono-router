// =====================================================================
// VIZ · 2. Scales, axes, responsive chart cards, crosshairs & export
// =====================================================================
"use strict";

const vizThemeHooks = new Set();
function vizOnTheme(fn) { vizThemeHooks.add(fn); return () => vizThemeHooks.delete(fn); }
if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
  let vizThemeRaf = 0;
  new MutationObserver(() => {
    cancelAnimationFrame(vizThemeRaf);
    vizThemeRaf = requestAnimationFrame(() => { for (const fn of vizThemeHooks) { try { fn(); } catch { /* view not mounted */ } } });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

let vizSeqId = 0;
const vizUid = (p = "vz") => `${p}-${++vizSeqId}`;
const vizSvgEl = (tag, attrs = {}, parent = null) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  if (parent) parent.appendChild(el);
  return el;
};
const vizFmtMs = (v) => !Number.isFinite(v) ? "—" : v >= 10000 ? (v / 1000).toFixed(1) + "s" : v >= 1000 ? (v / 1000).toFixed(2) + "s" : v >= 100 ? v.toFixed(0) + "ms" : v >= 1 ? v.toFixed(v < 10 ? 1 : 0) + "ms" : v.toFixed(2) + "ms";
const vizFmtNum = (v) => !Number.isFinite(v) ? "—" : Math.abs(v) >= 1000 ? (v / 1000).toFixed(1) + "k" : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v === 0 ? "0" : v.toFixed(3);
const vizFmtPct = (v, d = 1) => Number.isFinite(v) ? (v * 100).toFixed(d) + "%" : "—";

/** Linear, log10 or symlog scale with nice + minor ticks. */
function vizMakeScale({ type = "linear", domain = [0, 1], range = [0, 100], linthresh = 1, clamp = true } = {}) {
  let [d0, d1] = domain;
  if (type === "log") {
    d0 = Math.max(1e-9, d0);
    if (!(d1 > d0)) d1 = d0 * 10;
  } else if (!(d1 > d0)) {
    if (d0 === 0) { d0 = 0; d1 = 1; } else { d0 = Math.min(0, d0); d1 = Math.max(1e-9, d0 + Math.abs(d0) * 0.1); }
  }
  const [r0, r1] = range;
  const sl = (v) => Math.sign(v) * Math.log1p(Math.abs(v) / linthresh);
  const unsl = (v) => Math.sign(v) * linthresh * Math.expm1(Math.abs(v));
  const fwd = type === "log" ? Math.log10 : type === "symlog" ? sl : (v) => v;
  const inv = type === "log" ? (v) => Math.pow(10, v) : type === "symlog" ? unsl : (v) => v;
  const a = fwd(d0), b = fwd(d1);
  const map = (v) => {
    let u = (fwd(v) - a) / (b - a || 1);
    if (clamp) u = vizClamp(u, 0, 1);
    return r0 + u * (r1 - r0);
  };
  const invert = (px) => inv(a + vizClamp((px - r0) / (r1 - r0 || 1), 0, 1) * (b - a));
  const majors = [], minors = [];
  if (type === "log") {
    const e0 = Math.floor(Math.log10(d0)), e1 = Math.ceil(Math.log10(d1));
    const decades = e1 - e0;
    const steps = decades <= 2 ? [1, 2, 5] : decades <= 6 ? [1] : [1];
    for (let e = e0; e <= e1; e++) {
      for (let m = 2; m < 10; m++) { const v = m * Math.pow(10, e); if (v > d0 && v < d1) minors.push(v); }
      for (const s of steps) { const v = s * Math.pow(10, e); if (v >= d0 * 0.999 && v <= d1 * 1.001) majors.push(v); }
      if (decades > 6 && ((e - e0) % Math.ceil(decades / 5) !== 0)) majors.pop();
    }
  } else {
    const ta = type === "symlog" ? a : d0, tb = type === "symlog" ? b : d1;
    const rawStep = (tb - ta) / 5;
    const mag = Math.pow(10, Math.floor(Math.log10(Math.max(1e-12, rawStep))));
    const norm = rawStep / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
    const start = Math.ceil(ta / step - 1e-9) * step;
    for (let v = start; v <= tb + step * 1e-6; v += step) {
      const val = type === "symlog" ? inv(v) : Math.abs(v) < step * 1e-9 ? 0 : v;
      if (val >= d0 - 1e-9 && val <= d1 + 1e-9) majors.push(val);
      for (let k = 1; k < 5; k++) {
        const mv = type === "symlog" ? inv(v + (step * k) / 5) : v + (step * k) / 5;
        if (mv > d0 && mv < d1) minors.push(mv);
      }
    }
    if (type === "symlog" && d0 < 0 && d1 > 0 && !majors.includes(0)) majors.push(0);
    majors.sort((x, y) => x - y);
  }
  return { type, domain: [d0, d1], range: [r0, r1], map, invert, majors, minors };
}

function vizDrawAxes(svg, { x, y, plot, xLabel = "", yLabel = "", xFmt = vizFmtNum, yFmt = vizFmtNum, xMaxTicks = 7, yMaxTicks = 5, hideY = false }) {
  const grid = vizToken("--line", "rgba(255,255,255,.08)"), grid2 = vizToken("--line-2", "rgba(255,255,255,.15)"), dim = vizToken("--dim", "#7a8494");
  const g = vizSvgEl("g", { class: "viz-axes" }, svg);
  const thin = (vals, fn) => { for (const v of vals) fn(v); };
  thin(x.minors, (v) => {
    const px = x.map(v);
    if (px <= plot.x0 + 0.5 || px >= plot.x1 - 0.5) return;
    vizSvgEl("line", { x1: px, x2: px, y1: plot.y0, y2: plot.y1, stroke: grid, "stroke-width": 0.6, "stroke-opacity": 0.55 }, g);
  });
  if (!hideY) thin(y.minors, (v) => {
    const py = y.map(v);
    if (py <= plot.y0 + 0.5 || py >= plot.y1 - 0.5) return;
    vizSvgEl("line", { x1: plot.x0, x2: plot.x1, y1: py, y2: py, stroke: grid, "stroke-width": 0.6, "stroke-opacity": 0.5 }, g);
  });
  const xTicks = x.majors.length > xMaxTicks ? x.majors.filter((_, i) => i % Math.ceil(x.majors.length / xMaxTicks) === 0) : x.majors;
  for (const v of xTicks) {
    const px = x.map(v);
    vizSvgEl("line", { x1: px, x2: px, y1: plot.y0, y2: plot.y1, stroke: grid, "stroke-width": 0.8 }, g);
    vizSvgEl("line", { x1: px, x2: px, y1: plot.y1, y2: plot.y1 + 4, stroke: grid2 }, g);
    vizSvgEl("text", { x: px, y: plot.y1 + 14, "text-anchor": "middle", fill: dim, class: "viz-tick" }, g).textContent = xFmt(v);
  }
  const yTicks = hideY ? [] : y.majors.length > yMaxTicks ? y.majors.filter((_, i) => i % Math.ceil(y.majors.length / yMaxTicks) === 0) : y.majors;
  for (const v of yTicks) {
    const py = y.map(v);
    vizSvgEl("line", { x1: plot.x0, x2: plot.x1, y1: py, y2: py, stroke: v === 0 && x.type === "symlog" ? grid2 : grid, "stroke-width": v === 0 ? 1 : 0.8 }, g);
    vizSvgEl("line", { x1: plot.x0 - 4, x2: plot.x0, y1: py, y2: py, stroke: grid2 }, g);
    vizSvgEl("text", { x: plot.x0 - 6, y: py + 3.2, "text-anchor": "end", fill: dim, class: "viz-tick" }, g).textContent = yFmt(v);
  }
  vizSvgEl("line", { x1: plot.x0, x2: plot.x1, y1: plot.y1, y2: plot.y1, stroke: grid2 }, g);
  if (xLabel) vizSvgEl("text", { x: (plot.x0 + plot.x1) / 2, y: plot.y1 + 28, "text-anchor": "middle", fill: dim, class: "viz-axis-title" }, g).textContent = xLabel;
  if (yLabel) vizSvgEl("text", { x: 12, y: plot.y0 - 3, fill: dim, class: "viz-axis-title" }, g).textContent = yLabel;
}

// ---- Shared viewport-clamped tooltip ----
function vizTipEl() {
  let el = document.getElementById("viz-tip");
  if (!el) { el = document.createElement("div"); el.id = "viz-tip"; el.className = "viz-tip"; el.setAttribute("role", "status"); document.body.appendChild(el); }
  return el;
}
function vizTipAt(clientX, clientY, html) {
  const el = vizTipEl();
  el.innerHTML = html;
  el.hidden = false;
  const pad = 12, w = el.offsetWidth || 240, h = el.offsetHeight || 80;
  let x = clientX + 14, y = clientY + 14;
  if (x + w + pad > window.innerWidth) x = Math.max(pad, clientX - w - 14);
  if (y + h + pad > window.innerHeight) y = Math.max(pad, clientY - h - 14);
  el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}
function vizHideTip() { const el = document.getElementById("viz-tip"); if (el) el.hidden = true; }
const vizTipRows = (title, rows, color) =>
  `<div class="viz-tip-t">${color ? `<i style="background:${color}"></i>` : ""}${vizEsc(title)}</div>` +
  rows.map(([k, v]) => `<div class="viz-tip-r"><span>${vizEsc(k)}</span><b>${vizEsc(v)}</b></div>`).join("");

function vizDownload(filename, text, mime = "text/plain") {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), (globalThis.konoTiming?.('timing_viz_frame_1') ?? 2000));
}
function vizToCsv(cols, rows) {
  const cell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.map((c) => cell(c.label ?? c.key)).join(","), ...rows.map((r) => cols.map((c) => cell(typeof c.value === "function" ? c.value(r) : r[c.key])).join(","))].join("\n");
}
function vizExportPng(svg, slug) {
  try {
    const clone = svg.cloneNode(true);
    const W = Number(svg.getAttribute("width")) || 720, H = Number(svg.getAttribute("height")) || 280;
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", W); clone.setAttribute("height", H);
    const bg = vizSvgEl("rect", { x: 0, y: 0, width: W, height: H, fill: vizToken("--bg-2", "#0b0d11") });
    clone.insertBefore(bg, clone.firstChild);
    const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
    style.textContent = `text{font-family:"JetBrains Mono",ui-monospace,monospace}.viz-tick{font-size:9.5px}.viz-axis-title{font-size:10px}.viz-lbl{font-size:10px}`;
    clone.insertBefore(style, clone.firstChild);
    const xml = new XMLSerializer().serializeToString(clone);
    const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement("canvas");
      cv.width = W * 2; cv.height = H * 2;
      const g = cv.getContext("2d"); g.scale(2, 2); g.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      try {
        const a = document.createElement("a"); a.download = `${slug}.png`; a.href = cv.toDataURL("image/png");
        document.body.appendChild(a); a.click(); a.remove();
      } catch { vizDownload(`${slug}.svg`, xml, "image/svg+xml"); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); vizDownload(`${slug}.svg`, xml, "image/svg+xml"); };
    img.src = url;
  } catch (e) { if (typeof toast === "function") toast("export failed: " + e.message, true); }
}

/**
 * Responsive research chart card.
 * opts: { host, title, sub, badge, height, pad, modes, mode, onMode, legend, cols, rows,
 *         empty, ariaLabel, draw(ctx), controls (HTML string), onControl(hostEl) }
 */
function vizCard(opts) {
  const host = typeof opts.host === "string" ? $(opts.host) : opts.host;
  if (!host) return null;
  const slug = (opts.slug || opts.title || "chart").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  let mode = opts.mode;
  const hiddenSeries = new Set(opts._hidden ?? []);
  // Preserve the live controls node across re-renders (resize, mode,
  // legend, theme) when the controls markup is unchanged: recreating it
  // would reset slider values, cursor and listeners. Changed markup
  // (e.g. new breadcrumbs) renders fresh and re-wires via onControl.
  const keptControls = opts.controls && host._vizControlsHtml === opts.controls
    ? host.querySelector(".viz-controls") : null;
  host.innerHTML = `<figure class="viz-card">
    <figcaption class="viz-head">
      <div class="viz-titles"><h4>${vizEsc(opts.title)}</h4>${opts.sub ? `<p>${vizEsc(opts.sub)}</p>` : ""}</div>
      <div class="viz-tools">
        ${opts.badge ? `<span class="viz-badge">${opts.badge}</span>` : ""}
        ${opts.modes?.length ? `<div class="viz-seg" role="group" aria-label="${vizEsc(opts.title)} view">${opts.modes.map(([id, lbl]) => `<button type="button" data-vz-mode="${vizEsc(id)}" aria-pressed="${id === mode}">${vizEsc(lbl)}</button>`).join("")}</div>` : ""}
        <button type="button" class="viz-ic" data-vz-act="csv" title="Download CSV" aria-label="Download ${vizEsc(opts.title)} CSV"><svg aria-hidden="true"><use href="#i-download"/></svg></button>
        <button type="button" class="viz-ic" data-vz-act="png" title="Export PNG (2×)" aria-label="Export ${vizEsc(opts.title)} as PNG"><svg aria-hidden="true"><use href="#i-image"/></svg></button>
      </div>
    </figcaption>
    ${opts.controls ? `<div class="viz-controls">${opts.controls}</div>` : ""}
    ${opts.legend?.length ? `<div class="viz-legend">${opts.legend.map((s, i) => opts.legendStatic
      ? `<span class="viz-leg" style="cursor:default;text-decoration:none;opacity:1"><i style="background:${s.color ?? vizColor(i)}"></i>${vizEsc(s.label)}${s.note ? `<small>${vizEsc(s.note)}</small>` : ""}</span>`
      : `<button type="button" class="viz-leg" data-vz-leg="${i}" aria-pressed="true"><i style="background:${s.color ?? vizColor(i)}"></i>${vizEsc(s.label)}${s.note ? `<small>${vizEsc(s.note)}</small>` : ""}</button>`).join("")}</div>` : ""}
    <div class="viz-body"></div>
    ${opts.rows?.length && opts.cols?.length ? `<details class="viz-data"><summary>data table · ${opts.rows.length} rows</summary><div class="table-scroll"><table><thead><tr>${opts.cols.map((c) => `<th>${vizEsc(c.label ?? c.key)}</th>`).join("")}</tr></thead><tbody>${opts.rows.map((r) => `<tr>${opts.cols.map((c) => `<td>${vizEsc(c.format ? c.format(r[c.key], r) : (typeof c.value === "function" ? c.value(r) : r[c.key]))}</td>`).join("")}</tr>`).join("")}</tbody></table></div></details>` : ""}
  </figure>`;
  const fig = host.firstElementChild, body = $(".viz-body", fig);
  host._vizControlsHtml = opts.controls || null;
  if (keptControls) fig.querySelector(".viz-controls")?.replaceWith(keptControls);
  if (opts.empty) {
    body.innerHTML = `<div class="viz-empty">${opts.empty}</div>`;
    host._vizRerender = null;
    return { empty: true, el: fig };
  }
  const W = Math.max(260, Math.min(1400, Math.round(body.clientWidth || host.clientWidth || 560)));
  const H = opts.height ?? 240;
  const svg = vizSvgEl("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.ariaLabel || opts.title, class: "viz-svg" }, body);
  vizSvgEl("title", {}, svg).textContent = opts.title;
  if (opts.sub) vizSvgEl("desc", {}, svg).textContent = opts.sub;
  const pad = { t: 16, r: 16, b: 36, l: 48, ...(opts.pad ?? {}) };
  const plot = { x0: pad.l, y0: pad.t, x1: Math.max(pad.l + 20, W - pad.r), y1: Math.max(pad.t + 20, H - pad.b) };
  const defs = vizSvgEl("defs", {}, svg);
  const clipId = vizUid("clip");
  const cp = vizSvgEl("clipPath", { id: clipId }, defs);
  vizSvgEl("rect", { x: plot.x0, y: plot.y0 - 4, width: plot.x1 - plot.x0, height: plot.y1 - plot.y0 + 4 }, cp);
  const ctx = { svg, defs, plot, W, H, clipId, mode, isHidden: (i) => hiddenSeries.has(i), uid: vizUid(slug), fig };
  opts.draw?.(ctx);

  fig.addEventListener("click", (e) => {
    const mb = e.target.closest("[data-vz-mode]");
    if (mb && opts.onMode) {
      e.stopPropagation();
      mode = mb.dataset.vzMode;
      host._vizMode = mode;
      const handled = opts.onMode?.(mode);
      if (handled !== false) vizCard({ ...opts, mode, _hidden: new Set(hiddenSeries) });
      return;
    }
    const lb = e.target.closest("[data-vz-leg]");
    if (lb) {
      e.stopPropagation();
      const i = Number(lb.dataset.vzLeg);
      hiddenSeries.has(i) ? hiddenSeries.delete(i) : hiddenSeries.add(i);
      vizCard({ ...opts, mode, _hidden: new Set(hiddenSeries) });
      return;
    }
    const ab = e.target.closest("[data-vz-act]");
    if (!ab) return;
    e.stopPropagation();
    if (ab.dataset.vzAct === "png") vizExportPng($("svg", fig) ?? svg, slug);
    if (ab.dataset.vzAct === "csv" && opts.cols && opts.rows) vizDownload(`${slug}.csv`, vizToCsv(opts.cols, opts.rows), "text/csv;charset=utf-8");
  });
  // Preserved controls keep their original wiring; re-running onControl
  // would double-bind them.
  if (opts.onControl && !keptControls) opts.onControl(fig);
  if (typeof ResizeObserver !== "undefined" && !opts.noAutoResize) {
    if (!host._vizRo) {
      let raf = 0;
      const ro = new ResizeObserver(() => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => {
          const w = Math.round(host.clientWidth || 0);
          if (w > 0 && Math.abs(w - (host._vizLastW ?? 0)) > 24 && typeof host._vizRerender === "function") host._vizRerender();
        });
      });
      ro.observe(host);
      host._vizRo = ro;
    }
    host._vizLastW = Math.round(host.clientWidth || W);
    host._vizRerender = () => vizCard({ ...opts, mode: host._vizMode ?? mode, _hidden: new Set(hiddenSeries) });
  }
  return ctx;
}

/** Vertical crosshair snapped to a continuous x-scale. */
function vizCrosshair(ctx, xScale, onMove, extraDots = []) {
  const { svg, plot } = ctx;
  const line = vizSvgEl("line", { y1: plot.y0, y2: plot.y1, class: "viz-cross", visibility: "hidden" }, svg);
  const dots = extraDots.map((c) => vizSvgEl("circle", { r: 3.5, fill: c, stroke: vizToken("--bg-2", "#0b0d11"), "stroke-width": 1.2, visibility: "hidden" }, svg));
  const hit = vizSvgEl("rect", { x: plot.x0, y: plot.y0, width: plot.x1 - plot.x0, height: plot.y1 - plot.y0, fill: "transparent", style: "cursor:crosshair" }, svg);
  hit.addEventListener("pointermove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / (rect.width || 1)) * ctx.W;
    const cx = vizClamp(px, plot.x0, plot.x1), xv = xScale.invert(cx);
    line.setAttribute("x1", cx); line.setAttribute("x2", cx); line.setAttribute("visibility", "visible");
    const res = onMove(xv, ev, dots);
    if (res?.ys) res.ys.forEach((y, i) => { if (dots[i]) { dots[i].setAttribute("cx", cx); dots[i].setAttribute("cy", y); dots[i].setAttribute("visibility", Number.isFinite(y) ? "visible" : "hidden"); } });
    if (res?.html) vizTipAt(ev.clientX, ev.clientY, res.html);
  });
  hit.addEventListener("pointerleave", () => {
    line.setAttribute("visibility", "hidden");
    dots.forEach((d) => d.setAttribute("visibility", "hidden"));
    vizHideTip();
  });
  return hit;
}
