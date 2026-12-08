const modelInput = $("#pmodel"), modelResults = $("#model-results");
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
  modelResults.hidden = false; modelInput.setAttribute("aria-expanded", "true");
}
function closeModelResults() { modelResults.hidden = true; modelInput.setAttribute("aria-expanded", "false"); modelInput.removeAttribute("aria-activedescendant"); }
function chooseModel(index) {
  if (!modelMatches[index]) return;
  modelInput.value = modelMatches[index].id; saveParams(); updateModelHint(); modelInput.focus(); closeModelResults();
}
modelInput.addEventListener("focus", () => showModelResults(""));
modelInput.addEventListener("input", () => { updateModelHint(); showModelResults(modelInput.value); });
modelInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !modelResults.hidden) { closeModelResults(); e.stopPropagation(); }
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault(); if (modelResults.hidden) showModelResults("");
    if (!modelMatches.length) return;
    modelIndex = Math.max(0, Math.min(modelMatches.length - 1, modelIndex + (e.key === "ArrowDown" ? 1 : -1)));
    const options = $$("[role=option]", modelResults); options.forEach((el, i) => { el.setAttribute("aria-selected", String(i === modelIndex)); el.id = `model-option-${i}`; });
    modelInput.setAttribute("aria-activedescendant", `model-option-${modelIndex}`); options[modelIndex]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && !modelResults.hidden && modelIndex >= 0) { e.preventDefault(); chooseModel(modelIndex); }
});
modelResults.addEventListener("mousedown", (e) => e.preventDefault());
modelResults.addEventListener("click", (e) => { const option = e.target.closest("[data-model-index]"); if (option) chooseModel(Number(option.dataset.modelIndex)); });
for (const id of ["model-cap", "model-context"]) $("#" + id).addEventListener("change", () => showModelResults());
document.addEventListener("click", (e) => { if (!e.target.closest(".model-picker")) closeModelResults(); });
$(".model-picker").addEventListener("focusout", () => setTimeout(() => { if (!$(".model-picker").contains(document.activeElement)) closeModelResults(); }, 0));
for (const id of ["pmax", "pbudget-cap", "psys", "cinput"]) $("#" + id).addEventListener("input", updateModelHint);
updateModelHint();
