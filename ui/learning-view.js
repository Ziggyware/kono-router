// =====================================================================
// LEARNING · part 2: model×class posterior forest, class×arm heatmap,
//            compute-escalation frontier, decision log & lesson ledger
// =====================================================================
"use strict";

let lrnEscMode = "escalation";

function lrnRenderGridB(d) {
  const posts = (d.posteriors ?? []).filter((p) => !lrnClass || p.task_class === lrnClass).slice(0, 18);
  vcForest({
    host: "#lrn-models",
    title: `Model × class reward posteriors${lrnClass ? ` · ${lrnClass}` : " · top 18 by pulls"}`,
    sub: "thick = 50% CI · thin = 90% equal-tailed Beta CI · ▲ = conservative lower bound · click to use model",
    items: posts.map((p) => {
      const [lo90, hi90] = vizMath.betaCi(p.alpha, p.beta, 0.9);
      const [lo50, hi50] = vizMath.betaCi(p.alpha, p.beta, 0.5);
      const shortTuple = p.tuple_id.split("/").slice(-2).join("/");
      return {
        label: lrnClass ? shortTuple : `${p.task_class}: ${shortTuple}`,
        title: `${p.tuple_id} · ${p.task_class}`,
        tuple_id: p.tuple_id,
        mean: p.mean, lo: lo90, hi: hi90, lo50, hi50, lcb: p.lower_bound,
        n: p.pulls, alpha: p.alpha, beta: p.beta,
        color: vizSeq(vizClamp((p.mean - 0.2) / 0.75, 0, 1)),
      };
    }),
    xDomain: [0, 1],
    refLine: 0.5,
    refLabel: "50%",
    leftPad: 150, rightPad: 122,
    maxRows: 18,
    xLabel: "learned reward probability (shrunk toward global prior)",
    onSelect: (r) => { if (typeof useModel === "function") useModel(r.tuple_id); },
    cols: [{ key: "tuple_id", label: "tuple" }, { key: "task_class", label: "class" }, { key: "pulls", label: "pulls" }, { key: "mean", label: "mean" }, { key: "lower_bound", label: "lower_bound" }, { key: "alpha", label: "alpha" }, { key: "beta", label: "beta" }],
    rows: posts,
  });

  const cells = (d.arms?.cells ?? []).filter((c) => !lrnClass || c.task_class === lrnClass);
  const armIds = [...new Set(cells.map((c) => c.arm))].sort();
  const clsIds = [...new Set(cells.map((c) => c.task_class))].sort();
  vcHeatmap({
    host: "#lrn-heatmap",
    title: "Contextual arm means — task class × arm",
    sub: "posterior mean reward E[r | class, arm]; hover for pulls & lower bound",
    rowKeys: clsIds,
    colKeys: armIds,
    domain: [0.2, 0.95],
    scaleLabel: "E[reward]",
    fmt: (v) => vizFmtPct(v, 0),
    leftPad: 96,
    cell: (cls, arm) => {
      const c = cells.find((x) => x.task_class === cls && x.arm === arm);
      return c ? { v: c.mean, pulls: c.pulls, lcb: c.lower_bound, alpha: c.alpha, beta: c.beta } : null;
    },
    cellTip: (c) => [["posterior mean", vizFmtPct(c.v)], ["pulls", String(c.pulls)], ["lower bound", vizFmtPct(c.lcb)], ["Beta(α, β)", `(${c.alpha}, ${c.beta})`]],
    emptyText: "no contextual arm cells yet",
    cols: [{ key: "task_class", label: "class" }, { key: "arm", label: "arm" }, { key: "pulls", label: "pulls" }, { key: "mean", label: "mean" }, { key: "lower_bound", label: "lower_bound" }],
    rows: cells,
  });

  lrnRenderEscalation(d);
  lrnRenderRecent(d);
  lrnRenderLessons(d);
}

