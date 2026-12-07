// =====================================================================
// TOOLS · research dashboard plots + Evolution (speciation) laboratory
//         lineage DAG · competence × p95 Pareto · promote / retire / pin / evolve
// =====================================================================
"use strict";

const tvizCatColor = (cat, i = 0) => {
  const tok = CAT_COLOR[cat] === "--vio" ? "--violet" : CAT_COLOR[cat];
  return tok ? vizToken(tok, vizColor(i)) : vizColor(i);
};

/** Research plots on the Tools dashboard tab (above the legacy summary cards). */
function renderToolViz() {
  const host = $("#td-viz");
  if (!host || !toolList.length) return;
  const used = toolList.map((t) => ({ t, s: toolSkills[t.name], cat: toolCategoryOf(t) })).filter((r) => r.s?.calls);
  const cats = [...new Set(used.map((r) => r.cat))];
  vcPareto({
    host,
    title: "Tool fleet Pareto frontier — p95 latency vs competence",
    sub: "minimize p95 wall time · maximize learned competence · click a point to open the tool workbench",
    points: used.filter((r) => (r.s.p95_ms ?? 0) > 0).map((r, i) => ({
      id: r.t.name,
      label: r.t.name,
      short: r.t.name.length > 16 ? r.t.name.slice(0, 15) + "…" : r.t.name,
      x: r.s.p95_ms,
      y: r.s.competence,
      r: 4 + Math.min(6, Math.log10(Math.max(1, r.s.calls)) * 2),
      color: tvizCatColor(r.cat, cats.indexOf(r.cat)),
      raw: r,
    })),
    xLabel: "p95 execution latency (log ms)",
    yLabel: "learned competence",
    yDomain: [0, 1],
    onSelect: (p) => {
      const t = toolList.find((x) => x.name === p.id);
      if (t) { showToolsTab("tools"); renderActiveTool(t); renderTools(); }
    },
    tipRows: (p) => {
      const { s, cat } = p.raw;
      return [
        ["category", cat], ["competence", vizFmtPct(s.competence)],
        ["success rate", `${vizFmtPct(s.success_rate)} (${s.calls} calls)`],
        ["p50 / p95", `${vizFmtMs(s.p50_ms)} / ${vizFmtMs(s.p95_ms)}`],
        ...(s.last_error ? [["last error", String(s.last_error).slice(0, 70)]] : []),
      ];
    },
    height: 230,
    emptyText: "execute tools to populate the competence × latency frontier",
    cols: [{ key: "name", label: "tool" }, { key: "calls", label: "calls" }, { key: "competence", label: "competence" }, { key: "success_rate", label: "success" }, { key: "p50_ms", label: "p50_ms" }, { key: "p95_ms", label: "p95_ms" }],
    rows: used.map((r) => ({ name: r.t.name, ...r.s })),
  });
}

vizOnTheme(() => { if (current === "tools" && ttabCur === "dashboard" && toolList.length) renderToolViz(); });

// ---- Evolution (speciation) state ----
let spOverview = null, spLineage = null, spToolName = "", spVarId = "", spBusy = false;

