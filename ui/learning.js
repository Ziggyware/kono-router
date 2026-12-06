// =====================================================================
// LEARNING · ASCK-L research diagnostics (part 1: state, KPIs, regret,
//            calibration, strategy-arm posteriors, off-policy DR/IPS)
// =====================================================================
"use strict";

let lrnData = null;
let lrnClass = store.get("learning.class", "");
let lrnTimer = 0, lrnBusy = false;
let lrnRegretMode = "linear", lrnArmMode = "pdf";

const lrnArmColor = (arm, i = 0) => arm === "baseline" ? vizToken("--mid", "#a4aebe") : vizColor(i);

function lrnGateMessage(msg, showConn = false) {
  $("#lrn-kpis").innerHTML = "";
  const html = `<div class="viz-panel viz-span-2"><h4>${vizEsc(msg)}</h4>
    <p class="viz-note">${showConn
      ? "Reward logs and off-policy propensities are admin-gated so tenant history never leaks to anonymous callers. Save the router's <code>ADMIN_SECRET</code> in Connection settings, then reload."
      : "Send a few chats and rate answers (👍 / 👎 or regenerate). Posteriors, regret and calibration appear as soon as rewards are finalized."}</p>
    ${showConn ? `<button type="button" class="btn" id="lrn-open-conn">open connection settings</button>` : `<button type="button" class="btn q" id="lrn-go-chat">open chat</button>`}</div>`;
  $("#lrn-grid-a").innerHTML = html;
  $("#lrn-grid-b").innerHTML = "";
  $("#lrn-recent").innerHTML = "";
  $("#lrn-lessons").innerHTML = "";
  $("#lrn-open-conn")?.addEventListener("click", () => $("#conn")?.click());
  $("#lrn-go-chat")?.addEventListener("click", () => go("chat"));
}

function lrnRenderClassChips(d) {
  const active = new Set([
    ...(d.posteriors ?? []).map((p) => p.task_class),
    ...(d.arms?.cells ?? []).map((c) => c.task_class),
    ...(d.decisions?.recent ?? []).map((r) => r.task_class),
  ]);
  if (lrnClass && !d.task_classes?.includes(lrnClass)) lrnClass = "";
  const classes = ["", ...(d.task_classes ?? [])];
  $("#lrn-classes").innerHTML = classes.map((cls) => {
    const on = cls === lrnClass;
    const dot = cls && active.has(cls) ? " ·" : "";
    return `<button type="button" class="viz-chip" data-lrn-class="${vizEsc(cls)}" aria-pressed="${on}">${cls ? vizEsc(cls) : "all classes"}${dot}</button>`;
  }).join("");
}

function lrnRenderKpis(d) {
  const reg = d.regret ?? {}, cm = d.calibration_metrics ?? {}, best = (d.off_policy ?? [])[0];
  const avg = reg.decisions ? reg.total / reg.decisions : 0;
  const rpet = d.reward_per_extra_token;
  const cells = [
    [reg.decisions ?? 0, "rewarded decisions", `${d.decisions?.stored ?? 0} stored · TTL ${d.caps?.decision_ttl_days ?? 7}d`, ""],
    [vizFmtNum(reg.total ?? 0), "cumulative pseudo-regret", `${avg.toFixed(3)} mean gap / decision`, (reg.total ?? 0) < reg.decisions * 0.25 ? "ok" : ""],
    [Number(reg.exponent ?? 0).toFixed(3), "regret exponent β", reg.decisions < 5 ? "needs ≥5 decisions" : reg.exponent < 0.55 ? "√T-class sublinear convergence" : reg.exponent < 0.95 ? "sublinear convergence" : "still exploring (~linear)", reg.decisions >= 5 && reg.exponent < 1 ? "ok" : "warn"],
    [cm.brier !== null && cm.brier !== undefined ? cm.brier.toFixed(3) : "—", "Brier score (lower better)", `ECE ${vizFmtPct(cm.ece ?? 0)} · base rate ${vizFmtPct(cm.base_rate)}`, ""],
    [best ? `${vizFmtPct(best.dr)}` : "—", best ? `best static arm: ${best.arm} (DR)` : "off-policy value (DR)", best ? `95% CI ±${vizFmtPct(1.96 * (best.drSe ?? 0))} · ESS ${best.ess ?? "—"}` : "needs propensity-scored decisions", ""],
    [rpet === null || rpet === undefined ? "—" : `${(rpet * 1000 >= 0 ? "+" : "")}${(rpet * 1000).toFixed(2)}`, "Δreward / 1k extra tokens", `κ=${Number(d.kappa ?? 0).toFixed(2)} · ${d.caps?.cells ?? 0}/${d.caps?.max_cells ?? 0} cells · ${d.tenant_cells ?? 0} tenant`, rpet > 0 ? "ok" : ""],
  ];
  $("#lrn-kpis").innerHTML = cells.map(([v, lbl, sub, tone]) =>
    `<div class="viz-kpi"><b class="${tone}">${vizEsc(v)}</b><span>${vizEsc(lbl)}</span><small>${vizEsc(sub)}</small></div>`).join("");
}