function lrnRenderEscalation(d) {
  const recent = (d.decisions?.recent ?? []).filter((r) => r.reward !== null && r.reward !== undefined && (!lrnClass || r.task_class === lrnClass));
  const esc = recent.filter((r) => (r.extra_tokens ?? 0) > 0);
  vcPareto({
    host: "#lrn-escalation",
    title: "Compute scaling — did extra tokens buy reward?",
    sub: lrnEscMode === "escalation"
      ? "Δreward (realized − expected at decision) vs escalation tokens · above 0 = paid off · click point for trace"
      : "realized reward over recent decisions · dashed = expected at decision time · click for trace",
    modes: [["escalation", "Δreward / tokens"], ["timeline", "recent rewards"]],
    mode: lrnEscMode,
    onMode: (m) => { lrnEscMode = m; lrnRenderEscalation(d); return false; },
    xType: lrnEscMode === "escalation" ? "log" : "linear",
    xHigherBetter: true,
    yLowerBetter: false,
    frontier: lrnEscMode === "escalation",
    getPoints: () => (lrnEscMode === "escalation" ? esc : recent).map((r, i) => ({
      id: r.trace_id,
      label: `${r.tuple} · ${r.arm}`,
      short: r.task_class,
      x: lrnEscMode === "escalation" ? Math.max(1, r.extra_tokens) : i + 1,
      y: lrnEscMode === "escalation" ? r.reward - (r.expected_reward ?? 0.5) : r.reward,
      r: 4 + Math.min(6, Math.sqrt(Math.max(1, r.tokens ?? 1)) / 18),
      color: lrnEscMode === "escalation"
        ? vizDiv(vizClamp((r.reward - (r.expected_reward ?? 0.5)) * 3, -1, 1))
        : lrnArmColor(r.arm, i),
      raw: r,
    })),
    xDomain: lrnEscMode === "escalation" ? undefined : [0, Math.max(2, recent.length + 1)],
    yDomain: lrnEscMode === "escalation" ? [-1, 1] : [0, 1],
    xLabel: lrnEscMode === "escalation" ? "extra escalation tokens (log)" : "recent decision index (oldest → newest)",
    yLabel: lrnEscMode === "escalation" ? "Δreward (realized − expected)" : "realized reward",
    xFmt: lrnEscMode === "escalation" ? (v) => `${Math.round(v)} tok` : (v) => `#${Math.round(v)}`,
    yFmt: lrnEscMode === "escalation" ? (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}` : (v) => vizFmtPct(v, 0),
    onSelect: (p) => { if (typeof openTrace === "function") openTrace(p.id); },
    tipRows: (p) => {
      const r = p.raw;
      return [
        ["task / arm", `${r.task_class} · ${r.arm}`],
        ["compute mode", r.compute_mode ?? "single"],
        ["expected → realized", `${vizFmtPct(r.expected_reward ?? 0)} → ${vizFmtPct(r.reward)}`],
        ["tokens (extra)", `${r.tokens ?? 0} (+${r.extra_tokens ?? 0})`],
        ["arm / tuple π", `${Number(r.arm_propensity ?? 0).toFixed(3)} / ${Number(r.tuple_propensity ?? 0).toFixed(3)}`],
        ["trace", p.id ? p.id.slice(0, 16) + "…" : "—"],
      ];
    },
    height: 220,
    emptyText: lrnEscMode === "escalation"
      ? "no escalated decisions (verify_retry / best_of_n) in the recent window yet"
      : "no rewarded decisions in the recent window yet",
    cols: [{ key: "trace_id", label: "trace" }, { key: "task_class", label: "class" }, { key: "arm", label: "arm" }, { key: "expected_reward", label: "expected" }, { key: "reward", label: "reward" }, { key: "tokens", label: "tokens" }, { key: "extra_tokens", label: "extra_tokens" }],
    rows: recent,
  });
}

function lrnRenderRecent(d) {
  const recent = [...(d.decisions?.recent ?? [])].reverse().filter((r) => !lrnClass || r.task_class === lrnClass);
  $("#lrn-recent").innerHTML = recent.length
    ? `<table><thead><tr><th>time</th><th class="l">class · arm</th><th class="l">tuple</th><th>exp → obs</th><th>+tok</th></tr></thead><tbody>` +
      recent.map((r) => {
        const gap = (r.reward ?? 0) - (r.expected_reward ?? 0.5);
        const tone = r.reward === null || r.reward === undefined ? "dim" : gap >= 0.05 ? "ok" : gap <= -0.15 ? "no" : "";
        return `<tr class="click" data-lrn-trace="${vizEsc(r.trace_id)}" title="open trace ${vizEsc(r.trace_id)}">
          <td class="t dim">${new Date(r.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</td>
          <td class="l t">${vizEsc(r.task_class)} · <b>${vizEsc(r.arm)}</b><br><small class="dim">${vizEsc(r.compute_mode ?? "single")}</small></td>
          <td class="l t" title="${vizEsc(r.tuple)}">${vizEsc(String(r.tuple ?? "").split("/").slice(-1)[0])}</td>
          <td class="t ${tone}">${vizFmtPct(r.expected_reward ?? 0, 0)} → ${r.reward === null || r.reward === undefined ? "…" : vizFmtPct(r.reward, 0)}</td>
          <td class="t">${r.extra_tokens ? "+" + kfmt(r.extra_tokens) : "—"}</td></tr>`;
      }).join("") + `</tbody></table>`
    : `<div class="viz-empty">no decisions recorded yet</div>`;
}

function lrnRenderLessons(d) {
  const lessons = [...(d.lessons ?? [])].sort((a, b) => Number(a.pruned) - Number(b.pruned) || b.pulls - a.pulls);
  $("#lrn-lessons").innerHTML = lessons.length
    ? `<div style="display:grid;gap:8px;max-height:420px;overflow:auto">${lessons.map((l) => {
      const [lo, hi] = [vizClamp(l.mean - 0.12 / Math.sqrt(Math.max(1, l.pulls)), 0, 1), vizClamp(l.mean + 0.12 / Math.sqrt(Math.max(1, l.pulls)), 0, 1)];
      return `<div class="viz-panel" style="padding:9px 10px;opacity:${l.pruned ? 0.55 : 1}">
        <div class="row" style="gap:6px;margin-bottom:4px"><span class="chip">${vizEsc(l.task_class)}</span><code class="t" style="font-size:11px">${vizEsc(l.failure_signature)}</code><span class="grow"></span>
          <span class="viz-badge" style="${l.pruned ? "color:var(--dim);border-color:var(--line);background:transparent" : ""}">${l.pruned ? "pruned" : `n=${l.pulls} · ${vizFmtPct(l.mean)}`}</span></div>
        <div style="font-size:11.5px;color:var(--mid);line-height:1.45">${vizEsc(l.correction)}</div>
        <div style="height:4px;background:var(--surface-3);border-radius:2px;margin-top:6px;position:relative">
          <i style="position:absolute;left:${lo * 100}%;width:${Math.max(1, (hi - lo) * 100)}%;top:0;bottom:0;background:var(--acc);opacity:.35;border-radius:2px"></i>
          <i style="position:absolute;left:${l.mean * 100}%;width:2px;top:-2px;bottom:-2px;background:var(--acc)"></i>
        </div></div>`;
    }).join("")}</div>`
    : `<div class="viz-empty">no failure-signature lessons yet — repeated error patterns and 👎 feedback write lessons here</div>`;
}

// ---- wiring ----
$("#lrn-classes")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-lrn-class]");
  if (!b) return;
  lrnClass = b.dataset.lrnClass;
  store.set("learning.class", lrnClass);
  lrnLoad();
});
$("#lrn-reload")?.addEventListener("click", () => lrnLoad());
$("#lrn-every")?.addEventListener("change", lrnSchedule);
$("#lrn-export")?.addEventListener("click", () => {
  if (!lrnData) { toast("load the learning report first", true); return; }
  vizDownload(`kono-learning-${lrnClass || "all"}.json`, JSON.stringify(lrnData, null, 2), "application/json");
});
$("#lrn-recent")?.addEventListener("click", (e) => {
  const tr = e.target.closest("[data-lrn-trace]");
  if (tr && typeof openTrace === "function") openTrace(tr.dataset.lrnTrace);
});
addEventListener("resize", () => {
  if (current === "learning" && lrnData) { lrnRenderGridA(lrnData); lrnRenderGridB(lrnData); }
});
vizOnTheme(() => {
  if (current === "learning" && lrnData) { lrnRenderGridA(lrnData); lrnRenderGridB(lrnData); }
});
enter.learning = () => { lrnSchedule(); lrnLoad(); };
if (typeof cmd === "function") cmd("learning diagnostics", () => go("learning"));
