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
  modelResults.innerHTML = modelMatches.length ? modelMatches.map((m, i) => `<button type="button" class="model-option" role="option" aria-selected="false" data-model-index="${i}">${esc(m.id)}<small>${esc(m.owned_by || "router")} · ${m.context_window ? esc(kfmt(Number(m.context_window))) + " context" : "context unknown"}${caps(m) ? " · " + esc(caps(m)) : ""}</small></button>`).join("") : '<div class="model-hint" style="padding:12px">No matches. You can still enter a custom model ID.</div>';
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
function cmodelOptions(query) {
  const q = String(query || "").toLowerCase().trim();
  const flat = groupedModels([...LANE_IDS.map((id) => ({ id })), ...catalog])
    .flatMap(({ vendor, items }) => items.map((it) => ({ ...it, vendor })));
  return flat.filter((it) => !q || it.id.toLowerCase().includes(q) || it.name.toLowerCase().includes(q) || it.vendor.includes(q)).slice(0, 60);
}
function showCmodelMenu(query = "") {
  if (!cmodelMenu) return;
  cmodelItems = cmodelOptions(query);
  cmodelIndex = cmodelItems.findIndex((it) => it.id === modelInput.value.trim());
  cmodelMenu.innerHTML = cmodelItems.length ? cmodelItems.map((it, i) =>
    `<button type="button" class="cmodel-option" role="option" aria-selected="${i === cmodelIndex}" data-cmodel-index="${i}"><span>${esc(it.id)}</span><small>${esc(it.vendor)}</small></button>`).join("")
    : '<div class="cmodel-empty">No matches — custom IDs still work.</div>';
  cmodelMenu.hidden = false;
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
cmodelToggle?.addEventListener("mousedown", (e) => e.preventDefault());
cmodelToggle?.addEventListener("click", () => { cmodelMenu.hidden ? (modelInput.focus(), showCmodelMenu("")) : closeCmodelMenu(); });
cmodelMenu?.addEventListener("mousedown", (e) => e.preventDefault());
cmodelMenu?.addEventListener("click", (e) => { const b = e.target.closest("[data-cmodel-index]"); if (b) pickCmodel(Number(b.dataset.cmodelIndex)); });
modelInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeCmodelMenu(); return; }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (cmodelMenu.hidden) showCmodelMenu("");
    cmodelIndex = Math.min(cmodelItems.length - 1, Math.max(0, cmodelIndex + (e.key === "ArrowDown" ? 1 : -1)));
    cmodelMenu.querySelectorAll(".cmodel-option").forEach((el, i) => el.setAttribute("aria-selected", String(i === cmodelIndex)));
    cmodelMenu.children[cmodelIndex]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && !cmodelMenu.hidden && cmodelIndex >= 0) {
    e.preventDefault(); pickCmodel(cmodelIndex);
  }
});
document.addEventListener("click", (e) => { if (!e.target.closest(".cmodel-wrap")) closeCmodelMenu(); });
globalThis.refreshCmodelMenu = () => { if (cmodelMenu && !cmodelMenu.hidden) showCmodelMenu(""); };
