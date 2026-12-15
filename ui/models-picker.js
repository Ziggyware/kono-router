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
modelInput.addEventListener("focus", () => showModelResults(""));
modelInput.addEventListener("click", () => { try { modelInput.showPicker?.(); } catch { /* datalist popup unsupported; settings browser still works */ } });
modelInput.addEventListener("input", () => { store.set("cmodel", modelInput.value); updateModelHint(); showModelResults(modelInput.value); });
modelResults.addEventListener("mousedown", (e) => e.preventDefault());
modelResults.addEventListener("click", (e) => { const option = e.target.closest("[data-model-index]"); if (option) chooseModel(Number(option.dataset.modelIndex)); });
for (const id of ["model-cap", "model-context"]) $("#" + id).addEventListener("change", () => showModelResults());
document.addEventListener("click", (e) => { if (!e.target.closest(".model-picker")) closeModelResults(); });
for (const id of ["pmax", "psys", "cinput"]) $("#" + id).addEventListener("input", updateModelHint);
updateModelHint();
