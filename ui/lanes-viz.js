// =====================================================================
// LANES · research view: log-normal TTFT density/survival + exact ASCK
//         survival-based hedge trigger, SLO slider & Pareto frontier
// =====================================================================
"use strict";

const LVIZ_HEDGE = {
  fast: { maxInflight: 4, theta0: 0.20, minMs: 120, maxMs: 8000, killFloor: 4000 },
  smart: { maxInflight: 3, theta0: 0.10, minMs: 150, maxMs: 8000, killFloor: 25000 },
  code: { maxInflight: 3, theta0: 0.10, minMs: 150, maxMs: 8000, killFloor: 25000 },
  reasoning: { maxInflight: 3, theta0: 0.05, minMs: 200, maxMs: 8000, killFloor: 90000 },
};
let lvizMode = store.get("lanes.mode", "smart");
let lvizSlo = Number(store.get("lanes.slo", 2500));
let lvizParMode = "rel";
let lvizCurMode = "pdf";

/** Exact mirror of math/stats.ts hedgePlan() for the lane leader. */
function lvizHedgePlan(mode, c, alternatives) {
  const pol = LVIZ_HEDGE[mode];
  const k = Math.max(0, alternatives);
  const kEff = 1 + 0.18 * Math.log1p(k);
  const tail = vizClamp(Math.pow(pol.theta0, 1 / kEff), 0.01, 0.75);
  const hedgeMs = Math.round(vizClamp(vizMath.lnQuantile(c.logTtftMu, c.logTtftSigma, 1 - tail), pol.minMs, pol.maxMs));
  const killMs = Math.round(vizClamp(vizMath.lnQuantile(c.logTtftMu, c.logTtftSigma, 0.999), pol.killFloor, 300000));
  return { hedgeMs, killMs, tail };
}

