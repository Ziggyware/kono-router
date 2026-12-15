// ---- workspace intelligence -------------------------------------------------
// A read-only analysis pass over the real workspace: structure,
// endpoints, dependencies, tests, loose ends, and a checklist of the
// things a healthy project has. Everything shown is computed from the
// files themselves — no invented grades.
async function analyzeWorkspace() {
  const box = $("#ws-intel");
  const stat = $("#ws-intel-stat");
  if (!box) return;
  stat.textContent = "analyzing…";
  try {
    const list = await wsExec("fs_list", { limit: 200 });
    const files = list.files ?? [];
    wsFiles = files;
    diffWsFiles(files);
    const readable = files.filter((file) => !/\.(png|jpe?g|gif|webp|ico|woff2?|mp4|zip|pdf)$/i.test(file.path) && file.bytes <= 256000).slice(0, 40);
    const contents = new Map();
    for (const file of readable) {
      try { const r = await wsExec("fs_read", { path: file.path }); if (!r.binary && typeof r.content === "string") contents.set(file.path, r.content); } catch { /* skip unreadable */ }
    }
    const folders = new Set(files.map((file) => file.path.split("/").slice(0, -1).join("/")).filter(Boolean));
    const endpoints = [];
    const epRe = /\b(get|post|put|delete|patch)\(\s*["'`]([^"'`\s]+)["'`]/gi;
    const fetchRe = /fetch\(\s*["'`](\/[^"'`\s]+)["'`]/g;
    for (const text of contents.values()) {
      let m;
      while ((m = epRe.exec(text))) endpoints.push(m[1].toUpperCase() + " " + m[2]);
      while ((m = fetchRe.exec(text))) endpoints.push("CALL " + m[1]);
      epRe.lastIndex = 0; fetchRe.lastIndex = 0;
    }
    let deps = [];
    if (contents.has("package.json")) {
      try { const pkg = JSON.parse(contents.get("package.json")); deps = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]; } catch { /* fall through to import scan */ }
    }
    if (!deps.length) {
      const found = new Set();
      const impRe = /(?:from|import)\s+["']([^"'.][^"']*)["']/g;
      for (const text of contents.values()) { let m; while ((m = impRe.exec(text))) found.add(m[1].startsWith("@") ? m[1].split("/").slice(0, 2).join("/") : m[1].split("/")[0]); impRe.lastIndex = 0; }
      deps = [...found].slice(0, 24);
    }
    const tests = files.filter((file) => /(^|\/)(tests?|__tests__)\//i.test(file.path) || /\.(test|spec)\.[a-z]+$/i.test(file.path));
    let todoCount = 0;
    try { const g = await wsExec("fs_grep", { pattern: "TODO|FIXME", limit: 200 }); todoCount = g.count ?? 0; } catch { /* optional */ }
    const has = (re) => files.some((file) => re.test(file.path));
    const checks = [
      ["files in the workspace", files.length > 0],
      ["README present", has(/readme\.md$/i)],
      ["project manifest (package.json / deno.json)", has(/(package|deno)\.json$/i)],
      ["tests present", tests.length > 0],
      ["builder config recorded (.appbuilder/config.json)", has(/\.appbuilder\/config\.json$/)],
      ["architecture decisions recorded (docs/adr/)", has(/^docs\/adr\//)],
    ];
    const passed = checks.filter((c) => c[1]).length;
    const chip = (label, val) => `<span class="wb-kpi-chip">${label}: <b>${val}</b></span>`;
    const epShown = endpoints.slice(0, 12).map((e) => `<div style="font-family:ui-monospace,monospace;font-size:11px">${esc(e)}</div>`).join("");
    box.innerHTML = `
      <div style="display:flex;flex-wrap:wrap;gap:4px;margin-bottom:8px">${chip("files", files.length)}${chip("folders", folders.size)}${chip("endpoints", endpoints.length)}${chip("dependencies", deps.length)}${chip("test files", tests.length)}${chip("TODO/FIXME", todoCount)}${chip("checklist", passed + "/" + checks.length)}</div>
      <div style="display:grid;gap:2px;margin-bottom:8px">${checks.map((c) => `<div style="font-size:12px" class="${c[1] ? "" : "dim"}">${c[1] ? "✓" : "✗"} ${esc(c[0])}</div>`).join("")}</div>
      ${endpoints.length ? `<div class="lbl" style="margin-bottom:4px">Endpoints</div>${epShown}${endpoints.length > 12 ? `<div class="dim" style="font-size:11px">+${endpoints.length - 12} more</div>` : ""}` : ""}
      ${deps.length ? `<div class="lbl" style="margin:8px 0 4px">Dependencies</div><div style="font-size:12px">${deps.map((d) => esc(d)).join(" · ")}</div>` : ""}
      ${folders.size ? `<div class="lbl" style="margin:8px 0 4px">Folders</div><div style="font-size:12px">${[...folders].slice(0, 14).map((f) => esc(f) + "/").join(" · ")}${folders.size > 14 ? " · …" : ""}</div>` : ""}`;
    stat.textContent = `analyzed ${contents.size} readable file(s) of ${files.length} · just now`;
    renderWsFiles();
  } catch (e) {
    stat.textContent = "analysis failed: " + (e.message || e);
  }
}

// One Workspace Studio everywhere: docked split pane on wide screens, an
// immersive full-screen studio with a bottom dock on phones and tablets.
// The project drawer (intelligence, conversations, GitHub, zip) stays the
// secondary sheet, reached from ⋯ in the studio or Tools → Project.
function openWorkspace(path, tab) {
  closeSheets();
  go("chat");
  if (!wsp.open) wspShow(true);
  else globalThis.wspKit?.sync?.();
  foldSet($("#wsp"), false);
  if (tab && globalThis.wspKit?.tab) globalThis.wspKit.tab(tab);
  else if (!path && wspIsMobile() && !wsp.editing) globalThis.wspKit?.tab?.("files");
  if (path) { foldSet($("#wsp-left"), false, !wspIsMobile()); path.endsWith("/") ? (globalThis.wspKit?.tab?.("files"), wspSelect(path)) : wspEdit(path); }
}
// Files listed in the project drawer open in the studio editor on every screen.
const wsOpenAny = (path) => openWorkspace(path);
function wsDrawerOpen() {
  ghLoad();
  renderWsConvs();
  openSheet(wsDrawer);
  wsWatch(true);
  wsRefresh();
}

wsDrawer?.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) closeSheets(); });
$("#ws-open-builder")?.addEventListener("click", () => openAppBuilder());
$("#ws-open-studio")?.addEventListener("click", () => openWorkspace());
cmd("workspace", () => openWorkspace(), "builder");

// Model selector in the chat tab itself — the composer #cmodel is the
// single model source (no Settings twin anymore). It persists under the
// "cmodel" store key and updates the hint on change.
const cmodelEl = $("#cmodel");
if (cmodelEl) {
  cmodelEl.value = store.get("cmodel", cmodelEl.value || KONO_CONFIG.models.auto);
  cmodelEl.addEventListener("input", () => store.set("cmodel", cmodelEl.value));
  // Chrome filters datalist by current value: clear on focus so all
  // suggestions show; restore on blur if nothing was picked.
  cmodelEl.addEventListener("focus", () => { cmodelEl.dataset.prev = cmodelEl.value; cmodelEl.value = ""; });
  cmodelEl.addEventListener("blur", () => { if (!cmodelEl.value.trim()) cmodelEl.value = cmodelEl.dataset.prev || KONO_CONFIG.models.auto; });
  cmodelEl.addEventListener("change", () => { if (!cmodelEl.value.trim()) cmodelEl.value = KONO_CONFIG.models.auto; store.set("cmodel", cmodelEl.value); updateModelHint(); });
}
const amodelEl = $("#amodel");
if (amodelEl) {
  amodelEl.value = store.get("amodel", KONO_CONFIG.models.smart);
  amodelEl.addEventListener("change", () => store.set("amodel", amodelEl.value.trim() || KONO_CONFIG.models.smart));
}