function spEnsureShell() {
  const root = $("#tpage-evolution");
  if (!root || root.dataset.ready) return;
  root.innerHTML = `
    <div class="row" style="margin:12px 0 8px;flex-wrap:wrap;gap:8px">
      <select id="sp-tool" aria-label="Lineage tool" style="min-width:220px"></select>
      <button type="button" class="btn" id="sp-evolve" title="Run one evolution cycle targeted at this tool (gauntlet-verified mutations)">evolve cycle</button>
      <button type="button" class="btn q" id="sp-pin" title="Pinning freezes automatic champion replacement">pin champion</button>
      <button type="button" class="btn q" id="sp-reload">reload</button>
      <span class="grow"></span><span class="dim" id="sp-stat"></span>
    </div>
    <p class="viz-note">Speciation maintains a population of forged-tool variants under one public name. Mutations (<code>rewrite</code>, <code>param</code>, <code>compose</code>, <code>specialize</code>, <code>harden</code>) must pass a probe gauntlet against the incumbent champion before entering shadow/canary traffic.</p>
    <div class="viz-kpis" id="sp-kpis"></div>
    <div id="sp-body">
      <div class="viz-split">
        <div id="sp-dag"></div>
        <div class="viz-panel" id="sp-detail"></div>
      </div>
      <div class="viz-grid">
        <div id="sp-pareto"></div>
        <div id="sp-ops"></div>
      </div>
      <div class="viz-panel" style="margin-top:4px">
        <h4>Recent evolution cycles</h4>
        <div class="table-scroll" id="sp-cycles"></div>
      </div>
    </div>`;
  root.dataset.ready = "1";
  $("#sp-tool").addEventListener("change", () => { spToolName = $("#sp-tool").value; spVarId = ""; loadSpeciation(); });
  $("#sp-reload").addEventListener("click", () => loadSpeciation(true));
  $("#sp-evolve").addEventListener("click", () => spEvolve());
  $("#sp-pin").addEventListener("click", () => spPin());
  $("#sp-detail").addEventListener("click", (e) => {
    const b = e.target.closest("[data-sp-act]");
    if (!b) return;
    if (b.dataset.spAct === "promote") spPromote(b.dataset.vid);
    if (b.dataset.spAct === "retire") spRetire(b.dataset.vid);
  });
  vizOnTheme(() => { if (current === "tools" && ttabCur === "evolution" && spLineage) spRenderLineage(); });
}

function spGate(msg) {
  $("#sp-kpis").innerHTML = "";
  $("#sp-body").innerHTML = `<div class="viz-panel"><h4>${vizEsc(msg)}</h4>
    <p class="viz-note">Lineages and evolution actions mutate what production tool traffic executes, so they require the router's <code>ADMIN_SECRET</code>.</p>
    <button type="button" class="btn" id="sp-open-conn">open connection settings</button></div>`;
  $("#sp-open-conn")?.addEventListener("click", () => $("#conn")?.click());
}

async function loadSpeciation(force = false) {
  spEnsureShell();
  if (!creds().admin && health?.security?.admin_guard_enabled !== false) { spGate("Connect with the admin secret to inspect tool speciation"); return; }
  if ($("#sp-open-conn")) { $("#tpage-evolution").dataset.ready = ""; spEnsureShell(); }
  if (spBusy) return;
  spBusy = true;
  const stat = $("#sp-stat");
  stat.textContent = "loading lineages…";
  try {
    const ov = await req("/v1/tools/speciation", { admin: true });
    spOverview = ov;
    const tools = ov.tools ?? [];
    if (!spToolName || !tools.some((t) => t.name === spToolName)) spToolName = tools[0]?.name ?? "";
    const sel = $("#sp-tool");
    sel.innerHTML = tools.length
      ? tools.map((t) => `<option value="${vizEsc(t.name)}" ${t.name === spToolName ? "selected" : ""}>${vizEsc(t.name)} (${t.variants?.length ?? 0} variants)</option>`).join("")
      : `<option value="">no forged lineages yet</option>`;
    spRenderKpis(ov);
    if (spToolName) {
      const lin = await req("/v1/tools/" + encodeURIComponent(spToolName) + "/lineage", { admin: true });
      spLineage = lin;
      if (!spVarId || !lin.variants?.some((v) => v.variant_id === spVarId)) spVarId = lin.champion;
      spRenderLineage();
    } else {
      spLineage = null;
      $("#sp-dag").innerHTML = `<div class="viz-empty">forge a tool in the Forge tab first — its original implementation becomes generation 0 of a new lineage</div>`;
      $("#sp-detail").innerHTML = "";
      $("#sp-pareto").innerHTML = ""; $("#sp-ops").innerHTML = "";
    }
    spRenderCycles(ov);
    stat.textContent = `${tools.length} lineage${tools.length === 1 ? "" : "s"} · updated ${new Date().toLocaleTimeString()}`;
    stat.className = "dim";
  } catch (e) {
    stat.textContent = e.message; stat.className = "no";
    if (/403|401|admin|forbidden/i.test(e.message)) spGate(`Admin access rejected (${e.message})`);
  } finally {
    spBusy = false;
  }
  void force;
}