function lanesViz(h) {
  const root = $("#lanes-viz");
  if (!root || !h) return;
  if (!MODES.includes(lvizMode)) lvizMode = "smart";
  const cs = (h["current_best_" + lvizMode] ?? []).filter((c) => Number.isFinite(c.logTtftMu));
  const pol = LVIZ_HEDGE[lvizMode];
  const plan = cs.length ? lvizHedgePlan(lvizMode, cs[0], Math.max(0, Math.min(pol.maxInflight, cs.length) - 1)) : null;

  // Build static shell once; re-render charts into stable hosts.
  if (!root.dataset.ready) {
    root.innerHTML = `
      <div class="viz-panel" style="margin:12px 0">
        <div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:10px">
          <div class="viz-chips" id="lviz-modes" role="group" aria-label="Lane for research charts"></div>
          <label class="row" style="gap:8px;font:400 11px var(--mono);color:var(--mid)">
            first-token SLO <input type="range" id="lviz-slo" min="250" max="15000" step="250" value="${lvizSlo}" style="width:150px;accent-color:var(--acc)">
            <b id="lviz-slo-val" style="color:var(--fg);min-width:48px">${vizFmtMs(lvizSlo)}</b>
          </label>
        </div>
        <p class="viz-note" id="lviz-hedge-note" style="margin-bottom:0"></p>
      </div>
      <div class="viz-grid">
        <div id="lviz-density"></div>
        <div id="lviz-pareto"></div>
        <div class="viz-span-2" id="lviz-dumbbell"></div>
      </div>`;
    root.dataset.ready = "1";
    $("#lviz-modes").addEventListener("click", (e) => {
      const b = e.target.closest("[data-lm]");
      if (!b) return;
      lvizMode = b.dataset.lm; store.set("lanes.mode", lvizMode);
      if (health) lanesViz(health);
    });
    $("#lviz-slo").addEventListener("input", (e) => {
      lvizSlo = Number(e.target.value); store.set("lanes.slo", lvizSlo);
      $("#lviz-slo-val").textContent = vizFmtMs(lvizSlo);
      if (health) lanesViz(health);
    });
  }
  $("#lviz-modes").innerHTML = MODES.map((m) => {
    const n = (h["current_best_" + m] ?? []).length;
    return `<button type="button" class="viz-chip" data-lm="${m}" aria-pressed="${m === lvizMode}">${m} · ${n}</button>`;
  }).join("");
  $("#lviz-slo").value = String(lvizSlo);
  $("#lviz-slo-val").textContent = vizFmtMs(lvizSlo);
  $("#lviz-hedge-note").innerHTML = plan
    ? `Adaptive hedge (ASCK tail-at-scale): with <b>${Math.min(pol.maxInflight, cs.length)}</b> inflight cap and tail budget θ₀=${pol.theta0}, the leader <code>${vizEsc(cs[0].tupleId)}</code> hedges at <b class="warn">${vizFmtMs(plan.hedgeMs)}</b> (survival ${(plan.tail * 100).toFixed(1)}%) and kills stalled streams at <b class="no">${vizFmtMs(plan.killMs)}</b> (p99.9). <b>${vizFmtPct(1 - vizMath.lnCdf(lvizSlo, cs[0].logTtftMu, cs[0].logTtftSigma))}</b> of its first tokens miss your ${vizFmtMs(lvizSlo)} SLO.`
    : `Lane <b>${vizEsc(lvizMode)}</b> has no probed endpoints yet — hedge thresholds appear once the Kalman latency filter has samples.`;

  const lo = cs.length ? Math.max(20, Math.min(...cs.map((c) => vizMath.lnQuantile(c.logTtftMu, c.logTtftSigma, 0.01))) / 1.3) : 50;
  const hi = cs.length ? Math.max(lo * 20, Math.max(...cs.map((c) => vizMath.lnQuantile(c.logTtftMu, c.logTtftSigma, 0.99))) * 1.3, lvizSlo * 1.15) : 30000;
  vcDensity({
    host: "#lviz-density",
    title: `${LANE_INFO[lvizMode]?.title ?? lvizMode} — first-token distribution`,
    sub: "Kalman log-normal posterior ln T ~ N(μ, σ²) · dark band = 90% predictive interval",
    slug: `lane-${lvizMode}-ttft`,
    xDomain: [lo, hi],
    series: cs.map((c, i) => ({
      label: `${i === 0 ? "★ " : ""}${c.tupleId.split("/").slice(-1)[0]}`,
      color: vizColor(i),
      mu: c.logTtftMu, sigma: Math.max(1e-3, c.logTtftSigma),
      pdf: (t) => vizMath.lnPdfLog(t, c.logTtftMu, Math.max(1e-3, c.logTtftSigma)),
      cdf: (t) => vizMath.lnCdf(t, c.logTtftMu, Math.max(1e-3, c.logTtftSigma)),
      sf: (t) => vizMath.lnSf(t, c.logTtftMu, Math.max(1e-3, c.logTtftSigma)),
      quantile: (p) => vizMath.lnQuantile(c.logTtftMu, Math.max(1e-3, c.logTtftSigma), p),
    })),
    mode: lvizCurMode,
    onMode: (m) => { lvizCurMode = m; },
    threshold: lvizSlo,
    thresholdLabel: `SLO ${vizFmtMs(lvizSlo)}`,
    height: 250,
    emptyText: `no fitted TTFT posteriors in the ${lvizMode} lane yet`,
    cols: [
      { key: "tupleId", label: "endpoint" },
      { key: "p50", label: "p50_ms", format: (v) => Number(v).toFixed(1) },
      { key: "p95", label: "p95_ms", format: (v) => Number(v).toFixed(1) },
      { key: "sloMiss", label: "p_miss_slo", format: (v) => Number(v).toFixed(4) },
      { key: "hedgeMs", label: "hedge_ms" },
      { key: "killMs", label: "kill_ms" },
    ],
    rows: cs.map((c, i) => {
      const hp = lvizHedgePlan(lvizMode, c, Math.max(0, Math.min(pol.maxInflight - i, cs.length - i) - 1));
      return {
        tupleId: c.tupleId,
        p50: vizMath.lnQuantile(c.logTtftMu, c.logTtftSigma, 0.5),
        p95: vizMath.lnQuantile(c.logTtftMu, c.logTtftSigma, 0.95),
        sloMiss: vizMath.lnSf(lvizSlo, c.logTtftMu, c.logTtftSigma),
        hedgeMs: hp.hedgeMs, killMs: hp.killMs,
      };
    }),
  });
  // Draw the leader's adaptive hedge trigger on top of the density plot when visible.
  if (plan && plan.hedgeMs >= lo && plan.hedgeMs <= hi) {
    const svg = $("#lviz-density svg");
    const plot = { x0: 48, x1: Number(svg?.getAttribute("width") ?? 560) - 16 };
    const sc = vizMakeScale({ type: "log", domain: [lo, hi], range: [plot.x0, plot.x1] });
    const hx = sc.map(plan.hedgeMs);
    const g = vizSvgEl("g", { "pointer-events": "none" }, svg);
    vizSvgEl("line", { x1: hx, x2: hx, y1: 16, y2: 214, stroke: vizToken("--bad", "#ff6f7d"), "stroke-width": 1.3, "stroke-dasharray": "6 2" }, g);
    vizSvgEl("text", { x: hx - 3, y: 36, "text-anchor": "end", fill: vizToken("--bad", "#ff6f7d"), class: "viz-lbl" }, g).textContent = `hedge ${vizFmtMs(plan.hedgeMs)}`;
  }

  const parRel = lvizParMode === "rel";
  vcPareto({
    host: "#lviz-pareto",
    title: parRel ? "Lane Pareto frontier — tail latency vs reliability" : "Lane Pareto frontier — tail latency vs capability",
    sub: parRel ? "minimize p95 first token · maximize reliability draw · ★ = current leader" : "minimize p95 first token · maximize effective IQ · bubble = context window",
    modes: [["rel", "reliability"], ["iq", "IQ"]],
    mode: lvizParMode,
    onMode: (m) => { lvizParMode = m; if (health) lanesViz(health); return false; },
    points: cs.map((c, i) => ({
      id: c.tupleId,
      label: c.tupleId,
      short: c.tupleId.split("/").slice(-1)[0].slice(0, 18),
      x: Math.max(1, vizMath.lnQuantile(c.logTtftMu, Math.max(1e-3, c.logTtftSigma), 0.95)),
      y: parRel ? vizClamp(c.reliabilityDraw ?? 0.5, 0.01, 0.99) : (c.iqEffective ?? 0.5),
      r: 4 + Math.min(6, Math.log10(Math.max(1024, c.contextWindow ?? 4096)) - 2.5),
      color: vizColor(i),
      champion: i === 0,
      raw: c,
    })),
    xLabel: "p95 first-token latency (log ms)",
    yLabel: parRel ? "reliability draw P(success)" : "effective IQ",
    yDomain: parRel ? undefined : [0, 1.2],
    yCeil: parRel ? 1 : 1.2,
    yFmt: parRel ? (v) => vizFmtPct(v, 0) : (v) => v.toFixed(2),
    onSelect: (p) => useModel(p.id),
    tipRows: (p) => [
      ["p50 / p95 TTFT", `${vizFmtMs(lnQ(p.raw, 0))} / ${vizFmtMs(p.x)}`],
      ["reliability draw", vizFmtPct(p.raw.reliabilityDraw ?? 0)],
      ["effective IQ", (p.raw.iqEffective ?? 0).toFixed(3)],
      ["smart score", (p.raw.smartScore ?? 0).toFixed(3)],
      ["speed", `${(p.raw.ewmaTps ?? 0).toFixed(1)} tok/s`],
      ["context", p.raw.contextWindow ? kfmt(p.raw.contextWindow) + " tok" : "—"],
      ["action", "click to use in chat"],
    ],
    height: 250,
    emptyText: "no candidates in this lane yet",
    cols: [{ key: "tupleId", label: "endpoint" }, { key: "reliabilityDraw", label: "reliability" }, { key: "iqEffective", label: "iq" }, { key: "ewmaTps", label: "tok_per_s" }, { key: "contextWindow", label: "context" }],
    rows: cs,
  });

  const seen = new Set(), all = [];
  for (const m of MODES) {
    for (const c of h["current_best_" + m] ?? []) {
      if (seen.has(c.tupleId) || !Number.isFinite(c.logTtftMu)) continue;
      seen.add(c.tupleId);
      all.push({ ...c, lane: m });
    }
  }
  all.sort((a, b) => lnQ(a, Z95) - lnQ(b, Z95));
  vcDumbbell({
    host: "#lviz-dumbbell",
    title: "Cross-lane first-token spread — p50 → p95 across all active leaders",
    sub: "filled ● = median first token · hollow ○ = p95 slow case · ordered by p95 · click to use",
    items: all.slice(0, 14).map((c) => ({
      label: `${c.lane}: ${c.tupleId.split("/").slice(-1)[0]}`,
      tupleId: c.tupleId,
      a: Math.max(1, lnQ(c, 0)),
      b: Math.max(1, lnQ(c, Z95)),
      reliability: c.reliabilityDraw,
      lane: c.lane,
      color: vizColor(MODES.indexOf(c.lane)),
      sigma: c.logTtftSigma,
    })),
    leftPad: 150,
    onSelect: (r) => useModel(r.tupleId),
    cols: [{ key: "tupleId", label: "endpoint" }, { key: "lane", label: "lane" }, { key: "p50", label: "p50_ms", value: (c) => lnQ(c, 0).toFixed(1) }, { key: "p95", label: "p95_ms", value: (c) => lnQ(c, Z95).toFixed(1) }, { key: "logTtftSigma", label: "sigma_ln" }],
    rows: all,
  });
}

vizOnTheme(() => { if (current === "lanes" && health) lanesViz(health); });
if (typeof globalThis !== "undefined") globalThis.lvizHedgePlan = lvizHedgePlan;
