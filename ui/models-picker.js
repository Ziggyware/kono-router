// The model browser in Settings is driven by the composer #cmodel — the
// single model source. There is no #pmodel anymore: picking a result sets
// #cmodel (persisted under the "cmodel" store key, not a PARAM) and the
// capability/context filters narrow the list. The results list is a plain
// browser, not a dropdown anchored to the input, so there is no
// focus/keydown/aria-expanded wiring.
const modelInput = $("#cmodel"), modelResults = $("#model-results");
modelInput.value = store.get("cmodel", modelInput.value || KONO_CONFIG.models.auto);
let modelMatches = [], modelIndex = -1, modelSearch = "";
function showModelResults(query = modelSearch) {
  modelSearch = query;
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const capability = $("#model-cap").value, minimum = Number($("#model-context").value);
  const unique = new Map();
  for (const m of catalog) {
    if (!m.id || /^kono-image/i.test(m.id)) continue;
    if (capability && !caps(m).split(" ").includes(capability)) continue;
    const context = Number(m.context_window) || 0;
    if (context < minimum) continue;
    const search = `${m.id} ${m.owned_by || ""} ${caps(m)} ${context} ${context ? kfmt(context) + " " + Math.round(context / 1000) + "k" : ""}`.toLowerCase();
    if (!words.every((w) => search.includes(w))) continue;
    if (!unique.has(m.id)) unique.set(m.id, m);
  }
  modelMatches = [...unique.values()].slice(0, 80);
  modelIndex = -1;
  modelResults.innerHTML = modelMatches.length ? modelMatches.map((m, i) => `<button type="button" class="model-option" role="option" aria-selected="false" data-model-index="${i}">${esc(m.id)}<small>${esc(m.owned_by || "router")} · ${m.context_window ? esc(kfmt(Number(m.context_window))) + " context" : "context unknown"}${caps(m) ? " · " + esc(caps(m)) : ""}</small></button>`).join("") : '<div class="model-hint" style="padding:4px">No matches. You can still enter a custom model ID.</div>';
  modelResults.hidden = false;
}
function closeModelResults() { modelResults.hidden = true; }
function chooseModel(index) {
  if (!modelMatches[index]) return;
  modelInput.value = modelMatches[index].id;
  store.set("cmodel", modelInput.value);
  updateModelHint();
  modelInput.focus();
  closeModelResults();
}
modelInput.addEventListener("focus", () => { showModelResults(""); showCmodelMenu(""); });
modelInput.addEventListener("click", () => showCmodelMenu(""));
modelInput.addEventListener("input", () => { store.set("cmodel", modelInput.value); updateModelHint(); showModelResults(modelInput.value); showCmodelMenu(modelInput.value); });
modelResults.addEventListener("mousedown", (e) => e.preventDefault());
modelResults.addEventListener("click", (e) => { const option = e.target.closest("[data-model-index]"); if (option) chooseModel(Number(option.dataset.modelIndex)); });
for (const id of ["model-cap", "model-context"]) $("#" + id).addEventListener("change", () => showModelResults());
document.addEventListener("click", (e) => { if (!e.target.closest(".model-picker")) closeModelResults(); });
for (const id of ["pmax", "psys", "cinput"]) $("#" + id).addEventListener("input", updateModelHint);
updateModelHint();

