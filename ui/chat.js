// =====================================================================
// CHAT
// =====================================================================
const conv = store.get("chat", { messages: [] });
let attachments = [];
let chatCtl = null;
const PARAMS = ["pmodel", "ptemp", "pmax", "peffort", "psys", "pstream", "pauto", "ptop-p", "pfrequency-penalty", "ppresence-penalty", "prepetition-penalty", "ptop-k", "ptop-a", "pmin-p", "pseed", "pstop", "pformat", "plogit-bias", "pparallel-tools", "ptool-choice", "preasoning", "ptool-rounds", "pcontinue", "pcontinue-rounds", "ptext-size", "pcode-wrap", "pbudget-cap", "p-architect-temperature", "p-architect-rounds", "p-architect-max-tokens", "p-builder-max-tokens"];
let chatGeneration = 0;
let accentPref = store.get("accent") || "theme";
let densityPref = store.get("density") || "comfortable";
let reducedPref = Boolean(store.get("reduced"));
const ACCENTS = {
  theme: null,
  lime: { acc: "#c9ff4a", "acc-ink": "#0a1200", "acc-soft": "rgba(201, 255, 74, .12)", "acc-line": "rgba(201, 255, 74, .34)" },
  blue: { acc: "#7fc4ff", "acc-ink": "#05263d", "acc-soft": "rgba(127, 196, 255, .12)", "acc-line": "rgba(127, 196, 255, .34)" },
  ocean: { acc: "#66e4f1", "acc-ink": "#032027", "acc-soft": "rgba(102, 228, 241, .12)", "acc-line": "rgba(102, 228, 241, .34)" },
  violet: { acc: "#c3a6ff", "acc-ink": "#2d0f47", "acc-soft": "rgba(195, 166, 255, .12)", "acc-line": "rgba(195, 166, 255, .34)" },
  rose: { acc: "#f472b6", "acc-ink": "#4a044e", "acc-soft": "rgba(244, 114, 182, .12)", "acc-line": "rgba(244, 114, 182, .34)" },
};
function setTheme(pref) {
  themePref = pref; store.set("theme", themePref); paintTheme(); refreshAppearanceChips();
  toast("theme · " + themePref);
}
function setAccent(key) {
  accentPref = key; store.set("accent", key);
  const root = document.documentElement, a = ACCENTS[key];
  if (a) Object.entries(a).forEach(([k, v]) => root.style.setProperty("--" + k, v));
  else ["acc", "acc-ink", "acc-soft", "acc-line"].forEach((k) => root.style.removeProperty("--" + k));
  refreshAppearanceChips(); toast("accent · " + key);
}
function setDensity(key) {
  densityPref = key; store.set("density", key);
  const root = document.documentElement;
  if (key === "comfortable") root.removeAttribute("data-density");
  else root.dataset.density = key;
  refreshAppearanceChips();
}
function setReduced(on) {
  reducedPref = on;
  document.documentElement.dataset.reduced = on ? "1" : "0";
  store.set("reduced", on);
}
function refreshAppearanceChips() {
  $$("[data-theme]", side).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.theme === themePref)));
  $$("[data-accent]", side).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.accent === accentPref)));
  $$("[data-density]", side).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.density === densityPref)));
}
function applyStoredAppearance() {
  setAccent(accentPref);
  if (densityPref === "comfortable") document.documentElement.removeAttribute("data-density");
  else document.documentElement.dataset.density = densityPref;
  document.documentElement.dataset.reduced = reducedPref ? "1" : "0";
  $("#set-reduced").checked = reducedPref;
  refreshAppearanceChips();
}
function rgbOf(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [201, 255, 74];
}
function openSettings() {
  if (side.hidden && !$(".sheet.open")) rememberOverlayTrigger();
  closeSheets({ restoreFocus: false });
  globalThis.closeCommChannels?.(false);
  side.hidden = false;
  store.set("side", true);
  refreshOverlays();
  requestAnimationFrame(() => {
    side.classList.add("open");
    refreshOverlays();
  });
  prefillConnection();
  updateModelHint();
  refreshAppearanceChips();
  focusOverlay(side);
}
function closeSettings({ restoreFocus = true } = {}) {
  const wasOpen = !side.hidden;
  side.hidden = true;
  store.set("side", false);
  side.classList.remove("open");
  refreshOverlays();
  if (wasOpen && restoreFocus) restoreOverlayFocus();
}
function prefillConnection() {
  const c = creds();
  $("#set-curl").value = c.url; $("#set-ckey").value = c.key; $("#set-cadm").value = c.admin;
  $("#set-cstat").textContent = "";
}
function exportChat() {
  const blob = new Blob([JSON.stringify({ model: $("#pmodel").value, system: $("#psys").value, messages: conv.messages.map((m) => ({ ...wire(m), ...(m.reasoning_content ? { reasoning_content: m.reasoning_content } : {}) })) }, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `kono-chat-${Date.now()}.json`; a.click(); URL.revokeObjectURL(a.href);
}
function confirmDialog(msg, ok, label = "Clear all") {
  $("#dconfirm-msg").textContent = msg;
  $("#dconfirm-ok").textContent = label;
  const d = $("#dconfirm");
  d.showModal();
  d.addEventListener("close", () => { if (d.returnValue === "ok") ok(); }, { once: true });
}
function openChangelog() {
  const pre = $("#changelog-content"); pre.textContent = "Loading…";
  if (!$("#dchangelog").open) $("#dchangelog").showModal();
  fetch("/CHANGES.md", { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
    .then((t) => { pre.textContent = t; pre.scrollTop = 0; })
    .catch((e) => { pre.textContent = "Changelog unavailable: " + e.message; });
}
(function loadParams() {
  const saved = store.get("params", {});
  const p = saved && typeof saved === "object" ? saved : {};
  for (const id of PARAMS) {
    const el = $("#" + id), value = p[id] ?? KONO_CONFIG.chatParams[id];
    if (value === undefined || !el) continue;
    el.type === "checkbox" ? el.checked = value === true : el.value = String(value);
  }
  $("#ptempv").textContent = $("#ptemp").value;
  const modelList = $("#modellist");
  if (modelList && !modelList.options.length) modelList.innerHTML = KONO_CONFIG.models.lanes.map((id) => `<option value="${esc(id)}"></option>`).join("");
  applyChatPreferences();
  if (innerWidth <= 860 || store.get("side") === false) $("#side").hidden = true;
})();
function applyChatPreferences() {
  document.documentElement.dataset.chatSize = $("#ptext-size").value;
  document.documentElement.dataset.codeWrap = $("#pcode-wrap").checked ? "1" : "0";
}
function saveParams() {
  const p = {};
  for (const id of PARAMS) { const el = $("#" + id); p[id] = el.type === "checkbox" ? el.checked : el.value; }
  store.set("params", p);
  applyChatPreferences();
}
for (const id of PARAMS) {
  const el = $("#" + id);
  el.addEventListener("input", saveParams);
  el.addEventListener("change", saveParams);
}
$("#ptemp").addEventListener("input", () => $("#ptempv").textContent = $("#ptemp").value);
$("#p-reset-defaults").addEventListener("click", () => {
  for (const id of PARAMS) {
    const el = $("#" + id), value = KONO_CONFIG.chatParams[id];
    el.type === "checkbox" ? el.checked = value === true : el.value = String(value ?? "");
  }
  $("#ptempv").textContent = $("#ptemp").value;
  saveParams();
  if (typeof updateModelHint === "function") updateModelHint();
  toast("generation defaults restored");
});
$("#cside").onclick = () => { go("chat"); openSettings(); };

