function renderTools() {
  const q = $("#tfilter").value.trim().toLowerCase();
  let rows = toolList.filter((t) => {
    if (currentToolCat !== "all" && toolCategoryOf(t) !== currentToolCat) return false;
    if (q && ![t.name, t.kind, t.description, ...(t.aliases ?? [])].join(" ").toLowerCase().includes(q)) return false;
    return true;
  });

  const key = (t) => {
    const s = toolSkills[t.name];
    if (tsort.k === "calls") return s?.calls ?? -1;
    if (tsort.k === "competence") return s?.competence ?? -1;
    if (tsort.k === "p50") return s?.p50_ms ?? -1;
    if (tsort.k === "p95") return s?.p95_ms ?? -1;
    if (tsort.k === "repair") return s?.repair_rate ?? -1;
    return t[tsort.k] ?? t.name;
  };
  rows.sort((a, b) => { const x = key(a), y = key(b); return (typeof x === "number" ? x - y : String(x).localeCompare(String(y))) * tsort.d; });

  const t = toolTotals;
  $("#tkpis").innerHTML = [
    ["tools", t.tools], ["instrumented", t.instrumented], ["calls", t.calls],
    ["errors", t.errors], ["repairs", t.repairs], ["agent rounds", toolAgent.max_rounds]
  ].map(([k, v]) => `<div class="kpi"><b>${esc(v ?? "\u2014")}</b><span>${k}</span></div>`).join("")
    + `<div class="kpi"><b class="${toolEnabled ? "ok" : "no"}">${toolEnabled ? "on" : "off"}</b><span>${esc(toolPlane)}</span></div>`
    + `<div class="kpi"><b>${esc(toolAgent.auto_tools?.length ?? 0)}</b><span>auto tools</span></div>`;
  $("#tstat").textContent = `${rows.length}/${toolList.length} tools \u00b7 wire ${toolWire.flavor} \u00b7 ${toolEnabled ? "agent loop on" : "plane disabled"}`;
  if (ttabCur === "dashboard") renderToolDashboard();

  // Render Left Tool Items List
  const listEl = $("#tool-list-items");
  if (listEl) {
    listEl.innerHTML = rows.map((x) => {
      const s = toolSkills[x.name];
      const comp = s?.competence;
      const compClass = comp >= 0.8 ? "good" : comp < 0.5 ? "bad" : "mid";
      const isSel = activeTool && activeTool.name === x.name;
      return `<div class="tool-item-card ${isSel ? "active" : ""}" role="button" tabindex="0" aria-pressed="${isSel}" data-tool="${esc(x.name)}" style="--cat:var(${CAT_COLOR[toolCategoryOf(x)] ?? "--line"})">
        <div class="tool-item-header">
          <span class="tool-item-name">${esc(x.name)}</span>
          <div class="tool-item-badges">
            ${x.admin ? '<span class="badge adm" style="font-size:9px;padding:1px 4px">adm</span>' : ""}
            ${x.deterministic ? '<span class="badge" style="border-color:var(--ok);color:var(--ok);font-size:9px;padding:1px 4px">pure</span>' : ""}
            <span class="badge" style="font-size:9px;padding:1px 4px">${esc(x.kind)}</span>
          </div>
        </div>
        <div class="tool-item-desc">${esc(x.description || "")}</div>
        <div class="tool-item-meta">
          <span class="tool-comp-dot ${compClass}"></span>
          <span>${s ? pct(s.competence) : "untested"}</span>
          <span>·</span>
          <span>${s?.calls ?? 0} calls</span>
          ${s?.p50_ms ? `<span>·</span><span>${ms(s.p50_ms)}</span>` : ""}
        </div>
      </div>`;
    }).join("");
  }

  // Render complete registry table
  $("#ttb").innerHTML = rows.map((x) => {
    const s = toolSkills[x.name];
    const flags = [x.admin ? "admin" : "", x.deterministic ? "pure" : ""].filter(Boolean).join(" \u00b7 ");
    return `<tr class="click" data-tool="${esc(x.name)}">
      <td class="l t">${esc(x.name)}</td><td class="l">${esc(x.kind)}</td>
      <td class="${s?.calls ? "" : "no"}">${s?.calls ?? 0}</td>
      <td class="${s && s.competence < 0.5 ? "no" : ""}">${s ? pct(s.competence) : "\u2014"}</td>
      <td>${s ? ms(s.p50_ms) : "\u2014"}</td><td>${s ? ms(s.p95_ms) : "\u2014"}</td>
      <td class="${s && s.repair_rate > 0.25 ? "no" : ""}">${s ? pct(s.repair_rate) : "\u2014"}</td>
      <td class="l dim">${flags || "\u2014"}</td></tr>`;
  }).join("");

  if (!activeTool && rows.length) {
    renderActiveTool(rows[0]);
  } else if (activeTool) {
    const fresh = toolList.find((t) => t.name === activeTool.name);
    if (fresh) renderActiveTool(fresh);
  }
}

