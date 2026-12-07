// =====================================================================
// UI v2 — theme, mobile shell, responsive tables, request progress
// =====================================================================
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;
const MQ_MOBILE = matchMedia("(max-width: 860px)");
const cvar = (n, f = "#888") => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || f;

// ---- theme ----
const THEME_SEQ = ["auto", "dark", "light", "ocean", "violet"];
let themePref = store.get("theme", "auto");
const themeResolved = (p) => p === "auto" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : p;
function paintTheme() {
  const r = themeResolved(themePref);
  document.documentElement.dataset.theme = r;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", r === "light" ? "#f5f7fa" : "#06070a");
  const use = document.querySelector("#thm use");
  if (use) use.setAttribute("href", themePref === "auto" ? "#i-auto" : r === "light" ? "#i-sun" : "#i-moon");
  const btn = $("#thm");
  if (btn) {
    btn.title = `Theme: ${themePref} (click to change)`;
    btn.setAttribute("aria-label", `Theme: ${themePref}`);
  }
  if (current === "lanes" && health) requestAnimationFrame(() => lanes(health));
}
function cycleTheme() {
  themePref = THEME_SEQ[(THEME_SEQ.indexOf(themePref) + 1) % THEME_SEQ.length];
  store.set("theme", themePref);
  paintTheme();
  toast(`theme · ${themePref}`);
}

// ---- request progress bar ----
const progBar = $("#prog");
const reqBase = req;
let inflight = 0, progTimer = 0;
req = (...args) => {
  inflight++;
  if (inflight === 1) progTimer = setTimeout(() => progBar.classList.add("on"), 240);
  return reqBase(...args).finally(() => {
    if (--inflight) return;
    clearTimeout(progTimer);
    progBar.classList.remove("on");
  });
};

// ---- view metadata (mobile sheet) ----
const VIEW_META = [
  ["chat", "Chat", "Stream completions", "#i-chat"],
  ["community", "Community", "Posts, votes and chat", "#i-users"],
  ["architect", "Architect", "Agentic admin tools", "#i-wand"],
  ["media", "Media", "Image generation", "#i-image"],
  ["plugins", "Plugins", "Mounted widgets", "#i-plug"],
  ["catalog", "Catalog", "Every routable model", "#i-grid"],
  ["lanes", "Lanes", "Live lane telemetry", "#i-pulse"],
  ["endpoints", "Endpoints", "Upstream pool", "#i-server"],
  ["tools", "Tools", "Executable tool plane", "#i-tool"],
  ["harvester", "Harvester", "Verify new keys", "#i-radar"],
  ["traces", "Traces", "Spans & flamegraphs", "#i-branch"],
  ["learning", "Learning", "Bandit, regret & calibration", "#i-sparkles"],
  ["ops", "Ops", "Probe · sync · resurrect", "#i-wrench"],
  ["source", "Source", "Read deployed files", "#i-file"],
  ["inspector", "Inspector", "Request log", "#i-terminal"],
];
$("#vgrid").innerHTML = VIEW_META.map(([v, name, desc, icon]) =>
  `<button class="vcard" data-go="${v}" aria-selected="false"><svg aria-hidden="true"><use href="${icon}"/></svg><b>${name}</b><small>${desc}</small></button>`
).join("");