function spRenderKpis(ov) {
  const cfg = ov.config ?? {}, tools = ov.tools ?? [];
  const allVars = tools.flatMap((t) => t.variants ?? []);
  const countBy = (st) => allVars.filter((v) => v.status === st).length;
  $("#sp-kpis").innerHTML = [
    [ov.enabled ? "enabled" : "paused", "speciation engine", `mutator: ${cfg.mutatorModel ?? KONO_CONFIG.models.code} · budget ${cfg.cycleBudget ?? 3}/cycle`, ov.enabled ? "ok" : "warn"],
    [tools.length, "active lineages", `${tools.filter((t) => t.pinned).length} pinned against auto-promotion`, ""],
    [`${countBy("champion")} / ${allVars.length}`, "champions / variants", `${countBy("canary")} canary · ${countBy("shadow")} shadow · ${countBy("retired")} retired`, ""],
    [`≥ ${cfg.minCallsPromote ?? 30}`, "calls to promote", `champion floor ${vizFmtPct(cfg.championFloor ?? 0.7, 0)} · retire after ${cfg.retireCalls ?? 50}`, ""],
    [`${cfg.maxVariants ?? 4}`, "max variants / tool", `probe gauntlet deadline ${vizFmtMs(cfg.probeDeadlineMs ?? 2000)}`, ""],
  ].map(([v, l, s, tone]) => `<div class="viz-kpi"><b class="${tone}">${vizEsc(v)}</b><span>${vizEsc(l)}</span><small>${vizEsc(s)}</small></div>`).join("");
  const pinBtn = $("#sp-pin");
  if (pinBtn) {
    pinBtn.disabled = !spLineage;
    pinBtn.textContent = spLineage?.pinned ? "unpin champion" : "pin champion";
    pinBtn.classList.toggle("on", Boolean(spLineage?.pinned));
  }
}

