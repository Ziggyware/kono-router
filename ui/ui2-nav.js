// ---- navigation sync + view transitions ----
const PRIMARY = new Set(["chat", "media", "tools", "traces"]);
const navEl = $("#nav");
const navFit = () => navEl.classList.toggle("overflowing", navEl.scrollWidth > navEl.clientWidth + 1);
function syncNav() {
  for (const b of $$("#bnav [data-go]")) b.setAttribute("aria-selected", String(b.dataset.go === current));
  navEl.querySelector(`[data-v="${current}"]`)?.scrollIntoView({ block: "nearest", inline: "center" });
  const vt = $("#vtitle");
  if (vt) vt.textContent = VIEW_META.find((m) => m[0] === current)?.[1] ?? "";
  navFit();
  const more = $("#bmore");
  if (more) more.setAttribute("aria-selected", String(!PRIMARY.has(current)));
  const brand = $("#brand");
  if (brand) { if (current === "chat") brand.setAttribute("aria-current", "page"); else brand.removeAttribute("aria-current"); }
  for (const c of $$("#vgrid [data-go]")) c.setAttribute("aria-selected", String(c.dataset.go === current));
  if (typeof wsp !== "undefined") {
    document.body.classList.toggle("wsp-mobile-open", Boolean(wsp.open && wspIsMobile() && current === "chat"));
    globalThis.wspKit?.sync?.();
  }
}
const goBase = go;
let booted = false, vt = null;
// A hidden document cannot run a view transition: it rejects ready/finished with
// "InvalidStateError: Transition was aborted ... Document hidden".
const canVT = () => !REDUCED && !MQ_MOBILE.matches && !document.hidden && typeof document.startViewTransition === "function";
go = (v) => {
  const settle = () => {
    goBase(v);
    syncNav();
    requestAnimationFrame(() => { annotate(document); jumpState(); });
  };
  if ($(".sheet.open")) closeSheets({ restoreFocus: false });
  else refreshOverlays();
  if (booted && !vt && canVT()) {
    // A second transition started mid-flight would drop this one's callback.
    try {
      const t = (vt = document.startViewTransition(settle));
      // Every transition promise gets a rejection handler: `ready` and
      // `updateCallbackDone` reject (unhandled) when the page is hidden or a
      // newer transition skips this one, even though the DOM update still ran.
      const free = () => { if (vt === t) vt = null; };
      t.ready?.catch(() => {});
      t.updateCallbackDone?.catch(() => {});
      t.finished.then(free, free);
      booted = true;
      return;
    } catch { vt = null; }
  }
  booted = true;
  settle();
};

// ---- brand / home button ----
// Native href="/" would reload the app on every click. Handle primary clicks through
// the router; leave modified / middle clicks alone so open-in-new-tab still works.
$("#brand")?.addEventListener("click", (e) => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  palClose();
  closeSheets({ restoreFocus: false });
  if (current !== "chat") { go("chat"); return; }
  // Already on Chat: leave an immersive mobile Studio tab first, then scroll home.
  if (typeof wsp !== "undefined" && wsp.open && wspIsMobile() && wsp.mtab !== "chat") {
    globalThis.wspKit?.tab?.("chat");
    return;
  }
  if (threadEl && threadEl.scrollTop > 4) {
    threadEl.scrollTo({ top: 0, behavior: REDUCED ? "auto" : "smooth" });
  } else if (matchMedia("(hover: hover)").matches) {
    $("#cinput")?.focus({ preventScroll: true });
  }
});

// ---- responsive tables: label every cell with its column ----
function annotate(root) {
  for (const t of root.querySelectorAll("table")) {
    if (t.closest(".md")) continue;
    const heads = [...t.querySelectorAll("thead th")].map((th) => th.textContent.trim());
    if (!heads.length) continue;
    t.classList.add("resp");
    for (const tr of t.querySelectorAll("tbody tr")) {
      if (tr.querySelector("td[colspan], th[colspan]")) continue;
      [...tr.children].forEach((td, i) => {
        if (td.tagName === "TD" && heads[i]) td.dataset.label = heads[i];
      });
    }
  }
}
let scanQueued = false;
new MutationObserver((recs) => {
  if (scanQueued) return;
  let hit = false;
  for (const r of recs) {
    for (const n of r.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.matches?.("tr, table, tbody, thead") || n.querySelector?.("table, tr")) { hit = true; break; }
    }
    if (hit) break;
  }
  if (!hit) return;
  scanQueued = true;
  requestAnimationFrame(() => { scanQueued = false; annotate(document); });
}).observe(document.body, { childList: true, subtree: true });