let lastToolRun = null;
async function runToolCall() {
  lastToolRun = null;
  const name = $("#trname").value.trim() || activeTool?.name;
  if (!name) { toast("name a tool first", true); return; }
  let args;
  // In form mode the live controls are the source of truth: whatever the
  // admin last typed (or an admin default override) is exactly what is sent.
  if (toolMode === "form" && activeTool) {
    args = collectFormValuesForSend(activeTool);
  } else {
    const raw = $("#trargs").value.trim();
    try { args = raw ? JSON.parse(raw) : {}; } catch { args = raw; }
  }
  const statEl = $("#trstat");
  statEl.innerHTML = `<span class="dim">running…</span>`;
  try {
    const d = await req("/v1/tools/execute", { method: "POST", admin: true, body: { name, arguments: args } });
    const r = d.results?.[0] ?? {};
    statEl.innerHTML = r.ok
      ? `<span class="badge" style="background:var(--acc-soft);color:var(--acc);border-color:var(--acc-line)">200 OK</span>
         <span class="wb-kpi-chip">${ms(r.ms)}</span>
         <span class="wb-kpi-chip">${esc(r.strategy)}</span>
         ${r.repairs?.length ? `<span class="wb-kpi-chip warn">${r.repairs.length} repair(s)</span>` : ""}
         <span class="wb-kpi-chip">${r.bytes ?? 0}B</span>`
      : `<span class="badge" style="background:rgba(255,111,125,.15);color:var(--bad);border-color:var(--bad)">${esc(r.code ?? "error")}</span>
         <span class="wb-kpi-chip">${ms(r.ms)}</span>`;
    
    const out = $("#trout");
    out.hidden = false;
    lastToolRun = r.ok ? r.result : { error: r.error, code: r.code, issues: r.issues ?? [] };
    const formatted = JSON.stringify(lastToolRun, null, 2);
    out.innerHTML = `<code>${highlightCode(formatted.slice(0, 40000), "json")}</code>`;
    loadTools();
  } catch (e) {
    statEl.innerHTML = `<span class="no">Error: ${esc(e.message)}</span>`;
    toast("execute: " + e.message, true);
  }
}

// Category tabs
$("#tool-cats")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-cat]");
  if (!btn) return;
  for (const b of $$("#tool-cats button")) b.classList.toggle("active", b === btn);
  currentToolCat = btn.dataset.cat;
  renderTools();
});

// Sidebar selection
function selectWorkbenchTool(card) {
  const tool = toolList.find((t) => t.name === card.dataset.tool);
  if (!tool) return;
  for (const c of $$("#tool-list-items .tool-item-card")) {
    c.classList.toggle("active", c === card);
    c.setAttribute("aria-pressed", String(c === card));
  }
  renderActiveTool(tool);
  if (matchMedia("(max-width: 860px)").matches) {
    $("#tool-workbench")?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }
}
$("#tool-list-items")?.addEventListener("click", (e) => {
  const card = e.target.closest("[data-tool]");
  if (card) selectWorkbenchTool(card);
});
$("#tool-list-items")?.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const card = e.target.closest("[data-tool]");
  if (card) { e.preventDefault(); selectWorkbenchTool(card); }
});