// ---- overlays ----
const scrim = $("#scrim"), moreSheet = $("#more"), side = $("#side");
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let overlayReturnFocus = null;
function refreshOverlays() {
  const sideOpen = !side.hidden;
  scrim.classList.toggle("open", sideOpen || Boolean($(".sheet.open")));
  side.classList.toggle("open", sideOpen);
}
function rememberOverlayTrigger() {
  const a = document.activeElement;
  if (a && a !== document.body && !a.closest?.(".sheet, #side")) overlayReturnFocus = a;
}
function focusOverlay(el) {
  const target = el.querySelector("[autofocus]") || el.querySelector("[data-close]") || el.querySelector(FOCUSABLE) || el;
  target.focus?.({ preventScroll: true });
}
function restoreOverlayFocus() {
  const prev = overlayReturnFocus;
  overlayReturnFocus = null;
  if (prev?.isConnected && !prev.closest("[hidden]")) prev.focus?.({ preventScroll: true });
}
function openSheet(el) {
  if (!el) return;
  if (!$(".sheet.open") && side.hidden) rememberOverlayTrigger();
  closeSheets({ restoreFocus: false });
  globalThis.closeCommChannels?.(false);
  el.classList.add("open");
  el.setAttribute("aria-hidden", "false");
  refreshOverlays();
  focusOverlay(el);
}
function closeSheets({ restoreFocus = true } = {}) {
  wsWatch(false);
  // Every sheet openSheet() can open (all-views, tools drawer, app
  // builder, file actions) — not just moreSheet, or drawers stay open.
  let closed = false;
  for (const s of $$(".sheet.open")) { s.classList.remove("open"); s.setAttribute("aria-hidden", "true"); closed = true; }
  if (!side.hidden) { closeSettings({ restoreFocus: false }); closed = true; }
  refreshOverlays();
  if (closed && restoreFocus) restoreOverlayFocus();
}
for (const drawer of [appBuilderDrawer, chatToolsDrawer]) {
  drawer?.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) closeSheets(); });
}
scrim.onclick = closeSheets;
side.onclick = (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.closest("#model-results")) return;
  if (b.dataset.settingsTarget) {
    const target = document.getElementById(b.dataset.settingsTarget);
    target?.scrollIntoView({ behavior: REDUCED ? "auto" : "smooth", block: "start" });
    $$(".settings-nav button", side).forEach((item) => item.removeAttribute("aria-current"));
    b.setAttribute("aria-current", "location");
    return;
  }
  if (b.dataset.theme) { setTheme(b.dataset.theme); return; }
  if (b.dataset.accent) {
    if (b.dataset.accent === "custom") { accentPref = "custom"; store.set("accent", "custom"); refreshAppearanceChips(); return; }
    setAccent(b.dataset.accent); return;
  }
  if (b.dataset.density) { setDensity(b.dataset.density); return; }
  if (b.matches("[data-close], [data-close] *")) { closeSettings(); return; }
  if (b.id === "set-docs") { closeSettings(); window.open("/docs", "_blank", "noopener"); return; }
  if (b.id === "set-keys") { closeSettings(); openKeys(); return; }
  if (b.id === "set-changelog") { closeSettings(); openChangelog(); return; }
  if (b.id === "set-import-pick") { $("#set-import").click(); return; }
};
$("#set-reduced").addEventListener("input", (e) => setReduced(e.target.checked));
$("#set-accent").onchange = (e) => {
  const c = e.target.value; const [r, g, b] = rgbOf(c);
  const lum = (.2126 * r + .7152 * g + .0722 * b) / 255;
  accentPref = "custom"; store.set("accent", "custom");
  const root = document.documentElement;
  root.style.setProperty("--acc", c);
  root.style.setProperty("--acc-ink", lum > .55 ? "#0a1200" : "#ffffff");
  root.style.setProperty("--acc-soft", `rgba(${r}, ${g}, ${b}, .12)`);
  root.style.setProperty("--acc-line", `rgba(${r}, ${g}, ${b}, .34)`);
  refreshAppearanceChips(); toast("accent · custom");
};
$("#set-csave").onclick = async (e) => {
  e.preventDefault();
  store.set("creds", { url: $("#set-curl").value.trim(), key: $("#set-ckey").value.trim(), admin: $("#set-cadm").value.trim() });
  const st = $("#set-cstat"); st.textContent = "testing…"; st.className = "dim grow";
  try {
    // strict: probe the URL just saved as-is — a save test must not pass
    // by silently falling back to the page origin.
    await ping({ strict: true });
    const checks = [];
    try { await req("/v1/models", { strict: true }); checks.push("key ✓"); } catch (err) { checks.push("key ✗ " + err.message); }
    if (creds().admin) { try { await req("/v1/traces?limit=1", { admin: true, strict: true }); checks.push("admin ✓"); } catch (err) { checks.push("admin ✗ " + err.message); } }
    st.textContent = checks.join(" · ");
    st.className = checks.some((c) => c.includes("✗")) ? "no grow" : "ok grow";
    armArchitect();
  } catch (err) { st.textContent = err.message; st.className = "no grow"; }
};
$("#set-clear").onclick = () => { newChat(); closeSettings(); };
$("#set-clearall").onclick = () => confirmDialog("Clear all stored data — chats, settings, plugins and drafts cannot be recovered.", () => {
  for (const k of Object.keys(localStorage)) if (k.startsWith("nk.")) localStorage.removeItem(k);
  location.reload();
});
$("#set-import").onchange = (e) => {
  const file = e.target.files[0]; if (!file) return;
  const r = new FileReader();
  r.onload = (ev) => {
    try {
      const j = JSON.parse(ev.target.result);
      if (!j || !Array.isArray(j.messages)) throw new Error("not a chat export");
      conv.messages = j.messages.map((m) => wire(m));
      saveConv(); renderThread(); closeSettings(); toast("imported " + conv.messages.length + " messages");
    } catch (err) { toast("import failed: " + err.message, true); }
  };
  r.readAsText(file);
  e.target.value = "";
};
$("#bmore").onclick = () => openSheet(moreSheet);
$("#more").addEventListener("click", (e) => {
  if (e.target.closest("[data-close]")) { closeSheets(); return; }
  const b = e.target.closest("[data-go]");
  if (b) go(b.dataset.go);
});
$("#bnav").addEventListener("click", (e) => {
  const b = e.target.closest("[data-go]");
  if (!b) return;
  if (b.dataset.go === current) {
    const scroller = current === "chat" ? $("#thread") : $("#v-" + current);
    scroller?.scrollTo?.({ top: 0, behavior: REDUCED ? "auto" : "smooth" });
    return;
  }
  go(b.dataset.go);
});