/** Pool Beta evidence across classes when "all classes" is selected (conjugate sum of counts). */
function lrnArmBetas(d) {
  const cells = (d.arms?.cells ?? []).filter((c) => !lrnClass || c.task_class === lrnClass);
  const byArm = new Map();
  for (const c of cells) {
    const cur = byArm.get(c.arm) ?? { arm: c.arm, alpha: 1, beta: 1, pulls: 0 };
    cur.alpha += Math.max(0, (c.alpha ?? 1) - 1);
    cur.beta += Math.max(0, (c.beta ?? 1) - 1);
    cur.pulls += c.pulls ?? 0;
    byArm.set(c.arm, cur);
  }
  return [...byArm.values()].map((c) => ({ ...c, mean: c.alpha / (c.alpha + c.beta) })).sort((a, b) => b.pulls - a.pulls);
}

function lrnRenderGridA(d) {
  vcRegret({
    host: "#lrn-regret",
    title: `Cumulative pseudo-regret${lrnClass ? ` · ${lrnClass}` : ""}`,
    sub: "gap to per-class oracle posterior mean; dashed = log–log OLS fit a·t^β",
    curve: d.regret?.curve ?? [],
    exponent: d.regret?.exponent ?? 0,
    mode: lrnRegretMode,
    onMode: (m) => { lrnRegretMode = m; },
    height: 250,
    cols: [{ key: "t", label: "decision" }, { key: "regret", label: "cumulative_regret" }],
    rows: d.regret?.curve ?? [],
  });

  vcCalibration({
    host: "#lrn-cal",
    title: "Propensity calibration (reliability diagram)",
    sub: "predicted posterior mean vs observed reward · 90% Wilson intervals",
    buckets: d.calibration ?? [],
    metrics: d.calibration_metrics,
    height: 250,
    cols: [{ key: "bucket", label: "bin" }, { key: "predicted", label: "predicted" }, { key: "realized", label: "realized" }, { key: "n", label: "n" }],
    rows: d.calibration ?? [],
  });

  const betas = lrnArmBetas(d);
  let lo = 0, hi = 1;
  if (betas.length) {
    const q05 = Math.min(...betas.map((b) => vizMath.betaQuantile(0.02, b.alpha, b.beta)));
    const q95 = Math.max(...betas.map((b) => vizMath.betaQuantile(0.98, b.alpha, b.beta)));
    const span = Math.max(0.04, q95 - q05);
    lo = Math.max(0, q05 - span * 0.12); hi = Math.min(1, q95 + span * 0.12);
    if (hi - lo < 0.04) { const mid = (lo + hi) / 2; lo = Math.max(0, mid - 0.02); hi = Math.min(1, mid + 0.02); }
  }
  const armSeries = betas.map((b, i) => ({
    label: `${b.arm} (n=${b.pulls})`,
    color: lrnArmColor(b.arm, i),
    pdf: (x) => vizMath.betaPdf(x, b.alpha, b.beta),
    cdf: (x) => vizMath.betaCdf(x, b.alpha, b.beta),
    quantile: (p) => vizMath.betaQuantile(p, b.alpha, b.beta),
  }));
  vcDensity({
    host: "#lrn-arms-pdf",
    title: `Strategy-arm Beta posteriors${lrnClass ? ` · ${lrnClass}` : " · evidence pooled across classes"}`,
    sub: "conjugate Beta(α, β) over arm reward · dark band = 90% equal-tailed credible interval · ruler = p50 ◆",
    series: armSeries,
    xType: "linear",
    xDomain: [lo, hi],
    xLabel: "arm reward probability",
    yLabel: "posterior density",
    xName: "reward p",
    xFmt: (v) => vizFmtPct(v, 0),
    yFmt: (v) => v.toFixed(1),
    mode: lrnArmMode,
    onMode: (m) => { lrnArmMode = m; },
    threshold: 0.5,
    thresholdLabel: "coin-flip baseline 50%",
    height: 230,
    emptyText: "no arm cells yet — arms accrue evidence as decisions finalize",
    cols: [{ key: "arm", label: "arm" }, { key: "pulls", label: "pulls" }, { key: "alpha", label: "alpha" }, { key: "beta", label: "beta" }, { key: "mean", label: "mean", format: (v) => Number(v).toFixed(4) }],
    rows: betas,
  });

  const op = d.off_policy ?? [];
  const loggedOverall = op.length ? op.reduce((a, r) => a + (r.loggedMean ?? 0) * r.n, 0) / Math.max(1, op.reduce((a, r) => a + r.n, 0)) : undefined;
  vcForest({
    host: "#lrn-offpolicy",
    title: "Counterfactual policy value — always pick arm X",
    sub: "doubly robust (AIPW) estimate ● + 95% CLT CI; ▲ = IPS estimate; dashed = logged mix",
    items: op.map((r, i) => ({
      label: r.arm,
      mean: r.dr,
      lo: vizClamp(r.dr - 1.959964 * (r.drSe ?? 0), 0, 1),
      hi: vizClamp(r.dr + 1.959964 * (r.drSe ?? 0), 0, 1),
      lcb: r.ips,
      n: r.n,
      color: lrnArmColor(r.arm, betas.findIndex((b) => b.arm === r.arm) >= 0 ? betas.findIndex((b) => b.arm === r.arm) : i),
      note: `ESS ${r.ess ?? "—"} · logged ${vizFmtPct(r.loggedMean)}`,
      ipsSe: r.ipsSe, ess: r.ess, loggedMean: r.loggedMean,
    })),
    level: 0.95,
    xDomain: [0, 1],
    floor: 0, ceil: 1,
    refLine: Number.isFinite(loggedOverall) ? loggedOverall : 0.5,
    refLabel: "logged mix",
    leftPad: 96, rightPad: 128,
    xLabel: "expected reward under static policy",
    emptyText: "no propensity-logged decisions yet",
    tipRows: (r) => [
      ["DR (AIPW) value", vizFmtPct(r.mean)],
      ["95% CLT CI", `${vizFmtPct(r.lo)} – ${vizFmtPct(r.hi)}`],
      ["IPS value ▲", vizFmtPct(r.lcb)],
      ["logged mean (biased)", vizFmtPct(r.loggedMean)],
      ["decisions n", String(r.n)],
      ["Kish ESS", String(r.ess ?? "—")],
    ],
    cols: [{ key: "arm", label: "arm" }, { key: "dr", label: "dr" }, { key: "drSe", label: "dr_se" }, { key: "ips", label: "ips" }, { key: "ess", label: "ess" }, { key: "loggedMean", label: "logged_mean" }, { key: "n", label: "n" }],
    rows: op,
  });

  lrnRenderShares(d);
}