function spRenderLineage() {
  const lin = spLineage;
  if (!lin) return;
  const vars = (lin.variants ?? []).filter((v) => !v.missing);
  const pinBtn = $("#sp-pin");
  if (pinBtn) { pinBtn.disabled = false; pinBtn.textContent = lin.pinned ? "unpin champion" : "pin champion"; }
  vdagLineage({
    host: "#sp-dag",
    title: `Lineage DAG — ${lin.name}`,
    sub: `${vars.length} variants · ${lin.pinned ? "champion PINNED (no auto-promotion)" : "automatic promotion active"} · scroll/drag to pan & zoom`,
    slug: `lineage-${lin.name}`,
    variants: lin.variants,
    champion: lin.champion,
    selectedId: spVarId,
    onSelect: (v) => { spVarId = v.variant_id; spRenderLineage(); },
    cols: [
      { key: "variant_id", label: "variant" }, { key: "parent_id", label: "parent" }, { key: "generation", label: "gen" },
      { key: "operator", label: "operator" }, { key: "status", label: "status" },
      { key: "competence", label: "competence", value: (r) => r.skill?.competence ?? "" },
      { key: "calls", label: "calls", value: (r) => r.skill?.calls ?? 0 },
      { key: "p95_ms", label: "p95_ms", value: (r) => r.skill?.p95_ms ?? "" },
    ],
    rows: vars,
  });

  const v = vars.find((x) => x.variant_id === spVarId) ?? vars[0];
  if (!v) { $("#sp-detail").innerHTML = `<div class="viz-empty">no variants in this lineage</div>`; return; }
  const s = v.skill ?? {}, isChamp = v.variant_id === lin.champion;
  const pats = Object.entries(lin.arg_patterns ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 6);
  $("#sp-detail").innerHTML = `
    <div class="row" style="justify-content:space-between;gap:6px;margin-bottom:8px">
      <h4 style="margin:0;word-break:break-all">${vizEsc(v.variant_id)}</h4>
      <span class="viz-badge" style="${isChamp ? "" : "color:var(--mid);border-color:var(--line-2);background:var(--surface-2)"}">${vizEsc(v.status)}</span>
    </div>
    <p class="viz-note" style="margin:0 0 8px">${vizEsc(v.description ?? "")}</p>
    <dl class="viz-kv">
      <dt>operator</dt><dd>${vizEsc(v.operator)} · gen ${v.generation} · ${vizEsc(v.origin)}</dd>
      <dt>parent</dt><dd>${vizEsc(v.parent_id ?? "— (root)")}</dd>
      <dt>competence</dt><dd>${vizFmtPct(s.competence ?? 0)}</dd>
      <dt>calls / errors</dt><dd>${s.calls ?? 0} / ${s.errors ?? 0} (${vizFmtPct(s.success_rate ?? 0)} ok)</dd>
      <dt>p50 / p95</dt><dd>${vizFmtMs(s.p50_ms ?? 0)} / ${vizFmtMs(s.p95_ms ?? 0)}</dd>
      <dt>probes</dt><dd>${v.probes ?? 0} · timeout ${v.timeout_ms ? vizFmtMs(v.timeout_ms) : "default"}</dd>
      ${v.gauntlet_note ? `<dt>gauntlet</dt><dd>${vizEsc(v.gauntlet_note)}</dd>` : ""}
      ${(s.top_errors ?? []).length ? `<dt>top errors</dt><dd>${s.top_errors.map((e) => `${vizEsc(e.code)}×${e.count}`).join(", ")}</dd>` : ""}
    </dl>
    <div class="row" style="gap:6px;margin:10px 0;flex-wrap:wrap">
      <button type="button" class="btn" data-sp-act="promote" data-vid="${vizEsc(v.variant_id)}" ${isChamp || v.status === "retired" || v.missing ? "disabled" : ""} title="Shadow variants run the probe gauntlet before promotion">promote to champion</button>
      <button type="button" class="btn q" data-sp-act="retire" data-vid="${vizEsc(v.variant_id)}" ${isChamp || v.status === "retired" || v.missing ? "disabled" : ""}>retire</button>
    </div>
    ${pats.length ? `<details><summary style="font:400 11px var(--mono);color:var(--dim);cursor:pointer">observed argument-key patterns (${pats.length})</summary><div class="chips" style="margin-top:6px">${pats.map(([k, n]) => `<span class="chip">${vizEsc(k)} ×${n}</span>`).join("")}</div></details>` : ""}
    ${v.code ? `<details style="margin-top:8px"><summary style="font:400 11px var(--mono);color:var(--dim);cursor:pointer">variant source (${v.code.length} chars)</summary><pre style="max-height:300px;overflow:auto;margin-top:6px"><code>${highlightCode(v.code, "javascript")}</code></pre></details>` : ""}`;

  const active = vars.filter((x) => x.status !== "retired" && (x.skill?.p95_ms ?? 0) > 0);
  vcPareto({
    host: "#sp-pareto",
    title: "Variant selection frontier — competence × p95",
    sub: "non-retired variants · ★ = serving champion · click to inspect",
    points: active.map((x, i) => ({
      id: x.variant_id,
      label: x.variant_id,
      short: x.operator,
      x: x.skill.p95_ms,
      y: x.skill.competence,
      r: 4 + Math.min(5, Math.sqrt(x.skill.calls) / 2),
      color: vdagOpColor(x.operator),
      champion: x.variant_id === lin.champion,
      raw: x,
    })),
    xLabel: "p95 latency (log ms)",
    yLabel: "competence",
    yDomain: [0, 1],
    onSelect: (p) => { spVarId = p.id; spRenderLineage(); },
    tipRows: (p) => [["status", p.raw.status], ["calls", String(p.raw.skill.calls)], ["success", vizFmtPct(p.raw.skill.success_rate)], ["p50 / p95", `${vizFmtMs(p.raw.skill.p50_ms)} / ${vizFmtMs(p.x)}`]],
    height: 220,
    emptyText: "variants need live calls to place on the competence × latency frontier",
  });

  const byOp = new Map();
  for (const x of vars) {
    if (!x.skill?.calls) continue;
    const a = byOp.get(x.operator) ?? { op: x.operator, w: 0, c: 0, vars: 0 };
    a.w += x.skill.competence * x.skill.calls; a.c += x.skill.calls; a.vars++;
    byOp.set(x.operator, a);
  }
  vcForest({
    host: "#sp-ops",
    title: "Mutation operator yield — call-weighted competence",
    sub: "mean competence weighted by live calls per operator in this lineage",
    items: [...byOp.values()].sort((a, b) => b.w / b.c - a.w / a.c).map((a) => {
      const mean = a.w / a.c, half = 1.645 * Math.sqrt(Math.max(0, mean * (1 - mean)) / Math.max(1, a.c));
      return { label: `${a.op} (${a.vars})`, mean, lo: vizClamp(mean - half, 0, 1), hi: vizClamp(mean + half, 0, 1), n: a.c, color: vdagOpColor(a.op) };
    }),
    xDomain: [0, 1],
    leftPad: 96, rightPad: 110,
    xLabel: "call-weighted competence (90% binomial approx.)",
    height: 200,
    emptyText: "no live variant calls yet",
  });
}