// Custom composer dropdown: native datalist popup does not reliably show
// (filtered by current value / unsupported showPicker), so render our own.
const cmodelMenu = $("#cmodel-menu"), cmodelToggle = $("#cmodel-toggle");
let cmodelItems = [], cmodelIndex = -1;
let cmodelSort = store.get("cmodelSort", "balanced");
let cmodelWeights = { ...MODEL_WEIGHT_PRESETS.balanced, ...(store.get("cmodelWeights", {}) || {}) };
const LANE_DESC = { "free:auto": "router picks", "free:fast": "lowest latency", "free:smart": "best quality", "free:code": "coding", "free:reasoning": "reasoning" };
function cmodelMetaLine(it) {
  if (it.vendor === LANE_GROUP) return `lane · ${LANE_DESC[it.id] || "virtual lane"}`;
  const m = it.meta ?? {}, parts = [it.vendor];
  if (m.keyAccess) parts.push("key access");
  if (m.context) parts.push(kfmt(m.context) + " ctx");
  if (m.iq) parts.push("IQ " + m.iq.toFixed(2));
  if (m.ttft) parts.push(Math.round(m.ttft) + "ms TTFT");
  if (m.tps) parts.push(Math.round(m.tps) + " tok/s");
  if (m.reliability) parts.push(Math.round(m.reliability * 100) + "% reliable");
  if (m.endpoints > 1) parts.push(m.endpoints + " endpoints");
  const c = [m.reasoning && "reasoning", m.vision && "vision", m.coding && "coding", m.tools > 0 && "tools"].filter(Boolean);
  if (c.length) parts.push(c.join(" · "));
  return parts.join(" · ");
}
function cmodelOptions(query) {
  const q = String(query || "").toLowerCase().trim();
  const flat = groupedModels([...LANE_IDS.map((id) => ({ id })), ...catalog])
    .flatMap(({ vendor, items }) => items.map((it) => ({ ...it, vendor })));
  const hits = flat.filter((it) => !q || it.id.toLowerCase().includes(q) || it.name.toLowerCase().includes(q) || it.vendor.includes(q));
  // Lanes stay pinned first in lane order; paid/key-access provider
  // models lead real models, best weighted score first within tier.
  const lanes = hits.filter((it) => it.vendor === LANE_GROUP);
  const rest = hits.filter((it) => it.vendor !== LANE_GROUP)
    .map((it) => ({ ...it, score: modelScore(it.meta, cmodelWeights) }))
    .sort((a, b) => Number(Boolean(b.meta?.keyAccess)) - Number(Boolean(a.meta?.keyAccess))
      || b.score - a.score || a.id.localeCompare(b.id));
  return [...lanes, ...rest].slice(0, 60);
}
function cmodelSortBar() {
  const opts = Object.keys(MODEL_WEIGHT_PRESETS).map((k) =>
    `<option value="${k}"${k === cmodelSort ? " selected" : ""}>${k}</option>`).join("") +
    `<option value="custom"${cmodelSort === "custom" ? " selected" : ""}>custom weights</option>`;
  const sliders = ["quality", "speed", "context", "reliability"].map((k) =>
    `<label class="cmodel-w"><span>${k}</span><input type="range" min="0" max="5" step="1" value="${cmodelWeights[k] ?? 0}" data-cmodel-weight="${k}" aria-label="${k} weight"><b>${cmodelWeights[k] ?? 0}</b></label>`).join("");
  return `<div class="cmodel-sort"><label class="cmodel-sort-sel"><span>sort</span><select id="cmodel-sort" aria-label="Sort models">${opts}</select></label>${sliders}</div>`;
}
function alignCmodelMenu() {
  // Menu left edge aligns with the combobox field (input+toggle), never the
  // "model" label; width at least the field, wider for metadata, clamped
  // inside the viewport.
  const field = modelInput.closest(".cmodel-field") || modelInput;
  const r = field.getBoundingClientRect();
  const width = Math.min(Math.max(r.width, 440), innerWidth - 8);
  cmodelMenu.style.width = width + "px";
  cmodelMenu.style.left = Math.min(0, innerWidth - 4 - (r.left + width)) + "px";
}
function showCmodelMenu(query = "") {
  if (!cmodelMenu) return;
  cmodelItems = cmodelOptions(query);
  cmodelIndex = cmodelItems.findIndex((it) => it.id === modelInput.value.trim());
  const options = cmodelItems.length ? cmodelItems.map((it, i) =>
    `<button type="button" class="cmodel-option" role="option" aria-selected="${i === cmodelIndex}" data-cmodel-index="${i}"><span class="cmodel-id">${esc(it.id)}${it.score ? `<b class="cmodel-score">${Math.round(it.score * 100)}</b>` : ""}</span><small>${esc(cmodelMetaLine(it))}</small></button>`).join("")
    : '<div class="cmodel-empty">No matches — custom IDs still work.</div>';
  const sortBar = cmodelMenu.querySelector(".cmodel-sort");
  const optionsBox = cmodelMenu.querySelector(".cmodel-options");
  if (sortBar && optionsBox) {
    // Update in place: replacing the sort bar on every slider tick
    // destroyed the slider being dragged (focus restore cannot restore
    // a pointer drag). Sync values onto the live nodes instead; the
    // active slider already holds the value that triggered this render.
    const sel = sortBar.querySelector("#cmodel-sort");
    if (sel && sel.value !== cmodelSort) sel.value = cmodelSort;
    for (const slider of sortBar.querySelectorAll("[data-cmodel-weight]")) {
      const v = String(cmodelWeights[slider.dataset.cmodelWeight] ?? 0);
      if (slider !== document.activeElement && slider.value !== v) slider.value = v;
      const b = slider.closest("label")?.querySelector("b");
      if (b) b.textContent = slider.value;
    }
    optionsBox.innerHTML = options;
  } else {
    cmodelMenu.innerHTML = cmodelSortBar() + `<div class="cmodel-options" data-view-state-key="cmodel-options">${options}</div>`;
  }
  // Rendered weights are the source of truth here (preset, palette and
  // slider input all update cmodelWeights before rendering), so tracked
  // slider state follows them instead of fighting intentional changes.
  globalThis.konoViewState?.acceptControls?.(cmodelMenu);
  cmodelMenu.hidden = false;
  alignCmodelMenu();
  modelInput.setAttribute("aria-expanded", "true");
  cmodelToggle?.setAttribute("aria-expanded", "true");
}
function closeCmodelMenu() {
  if (!cmodelMenu) return;
  cmodelMenu.hidden = true;
  modelInput.setAttribute("aria-expanded", "false");
  cmodelToggle?.setAttribute("aria-expanded", "false");
}
function pickCmodel(index) {
  const it = cmodelItems[index];
  if (!it) return;
  modelInput.value = it.id;
  store.set("cmodel", it.id);
  updateModelHint();
  closeCmodelMenu();
  modelInput.focus();
}
cmodelMenu?.addEventListener("input", (e) => {
  const sel = e.target.closest("#cmodel-sort"), slider = e.target.closest("[data-cmodel-weight]");
  if (sel) {
    cmodelSort = sel.value; store.set("cmodelSort", cmodelSort);
    if (MODEL_WEIGHT_PRESETS[cmodelSort]) { cmodelWeights = { ...MODEL_WEIGHT_PRESETS[cmodelSort] }; store.set("cmodelWeights", cmodelWeights); }
    showCmodelMenu(modelInput.value === cmodelItems[cmodelIndex]?.id ? "" : modelInput.value);
  } else if (slider) {
    cmodelWeights[slider.dataset.cmodelWeight] = Number(slider.value);
    cmodelSort = "custom"; store.set("cmodelSort", cmodelSort); store.set("cmodelWeights", cmodelWeights);
    showCmodelMenu("");
    cmodelMenu.querySelector(`[data-cmodel-weight="${slider.dataset.cmodelWeight}"]`)?.focus();
  }
});
cmodelToggle?.addEventListener("mousedown", (e) => e.preventDefault());
cmodelToggle?.addEventListener("click", () => { cmodelMenu.hidden ? (modelInput.focus(), showCmodelMenu("")) : closeCmodelMenu(); });
// Keep focus in the combobox when picking an option, but never block
// native slider drag / select interaction in the sort bar.
cmodelMenu?.addEventListener("mousedown", (e) => {
  if (e.target.closest(".cmodel-option")) e.preventDefault();
});
cmodelMenu?.addEventListener("click", (e) => { const b = e.target.closest("[data-cmodel-index]"); if (b) pickCmodel(Number(b.dataset.cmodelIndex)); });
modelInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeCmodelMenu(); return; }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (cmodelMenu.hidden) showCmodelMenu("");
    cmodelIndex = Math.min(cmodelItems.length - 1, Math.max(0, cmodelIndex + (e.key === "ArrowDown" ? 1 : -1)));
    cmodelMenu.querySelectorAll(".cmodel-option").forEach((el, i) => el.setAttribute("aria-selected", String(i === cmodelIndex)));
    cmodelMenu.querySelectorAll('.cmodel-option')[cmodelIndex]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && !cmodelMenu.hidden && cmodelIndex >= 0) {
    e.preventDefault(); pickCmodel(cmodelIndex);
  }
});
document.addEventListener("click", (e) => { if (!e.target.closest(".cmodel-wrap")) closeCmodelMenu(); });
globalThis.refreshCmodelMenu = () => { if (cmodelMenu && !cmodelMenu.hidden) showCmodelMenu(""); };