/** 100% stacked traffic-share bars per task class (where Thompson sampling sends traffic). */
function lrnRenderShares(d) {
  const shares = d.arms?.shares ?? {};
  const cells = d.arms?.cells ?? [];
  const armIds = [...new Set(cells.map((c) => c.arm))].sort();
  const colorOfArm = (arm) => lrnArmColor(arm, Math.max(0, armIds.indexOf(arm)));
  const classes = Object.entries(shares)
    .map(([cls, sh]) => {
      const pulls = cells.filter((c) => c.task_class === cls).reduce((a, c) => a + c.pulls, 0);
      return { cls, sh, pulls };
    })
    .filter((r) => r.pulls > 0 && (!lrnClass || r.cls === lrnClass))
    .sort((a, b) => b.pulls - a.pulls);
  const H = Math.max(150, 56 + classes.length * 24);
  vizCard({
    host: "#lrn-shares",
    title: "Exploration vs exploitation — traffic shares",
    sub: "share of Thompson pulls per strategy arm by task class",
    legendStatic: true,
    legend: armIds.map((arm) => ({ label: arm, color: colorOfArm(arm) })),
    height: H,
    pad: { t: 14, r: 52, b: 30, l: 86 },
    empty: !classes.length ? "no arm pulls recorded yet" : null,
    cols: [{ key: "task_class", label: "class" }, { key: "arm", label: "arm" }, { key: "pulls", label: "pulls" }, { key: "mean", label: "mean" }],
    rows: cells.filter((c) => !lrnClass || c.task_class === lrnClass),
    draw: (ctx) => {
      const { svg, plot } = ctx;
      const step = (plot.y1 - plot.y0) / classes.length;
      classes.forEach((row, i) => {
        const cy = plot.y0 + step * (i + 0.5);
        vizSvgEl("text", { x: plot.x0 - 8, y: cy + 3.5, "text-anchor": "end", fill: vizToken("--mid", "#aaa"), class: "viz-lbl" }, svg).textContent = row.cls;
        vizSvgEl("text", { x: plot.x1 + 6, y: cy + 3.5, fill: vizToken("--dim", "#888"), class: "viz-tick" }, svg).textContent = String(row.pulls);
        let acc = 0;
        for (const arm of armIds) {
          const share = row.sh[arm] ?? 0;
          if (!(share > 0)) continue;
          const x0 = plot.x0 + acc * (plot.x1 - plot.x0), w = share * (plot.x1 - plot.x0);
          const col = colorOfArm(arm);
          const cell = cells.find((c) => c.task_class === row.cls && c.arm === arm);
          const rect = vizSvgEl("rect", { x: x0, y: cy - Math.min(8, step * 0.34), width: Math.max(0.5, w - 0.5), height: Math.min(16, step * 0.68), rx: 2, fill: col, "fill-opacity": 0.85 }, svg);
          if (w > 38) vizSvgEl("text", { x: x0 + w / 2, y: cy + 3, "text-anchor": "middle", fill: "#0b0d11", class: "viz-tick", "font-weight": 600 }, svg).textContent = vizFmtPct(share, 0);
          rect.addEventListener("pointermove", (ev) => vizTipAt(ev.clientX, ev.clientY, vizTipRows(`${row.cls} · ${arm}`, [
            ["traffic share", vizFmtPct(share)], ["pulls", String(cell?.pulls ?? 0)],
            ["posterior mean", vizFmtPct(cell?.mean ?? 0)], ["lower bound", vizFmtPct(cell?.lower_bound ?? 0)],
          ], col)));
          rect.addEventListener("pointerleave", vizHideTip);
          acc += share;
        }
      });
      vizSvgEl("text", { x: (plot.x0 + plot.x1) / 2, y: ctx.H - 4, "text-anchor": "middle", fill: vizToken("--dim", "#888"), class: "viz-axis-title" }, svg).textContent = "0% → 100% of arm pulls (right: total pulls)";
    },
  });
}