// ---- chat: empty state, jump to bottom ----
const threadEl = $("#thread"), jumpBtn = $("#jump");
$("#welcome").addEventListener("click", (e) => {
  const b = e.target.closest("[data-p]");
  if (!b) return;
  const inp = $("#cinput");
  inp.value = b.dataset.p;
  autosize(inp);
  inp.focus();
  sendChat();
});
function jumpState() {
  const gap = threadEl.scrollHeight - threadEl.scrollTop - threadEl.clientHeight;
  jumpBtn.classList.toggle("show", gap > 240);
}
threadEl.addEventListener("scroll", jumpState, { passive: true });
jumpBtn.onclick = () => {
  // Instant exact-bottom pin, never smooth: a smooth jump toward a
  // still-growing thread lands offset above the newest event.
  if (typeof pinThreadToBottom === "function") pinThreadToBottom(true);
  else threadEl.scrollTop = Math.max(0, threadEl.scrollHeight - threadEl.clientHeight);
  jumpBtn.classList.remove("show");
};
new MutationObserver(jumpState).observe(threadEl, { childList: true, subtree: true });

// ---- keyboard ----
function openKeys() {
  const k = $("#dkeys");
  if (typeof k.showModal === "function") k.showModal();
  else k.setAttribute("open", "");
}
function activeCustomOverlay() {
  return $(".sheet-full.open") || $(".sheet.open") || (!side.hidden ? side : null);
}
function trapOverlayTab(e) {
  const box = activeCustomOverlay();
  if (!box || $("dialog[open]") || !$("#pal").hidden) return;
  const anp = $("#ai-notch-panel");
  if (anp && !anp.hidden && anp.contains(document.activeElement)) return; // auxiliary popover above sheets
  const items = [...box.querySelectorAll(FOCUSABLE)].filter((el) => !el.hidden && !el.closest("[hidden]") && el.getClientRects().length > 0);
  if (!items.length) { e.preventDefault(); box.focus?.({ preventScroll: true }); return; }
  const idx = items.indexOf(document.activeElement);
  if (e.shiftKey && idx <= 0) { e.preventDefault(); items[items.length - 1].focus(); }
  else if (!e.shiftKey && (idx === -1 || idx === items.length - 1)) { e.preventDefault(); items[0].focus(); }
}
addEventListener("keydown", (e) => {
  // Escape works from inside inputs too (textarea/select in a drawer or Settings).
  if (e.key === "Escape") {
    if ($("dialog[open]")) return; // native <dialog> handles its own Escape
    if (!$("#pal").hidden) { palClose(); e.preventDefault(); return; }
    if (!$("#ai-notch-panel").hidden) { closeNotch(); e.preventDefault(); return; }
    if ($(".sheet.open") || !side.hidden) { closeSheets(); e.preventDefault(); }
    return;
  }
  if (e.key === "Tab") { trapOverlayTab(e); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // Roving focus + arrow keys for ARIA tablists (Tools).
  const tab = e.target.closest?.('[role="tab"]');
  if (tab && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')].filter((t) => !t.disabled && !t.hidden);
    const i = tabs.indexOf(tab);
    if (i >= 0 && tabs.length > 1) {
      const next = e.key === "Home" ? tabs[0] : e.key === "End" ? tabs[tabs.length - 1]
        : tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
      e.preventDefault();
      next.focus();
      next.click();
      return;
    }
  }
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (e.key === "?") { e.preventDefault(); openKeys(); }
});

// ---- palette commands ----
cmd("toggle theme", () => cycleTheme(), "ui");
cmd("keyboard shortcuts", () => openKeys(), "help");
cmd("new chat", () => { go("chat"); newChat(); }, "chat");
cmd("app builder studio", () => openAppBuilder(), "builder");
cmd("tools workbench", () => go("tools"), "tools");
cmd("all views", () => openSheet(moreSheet), "nav");