// Mode switch
$("#btn-mode-form")?.addEventListener("click", () => {
  toolMode = "form";
  $("#btn-mode-form").classList.add("active");
  $("#btn-mode-form").setAttribute("aria-pressed", "true");
  $("#btn-mode-raw").classList.remove("active");
  $("#btn-mode-raw").setAttribute("aria-pressed", "false");
  $("#tool-form-view").hidden = false;
  $("#tool-raw-view").hidden = true;
  if (activeTool) buildToolFormControls(activeTool);
});
$("#btn-mode-raw")?.addEventListener("click", () => {
  toolMode = "raw";
  $("#btn-mode-raw").classList.add("active");
  $("#btn-mode-raw").setAttribute("aria-pressed", "true");
  $("#btn-mode-form").classList.remove("active");
  $("#btn-mode-form").setAttribute("aria-pressed", "false");
  $("#tool-form-view").hidden = true;
  $("#tool-raw-view").hidden = false;
});

$("#wb-btn-example")?.addEventListener("click", () => loadExample(exIdx));
$("#btn-run-example")?.addEventListener("click", async () => {
  if (!activeTool) return;
  loadExample(exIdx);
  await runToolCall();
  if (lastToolRun) { exRuns.set(activeTool.name + "#" + exIdx, lastToolRun); renderExamples(activeTool); }
});

$("#wb-btn-reset")?.addEventListener("click", () => {
  if (!activeTool) return;
  $("#trargs").value = "{}";
  buildToolFormControls(activeTool);
});

$("#wb-btn-copyargs")?.addEventListener("click", () => {
  navigator.clipboard.writeText($("#trargs").value).then(() => toast("Arguments JSON copied"));
});

$("#btn-copy-out")?.addEventListener("click", () => {
  navigator.clipboard.writeText($("#trout").innerText).then(() => toast("Output copied"));
});

$("#btn-clear-out")?.addEventListener("click", () => {
  $("#trout").textContent = "(Output cleared)";
  $("#trstat").innerHTML = "";
});

$("#trargs").addEventListener("input", (e) => {
  try {
    JSON.parse(e.target.value);
    $("#json-valid-stat").textContent = "Valid JSON";
    $("#json-valid-stat").className = "dim";
  } catch (err) {
    $("#json-valid-stat").textContent = "Invalid JSON: " + err.message;
    $("#json-valid-stat").className = "no";
  }
});

$("#tfilter").oninput = renderTools;
$("#tflavor").onchange = loadTools;
$("#treload").onclick = loadTools;
$("#trgo").onclick = runToolCall;
$("#trargs").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runToolCall(); } });
$("#twire").onclick = () => {
  const n = toolWire.tools[0]?.functionDeclarations?.length ?? toolWire.tools.length;
  navigator.clipboard.writeText(JSON.stringify(toolWire.tools, null, 2)).then(() => toast(`${n} ${toolWire.flavor} declarations copied`));
};
$$("#v-tools th[data-k]").forEach((th) => th.onclick = () => { tsort = { k: th.dataset.k, d: tsort.k === th.dataset.k ? -tsort.d : 1 }; renderTools(); });
$("#ttb").onclick = (ev) => {
  const tr = ev.target.closest("tr[data-tool]");
  if (tr) {
    const tool = toolList.find((t) => t.name === tr.dataset.tool);
    if (tool) { showToolsTab("tools"); renderActiveTool(tool); $("#tool-workbench")?.scrollIntoView({ block: "start", behavior: "smooth" }); }
  }
};