function spRenderCycles(ov) {
  const cyc = ov.recent_cycles ?? [];
  $("#sp-cycles").innerHTML = cyc.length
    ? `<table><thead><tr><th class="l">time</th><th>mutations</th><th class="l">targets</th><th class="l">actions</th></tr></thead><tbody>` +
      cyc.map((c) => `<tr><td class="l t dim">${new Date(c.at).toLocaleString()}</td><td>${c.mutations ?? 0}</td><td class="l t">${vizEsc((c.targets ?? []).join(", "))}</td><td class="l" style="font-size:11px">${vizEsc((c.actions ?? []).join(" · "))}</td></tr>`).join("") +
      `</tbody></table>`
    : `<div class="viz-empty">no evolution cycles have run yet — use <b>evolve cycle</b> once a forged tool has ≥30 calls</div>`;
}

async function spEvolve() {
  if (!spToolName) { toast("select a lineage first", true); return; }
  const btn = $("#sp-evolve"); btn.disabled = true; btn.textContent = "evolving…";
  try {
    const rep = await req("/v1/tools/" + encodeURIComponent(spToolName) + "/evolve", { method: "POST", admin: true, body: {} });
    toast(`evolution: ${rep.mutations ?? 0} mutations · ${(rep.actions ?? []).join("; ") || "no changes"}`);
    await loadSpeciation(true);
  } catch (e) { toast("evolve: " + e.message, true); }
  finally { btn.disabled = false; btn.textContent = "evolve cycle"; }
}

async function spPin() {
  if (!spLineage) return;
  try {
    const r = await req("/v1/tools/" + encodeURIComponent(spLineage.name) + "/pin", { method: "POST", admin: true, body: { pinned: !spLineage.pinned } });
    toast(r.pinned ? "champion pinned — auto-promotion paused" : "champion unpinned");
    await loadSpeciation(true);
  } catch (e) { toast("pin: " + e.message, true); }
}

async function spPromote(vid) {
  if (!spLineage) return;
  try {
    // Read { ok, message } directly so gauntlet failure notes on HTTP 400 are shown verbatim.
    const res = await fetch(apiBase() + "/v1/tools/" + encodeURIComponent(spLineage.name) + "/variants/" + encodeURIComponent(vid) + "/promote", { method: "POST", headers: headers(true), body: "{}" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.message ?? data?.error?.message ?? `HTTP ${res.status}`);
    toast(data.message);
    spVarId = vid;
    await loadSpeciation(true);
  } catch (e) { toast("promote: " + e.message, true); }
}

async function spRetire(vid) {
  if (!spLineage) return;
  try {
    await req("/v1/tools/" + encodeURIComponent(spLineage.name) + "/variants/" + encodeURIComponent(vid) + "/retire", { method: "POST", admin: true, body: {} });
    toast("retired " + vid);
    if (spVarId === vid) spVarId = spLineage.champion;
    await loadSpeciation(true);
  } catch (e) { toast("retire: " + e.message, true); }
}
