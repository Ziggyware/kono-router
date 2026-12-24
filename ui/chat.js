// =====================================================================
// CHAT
// =====================================================================
let conv = store.get("chat", { messages: [] }); // active mirror; see chat-conversations.js
let attachments = [];
let chatCtl = null;
const PARAMS = ["ptemp", "pmax", "peffort", "psys", "pstream", "pauto", "ptop-p", "pfrequency-penalty", "ppresence-penalty", "prepetition-penalty", "ptop-k", "ptop-a", "pmin-p", "pseed", "pstop", "pformat", "plogit-bias", "pparallel-tools", "ptool-choice", "preasoning", "pwork-style", "pkeep-working", "pverify", "pshow-me", "pcode-wrap", "p-builder-temperature", "p-builder-max-tokens", "prunner", "plearning", "pworkspace-rag", "ppreamble", "ptests", "pauto-fix", "pimage-size", "pimage-count"];
let chatGeneration = 0;
let densityPref = store.get("density") === "compact" ? "compact" : "comfortable";
let reducedPref = store.get("reduced") === true;
function setTheme(pref) {
  themePref = pref; store.set("theme", themePref); paintTheme(); refreshAppearanceChips();
  toast("theme · " + themePref);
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
  $$("[data-density]", side).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.density === densityPref)));
}
function applyStoredAppearance() {
  if (densityPref === "comfortable") document.documentElement.removeAttribute("data-density");
  else document.documentElement.dataset.density = densityPref;
  document.documentElement.dataset.reduced = reducedPref ? "1" : "0";
  $("#set-reduced").checked = reducedPref;
  refreshAppearanceChips();
}
function openSettings() {
  if (side.hidden && !$(".sheet.open")) rememberOverlayTrigger();
  closeSheets({ restoreFocus: false });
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
  globalThis.dispatchEvent?.(new Event("kono-settings-open"));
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
  const blob = new Blob([JSON.stringify({ model: $("#cmodel").value, system: $("#psys").value, messages: conv.messages.map((m) => ({ ...wire(m), ...(m.reasoning_content ? { reasoning_content: m.reasoning_content } : {}) })) }, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `kono-chat-${Date.now()}.json`; a.click(); URL.revokeObjectURL(a.href);
}
function confirmDialog(msg, ok, label = "Clear all") {
  $("#dconfirm-msg").textContent = msg;
  $("#dconfirm-ok").textContent = label;
  const d = $("#dconfirm");
  // returnValue persists across opens: a stale "ok" from an earlier dialog
  // (or an Esc that leaves it set) must never fire this callback, and a
  // still-open dialog makes showModal() throw, silently eating the action
  // (this ate file deletes). Reset, close any open instance, wire explicit
  // button handlers instead of relying on form-method=dialog values alone.
  if (d.open) d.close("cancel");
  d.returnValue = "";
  let settled = false;
  const finish = (value) => { if (settled) return; settled = true; if (value === "ok") ok(); };
  $("#dconfirm-ok").onclick = (e) => { e.preventDefault(); d.close("ok"); };
  d.querySelector('button[value="cancel"]').onclick = (e) => { e.preventDefault(); d.close("cancel"); };
  d.addEventListener("close", () => finish(d.returnValue), { once: true });
  d.showModal();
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
  const p = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  if (p["p-builder-temperature"] === undefined && p["p-architect-temperature"] !== undefined) p["p-builder-temperature"] = p["p-architect-temperature"];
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
  document.documentElement.dataset.codeWrap = $("#pcode-wrap").checked ? "1" : "0";
}
let prevAutoFix = $("#pauto-fix")?.checked ?? true;
function saveParams() {
  const p = {};
  for (const id of PARAMS) { const el = $("#" + id); if (!el) continue; p[id] = el.type === "checkbox" ? el.checked : el.value; }
  store.set("params", p);
  applyChatPreferences();
  if (typeof wsp === "object" && p["pauto-fix"] !== undefined) {
    const now = Boolean(p["pauto-fix"]);
    wsp.autofix = now;
    store.set("wsp.autofix", now);
    // Enabling via Settings evaluates existing errors right away (what the
    // old workspace-kit duplicate used to do — the Settings toggle is now
    // the only auto-fix control).
    if (prevAutoFix === false && now && typeof wsp === "object") {
      wsp.fixSig = "";
      wsp.autoChain = 0;
      wsp.chainWarned = false;
      if (typeof wspConBadge === "function") wspConBadge();
    }
    prevAutoFix = now;
  }
  // Behavior selects / mode summary stay live on any param change.
  if (typeof renderModePicker === "function") renderModePicker();
  if (typeof syncShowMeToPreferences === "function") syncShowMeToPreferences();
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
  // Intentional reset: tracked slider/cursor state follows the defaults
  // instead of restoring pre-reset values on the next view update.
  globalThis.konoViewState?.acceptAll($("#side"));
  globalThis.konoControlSyncAll?.();
  saveParams();
  if (typeof updateModelHint === "function") updateModelHint();
  toast("generation defaults restored");
});
$("#cside").onclick = () => { go("chat"); openSettings(); };