function lrnSchedule() {
  clearInterval(lrnTimer);
  const every = Number($("#lrn-every")?.value ?? 0);
  if (every) lrnTimer = setInterval(() => { if (current === "learning" && !document.hidden) lrnLoad(true); }, every);
}

async function lrnLoad(quiet = false) {
  if (lrnBusy) return;
  const stat = $("#lrn-stat");
  if (!creds().admin && health?.security?.admin_guard_enabled !== false) {
    lrnData = null;
    $("#lrn-classes").innerHTML = "";
    stat.textContent = "admin secret required";
    stat.className = "dim";
    lrnGateMessage("Connect with the admin secret to view ASCK-L learning diagnostics", true);
    return;
  }
  lrnBusy = true;
  if (!quiet) { stat.textContent = "loading learning report…"; stat.className = "dim"; }
  const t0 = performance.now();
  try {
    const q = lrnClass ? "?task_class=" + encodeURIComponent(lrnClass) : "";
    const d = await req("/v1/learning" + q, { admin: true });
    lrnData = d;
    lrnRenderClassChips(d);
    lrnRenderKpis(d);
    lrnRenderGridA(d);
    lrnRenderGridB(d);
    stat.textContent = `${new Date().toLocaleTimeString()} · ${vizFmtMs(performance.now() - t0)}${lrnClass ? ` · class: ${lrnClass}` : " · all classes"}`;
    stat.className = "dim";
  } catch (e) {
    stat.textContent = e.message;
    stat.className = "no";
    if (/403|forbidden|admin/i.test(e.message)) lrnGateMessage("Admin secret rejected (403)", true);
    else if (!quiet) toast("learning: " + e.message, true);
  } finally {
    lrnBusy = false;
  }
}
