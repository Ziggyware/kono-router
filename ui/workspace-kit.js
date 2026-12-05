// =====================================================================
// WORKSPACE STUDIO KIT
// Immersive mobile shell (auto-open on programming intent, bottom dock,
// gestures, hardware back), live file helpers, touch code editor tools,
// reply-code harvesting, console REPL, element inspector, and a searchable
// toolkit of verification, AI, snippet, project and router-plane helpers.
// =====================================================================
const wspKit = globalThis.wspKit = {
  intent: wspProgrammingIntent,
  harvestBlocks: wspHarvestBlocks,
  formatCode: wspFormatCode,
  tab: kitTab,
  sync: kitSync,
  boot: kitBoot,
  minimize: kitMinimize,
  onSend: kitOnSend,
  onBusy: kitOnBusy,
  onToolActivity: kitOnToolActivity,
  onGate: kitOnGate,
  onTurnDone: kitOnTurnDone,
  onRestored: kitOnRestored,
  onSession: kitOnSession,
  onFiles: kitOnFiles,
  onTree: kitOnTree,
  onConsole: kitOnConsole,
  onError: kitOnError,
  onEditor: kitOnEditor,
  onShow: kitOnShow,
  onViewport: kitOnViewport,
  onFrameMessage: kitOnFrameMessage,
  fileIcon: kitFileIcon,
  treeEmptyHTML: kitTreeEmptyHTML,
  editorEmptyHTML: kitEditorEmptyHTML,
  emptyPreviewHTML: kitEmptyPreviewHTML,
  fileMenu: kitFileMenu,
  editorBarHTML: kitEditorBarHTML,
  editorKeydown: kitEditorKeydown,
  indent: kitIndent,
  findUI: kitFindUI,
  askAboutFile: kitAskAboutFile,
};

const WSP_TABS = ["chat", "files", "code", "preview", "console", "tools"];
const kit = {
  dismissedEpoch: -1,
  userSwitched: false,
  lastTool: "",
  toolLog: [],
  ready: false,
  openingFile: false,
  popGuard: false,
  histPushed: false,
  inspect: false,
  replSeq: 0,
  replHist: store.get("wsp.replHist", []),
  replIdx: -1,
  pendingEval: new Map(),
  cat: "all",
  toolsRequested: false,
  restoredOnce: false,
  findMatches: [],
  findIdx: 0,
  booted: false,
};

const liveWsFiles = () => wsFiles.filter((f) => !/(^|\/)\\.gitkeep$/.test(f.path));
const haptic = (ms = 8) => { try { navigator.vibrate?.(ms); } catch { /* unsupported */ } };
const wsIcon = (id, cls = "") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${id}"/></svg>`;

// ---- 1. programming intent (pure, unit-tested) -------------------------------
const WSP_CODE_PATH = /(?:^|[\s`"'(])(?:[\w@.-]+\/)*[\w.-]+\.(?:html?|css|m?js|cjs|jsx|tsx?|mts|py|rs|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sql|sh|bash|zsh|json|ya?ml|toml|vue|svelte|proto|graphql)\b/i;
const WSP_STACK = /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|Traceback \(most recent call last\)|Uncaught \(in promise\)|NullPointerException)\b/;
const WSP_LANGS = /\b(?:javascript|typescript|python|react\.?js?|preact|vue\.?js?|svelte|solid\.?js?|angular|next\.?js|nuxt|node\.?js|deno|bun|hono|express|fastapi|flask|django|html5?|css3?|scss|sass|tailwind|bootstrap|sql|sqlite|postgres(?:ql)?|mysql|mongodb|redis|graphql|rest\s?api|websocket|webrtc|webgl|web\s?audio|canvas\s?2d|three\.?js|chart\.?js|alpine\.?js|rust|golang|c\+\+|c#|java|kotlin|swift|ruby|php|bash|shell\s?script|powershell|dockerfile|kubernetes|regex|json\s?schema|pwa|service\s?worker)\b/i;
const WSP_DEV_NOUNS = /\b(?:web\s?app|app|website|web\s?page|landing\s?page|dashboards?|components?|functions?|scripts?|codebase|source\s?code|algorithms?|data\s?structures?|api|endpoints?|servers?|clients?|databases?|schemas?|quer(?:y|ies)|modules?|packages?|libraries|cli|compiler|parser|linter|unit\s?tests?|integration\s?tests?|e2e\s?tests?|test\s?suite|bugs?|stack\s?traces?|snippets?|boilerplate|dark\s?mode|responsive\s?design|synth|games?|snake|tetris|pong|todo\s?(?:list|app)|kanban|calculators?|stopwatch|pomodoro|markdown\s?editor|note[- ]?taking|form\s?validation|navbars?|buttons?(?!-)|modals?|tooltips?|carousels?|accordions?|animations?|charts?|visuali[sz]ers?|crud|login\s?page|signup\s?form|shopping\s?cart|music\s?pad)\b/i;
const WSP_BUILD_VERBS = /\b(?:build|create|implement|code|program|scaffold|generate|develop|write|make|debug|fix|refactor|optimize|optimise|compile|transpile|convert|migrate|port|add|patch|deploy|test|review|redesign|restyle|polish|wire\s?up|hook\s?up)\b/i;
const WSP_ASK_CODE = /\b(?:explain|walk\s?through|review|debug|trace|document|comment|convert|translate|center|style|format|parse|serialize|fetch|stream|render|query|sort|validate)\b/i;
const WSP_INLINE_CODE = /```|=>|\b(?:const|let|var|function|def|class|import|export|print)\b(?:\s*\(|\s+[\w'"[{*])|\bSELECT\s+.+\s+FROM\b|console\.log\(|document\.|querySelector|addEventListener|<!doctype\s+html|<\/?(?:div|span|script|style|section|main|button|form|input|canvas|svg|template)\b/i;
const WSP_NON_TECH = /\b(?:write|compose|draft|tell)\s+(?:an?\s+|me\s+|my\s+|the\s+)*(?:poem|poetry|short\s+story|fairy\s+tale|essay|joke|song\s+lyrics|lyrics|cover\s+letter|resume|cv|biography)\b|\b(?:review\s+my\s+(?:resume|cv|essay|cover\s+letter)|recipe\s+for|workout|diet\s?plan)\b/i;

function wspProgrammingIntent(text) {
  const s = String(text || "").trim();
  if (!s) return "";
  if (/^\[App Builder\b/i.test(s)) return "build";
  const path = WSP_CODE_PATH.test(s), stack = WSP_STACK.test(s), inline = WSP_INLINE_CODE.test(s);
  const lang = WSP_LANGS.test(s), noun = WSP_DEV_NOUNS.test(s);
  const build = WSP_BUILD_VERBS.test(s), ask = WSP_ASK_CODE.test(s);
  if (stack || path) return build ? "build" : "code";
  if (WSP_NON_TECH.test(s) && !s.includes("```")) return "";
  if (inline) return build ? "build" : "code";
  if (lang && (build || ask)) return build ? "build" : "code";
  if (noun && build) return "build";
  if (/\bhow\s+(?:do|can|to)\b/i.test(s) && (lang || /\b(?:div|array|object|promise|loop|http|json|url|dom|event|css|html)\b/i.test(s))) return "code";
  return "";
}

// ---- 2. auto-open, session restore & hardware back ---------------------------
function kitAutoOpen(reason, tabName = "files") {
  if (wsp.open) { if (reason === "request" && wspIsMobile()) kitTab(tabName); else kitSync(); return; }
  // Never yank someone out of another view on restore or background tool rounds.
  if (reason !== "request" && current && current !== "chat") return;
  if (reason === "tools" && kit.dismissedEpoch === chatGeneration) return;
  openWorkspace(null, tabName);
}

function kitOnSend(text, isBuilder = false) {
  const kind = isBuilder ? "build" : wspProgrammingIntent(text);
  kit.userSwitched = false;
  kit.ready = false;
  kit.lastTool = "";
  kit.toolLog = [];
  fabHide();
  if (kind) {
    // Phones open straight onto Files for any programming request; desktop
    // keeps the user's chosen split unless they opt into auto-open in Tools.
    if (wspIsMobile() || store.get("wsp.autoDesktop", false)) kitAutoOpen("request", "files");
    else if (wsp.open) kitSync();
  }
  kitSync();
}

function kitOnBusy() { kitSync(); if (!chatCtl) setTimeout(kitSync, 400); }

function kitOnToolActivity(tools, touched) {
  const names = (tools || []).map((t) => `${t.name || "tool"}${t.ok === false ? " ✗" : ""}`).filter(Boolean);
  if (names.length) {
    kit.lastTool = names.join(", ");
    for (const n of names) {
      if (kit.toolLog[0]?.name !== n) kit.toolLog.unshift({ name: n, t: Date.now() });
    }
    kit.toolLog.length = Math.min(kit.toolLog.length, 12);
  }
  if (touched) {
    kitAutoOpen("tools", "files");
    if (wsp.open && wsp.mtab === "files" && !liveWsFiles().length) wspRenderTree();
  }
  kitSync();
}

function kitOnGate(g) {
  kit.lastTool = `build gate ${g.gate_round}: verifying…`;
  kitAutoOpen("tools", "files");
  kitSync();
}

function kitOnTurnDone(k) {
  if (k?.touched) {
    // Let the trailing probe rebuild and collect runtime/static results.
    setTimeout(() => {
      kit.ready = Boolean(wspEntry()) && !wsp.errs;
      kitSync();
      if (wsp.open && !kit.userSwitched && !["preview", "code"].includes(wsp.mtab)) fabShow();
      else if (!wsp.open) haptic(12);
    }, 1100);
  } else {
    kitSync();
    if (wsp.open && wsp.mtab === "files") wspRenderTree();
  }
}

function kitMinimize() {
  kit.dismissedEpoch = chatGeneration;
  kitSetInspect(false);
  fabHide();
  wspShow(false);
  if (kit.histPushed && history.state?.wspMobile) {
    kit.popGuard = true;
    kit.histPushed = false;
    history.back();
  }
}

addEventListener("popstate", () => {
  if (kit.popGuard) { kit.popGuard = false; return; }
  kit.histPushed = false;
  if (!wsp.open || !wspIsMobile()) return;
  if ($(".sheet.open") || !$("#side").hidden) { closeSheets(); return; }
  // Minimizing keeps the in-memory buffer and dirty badge; nothing is discarded.
  kit.dismissedEpoch = chatGeneration;
  wspShow(false);
});

function kitBoot() {
  kit.booted = true;
  kitSync();
  if (!wspIsMobile()) return;
  kitMaybeRestoreMobile();
}

function kitLastUserText() {
  for (let i = conv.messages.length - 1; i >= 0; i--) if (conv.messages[i].role === "user") return textOf(conv.messages[i].content);
  return "";
}
function kitConvTouchedWs() {
  return conv.messages.some((m) => m.tool_calls?.some((t) => WSP_TOUCH.test(t.function?.name || "")) || (m.role === "tool" && WSP_TOUCH.test(m.name || "")));
}
async function kitMaybeRestoreMobile() {
  if (kit.restoredOnce || wsp.open || !wspIsMobile() || chatCtl) return;
  const hashView = location.hash.replace(/^#/, "");
  if ((current && current !== "chat") || (hashView && hashView !== "chat")) return;
  const prog = Boolean(wspProgrammingIntent(kitLastUserText()) || kitConvTouchedWs());
  if (!prog && !conv.messages.length) return;
  try {
    await wsRefresh(true);
    if (wsp.open || !wspIsMobile() || chatCtl) return;
    if (liveWsFiles().length || prog) {
      kit.restoredOnce = true;
      kitAutoOpen("restore", liveWsFiles().length && wspEntry() && store.get("wsp.restorePreview") ? "preview" : "files");
    }
  } catch { /* offline: stay in chat */ }
}
function kitOnRestored() { kitSync(); kitMaybeRestoreMobile(); }
function kitOnSession() {
  kit.dismissedEpoch = -1; kit.userSwitched = false; kit.lastTool = ""; kit.toolLog = []; kit.ready = false;
  fabHide();
  const fq = $("#wsp-fq"); if (fq) fq.value = "";
  if (!conv.messages.length && wsp.open && wspIsMobile()) wspShow(false);
  else kitSync();
}

function kitOnShow(on) {
  if (on && wspIsMobile()) {
    if (!history.state?.wspMobile) {
      try { history.pushState({ ...(history.state || {}), wspMobile: true }, ""); kit.histPushed = true; } catch { /* sandboxed */ }
    }
    if (!wsp.mtab) kitTab("files");
  }
  if (!on) { kitSetInspect(false); fabHide(); }
  kitSync();
}

function kitOnViewport() {
  document.body.classList.toggle("wsp-mobile-open", Boolean(wsp.open && wspIsMobile() && current === "chat"));
  if (!wspIsMobile()) kitOpen(false);
  else if (wsp.open) {
    foldSet($("#wsp-left"), false, false);
    foldSet($("#wsp-insp-fold"), false, false);
    foldSet($("#chat-col"), false, false);
    $("#wsp").dataset.mtab = wsp.mtab || "files";
    $("#v-chat").dataset.mtab = wsp.mtab || "files";
  }
  kitSync();
}

// ---- 3. panel / dock switching ------------------------------------------------
function kitBestEditableFile() {
  const live = liveWsFiles();
  if (wsp.sel && !wsp.sel.endsWith("/") && live.some((f) => f.path === wsp.sel)) return wsp.sel;
  const entry = wspEntry();
  if (entry) return entry;
  const recent = (wsp.recent || []).find((p) => live.some((f) => f.path === p && ANALYZE_RE.test(p)));
  if (recent) return recent;
  return live.filter((f) => ANALYZE_RE.test(f.path)).sort((a, b) => (b.mtime || 0) - (a.mtime || 0))[0]?.path || "";
}

function kitTab(name, { user = false } = {}) {
  if (!WSP_TABS.includes(name)) return;
  if (user) { kit.userSwitched = true; fabHide(); haptic(6); }
  if (!wspIsMobile()) {
    if (name === "tools") { kitOpen($("#wsp-kit").hidden); return; }
    kitOpen(false);
    if (name === "chat") { foldSet($("#chat-col"), false); $("#cinput").focus(); return; }
    if (name === "files") { foldSet($("#wsp-left"), false); $("#wsp-tree").focus(); return; }
    if (name === "console") { foldSet($("#wsp-left"), true); wspConOpen(true); return; }
    if (name === "preview") { wspTab("preview"); return; }
    if (name === "code") {
      if (wsp.editing) wspTab("edit");
      else { const p = kitBestEditableFile(); if (p) wspEdit(p); else { foldSet($("#wsp-left"), false); toast("create or select a file first"); } }
      return;
    }
  }
  const changed = wsp.mtab !== name;
  wsp.mtab = name;
  $("#wsp").dataset.mtab = name;
  $("#v-chat").dataset.mtab = name;
  kitOpen(name === "tools");
  if (name === "code") {
    if (!wsp.editing && !kit.openingFile) {
      const p = kitBestEditableFile();
      if (p) { kit.openingFile = true; Promise.resolve(wspEdit(p)).finally(() => { kit.openingFile = false; }); }
      else { wsp.tab = "edit"; wspRenderEditor(true); }
    } else if (wsp.editing) {
      wsp.tab = "edit";
      wspPanes();
      if ($("#wsp-ed").dataset.path !== wsp.editing) wspRenderEditor(true);
    } else wspRenderEditor(true);
  } else if (name === "preview") {
    wsp.tab = "preview";
    wspPanes();
    if (changed) wspBuild();
    requestAnimationFrame(() => wspLayout());
  } else if (name === "console") {
    wspConOpen(true);
    const b = $("#wsp-con-b"); b.scrollTop = b.scrollHeight;
  } else if (name === "files") {
    wspRenderTree();
    wspInspect();
  } else if (name === "tools") {
    kitEnsureTools();
    renderKit();
  } else if (name === "chat") {
    requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
  }
  kitSync();
}

// ---- 4. live status sync -------------------------------------------------------
function badge(el, text, cls = "") {
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || "";
  el.className = "wd-badge" + (cls ? " " + cls : "");
}

function kitSync() {
  if (typeof wsp === "undefined" || typeof document === "undefined" || !document.body) return;
  const mobileOpen = Boolean(wsp.open && wspIsMobile() && current === "chat");
  document.body.classList.toggle("wsp-mobile-open", mobileOpen);
  const live = liveWsFiles();
  const bytes = live.reduce((a, f) => a + (f.bytes || 0), 0);
  const stat = ($("#wsp-stat")?.textContent || "").trim();
  const building = wsp.building || /^building/i.test(stat);

  // Header
  const meta = $("#wsp-meta");
  if (meta) {
    meta.textContent = chatCtl
      ? (kit.lastTool ? `running ${kit.lastTool}` : "agent thinking…")
      : wsp.errs ? `${wsp.errs} error${wsp.errs > 1 ? "s" : ""} · ${live.length} files`
      : building ? "building preview…"
      : live.length ? `${live.length} file${live.length === 1 ? "" : "s"} · ${wspSize(bytes)}`
      : "empty · ready for code";
    meta.className = wsp.errs && !chatCtl ? "err" : chatCtl || building ? "busy" : "";
  }
  const chip = $("#wsp-agent-chip"), chipTxt = $("#wsp-agent-txt");
  if (chip) {
    chip.classList.toggle("busy", Boolean(chatCtl));
    chip.setAttribute("aria-selected", String(wsp.open && wsp.mtab === "chat"));
    if (chipTxt) chipTxt.textContent = chatCtl ? (kit.lastTool || "working…") : "Agent";
  }
  const saveTop = $("#wsp-save-top");
  if (saveTop) {
    saveTop.hidden = !(wsp.open && wspIsMobile() && wsp.mtab === "code" && wsp.editing && !wsp.cache.get(wsp.editing)?.binary);
    saveTop.classList.toggle("dirty", Boolean(wsp.dirty));
    saveTop.title = wsp.dirty ? "Save changes" : "Saved";
  }
  $("#wsp-kit-btn")?.setAttribute("aria-pressed", String(!$("#wsp-kit").hidden));
  for (const b of $$("#wsp-dock [data-wtab]")) b.setAttribute("aria-selected", String(b.dataset.wtab === wsp.mtab));

  // Dock badges
  const chatDot = $("#wdb-chat");
  if (chatDot) { chatDot.hidden = !chatCtl; chatDot.textContent = ""; chatDot.className = "wd-badge dot pulse"; }
  badge($("#wdb-files"), live.length ? (live.length > 99 ? "99+" : String(live.length)) : "", "soft");
  badge($("#wdb-code"), wsp.dirty ? "●" : "", "warn");
  const pvDot = $("#wdb-preview");
  if (pvDot) { pvDot.hidden = !(kit.ready && !wsp.errs); pvDot.className = "wd-badge dot ok"; }
  badge($("#wdb-console"), wsp.errs ? String(wsp.errs) : wsp.warns ? String(wsp.warns) : "", wsp.errs ? "err" : "warn");

  // Chat launchers (topbar pill + composer button)
  const pill = $("#ws-pill"), pillTxt = $("#ws-pill-txt"), pillN = $("#ws-pill-n");
  const hasActivity = live.length > 0 || Boolean(chatCtl) || wsp.errs > 0;
  if (pill) {
    pill.classList.toggle("active", hasActivity);
    pill.classList.toggle("busy", Boolean(chatCtl));
    pill.classList.toggle("err", Boolean(wsp.errs && !chatCtl));
    pillTxt.textContent = chatCtl ? (kit.lastTool ? kit.lastTool.split(",")[0] : "Building…") : wsp.errs ? `${wsp.errs} error${wsp.errs > 1 ? "s" : ""}` : live.length ? `${live.length} file${live.length === 1 ? "" : "s"}` : "Workspace";
    pillN.hidden = true;
  }
  const cws = $("#cws-btn"), cwsN = $("#cws-n");
  if (cws) {
    cws.classList.toggle("on", hasActivity && !wsp.open);
    if (cwsN) { cwsN.hidden = !(wsp.errs || live.length); cwsN.textContent = wsp.errs ? String(wsp.errs) : live.length ? String(live.length) : ""; cwsN.className = "cws-n" + (wsp.errs ? " err" : ""); }
  }
  if (wsp.open && !$("#wsp-ready-fab").hidden) fabShow();
}

function kitOnFiles() { kitSync(); }
function kitOnTree() { kitRenderRecent(); kitSync(); }
function kitOnConsole() { kitSync(); }
function kitOnError() {
  kitSync();
  if (wsp.open && !kit.userSwitched && !["console", "code"].includes(wsp.mtab)) fabShow();
}
function kitOnEditor() { kitSync(); }

function kitRenderRecent() {
  const box = $("#wsp-recent");
  if (!box) return;
  const paths = (wsp.recent || []).filter((p) => wsFiles.some((f) => f.path === p && !f.path.endsWith(".gitkeep"))).slice(0, 8);
  if (!paths.length) { box.hidden = true; box.replaceChildren(); return; }
  box.hidden = false;
  box.innerHTML = `<span class="wr-lbl">changed</span>` + paths.map((p) => `<button type="button" class="wr-chip${wsp.editing === p ? " on" : ""}" data-recent="${esc(p)}" title="${esc(p)}">${kitFileIcon({ dir: false, name: p.split("/").pop(), path: p })}<span>${esc(p.split("/").pop())}</span></button>`).join("");
}

// Floating "Preview ready" / "Fix errors" pill after an agent build.
function fabHide() { const f = $("#wsp-ready-fab"); if (f) f.hidden = true; }
function fabShow() {
  const f = $("#wsp-ready-fab");
  if (!f || !wsp.open || ["preview", "console", "code"].includes(wsp.mtab)) { if (f) f.hidden = true; return; }
  if (wsp.errs) {
    f.dataset.go = "fix";
    f.className = "wsp-ready-fab err";
    f.innerHTML = `${wsIcon("bug")}<span>${wsp.errs} error${wsp.errs > 1 ? "s" : ""} · Fix with AI</span>`;
    f.hidden = false;
  } else if (kit.ready && wspEntry() && !chatCtl) {
    f.dataset.go = "preview";
    f.className = "wsp-ready-fab";
    f.innerHTML = `${wsIcon("play")}<span>Open live preview</span>${wsIcon("chev-r")}`;
    f.hidden = false;
  } else f.hidden = true;
}

// ---- 5. file-type icons & rich empty states ------------------------------------
function kitFileKind(path) {
  const p = String(path || "").toLowerCase();
  if (/\.html?$/.test(p)) return ["html", "&lt;/&gt;"];
  if (/\.(css|scss|sass|less)$/.test(p)) return ["css", "#"];
  if (/\.(tsx?|mts|cts)$/.test(p)) return ["ts", "TS"];
  if (/\.(m?js|cjs|jsx)$/.test(p)) return [/\.test\./.test(p) ? "test" : "js", "JS"];
  if (/\.test\.(json|js|ts)$/.test(p)) return ["test", "✓"];
  if (/\.json[cf]?$/.test(p)) return ["json", "{}"];
  if (/\.(md|markdown|txt)$/.test(p)) return ["md", "MD"];
  if (/\.(png|jpe?g|gif|webp|avif|ico)$/.test(p)) return ["img", "▦"];
  if (/\.svg$/.test(p)) return ["svg", "◇"];
  if (/\.py$/.test(p)) return ["py", "PY"];
  if (/\.(sh|bash|zsh)$/.test(p)) return ["sh", "$_"];
  if (/\.(sql|db|sqlite)$/.test(p)) return ["sql", "DB"];
  if (/\.(ya?ml|toml|ini|env|lock)$/.test(p) || /(^|\/)\./.test(p)) return ["cfg", "⚙"];
  return ["file", "·"];
}
function kitFileIcon(r) {
  if (r.dir) return `<span class="fi fi-dir">${wsIcon("folder")}</span>`;
  const [kind, label] = kitFileKind(r.path || r.name);
  return `<span class="fi fi-ext fi-${kind}" aria-hidden="true">${label}</span>`;
}

const STARTER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Workspace App</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: radial-gradient(80% 60% at 50% 0%, #1d2a12, #07090c 70%); color: #eef1f6; }
    main { width: min(420px, calc(100% - 32px)); padding: 28px; border: 1px solid rgba(255,255,255,.1); border-radius: 24px; background: rgba(255,255,255,.04); backdrop-filter: blur(18px); text-align: center; }
    h1 { margin: 0 0 8px; font-size: 26px; letter-spacing: -.03em; }
    p { margin: 0 0 20px; color: #9aa5b5; line-height: 1.55; }
    button { min-height: 46px; padding: 0 22px; border: 0; border-radius: 14px; background: #c9ff4a; color: #0a1200; font: 700 15px system-ui; cursor: pointer; }
    #count { font-variant-numeric: tabular-nums; color: #c9ff4a; }
  </style>
</head>
<body>
  <main>
    <h1>Ready to build</h1>
    <p>This app is running live from your durable workspace. Edit <code>index.html</code> or ask the agent for anything.</p>
    <button id="tap" type="button">Tapped <span id="count">0</span> times</button>
  </main>
  <script type="module">
    let n = Number(localStorage.getItem("taps") || 0);
    const out = document.querySelector("#count");
    out.textContent = n;
    document.querySelector("#tap").addEventListener("click", () => {
      out.textContent = ++n;
      localStorage.setItem("taps", String(n));
    });
  </script>
</body>
</html>
`;

const FILE_TEMPLATES = {
  html: { path: "index.html", content: STARTER_HTML },
  js: {
    path: "app.js",
    content: [
      "// ES module — import from index.html or main entry",
      "export function init(root = document.body) {",
      "  const el = document.createElement('p');",
      "  el.textContent = 'Hello from app.js';",
      "  root.appendChild(el);",
      "}",
      "",
      "init();",
      "",
    ].join("\n"),
  },
  ts: {
    path: "main.ts",
    content: [
      "interface Options {",
      "  name?: string;",
      "}",
      "",
      "export function greet({ name = 'world' }: Options = {}): string {",
      "  return 'Hello, ' + name + '!';",
      "}",
      "",
      "console.log(greet());",
      "",
    ].join("\n"),
  },
  css: {
    path: "style.css",
    content: [
      ":root {",
      "  --bg: #07090c;",
      "  --fg: #eef1f6;",
      "  --acc: #c9ff4a;",
      "  color-scheme: dark;",
      "}",
      "",
      "*, *::before, *::after { box-sizing: border-box; }",
      "body { margin: 0; min-height: 100dvh; background: var(--bg); color: var(--fg); font-family: system-ui, sans-serif; }",
      "",
    ].join("\n"),
  },
  json: { path: "data.json", content: '{\n  "name": "workspace",\n  "items": []\n}\n' },
  md: {
    path: "README.md",
    content: [
      "# Project",
      "",
      "## Getting started",
      "",
      "Open index.html in the live preview.",
      "",
      "## Structure",
      "",
      "- index.html — entry point",
      "- style.css — theme tokens and layout",
      "- app.js — application logic",
      "",
    ].join("\n"),
  },
  test: { path: "tests/app.test.json", content: '[\n  {\n    "name": "app renders without errors",\n    "steps": [\n      { "wait_for": "body" },\n      { "expect": "body", "visible": true }\n    ]\n  }\n]\n' },
};

function uniqueWsPath(path) {
  if (!wsFiles.some((f) => f.path === path)) return path;
  const dot = path.lastIndexOf(".");
  const stem = dot > 0 ? path.slice(0, dot) : path, ext = dot > 0 ? path.slice(dot) : "";
  for (let i = 2; i < 100; i++) if (!wsFiles.some((f) => f.path === `${stem}-${i}${ext}`)) return `${stem}-${i}${ext}`;
  return `${stem}-${Date.now().toString(36)}${ext}`;
}

async function kitCreateTemplate(key) {
  const t = FILE_TEMPLATES[key];
  if (!t) return;
  try {
    const path = uniqueWsPath(t.path);
    await wsExec("fs_write", { path, content: t.content });
    await wsRefresh(true);
    toast(`created ${path}`);
    if (key === "html") { wsp.entry = path; wspSave(); kitTab("preview", { user: true }); }
    else wspEdit(path);
  } catch (e) { toast("create failed: " + e.message, true); }
}

function kitTemplateButtons(keys = ["html", "js", "css", "test"]) {
  const labels = { html: "HTML app", js: "JS module", ts: "TypeScript", css: "CSS theme", json: "JSON data", md: "README", test: "UI test" };
  return `<div class="ws-empty-grid">${keys.map((k) => `<button type="button" class="ws-empty-btn" data-tree-act="tpl:${k}">${kitFileIcon({ dir: false, path: FILE_TEMPLATES[k].path })}<span>+ ${labels[k]}</span></button>`).join("")}</div>`;
}

function kitTreeEmptyHTML() {
  if (wsp.filter) {
    return `<div class="ws-empty"><div class="ws-empty-orb">${wsIcon("search")}</div><b>No matching files</b><p>Nothing in this workspace matches “${esc(wsp.filter)}”.</p><button type="button" class="ws-link-btn" data-tree-act="clear-filter">Clear filter</button></div>`;
  }
  const blocks = kitReplyCodeCount();
  const feed = kit.toolLog.length
    ? `<div class="ws-live-feed">${kit.toolLog.slice(0, 5).map((t) => `<div><i></i><code>${esc(t.name)}</code><span>${new Date(t.t).toLocaleTimeString([], { minute: "2-digit", second: "2-digit" })}</span></div>`).join("")}</div>`
    : "";
  if (chatCtl) {
    return `<div class="ws-empty live">
      <div class="ws-empty-orb pulse">${wsIcon("sparkles")}</div>
      <b>Workspace is live</b>
      <p>${kit.lastTool ? `The agent just ran <code>${esc(kit.lastTool)}</code>.` : "The agent is planning your project."} Files it writes or patches stream in here automatically.</p>
      ${feed}
      <button type="button" class="ws-link-btn" data-tree-act="agent">${wsIcon("chat")} Watch the agent reply</button>
    </div>`;
  }
  return `<div class="ws-empty">
    <div class="ws-empty-orb">${wsIcon("braces")}</div>
    <b>Your project starts here</b>
    <p>Ask the agent to build or debug anything, start from a clean template, or pull code out of the chat.</p>
    ${kitTemplateButtons(["html", "js", "css", "test"])}
    <div class="ws-empty-links">
      <button type="button" class="ws-link-btn" data-tree-act="builder">${wsIcon("wand")} App Builder</button>
      ${blocks ? `<button type="button" class="ws-link-btn acc" data-tree-act="harvest">${wsIcon("download")} Save ${blocks} code block${blocks > 1 ? "s" : ""} from reply</button>` : `<button type="button" class="ws-link-btn" data-tree-act="agent">${wsIcon("chat")} Ask agent to build</button>`}
    </div>
  </div>`;
}

function kitEditorEmptyHTML() {
  const files = liveWsFiles().filter((f) => ANALYZE_RE.test(f.path)).slice(0, 8);
  return `<div class="ws-empty">
    <div class="ws-empty-orb">${wsIcon("code")}</div>
    <b>${files.length ? "Open a file to edit" : "No file open"}</b>
    <p>${files.length ? "Pick a workspace file — it opens with syntax highlighting, a symbol bar and one-tap AI helpers." : "Create a file from a template or ask the agent to write code into the workspace."}</p>
    ${files.length ? `<div class="ws-open-list">${files.map((f) => `<button type="button" class="ws-open-row" data-tree-act="open:${esc(f.path)}">${kitFileIcon({ dir: false, path: f.path })}<span>${esc(f.path)}</span><small>${wspSize(f.bytes)}</small></button>`).join("")}</div>` : kitTemplateButtons(["html", "js", "ts", "css"])}
  </div>`;
}

function kitEmptyPreviewHTML() {
  const blocks = kitReplyCodeCount();
  return `<div class="ws-empty">
    <div class="ws-empty-orb">${wsIcon("eye")}</div>
    <b>${chatCtl ? "Preview warming up" : "No entry point yet"}</b>
    <p>${chatCtl ? "As soon as the agent writes index.html, main.js or main.tsx, the live preview builds here automatically." : "Add an index.html (or main.js / main.tsx) to see your app running live on this screen."}</p>
    <div class="ws-empty-links">
      <button type="button" class="ws-link-btn acc" data-tree-act="tpl:html">${wsIcon("plus")} Starter index.html</button>
      ${blocks ? `<button type="button" class="ws-link-btn" data-tree-act="harvest">${wsIcon("download")} Preview code from reply</button>` : `<button type="button" class="ws-link-btn" data-tree-act="agent">${wsIcon("sparkles")} Ask agent to build</button>`}
    </div>
  </div>`;
}

// ---- 6. harvest code blocks from the latest assistant reply (pure parser) ------
function wspHarvestBlocks(markdown) {
  const src = String(markdown || "");
  const re = /```([^\n`]*)\n([\s\S]*?)```/g;
  const out = [];
  const used = new Set();
  const dedupe = (p) => {
    if (!used.has(p)) { used.add(p); return p; }
    const dot = p.lastIndexOf(".");
    const stem = dot > 0 ? p.slice(0, dot) : p, ext = dot > 0 ? p.slice(dot) : "";
    let i = 2;
    while (used.has(`${stem}-${i}${ext}`)) i++;
    const next = `${stem}-${i}${ext}`; used.add(next); return next;
  };
  let m, n = 0;
  while ((m = re.exec(src))) {
    const info = m[1].trim().toLowerCase();
    const lang = info.split(/[\s:{"']/)[0] || "";
    const code = m[2].replace(/\n$/, "");
    if (code.trim().length < 8) continue;
    n++;
    const firstLine = code.split("\n", 1)[0].trim();
    const commentName = firstLine.match(/^(?:\/\/|\/\*+|<!--|#)\s*(?:(?:file(?:name)?|path)\s*:\s*([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[a-z0-9]+)|([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.(?:html?|css|m?js|jsx|tsx?|py|json|ya?ml|sql|sh|md|svg|toml)))\s*(?:\*+\/|-->)?\s*$/i);
    const named = (commentName?.[1] || commentName?.[2])
      || info.match(/(?:title=|file=)["']?([A-Za-z0-9_.-]+\.(?:html?|css|m?js|jsx|tsx?|py|json|ya?ml|sql|sh|md))["']?/)?.[1];
    let path = named;
    if (!path) {
      if (["html", "xml"].includes(lang) || /<!doctype html|<html[\s>]/i.test(code)) path = used.has("index.html") ? "page.html" : "index.html";
      else if (["css", "scss", "sass"].includes(lang)) path = "style.css";
      else if (["tsx"].includes(lang)) path = "App.tsx";
      else if (["jsx"].includes(lang)) path = "App.jsx";
      else if (["ts", "typescript"].includes(lang)) path = "main.ts";
      else if (["js", "javascript", "mjs", "node", ""].includes(lang) && /\b(?:const|let|function|import|export|document\.|window\.)/.test(code)) path = "app.js";
      else if (["py", "python"].includes(lang)) path = "main.py";
      else if (["json"].includes(lang) || (/^[\[{][\s\S]*[\]}]$/.test(code.trim()) && lang === "")) path = "data.json";
      else if (["sql"].includes(lang)) path = "schema.sql";
      else if (["sh", "bash", "shell", "zsh"].includes(lang)) path = "run.sh";
      else if (["yaml", "yml"].includes(lang)) path = "config.yml";
      else if (["md", "markdown"].includes(lang)) path = "NOTES.md";
      else if (["svg"].includes(lang) || /^<svg[\s>]/i.test(code.trim())) path = "asset.svg";
      else path = `snippet-${n}.txt`;
    }
    out.push({ path: dedupe(path.replace(/^\.?\/+/, "")), content: code + "\n", lang });
  }
  // Single HTML + CSS/JS blocks without explicit tags get linked so the preview runs as one app.
  const html = out.find((b) => /\.html?$/i.test(b.path));
  if (html && out.length > 1) {
    for (const b of out) {
      if (b === html) continue;
      const ref = b.path.replace(/^.*\//, "");
      if (html.content.includes(ref)) continue;
      if (/\.m?js$/i.test(b.path) && out.some((o) => o !== b && /\.m?js$/i.test(o.path) && new RegExp(`(?:from|import)\\s*["'\`][^"'\`]*${ref.replace(/[.]/g, "\\.")}["'\`]`).test(o.content))) continue;
      if (/\.css$/i.test(b.path)) {
        const tag = `<link rel="stylesheet" href="${ref}">`;
        html.content = /<\/head>/i.test(html.content) ? html.content.replace(/<\/head>/i, `  ${tag}\n</head>`) : tag + "\n" + html.content;
      } else if (/\.m?js$/i.test(b.path) && !/<script[^>]*\bsrc=/i.test(html.content)) {
        const mod = /\b(?:import|export)\b/.test(b.content) ? ' type="module"' : " defer";
        const tag = `<script${mod} src="${ref}"></script>`;
        html.content = /<\/body>/i.test(html.content) ? html.content.replace(/<\/body>/i, `  ${tag}\n</body>`) : html.content + "\n" + tag + "\n";
      }
    }
  }
  return out;
}

function kitLastAssistantText() {
  for (let i = conv.messages.length - 1; i >= 0; i--) if (conv.messages[i].role === "assistant" && typeof conv.messages[i].content === "string" && conv.messages[i].content) return conv.messages[i].content;
  return "";
}
function kitReplyCodeCount() { return wspHarvestBlocks(kitLastAssistantText()).length; }

async function kitHarvestReply() {
  const blocks = wspHarvestBlocks(kitLastAssistantText());
  if (!blocks.length) { toast("no code blocks in the latest reply", true); return; }
  try {
    const written = [];
    for (const b of blocks) {
      const path = uniqueWsPath(b.path);
      await wsExec("fs_write", { path, content: b.content });
      written.push(path);
    }
    await wsRefresh(true);
    wsp.recent = [...written.reverse(), ...(wsp.recent || [])].slice(0, 8);
    toast(`saved ${written.length} file${written.length > 1 ? "s" : ""} from the reply`);
    if (wspEntry()) kitTab("preview", { user: true });
    else { wspRenderTree(); wspEdit(written[0]); }
  } catch (e) { toast("save from reply failed: " + e.message, true); }
}

// ---- 7. file action sheet (touch + desktop) ------------------------------------
const fileSheet = $("#wsp-file-sheet");
function kitFileMenu(path) {
  if (!path) return;
  wsp.sel = path;
  wspRenderTree();
  const isDir = path.endsWith("/");
  const f = wsFiles.find((x) => x.path === path);
  if (!isDir && !f) return;
  $("#wsp-file-sheet-title").textContent = path;
  const base = isDir ? path : wspDir(path);
  const runnable = !isDir && WSP_RUN.test(path);
  const rows = [
    !isDir && { act: "open", icon: "code", label: "Open in editor", desc: `${f.lines ?? "—"} lines · ${wspSize(f.bytes)}` },
    runnable && { act: "entry", icon: "play", label: wspEntry() === path ? "Run in live preview" : "Set as entry & run", desc: path },
    !isDir && { act: "ai", icon: "sparkles", label: "Ask AI about this file", desc: "Explain, fix, test or restyle in chat" },
    { act: "newfile", icon: "plus", label: isDir ? "New file here" : "New file in folder", desc: base || "/" },
    isDir && { act: "newdir", icon: "folder", label: "New subfolder", desc: base },
    { act: "rename", icon: "file", label: "Rename / move", desc: path },
    !isDir && { act: "duplicate", icon: "copy", label: "Duplicate file", desc: "Copy with a new name" },
    !isDir && { act: "copypath", icon: "braces", label: "Copy path", desc: path },
    !isDir && { act: "download", icon: "download", label: "Download", desc: path.split("/").pop() },
    { act: "delete", icon: "x", label: `Delete ${isDir ? "folder" : "file"}`, desc: "Cannot be undone", bad: true },
  ].filter(Boolean);
  $("#wsp-file-sheet-body").innerHTML = rows.map((r) => `<button type="button" class="ws-act-row${r.bad ? " bad" : ""}" data-fact="${r.act}" data-p="${esc(path)}">${wsIcon(r.icon)}<span class="grow"><b>${esc(r.label)}</b><small>${esc(r.desc || "")}</small></span>${wsIcon("chev-r")}</button>`).join("");
  openSheet(fileSheet);
  haptic(8);
}

function kitSheetPrompt(title, label, value, verb, onSubmit) {
  $("#wsp-file-sheet-title").textContent = title;
  $("#wsp-file-sheet-body").innerHTML = `<form class="ws-sheet-form" id="ws-sheet-form">
    <label class="lbl" for="ws-sheet-in">${esc(label)}</label>
    <input id="ws-sheet-in" class="tool-form-in" spellcheck="false" autocapitalize="off" value="${esc(value)}" required>
    <div class="row" style="justify-content:flex-end;margin-top:10px"><button type="button" class="btn q" data-close>Cancel</button><button type="submit" class="btn">${esc(verb)}</button></div>
  </form>`;
  openSheet(fileSheet);
  const inp = $("#ws-sheet-in");
  inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length);
  $("#ws-sheet-form").onsubmit = async (e) => {
    e.preventDefault();
    const v = inp.value.trim().replace(/^\/+/, "");
    if (!v) return;
    closeSheets();
    await onSubmit(v);
  };
}

fileSheet?.addEventListener("click", async (e) => {
  if (e.target.closest("[data-close]")) { closeSheets(); return; }
  const b = e.target.closest("[data-fact]");
  if (!b) return;
  const p = b.dataset.p, act = b.dataset.fact;
  const isDir = p.endsWith("/");
  const base = isDir ? p : wspDir(p);
  if (act === "delete") { closeSheets(); wspDelete(p); return; }
  if (act === "open") { closeSheets(); wspEdit(p); return; }
  if (act === "entry") {
    closeSheets();
    if (wspEntry() !== p) { wsp.entry = p; wsp.page = ""; wspSave(); }
    kitTab("preview", { user: true });
    wspBuild();
    return;
  }
  if (act === "ai") { closeSheets(); wspEdit(p); setTimeout(() => kitAskAboutFile(), 120); return; }
  if (act === "copypath") { closeSheets(); copyText(p); return; }
  if (act === "download") { closeSheets(); wspDownload(p); return; }
  if (act === "newfile") {
    kitSheetPrompt("New file", "File path", base, "Create", async (v) => {
      if (v.endsWith("/")) { toast("name the file, not a folder", true); return; }
      await wsExec("fs_write", { path: uniqueWsPath(v), content: "" }).then(async () => { await wsRefresh(true); wspEdit(v); }).catch((err) => toast(err.message, true));
    });
    return;
  }
  if (act === "newdir") {
    kitSheetPrompt("New folder", "Folder path", base, "Create folder", async (v) => {
      const dir = v.replace(/\/+$/, "");
      await wsExec("fs_write", { path: dir + "/.gitkeep", content: "" });
      wsp.collapsed.delete(dir + "/"); wsp.sel = dir + "/";
      await wsRefresh(true); wspInspect(); kitTab("files");
      toast(`created ${dir}/`);
    });
    return;
  }
  if (act === "duplicate") {
    kitSheetPrompt("Duplicate file", "New file path", uniqueWsPath(p), "Duplicate", async (v) => {
      const r = await wsReadFull(p);
      await wsExec("fs_write", { path: v, content: r.content ?? "", ...(r.binary ? { encoding: "base64" } : {}) });
      await wsRefresh(true); wspEdit(v); toast(`duplicated → ${v}`);
    });
    return;
  }
  if (act === "rename") {
    kitSheetPrompt("Rename / move", "New path", p, "Move", async (v) => {
      if (v === p) return;
      try {
        if (isDir) {
          const to = v.replace(/\/*$/, "/");
          const moving = wsFiles.filter((f) => f.path.startsWith(p));
          for (const f of moving) await wspMove(f.path, to + f.path.slice(p.length));
          if (wsp.editing?.startsWith(p)) wsp.editing = to + wsp.editing.slice(p.length);
          wsp.sel = to;
        } else {
          if (wsp.editing === p && wsp.dirty) await wsExec("fs_write", { path: p, content: $("#wi-ed").value });
          await wspMove(p, v);
          if (wsp.editing === p) { wsp.editing = v; wsp.dirty = false; wsp.buffer = null; wsp.cache.delete(p); }
          wsp.sel = v;
        }
        wspSave(); await wsRefresh(true); wspInspect();
        if (wsp.editing) wspRenderEditor(true);
        toast(`moved → ${v}`);
      } catch (err) { toast("move failed: " + err.message, true); }
    });
  }
});

// ---- 8. touch code editor: symbol bar, pairs, indent, format, find -------------
const SYM_KEYS = ["undo", "redo", null, "tab", "untab", null, "{", "[", "(", "<", "=>", "=", ";", ":", ".", ",", '"', "'", "`", "comment", "$", "_", "?", "|", "&", null, "find", "snippet", "format", "save"];
const SYM_LABELS = { undo: "↶", redo: "↷", tab: "⇥", untab: "⇤", "{": "{}", "[": "[]", "(": "()", "<": "<>", comment: "//", find: "Find", snippet: "Snippets", format: "Format", save: "Save" };
const SYM_TITLES = { undo: "Undo", redo: "Redo", tab: "Indent", untab: "Outdent", comment: "Toggle line comment", find: "Find in file or project", snippet: "Insert snippet", format: "Format document", save: "Save file" };

function kitEditorBarHTML() {
  return `<div class="wsp-symbar" role="toolbar" aria-label="Code symbol and helper bar">${SYM_KEYS.map((k) => k === null
    ? `<span class="sym-sep" aria-hidden="true"></span>`
    : `<button type="button" data-sym="${esc(k)}" class="${["find", "snippet", "format"].includes(k) ? "lbl" : k === "save" ? "lbl acc" : ""}" title="${esc(SYM_TITLES[k] || `Insert ${k}`)}" aria-label="${esc(SYM_TITLES[k] || `Insert ${k}`)}">${SYM_LABELS[k] ?? esc(k)}</button>`).join("")}</div>`;
}

// Replace the current selection while preserving the native undo stack when focused.
function edReplace(ed, text, selStart, selEnd, focus = false) {
  if (focus) ed.focus({ preventScroll: true });
  let ok = false;
  if (focus && typeof document.execCommand === "function") {
    try { ok = document.execCommand("insertText", false, text); } catch { ok = false; }
  }
  if (!ok) {
    ed.setRangeText(text, ed.selectionStart, ed.selectionEnd, "end");
    ed.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (selStart !== undefined) ed.setSelectionRange(selStart, selEnd ?? selStart);
}

function kitInsertToken(ed, tok) {
  const pairs = { "{": "}", "[": "]", "(": ")", "<": ">", '"': '"', "'": "'", "`": "`" };
  const s = ed.selectionStart, e = ed.selectionEnd;
  const selected = ed.value.slice(s, e);
  if (pairs[tok]) {
    const wrapped = tok + selected + pairs[tok];
    const at = s + 1;
    edReplace(ed, wrapped, selected ? s + wrapped.length : at, selected ? s + wrapped.length : at, true);
  } else {
    edReplace(ed, tok, s + tok.length, s + tok.length, true);
  }
}

function kitCommentToken(path) {
  if (/\.py$|\.(sh|bash|zsh|ya?ml|toml|rb)$/i.test(path)) return ["# ", ""];
  if (/\.css$/i.test(path)) return ["/* ", " */"];
  if (/\.html?$|\.xml$|\.svg$/i.test(path)) return ["<!-- ", " -->"];
  return ["// ", ""];
}

function kitToggleComment(ed, path) {
  const [open, close] = kitCommentToken(path);
  const s = ed.selectionStart, e = ed.selectionEnd;
  const v = ed.value;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  let le = v.indexOf("\n", e); if (le < 0) le = v.length;
  const block = v.slice(ls, le);
  const lines = block.split("\n");
  const allMarked = lines.every((l) => !l.trim() || l.trimStart().startsWith(open.trim()));
  const next = lines.map((l) => {
    if (!l.trim()) return l;
    if (allMarked) {
      let out = l.replace(new RegExp("^(\\s*)" + open.trim().replace(/[/*<>&!-]/g, "\\$&") + "\\s?"), "$1");
      if (close && out.trimEnd().endsWith(close.trim())) out = out.replace(new RegExp("\\s?" + close.trim().replace(/[/*<>&!-]/g, "\\$&") + "\\s*$"), "");
      return out;
    }
    return close ? open + l + close : l.replace(/^(\s*)/, "$1" + open);
  }).join("\n");
  edReplace(ed, next, ls, ls + next.length, true);
}

function kitIndent(ed, outdent = false) {
  const s = ed.selectionStart, e = ed.selectionEnd, v = ed.value;
  const multi = v.slice(s, e).includes("\n");
  if (!multi && !outdent) return false;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  let le = v.indexOf("\n", e); if (le < 0) le = v.length;
  const block = v.slice(ls, le);
  const next = block.split("\n").map((l) => outdent ? l.replace(/^(?:  |\t)/, "") : "  " + l).join("\n");
  edReplace(ed, next, ls, ls + next.length, true);
  return true;
}

function kitAutoIndentEdit(ed) {
  const s = ed.selectionStart, e = ed.selectionEnd;
  if (s !== e) return false;
  const v = ed.value;
  const ls = v.lastIndexOf("\n", s - 1) + 1;
  const line = v.slice(ls, s);
  if (!line.trim() && ls === s) return false;
  const base = (line.match(/^\s*/) || [""])[0];
  const before = v[s - 1] || "", after = v[s] || "";
  const opens = /[{([]\s*$/.test(line) || /:\s*$/.test(line) && !/:\s*\/\//.test(line);
  const pair = (before === "{" && after === "}") || (before === "[" && after === "]") || (before === "(" && after === ")");
  const indent = base + (opens ? "  " : "");
  const text = pair ? `\n${indent}\n${base}` : `\n${indent}`;
  const caret = s + 1 + indent.length;
  edReplace(ed, text, caret, caret, false);
  return true;
}

function kitEditorKeydown(e, ed) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return false;
  const s = ed.selectionStart, en = ed.selectionEnd, v = ed.value;
  if (e.key === "Enter" && s === en) {
    if (kitAutoIndentEdit(ed)) { e.preventDefault(); return true; }
    return false;
  }
  if (e.key === "Backspace" && s === en && s > 0) {
    const pairs = { "{": "}", "[": "]", "(": ")", "<": ">", '"': '"', "'": "'", "`": "`" };
    if (pairs[v[s - 1]] && pairs[v[s - 1]] === v[s]) {
      e.preventDefault();
      ed.setRangeText("", s - 1, s + 1, "start");
      ed.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
  }
  if (s === en && ["}", "]", ")"].includes(e.key) && v[s] === e.key) {
    e.preventDefault();
    ed.setSelectionRange(s + 1, s + 1);
    return true;
  }
  if (s === en && ['"', "'", "`"].includes(e.key) && v[s] === e.key) {
    e.preventDefault();
    ed.setSelectionRange(s + 1, s + 1);
    return true;
  }
  const openPairs = { "(": ")", "[": "]", "{": "}" };
  if (s === en && openPairs[e.key] && (!v[s] || /[\s)\]},;.]/.test(v[s]))) {
    e.preventDefault();
    kitInsertToken(ed, e.key);
    return true;
  }
  return false;
}

// Pure formatter: exact JSON; string/comment-aware brace formatting for JS/TS/CSS;
// block-tag indentation for HTML that leaves <pre>/<script>/<style> bodies intact.
function wspFormatCode(text, lang = "") {
  const src = String(text || "").replace(/\r\n/g, "\n");
  const l = String(lang || "").toLowerCase();
  if (!src.trim()) return { code: src };
  if (l === "json" || (!l && /^[\[{]/.test(src.trim()))) {
    try { return { code: JSON.stringify(JSON.parse(src), null, 2) + "\n" }; }
    catch (e) { if (l === "json") return { code: src, error: e.message }; }
  }
  if (["js", "ts", "jsx", "tsx", "css"].includes(l)) {
    let out = "", depth = 0, paren = 0, i = 0, lineStart = true;
    const nl = () => {
      out = out.replace(/[ \t]+$/g, "");
      if (!out.endsWith("\n")) out += "\n";
      lineStart = true;
    };
    const put = (chunk) => {
      if (lineStart && chunk !== "\n") { out += "  ".repeat(Math.max(0, depth)); lineStart = false; }
      out += chunk;
    };
    while (i < src.length) {
      const ch = src[i], nx = src[i + 1] || "";
      if (ch === "/" && nx === "/" && l !== "css") {
        const end = src.indexOf("\n", i); const stop = end < 0 ? src.length : end;
        put(src.slice(i, stop)); nl(); i = stop; continue;
      }
      if (ch === "/" && nx === "*") {
        const end = src.indexOf("*/", i + 2); const stop = end < 0 ? src.length : end + 2;
        put(src.slice(i, stop)); i = stop; continue;
      }
      // Regex literals (/[{}]/, /a\/b/g) are opaque, like strings: never count their braces.
      if (ch === "/" && l !== "css" && /(?:^|[=(,:!&|?;{[\n]\s*|\breturn\s*|=>\s*)$/.test(out)) {
        let j = i + 1, inClass = false, closed = false;
        while (j < src.length && src[j] !== "\n") {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === "[") inClass = true;
          else if (src[j] === "]") inClass = false;
          else if (src[j] === "/" && !inClass) { closed = true; j++; while (/[a-z]/i.test(src[j] || "")) j++; break; }
          j++;
        }
        if (closed) { put(src.slice(i, j)); i = j; continue; }
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        let j = i + 1;
        while (j < src.length) {
          if (src[j] === "\\") { j += 2; continue; }
          if (src[j] === ch) { j++; break; }
          j++;
        }
        put(src.slice(i, j)); i = j; continue;
      }
      if (/\s/.test(ch)) {
        if (ch === "\n") { if (!lineStart) put(" "); i++; continue; }
        if (!lineStart && !out.endsWith(" ")) out += " ";
        i++; continue;
      }
      if (ch === "{") { put(lineStart || out.endsWith(" ") || out.endsWith("(") || out.endsWith("[") ? "{" : " {"); depth++; nl(); i++; continue; }
      if (ch === "}") {
        if (l === "css") {
          if (!lineStart && !/[;{]\s*$/.test(out)) put(";");
          if (!lineStart) nl();
          depth = Math.max(0, depth - 1);
          put("}"); nl(); i++; continue;
        }
        if (!lineStart) nl();
        depth = Math.max(0, depth - 1);
        put("}");
        const rest = src.slice(i + 1).match(/^(\s*)([;,)\].]|(?:else|catch|finally|while)\b)/);
        if (rest && /^[;,)\].]$/.test(rest[2])) { /* keep trailing ; , ) ] . on this line */ }
        else if (rest) { put(" " + rest[2]); i += 1 + rest[1].length + rest[2].length; continue; }
        else nl();
        i++; continue;
      }
      if (ch === ":" && l === "css" && depth > 0) {
        put(":");
        if (!/\s/.test(nx)) out += " ";
        i++; continue;
      }
      if (ch === "(" && l !== "css" && /\b(?:if|for|while|switch|catch)$/.test(out)) out += " ";
      if (ch === "(" || ch === "[") paren++;
      if (ch === ")" || ch === "]") paren = Math.max(0, paren - 1);
      if (ch === ";" && (l === "css" || paren === 0)) { put(";"); nl(); i++; continue; }
      if (ch === "," && l === "css" && depth === 0) { put(","); nl(); i++; continue; }
      put(ch); i++;
    }
    const code = out.split("\n").map((x) => x.replace(/[ \t]+$/g, "").replace(/\{\s+$/, "{")).join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
    return { code };
  }
  if (l === "html") {
    const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "!doctype", "!--"]);
    const tokens = src.match(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g) || [];
    let depth = 0;
    const lines = [];
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k];
      if (!t.trim()) continue;
      if (t.startsWith("<")) {
        const close = /^<\//.test(t);
        const name = (t.match(/^<\/?\s*([\w!-]+)/)?.[1] || "").toLowerCase();
        if (close) depth = Math.max(0, depth - 1);
        const textTok = tokens[k + 1] && !tokens[k + 1].startsWith("<") && !tokens[k + 1].includes("\n") && tokens[k + 1].trim().length < 80 ? tokens[k + 1].trim() : "";
        const closeTok = textTok && tokens[k + 2]?.toLowerCase() === `</${name}>` ? tokens[k + 2] : "";
        if (!close && textTok && closeTok && !["script", "style", "pre", "textarea"].includes(name)) {
          lines.push("  ".repeat(depth) + t + textTok + closeTok);
          k += 2; continue;
        }
        lines.push("  ".repeat(depth) + t.trim());
        if (!close && !/\/>$/.test(t) && !voidTags.has(name)) depth++;
        if (!close && (name === "pre" || name === "textarea") && tokens[k + 1] && !tokens[k + 1].startsWith("<")) {
          lines.push(tokens[++k].replace(/\n$/, ""));
          if (/^<\/(pre|textarea)>/i.test(tokens[k + 1] || "")) { depth = Math.max(0, depth - 1); lines.push("  ".repeat(depth) + tokens[++k].trim()); }
        }
      } else {
        const raw = t.trim();
        if (raw) for (const row of raw.split("\n")) if (row.trim()) lines.push("  ".repeat(depth) + row.trim());
      }
    }
    return { code: lines.join("\n") + "\n" };
  }
  return { code: src.replace(/[ \t]+$/gm, "") };
}

function kitFormatEditor() {
  const ed = $("#wi-ed");
  if (!ed || !wsp.editing) { toast("open a file to format", true); return; }
  const r = wspFormatCode(ed.value, langOf(wsp.editing));
  if (r.error) { toast("format: " + r.error, true); return; }
  if (r.code === ed.value) { toast("already formatted"); return; }
  const top = ed.scrollTop;
  let native = false;
  if (document.activeElement === ed && typeof document.execCommand === "function") {
    ed.setSelectionRange(0, ed.value.length);
    try { native = document.execCommand("insertText", false, r.code); } catch { native = false; }
  }
  if (!native) {
    ed.setRangeText(r.code, 0, ed.value.length, "start");
    ed.dispatchEvent(new Event("input", { bubbles: true }));
  }
  ed.scrollTop = top;
  toast("formatted " + wsp.editing);
}

// Inline find bar (current file by default, whole project one tap away).
function kitFindUI() {
  const pane = $("#wsp-ed"), ed = $("#wi-ed");
  if (!pane || !ed) { wiFind(); return; }
  $("#wsp-find-bar")?.remove();
  const word = wiWordAtCaret();
  const bar = document.createElement("div");
  bar.className = "wsp-find-bar"; bar.id = "wsp-find-bar";
  bar.innerHTML = `${wsIcon("search")}<input id="wsp-find-in" placeholder="Find in file…" value="${esc(word)}" spellcheck="false" aria-label="Find text"><span class="wf-count" id="wsp-find-n">0/0</span><button type="button" data-fnav="-1" aria-label="Previous match">↑</button><button type="button" data-fnav="1" aria-label="Next match">↓</button><button type="button" data-fall title="Search all workspace files">All files</button><button type="button" data-fx aria-label="Close find">✕</button>`;
  pane.insertBefore(bar, $(".wi-hl-wrap", pane) || pane.firstChild);
  const inp = $("#wsp-find-in");
  const run = (dir = 0) => {
    const q = inp.value;
    const v = ed.value;
    kit.findMatches = [];
    if (q) {
      const ql = q.toLowerCase(), vl = v.toLowerCase();
      for (let at = vl.indexOf(ql); at >= 0 && kit.findMatches.length < 2000; at = vl.indexOf(ql, at + Math.max(1, q.length))) kit.findMatches.push(at);
    }
    const total = kit.findMatches.length;
    if (!total) { $("#wsp-find-n").textContent = "0/0"; return; }
    if (dir) kit.findIdx = (kit.findIdx + dir + total) % total;
    else {
      const after = kit.findMatches.findIndex((p) => p >= ed.selectionStart);
      kit.findIdx = after < 0 ? 0 : after;
    }
    const at = kit.findMatches[kit.findIdx];
    $("#wsp-find-n").textContent = `${kit.findIdx + 1}/${total}`;
    ed.focus({ preventScroll: true });
    ed.setSelectionRange(at, at + q.length);
    const line = v.slice(0, at).split("\n").length;
    const lh = parseFloat(getComputedStyle(ed).lineHeight) || 19;
    ed.scrollTop = Math.max(0, (line - 4) * lh);
    ed.dispatchEvent(new Event("scroll"));
  };
  inp.addEventListener("input", () => run(0));
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); run(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { e.preventDefault(); bar.remove(); ed.focus(); }
  });
  bar.addEventListener("click", (e) => {
    if (e.target.closest("[data-fx]")) { bar.remove(); ed.focus(); }
    else if (e.target.closest("[data-fnav]")) run(Number(e.target.closest("[data-fnav]").dataset.fnav));
    else if (e.target.closest("[data-fall]")) { const q = inp.value.trim(); bar.remove(); if (q) kitGrep(q); }
  });
  inp.focus(); inp.select(); run(0);
}

function kitAskAboutFile(recipe = "") {
  const path = wsp.editing || wsp.sel || "";
  const ed = $("#wi-ed");
  const sel = ed && ed.selectionEnd > ed.selectionStart ? ed.value.slice(ed.selectionStart, ed.selectionEnd).slice(0, 3500) : "";
  const line = ed ? ed.value.slice(0, ed.selectionStart).split("\n").length : 0;
  const ctx = path && !path.endsWith("/")
    ? `\n\nContext: workspace file \`${path}\`${line ? ` (caret at line ${line})` : ""}.${sel ? `\n\nSelected code:\n\`\`\`${langOf(path)}\n${sel}\n\`\`\`` : " Read it with fs_read first, then edit it in place with fs_patch."}`
    : "";
  const base = recipe || (sel ? "Explain this selected code, point out any bugs or edge cases, and suggest concrete improvements" : `Review \`${path || "this project"}\` for bugs, edge cases and clarity, and apply safe improvements with fs_patch`);
  stagePrompt(base + ctx);
}

function stagePrompt(text, sendNow = false) {
  closeSheets();
  if (!wsp.open) openWorkspace(null, "chat");
  else kitTab("chat", { user: true });
  const inp = $("#cinput");
  inp.value = text;
  store.set("draft", text);
  autosize(inp);
  if (sendNow) {
    if (chatCtl) { toast("staged in composer — agent is still replying", true); return; }
    if (!$("#pauto").checked) { $("#pauto").checked = true; saveParams(); }
    sendChat();
  } else {
    inp.focus();
    inp.setSelectionRange(inp.value.length, inp.value.length);
    toast("prompt staged — edit or send");
  }
}

// ---- 9. live preview console REPL & element inspector --------------------------
function replAppend(kind, text) {
  const body = $("#wsp-con-b");
  const row = document.createElement("div");
  row.className = "cl repl-" + kind;
  row.textContent = text;
  const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  body.appendChild(row);
  while (body.childElementCount > 500) body.firstChild?.remove();
  if (stick) body.scrollTop = body.scrollHeight;
}

async function kitReplRun(expr) {
  const code = String(expr || "").trim();
  if (!code) return;
  if (!wspEntry()) { toast("no runnable entry point — add index.html or main.js first", true); return; }
  kit.replHist = [code, ...kit.replHist.filter((x) => x !== code)].slice(0, 40);
  store.set("wsp.replHist", kit.replHist);
  kit.replIdx = -1;
  replAppend("in", "› " + code);
  const fr = $("#wsp-frame");
  if (!fr.srcdoc || wsp.builtSig !== wsp.ssig) {
    replAppend("meta", "… building current workspace");
    wsp.probe = true;
    try { await wspBuild(); } finally { wsp.probe = false; }
    await new Promise((r) => setTimeout(r, 350));
  }
  if (!fr.srcdoc || !fr.contentWindow) { replAppend("err", "✕ preview did not load"); return; }
  const id = "e" + (++kit.replSeq);
  await new Promise((resolve) => {
    const timer = setTimeout(() => { kit.pendingEval.delete(id); replAppend("err", "✕ evaluation timed out — reload the preview and try again"); resolve(); }, 4000);
    kit.pendingEval.set(id, () => { clearTimeout(timer); resolve(); });
    fr.contentWindow.postMessage({ __wsp: "eval", id, expr: code }, "*");
  });
}

function kitSetInspect(on) {
  kit.inspect = Boolean(on);
  $("#wsp-inspect-btn")?.setAttribute("aria-pressed", String(kit.inspect));
  $("#wsp-stage")?.classList.toggle("inspecting", kit.inspect);
  if (!on) $("#wsp-frame")?.contentWindow?.postMessage({ __wsp: "inspect", on: false }, "*");
}

function kitOnFrameMessage(d) {
  if (d.__wsp === "eval_result") {
    const done = kit.pendingEval.get(d.id);
    if (!done) return;
    kit.pendingEval.delete(d.id);
    replAppend(d.ok ? "out" : "err", (d.ok ? "← " : "✕ ") + (d.text ?? "undefined"));
    done();
    return;
  }
  if (d.__wsp === "inspect_hit") {
    kitSetInspect(false);
    const card = $("#wsp-inspect-card");
    if (!card) return;
    const st = d.styles || {};
    card.hidden = false;
    card.innerHTML = `<div class="wic-h"><code>${esc(d.selector || d.tag)}</code><span class="grow"></span><button type="button" class="wsp-icon-btn" data-wic="close" aria-label="Close inspector">${wsIcon("x")}</button></div>
      <div class="wic-meta"><span>${esc(d.tag)} · ${d.rect?.w ?? "?"}×${d.rect?.h ?? "?"}</span>${st.font ? `<span>${esc(st.font)}</span>` : ""}${st.radius && st.radius !== "0px" ? `<span>r ${esc(st.radius)}</span>` : ""}</div>
      <div class="wic-swatches"><span><i style="background:${esc(st.color || "#fff")}"></i>text ${esc(st.color || "")}</span><span><i style="background:${esc(st.background || "transparent")}"></i>bg ${esc(st.background || "")}</span></div>
      ${d.text ? `<div class="wic-text">${esc(d.text)}</div>` : ""}
      <div class="wic-acts"><button type="button" class="btn" data-wic="ai">${wsIcon("sparkles")} Restyle with AI</button><button type="button" class="btn q" data-wic="copy">Copy selector</button>${d.src && wsFiles.some((f) => f.path === d.src) ? `<button type="button" class="btn q" data-wic="src">Edit ${esc(d.src)}</button>` : ""}</div>`;
    card.onclick = (e) => {
      const a = e.target.closest("[data-wic]")?.dataset.wic;
      if (a === "close") card.hidden = true;
      else if (a === "copy") copyText(d.selector || d.tag);
      else if (a === "src") { card.hidden = true; wspEdit(d.src); }
      else if (a === "ai") {
        card.hidden = true;
        stagePrompt(`Restyle the element matching \`${d.selector}\` (<${d.tag}>${d.text ? `, text: "${d.text.slice(0, 80)}"` : ""}) in the workspace app${d.src ? ` (loaded from ${d.src})` : ""}. Current computed styles: color ${st.color}, background ${st.background}, font ${st.font}, padding ${st.padding}, radius ${st.radius}. Locate its CSS/markup with fs_grep and update it with fs_patch so it looks profoundly modern and mobile-friendly: `);
      }
    };
  }
}

// ---- 10. snippets & AI recipes -------------------------------------------------
const SNIPPETS = [
  { id: "fetch", title: "fetch JSON + timeout", lang: "js", code: "async function fetchJSON(url, { timeout = 8000, ...opts } = {}) {\n  const ctl = new AbortController();\n  const timer = setTimeout(() => ctl.abort(), timeout);\n  try {\n    const res = await fetch(url, { ...opts, signal: ctl.signal });\n    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);\n    return await res.json();\n  } finally {\n    clearTimeout(timer);\n  }\n}" },
  { id: "store", title: "Reactive localStorage store", lang: "js", code: "function createStore(key, initial) {\n  let state;\n  try { state = { ...initial, ...JSON.parse(localStorage.getItem(key) || \"{}\") }; }\n  catch { state = { ...initial }; }\n  const subs = new Set();\n  return {\n    get: () => state,\n    set(patch) {\n      state = { ...state, ...(typeof patch === \"function\" ? patch(state) : patch) };\n      localStorage.setItem(key, JSON.stringify(state));\n      subs.forEach((fn) => fn(state));\n    },\n    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },\n  };\n}" },
  { id: "debounce", title: "Debounce & throttle", lang: "js", code: "const debounce = (fn, ms = 200) => {\n  let t;\n  return (...args) => {\n    clearTimeout(t);\n    t = setTimeout(() => fn(...args), ms);\n  };\n};\n\nconst throttle = (fn, ms = 100) => {\n  let last = 0;\n  return (...args) => {\n    const now = performance.now();\n    if (now - last >= ms) { last = now; fn(...args); }\n  };\n};" },
  { id: "delegate", title: "Event delegation", lang: "js", code: "document.addEventListener(\"click\", (e) => {\n  const btn = e.target.closest(\"[data-action]\");\n  if (!btn) return;\n  const { action, id } = btn.dataset;\n  // handle action + id here\n});" },
  { id: "canvas", title: "Canvas 2D DPR loop", lang: "js", code: "const canvas = document.querySelector(\"canvas\");\nconst ctx = canvas.getContext(\"2d\");\nfunction resize() {\n  const dpr = Math.min(devicePixelRatio || 1, 2);\n  const r = canvas.getBoundingClientRect();\n  canvas.width = Math.round(r.width * dpr);\n  canvas.height = Math.round(r.height * dpr);\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n}\nnew ResizeObserver(resize).observe(canvas);\nfunction frame(t) {\n  const { width, height } = canvas.getBoundingClientRect();\n  ctx.clearRect(0, 0, width, height);\n  // draw using CSS pixel coordinates\n  requestAnimationFrame(frame);\n}\nrequestAnimationFrame(frame);" },
  { id: "reveal", title: "IntersectionObserver reveal", lang: "js", code: "const io = new IntersectionObserver((entries) => {\n  for (const entry of entries) {\n    if (entry.isIntersecting) {\n      entry.target.classList.add(\"visible\");\n      io.unobserve(entry.target);\n    }\n  }\n}, { threshold: 0.15 });\ndocument.querySelectorAll(\".reveal\").forEach((el) => io.observe(el));" },
  { id: "glass", title: "Glass surface + tokens", lang: "css", code: ".glass-card {\n  background: linear-gradient(160deg, rgba(255,255,255,.07), rgba(255,255,255,.02));\n  border: 1px solid rgba(255,255,255,.1);\n  border-radius: 20px;\n  backdrop-filter: blur(20px) saturate(160%);\n  -webkit-backdrop-filter: blur(20px) saturate(160%);\n  box-shadow: 0 1px 0 rgba(255,255,255,.06) inset, 0 24px 48px -24px rgba(0,0,0,.7);\n}" },
  { id: "safegrid", title: "Responsive auto-grid", lang: "css", code: ".auto-grid {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));\n  gap: clamp(12px, 2.5vw, 24px);\n  padding: clamp(14px, 3vw, 32px);\n  padding-bottom: calc(clamp(14px, 3vw, 32px) + env(safe-area-inset-bottom));\n}" },
  { id: "motion", title: "Reduced-motion transition", lang: "css", code: ".pressable {\n  transition: transform .16s cubic-bezier(.22,1,.36,1), box-shadow .2s ease;\n  touch-action: manipulation;\n  -webkit-tap-highlight-color: transparent;\n}\n.pressable:active { transform: scale(.97); }\n@media (prefers-reduced-motion: reduce) {\n  .pressable { transition: none; }\n}" },
  { id: "component", title: "Preact component (ESM)", lang: "jsx", code: "import { h, render } from \"https://esm.sh/preact\";\nimport { useState } from \"https://esm.sh/preact/hooks\";\n\nfunction Counter() {\n  const [count, setCount] = useState(0);\n  return (\n    <button class=\"btn\" onClick={() => setCount(count + 1)}>\n      Count: {count}\n    </button>\n  );\n}\n\nrender(<Counter />, document.getElementById(\"app\"));" },
  { id: "unit", title: "Unit test (app_test)", lang: "js", code: "describe(\"math\", () => {\n  it(\"adds numbers\", () => {\n    expect(1 + 2).toBe(3);\n  });\n\n  it(\"handles empty input\", () => {\n    expect([].length).toBe(0);\n  });\n});" },
  { id: "dialog", title: "Accessible modal open/close", lang: "js", code: "function openDialog(dialog) {\n  if (dialog.open) return;\n  dialog.showModal();\n  const onKey = (e) => { if (e.key === \"Escape\") dialog.close(); };\n  dialog.addEventListener(\"keydown\", onKey);\n  dialog.addEventListener(\"click\", (e) => { if (e.target === dialog) dialog.close(); });\n  dialog.addEventListener(\"close\", () => dialog.removeEventListener(\"keydown\", onKey), { once: true });\n}" },
];

const AI_RECIPES = [
  { id: "tests", title: "Write & run tests", desc: "Unit + UI tests via app_test", icon: "check", send: true, prompt: "Write thorough tests for this workspace app: unit tests in tests/*.test.js for pure logic and a browser UI flow in tests/app.test.json using app_test steps ({click}, {type}, {expect}, {wait_for}). Then run app_test {all: true} and fix every failure until all tests pass." },
  { id: "mobile", title: "Mobile-first pass", desc: "Touch targets, safe-area, dvh", icon: "sliders", send: true, prompt: "Audit this workspace app for mobile usability and upgrade it: 44px+ touch targets, safe-area-inset padding, 100dvh layout, no horizontal overflow at 360px, inputs at 16px+ to prevent iOS zoom, touch-friendly gestures, and responsive breakpoints. Apply the edits with fs_patch and verify with app_debug." },
  { id: "a11y", title: "Accessibility audit", desc: "ARIA, focus, contrast, keyboard", icon: "eye", prompt: "Audit this workspace app for accessibility (WCAG 2.2 AA): semantic landmarks, labels on every control, visible :focus-visible states, keyboard navigation, focus trapping in modals, color contrast, and prefers-reduced-motion. Fix every issue with fs_patch and summarize the changes." },
  { id: "perf", title: "Performance pass", desc: "Rendering, layout thrash, load", icon: "pulse", prompt: "Profile and optimize this workspace app's performance: eliminate layout thrashing, debounce expensive handlers, lazy-load non-critical work, avoid unnecessary re-renders, respect devicePixelRatio caps on canvas, and pause animations when document.hidden. Apply fixes with fs_patch." },
  { id: "polish", title: "Visual & motion polish", desc: "Micro-interactions, depth, type", icon: "sparkles", prompt: "Elevate this workspace app's visual design to flagship quality: cohesive design tokens, refined typography scale, layered glass/surface depth, purposeful micro-interactions, empty/loading/error states, and reduced-motion fallbacks — without breaking existing functionality." },
  { id: "pwa", title: "Offline & persistence", desc: "Local state, export/import, PWA", icon: "save", prompt: "Make this workspace app resilient offline: persist user state safely in localStorage with schema versioning and migration, add JSON export/import, handle storage quota errors gracefully, and add a web app manifest if appropriate." },
  { id: "security", title: "Security review", desc: "XSS, injection, unsafe HTML", icon: "bug", prompt: "Security-review this workspace: find any XSS sinks (innerHTML/outerHTML/document.write/eval), unsafe URL handling, injection risks, prototype pollution, or exposed secrets. Replace unsafe patterns with safe DOM/text APIs and validation using fs_patch." },
  { id: "refactor", title: "Refactor open file", desc: "Clean structure, no behavior change", icon: "braces", file: true, prompt: "Refactor for clarity and maintainability: extract cohesive functions/components, remove dead code and duplication, improve naming and error handling, while preserving exact external behavior. Run ws_check afterwards." },
  { id: "types", title: "Add TypeScript types", desc: "Convert JS module to typed TS", icon: "file", file: true, prompt: "Convert this JavaScript file to strict, idiomatic TypeScript (rename to .ts and update imports): precise interfaces/types for data and function signatures, no `any` unless unavoidable, and verify with ws_check." },
  { id: "explain", title: "Explain architecture", desc: "Map data flow & file roles", icon: "book", prompt: "Read the workspace and explain its architecture concisely: entry point, file responsibilities, state/data flow, external dependencies, and the riskiest spots to change next." },
  { id: "readme", title: "Generate README & docs", desc: "Setup, API, file map", icon: "file", prompt: "Generate a polished README.md for this workspace from the actual code: what it does, features, file structure, how to run/develop locally, keyboard shortcuts, browser support, and extension points. Write it with fs_write." },
  { id: "bugs", title: "Hunt edge-case bugs", desc: "Null states, races, bad input", icon: "search", file: true, prompt: "Hunt for real bugs in this code: null/undefined access, async race conditions, event listener leaks, off-by-one errors, invalid input, and storage failures. Fix each confirmed bug with fs_patch and verify with ws_check." },
  { id: "feature", title: "Add a feature", desc: "Describe what to add next", icon: "plus", prompt: "Add this feature to the workspace app (keep the existing design language and verify with app_debug after implementing): " },
  { id: "commit", title: "Commit message", desc: "Conventional commit from diff", icon: "git", prompt: "Review the current workspace files and recent changes, then write a crisp Conventional Commit message (type(scope): summary + concise bullet body of what changed and why)." },
];

// ---- 11. toolkit catalog & output pane ------------------------------------------
function kitOpen(on) {
  const panel = $("#wsp-kit");
  if (!panel) return;
  panel.hidden = !on;
  $("#wsp")?.classList.toggle("kit-open", on);
  if (on) { kitEnsureTools(); renderKit(); }
  kitSync();
}

function kitOut(html) {
  const box = $("#wsp-kit-out");
  box.hidden = false;
  box.innerHTML = `<div class="ko-card">${html}</div>`;
  box.scrollIntoView({ block: "nearest", behavior: REDUCED ? "auto" : "smooth" });
}
function kitOutClose() { const b = $("#wsp-kit-out"); b.hidden = true; b.replaceChildren(); }
const koHead = (title, sub = "") => `<div class="ko-head"><div class="grow"><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</div><button type="button" class="wsp-icon-btn" data-ko="close" aria-label="Close output">${wsIcon("x")}</button></div>`;

function diagRows(list) {
  return list.length ? `<div class="ko-list">${list.slice(0, 40).map((d) => {
    const path = d.path || "", line = d.line || 0, col = d.col || 0;
    const sev = d.severity === "error" || d.level === "error" ? "error" : "warn";
    return `<button type="button" class="ko-row ${sev}" data-ko="goto" data-p="${esc(path)}" data-l="${line}" data-c="${col}"><span class="ko-badge">${sev === "error" ? "✖" : "⚠"}</span><span class="grow"><b>${esc(d.message || d.text || "")}</b>${d.excerpt ? `<code>${esc(String(d.excerpt).trim().slice(0, 140))}</code>` : ""}</span><small>${esc(path)}${line ? ":" + line : ""}</small></button>`;
  }).join("")}</div>` : "";
}

async function kitStaticCheck() {
  kitOut(koHead("Static check", "Running ws_check across every workspace file…") + `<div class="ko-loading"><i></i>Checking imports, exports, syntax, CSS and HTML references…</div>`);
  try {
    const r = await wsExec("ws_check", { limit: 60 });
    const diags = r.diagnostics ?? [];
    const errs = diags.filter((d) => d.severity === "error").length;
    const pkgs = (r.packages || []).join(", ");
    kitOut(koHead(errs ? `${errs} error${errs > 1 ? "s" : ""} found` : "Static check clean", `${diags.length} diagnostic${diags.length === 1 ? "" : "s"}${r.entry ? " · entry " + r.entry : ""}${pkgs ? " · packages: " + pkgs : ""}`)
      + (diags.length ? diagRows(diags) + (errs ? `<div class="ko-foot"><button type="button" class="btn" data-ko="fix">${wsIcon("sparkles")} Fix with AI</button></div>` : "") : `<div class="ko-ok">${wsIcon("check")} No static errors or warnings.</div>`));
  } catch (e) { kitOut(koHead("Static check failed") + `<div class="ko-err">${esc(e.message)}</div>`); }
}

async function kitRuntimeDebug() {
  kitOut(koHead("Runtime debug", "Building the app and collecting live browser errors…") + `<div class="ko-loading"><i></i>Running preview probe + app_debug…</div>`);
  try {
    wsp.probe = true;
    try { await wspBuild(); } finally { wsp.probe = false; }
    const r = await wsExec("app_debug", { wait_ms: 2500 });
    const st = r.static?.diagnostics ?? [];
    const rt = [...(r.runtime?.errors || []).map((e) => ({ ...e, severity: "error" })), ...(r.runtime?.warnings || []).map((e) => ({ ...e, severity: "warning" }))];
    const all = [...rt, ...st];
    kitOut(koHead(r.ok ? "Runtime & static clean" : "Issues detected", `runtime: ${r.runtime?.status || "unknown"} · ${r.static?.errors ?? 0} static errors · ${(r.runtime?.errors || []).length} runtime errors`)
      + (all.length ? diagRows(all) + `<div class="ko-foot"><button type="button" class="btn" data-ko="fix">${wsIcon("sparkles")} Fix all with AI</button><button type="button" class="btn q" data-ko="console">Open console</button></div>` : `<div class="ko-ok">${wsIcon("check")} App ran with no static or runtime errors.</div>`));
    kitSync();
  } catch (e) { kitOut(koHead("Debug failed") + `<div class="ko-err">${esc(e.message)}</div>`); }
}

async function kitRunTests() {
  if (!wspEntry()) { kitOut(koHead("No entry point", "Add index.html or main.js before running browser tests.")); return; }
  kitOut(koHead("Browser tests", "Running every *.test.js and *.test.json in hidden sandboxes…") + `<div class="ko-loading"><i></i>Executing in this device's browser runner…</div>`);
  wspRunnerTick(true);
  const poll = setInterval(() => wspRunnerTick(true), 1200);
  try {
    const r = await wsExec("app_test", { all: true, timeout_ms: 30000 });
    if (r.status !== "ran") {
      kitOut(koHead("Tests did not run", r.status || "") + `<div class="ko-err">${esc(r.message || "unknown runner status")}</div>`);
      return;
    }
    const rows = (r.results || []).map((c) => `<div class="ko-test ${c.ok ? "ok" : "bad"}"><b>${c.ok ? "✓" : "✕"} ${esc(c.name || c.kind)}</b><span>${c.ms ?? 0} ms</span>${c.failure ? `<p>${esc(c.failure.message || "failed")}${c.failure.step ? ` (step ${c.failure.step}: ${esc(c.failure.action || "")})` : ""}</p>` : ""}${(c.tests || []).filter((t) => !t.ok).map((t) => `<p>↳ ${esc(t.name)}: ${esc(t.message || "failed")}</p>`).join("")}</div>`).join("");
    kitOut(koHead(r.failed ? `${r.failed} failing · ${r.passed} passing` : `All ${r.passed} test case${r.passed === 1 ? "" : "s"} passed`, r.failed ? "Fix the failing assertions below" : "Verified in real browser sandboxes")
      + rows
      + `<div class="ko-foot">${r.failed ? `<button type="button" class="btn" data-ko="fixtests">${wsIcon("sparkles")} Fix failing tests</button>` : ""}<button type="button" class="btn q" data-ko="retest">Re-run</button></div>`);
    kit.lastTestResults = r;
  } catch (e) {
    const noTests = /no tests found/i.test(e.message);
    kitOut(koHead(noTests ? "No tests yet" : "Test run failed", noTests ? "Generate unit + UI tests in one tap" : "") + `<div class="${noTests ? "dim" : "ko-err"}" style="font-size:12px;line-height:1.5">${esc(e.message)}</div>${noTests ? `<div class="ko-foot"><button type="button" class="btn" data-ko="gentests">${wsIcon("sparkles")} Write tests with AI</button></div>` : ""}`);
  } finally { clearInterval(poll); }
}

const QUICK_TOOLS = [
  { name: "fs_grep", label: "Grep files", ph: "Regex pattern, e.g. addEventListener|TODO", arg: "pattern", extra: { limit: 80 } },
  { name: "web_search", label: "Web search", ph: "Search docs, APIs, error messages…", arg: "query", extra: { limit: 5 } },
  { name: "calculate", label: "Calculate", ph: "Expression, e.g. (23*19)+14 or sqrt(2)", arg: "expression" },
  { name: "memory_recall", label: "Recall memory", ph: "Topic or decision to recall (empty = recent)", arg: "query", extra: { k: 6 } },
  { name: "http_request", label: "HTTP GET", ph: "https://api.example.com/data", arg: "url", extra: { method: "GET" } },
];

function kitQuickToolForm(name = "fs_grep") {
  const t = QUICK_TOOLS.find((x) => x.name === name) || QUICK_TOOLS[0];
  kitOut(koHead(t.label, `Router tool · ${t.name}`)
    + `<form class="ko-form" id="ko-tool-form"><div class="ko-tabs">${QUICK_TOOLS.map((q) => `<button type="button" class="${q.name === t.name ? "on" : ""}" data-ko="qtool" data-n="${q.name}">${esc(q.label)}</button>`).join("")}</div>
      <div class="row" style="flex-wrap:nowrap;margin-top:8px"><input id="ko-tool-in" class="tool-form-in grow" placeholder="${esc(t.ph)}" spellcheck="false" autocapitalize="off" aria-label="${esc(t.label)} input"><button type="submit" class="btn">Run</button></div></form>
    <div id="ko-tool-res" style="margin-top:8px"></div>`);
  const inp = $("#ko-tool-in");
  inp.focus();
  $("#ko-tool-form").onsubmit = async (e) => {
    e.preventDefault();
    const val = inp.value.trim();
    if (!val && t.name !== "memory_recall") { inp.focus(); return; }
    const res = $("#ko-tool-res");
    res.innerHTML = `<div class="ko-loading"><i></i>Running ${esc(t.name)}…</div>`;
    try {
      const r = await wsExec(t.name, { ...(t.extra || {}), [t.arg]: val });
      kit.lastToolResult = { name: t.name, query: val, result: r };
      if (t.name === "fs_grep") {
        const matches = r.matches ?? r.results ?? [];
        res.innerHTML = matches.length
          ? `<div class="ko-list">${matches.slice(0, 60).map((m) => `<button type="button" class="ko-row" data-ko="goto" data-p="${esc(m.path)}" data-l="${m.line || 0}" data-c="${m.col || m.column || 1}"><span class="grow"><b>${esc(m.path)}:${m.line}</b><code>${esc((m.text || m.line_text || m.match || "").trim().slice(0, 160))}</code></span></button>`).join("")}</div>`
          : `<pre class="ko-pre">${esc(JSON.stringify(r, null, 2).slice(0, 6000))}</pre>`;
      } else if (t.name === "web_search") {
        const items = r.results ?? r.items ?? [];
        res.innerHTML = items.length
          ? items.slice(0, 6).map((it) => `<div class="ko-web"><a href="${esc(it.url || it.link || "#")}" target="_blank" rel="noopener noreferrer">${esc(it.title || it.url || "result")}</a><p>${esc(it.snippet || it.description || it.text || "")}</p></div>`).join("") + kitToolSendRow()
          : `<pre class="ko-pre">${esc(JSON.stringify(r, null, 2).slice(0, 6000))}</pre>${kitToolSendRow()}`;
      } else {
        res.innerHTML = `<pre class="ko-pre">${esc(JSON.stringify(r, null, 2).slice(0, 6000))}</pre>${kitToolSendRow()}`;
      }
    } catch (err) { res.innerHTML = `<div class="ko-err">${esc(err.message)}</div>`; }
  };
}
const kitToolSendRow = () => `<div class="ko-foot"><button type="button" class="btn q" data-ko="sendres">${wsIcon("chat")} Use in agent chat</button><button type="button" class="btn q" data-ko="copyres">Copy JSON</button></div>`;
const kitGrep = (q) => { if (wspIsMobile()) kitTab("tools"); else kitOpen(true); kitQuickToolForm("fs_grep"); $("#ko-tool-in").value = q; $("#ko-tool-form").requestSubmit(); };

async function kitEnsureTools() {
  if (kit.toolsRequested || toolList.length) return;
  kit.toolsRequested = true;
  try { await loadTools(); renderKit(); } finally { kit.toolsRequested = false; }
}

const KIT_CATS = [["all", "All"], ["verify", "Verify"], ["ai", "AI helpers"], ["edit", "Editor"], ["snip", "Snippets"], ["plane", "Tool plane"], ["project", "Project"]];

function renderKit() {
  const body = $("#wsp-kit-body");
  if (!body) return;
  const q = ($("#wsp-kit-q")?.value || "").trim().toLowerCase();
  const match = (title, desc, extra = "") => !q || `${title} ${desc} ${extra}`.toLowerCase().includes(q);
  const sec = (id, title, subtitle, inner) => inner ? `<section class="kit-sec" data-sec="${id}"><div class="kit-sec-h"><b>${esc(title)}</b>${subtitle ? `<span>${esc(subtitle)}</span>` : ""}</div>${inner}</section>` : "";
  const card = (act, id, icon, title, desc, extra = "") => `<button type="button" class="kit-card ${extra}" data-kact="${act}" data-id="${esc(id)}">${wsIcon(icon, "kit-ic")}<span class="kit-tx"><b>${esc(title)}</b><small>${esc(desc)}</small></span></button>`;

  const verifyItems = [
    ["check", "check", "radar", "Static check", "Imports, exports, syntax & CSS"],
    ["debug", "bug", "bug", "Runtime debug", "Live exceptions + code excerpts"],
    ["test", "check", "check", "Run browser tests", `${liveWsFiles().filter((f) => /\.test\./.test(f.path)).length} test file(s) in workspace`],
    ["fix", "sparkles", "sparkles", "Fix errors with AI", wsp.errs ? `${wsp.errs} console error(s) ready to fix` : "Send diagnostics to the agent"],
    ["autofix", "toggle", "wand", `Auto-fix: ${wsp.autofix ? "on" : "off"}`, "Automatically fix new build errors"],
    ["rebuild", "refresh", "refresh", "Rebuild preview", "Clear cache & re-run entry point"],
  ].filter(([, , , t, d]) => (kit.cat === "all" || kit.cat === "verify") && match(t, d, "verify check debug test"));

  const aiItems = AI_RECIPES.filter((r) => (kit.cat === "all" || kit.cat === "ai") && match(r.title, r.desc, r.prompt));
  const editItems = [
    ["find", "", "search", "Find in project", "Regex grep across all files"],
    ["format", "", "braces", "Format open file", "JSON, JS/TS, CSS & HTML indentation"],
    ["def", "", "chev-r", "Go to definition", "Symbol at the editor caret"],
    ["rename", "", "file", "Rename symbol", "Refactor across every file"],
    ["wrap", "", "code", `Line wrap: ${wsp.wrap ? "on" : "off"}`, "Toggle editor soft wrap"],
    ["transpile", "", "code", "Transpile TS/JSX → JS", "Write compiled sibling .js file"],
    ["jump", "", "terminal", "Jump to line", "Scroll editor to a line number"],
    ["askfile", "", "sparkles", "Ask AI about selection", "Explain or patch code at caret"],
  ].filter(([, , , t, d]) => (kit.cat === "all" || kit.cat === "edit") && match(t, d, "editor refactor format find"));
  const snipItems = SNIPPETS.filter((s) => (kit.cat === "all" || kit.cat === "snip") && match(s.title, s.lang, s.code.slice(0, 160)));
  const projectItems = [
    ["tpl:html", "", "plus", "New HTML app", "Modern dark starter index.html"],
    ["tpl:test", "", "check", "New UI test", "tests/app.test.json flow"],
    ["analyze", "", "radar", "Workspace intelligence", "Folders, endpoints, TODOs & checklist"],
    ["builder", "", "wand", "App Builder Studio", "Techniques, stacks & phased builds"],
    ["import", "", "file", "Import files", "Add local files to workspace"],
    ["zip", "", "download", "Export .zip", "Download the whole project"],
    ["github", "", "git", "GitHub sync", "Push / pull through Contents API"],
    ["saveconv", "", "save", "Save conversation", "Snapshot chat + session to library"],
    ["harvest", "", "code", "Save reply code", `${kitReplyCodeCount()} block(s) in latest reply`],
    ["restorepv", "", "eye", `Restore on preview: ${store.get("wsp.restorePreview") ? "on" : "off"}`, "Reopen sessions on live preview vs files"],
    ["autodesktop", "", "sliders", `Desktop auto-open: ${store.get("wsp.autoDesktop", false) ? "on" : "off"}`, "Also auto-open split pane on desktop prompts"],
  ].filter(([, , , t, d]) => (kit.cat === "all" || kit.cat === "project") && match(t, d, "project git zip import builder"));

  const showPlane = kit.cat === "all" || kit.cat === "plane";
  const planeTools = showPlane ? toolList.filter((t) => match(t.name, t.description || "", t.kind || "")) : [];
  const quickRow = showPlane && (!q || "grep search calculate memory http quick run".includes(q))
    ? `<button type="button" class="kit-banner" data-kact="qtool">${wsIcon("terminal")}<span class="grow"><b>Quick-run tool bar</b><small>Grep files · Web search · Calculate · Recall memory · HTTP GET</small></span>${wsIcon("chev-r")}</button>`
    : "";
  const planeGrid = planeTools.length
    ? `<div class="kit-plane">${planeTools.slice(0, q || kit.cat === "plane" ? 60 : 12).map((t) => `<button type="button" class="plane-chip" data-kact="plane" data-id="${esc(t.name)}" title="${esc(t.description || "")}"><span>${esc(t.name)}</span><small>${esc(t.dynamic ? "forged" : t.kind || "tool")}${t.admin ? " · admin" : ""}</small></button>`).join("")}</div>${planeTools.length > 12 && !q && kit.cat !== "plane" ? `<button type="button" class="ws-link-btn" data-kcat="plane">Show all ${planeTools.length} router tools →</button>` : ""}`
    : (showPlane && !toolList.length ? `<div class="dim" style="font-size:12px;padding:4px 2px">Loading router tool registry…</div>` : "");

  const html =
    sec("verify", "Build & verify", "real checks on your files", `<div class="kit-grid">${verifyItems.map(([a, id, ic, t, d]) => card(a, id, ic, t, d, a === "fix" && wsp.errs ? "hot" : "")).join("")}</div>`)
    + sec("ai", "AI copilot", "workspace-aware prompts", `<div class="kit-grid">${aiItems.map((r) => card("ai", r.id, r.icon, r.title, r.desc)).join("")}</div>`)
    + sec("edit", "Editor & refactor", wsp.editing ? wsp.editing : "open a file for caret tools", `<div class="kit-grid">${editItems.map(([a, id, ic, t, d]) => card(a, id, ic, t, d)).join("")}</div>`)
    + sec("snip", "Code snippets", wsp.editing ? "tap inserts at caret · copies otherwise" : "tap copies · open a file to insert", `<div class="kit-grid">${snipItems.map((s) => card("snip", s.id, s.lang === "css" ? "sliders" : "braces", s.title, s.lang.toUpperCase())).join("")}</div>`)
    + sec("plane", "Router tool plane", `${toolList.length || "…"} tools`, quickRow + planeGrid)
    + sec("project", "Project & sync", "templates, git, export", `<div class="kit-grid">${projectItems.map(([a, id, ic, t, d]) => card(a, id, ic, t, d)).join("")}</div>`);

  body.innerHTML = `<div class="kit-cats" role="tablist" aria-label="Toolkit categories">${KIT_CATS.map(([id, label]) => `<button type="button" role="tab" data-kcat="${id}" aria-selected="${kit.cat === id}">${label}</button>`).join("")}</div>`
    + (html || `<div class="ws-empty"><b>No helpers match “${esc(q)}”</b><p>Try “test”, “mobile”, “format”, “git” or “snippet”.</p></div>`);
}

async function kitAction(act, id) {
  if (act === "check") return kitStaticCheck();
  if (act === "debug") return kitRuntimeDebug();
  if (act === "test") return kitRunTests();
  if (act === "fix") { if (wsp.errs) return wspFix(); return kitRuntimeDebug(); }
  if (act === "autofix") {
    wsp.autofix = !wsp.autofix; store.set("wsp.autofix", wsp.autofix); if (!wsp.autofix) wsp.fixArmed = 0;
    const eb = $("#wi-autofix");
    if (eb) { eb.setAttribute("aria-pressed", String(wsp.autofix)); eb.textContent = `auto-fix ${wsp.autofix ? "on" : "off"}`; }
    renderKit(); toast(`auto-fix ${wsp.autofix ? "on" : "off"}`); return;
  }
  if (act === "rebuild") { wsp.cache.clear(); await wsRefresh(true); kitTab("preview", { user: true }); wspBuild(); return; }
  if (act === "qtool") return kitQuickToolForm("fs_grep");
  if (act === "plane") return openChatToolsDrawer(id);
  if (act === "ai") {
    const r = AI_RECIPES.find((x) => x.id === id);
    if (!r) return;
    if (r.file && wsp.editing) return kitAskAboutFile(r.prompt);
    const scope = wsp.editing ? `\n\nFocus file currently open in the editor: \`${wsp.editing}\`.` : "";
    stagePrompt(r.prompt + scope, Boolean(r.send));
    return;
  }
  if (act === "snip") {
    const s = SNIPPETS.find((x) => x.id === id);
    if (!s) return;
    const ed = $("#wi-ed");
    if (ed && wsp.editing) {
      edReplace(ed, s.code + "\n", ed.selectionStart + s.code.length + 1, undefined, true);
      toast(`inserted “${s.title}” — save when ready`);
    } else copyText(s.code);
    return;
  }
  if (act === "find") return kitQuickToolForm("fs_grep");
  if (act === "format") { kitFormatEditor(); if (wspIsMobile()) kitTab("code"); return; }
  if (act === "def") { if (!wsp.editing) return toast("open a file and put the caret on a symbol", true); kitTab("code", { user: true }); $("#wi-ed")?.focus(); return wiGoDef(); }
  if (act === "rename") { if (!wsp.editing) return toast("open a file and put the caret on a symbol", true); kitTab("code", { user: true }); $("#wi-ed")?.focus(); return wiRename(); }
  if (act === "wrap") {
    wsp.wrap = !wsp.wrap; store.set("wsp.wrap", wsp.wrap);
    $(".wi-hl-wrap", $("#wsp-ed"))?.classList.toggle("wrap", wsp.wrap);
    $('[data-e="wrap"]')?.setAttribute("aria-pressed", String(wsp.wrap));
    renderKit(); return;
  }
  if (act === "transpile") {
    if (!wsp.editing || !/\.(tsx?|jsx|mts)$/i.test(wsp.editing)) return toast("open a .ts, .tsx or .jsx file first", true);
    const code = $("#wi-ed")?.value ?? wsp.cache.get(wsp.editing)?.content ?? "";
    const r = await sbxTranspile(code, wsp.editing, true);
    if (r.error) return toast("transpile failed: " + r.error, true);
    const target = uniqueWsPath(wsp.editing.replace(/\.(tsx?|jsx|mts)$/i, ".js"));
    await wsExec("fs_write", { path: target, content: r.code });
    await wsRefresh(true); wspEdit(target); toast(`transpiled → ${target}`); return;
  }
  if (act === "jump") {
    if (!$("#wi-ed")) return toast("open a file first", true);
    kitTab("code", { user: true });
    const total = $("#wi-ed").value.split("\n").length;
    kitSheetPrompt("Jump to line", `Line number (1–${total})`, "1", "Go", (v) => {
      const n = Math.max(1, Math.min(total, Number(v) || 1));
      wspGoto({ path: wsp.editing, line: n, col: 1 });
    });
    return;
  }
  if (act === "askfile") return kitAskAboutFile();
  if (act.startsWith("tpl:")) return kitCreateTemplate(act.slice(4));
  if (act === "analyze") { wsDrawerOpen(); analyzeWorkspace(); return; }
  if (act === "builder") return openAppBuilder();
  if (act === "import") { $("#ws-import")?.click(); return; }
  if (act === "zip") { $("#ws-zip")?.click(); return; }
  if (act === "github") { wsDrawerOpen(); setTimeout(() => $("#gh-repo")?.scrollIntoView({ block: "center", behavior: "smooth" }), 250); return; }
  if (act === "saveconv") { $("#ws-save-conv")?.click(); return; }
  if (act === "harvest") return kitHarvestReply();
  if (act === "autodesktop") { store.set("wsp.autoDesktop", !store.get("wsp.autoDesktop", false)); renderKit(); return; }
  if (act === "restorepv") { store.set("wsp.restorePreview", !store.get("wsp.restorePreview")); renderKit(); return; }
}

// ---- 12. event wiring & gestures -------------------------------------------------
$("#wsp-dock")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-wtab]");
  if (b) kitTab(b.dataset.wtab, { user: true });
});
$("#wsp-agent-chip")?.addEventListener("click", () => {
  if (wspIsMobile()) { kitTab("chat", { user: true }); if (!chatCtl) $("#cinput").focus(); }
  else { foldSet($("#chat-col"), false); $("#cinput").focus(); }
});
$("#wsp-save-top")?.addEventListener("click", () => wspSaveFile());
$("#wsp-kit-btn")?.addEventListener("click", () => {
  if (wspIsMobile()) kitTab(wsp.mtab === "tools" ? "files" : "tools", { user: true });
  else kitOpen($("#wsp-kit").hidden);
});
$("#wsp-kit-x")?.addEventListener("click", () => { if (wspIsMobile()) kitTab("files", { user: true }); else kitOpen(false); });
$("#ws-pill")?.addEventListener("click", () => openWorkspace(null, wspIsMobile() ? (liveWsFiles().length && wspEntry() && !chatCtl ? "preview" : "files") : undefined));
$("#cws-btn")?.addEventListener("click", () => openWorkspace(null, wspIsMobile() ? "files" : undefined));
$("#wsp-ready-fab")?.addEventListener("click", (e) => {
  fabHide();
  if (e.currentTarget.dataset.go === "fix") wspFix();
  else kitTab("preview", { user: true });
});

$("#wsp-fq")?.addEventListener("input", (e) => { wsp.filter = e.target.value; wspRenderTree(); });
$("#wsp-f-new")?.addEventListener("click", () => {
  const base = wsp.sel ? (wsp.sel.endsWith("/") ? wsp.sel : wspDir(wsp.sel)) : "";
  kitSheetPrompt("New file", "File path", base, "Create", async (v) => {
    const path = uniqueWsPath(v);
    await wsExec("fs_write", { path, content: "" }); await wsRefresh(true); wspEdit(path);
  });
});
$("#wsp-f-dir")?.addEventListener("click", () => {
  const base = wsp.sel ? (wsp.sel.endsWith("/") ? wsp.sel : wspDir(wsp.sel)) : "";
  kitSheetPrompt("New folder", "Folder path", base, "Create folder", async (v) => {
    const dir = v.replace(/\/+$/, "");
    await wsExec("fs_write", { path: dir + "/.gitkeep", content: "" });
    wsp.collapsed.delete(dir + "/"); wsp.sel = dir + "/"; await wsRefresh(true); wspInspect(); toast(`created ${dir}/`);
  });
});
$("#wsp-f-toggle")?.addEventListener("click", () => {
  const dirs = wspRows().filter((r) => r.dir);
  const anyOpen = dirs.some((d) => !wsp.collapsed.has(d.path));
  for (const d of dirs) { if (anyOpen) wsp.collapsed.add(d.path); else wsp.collapsed.delete(d.path); }
  wspSave(); wspRenderTree();
});
$("#wsp-recent")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-recent]");
  if (b) wspEdit(b.dataset.recent);
});

// Empty-state buttons inside tree, editor and preview share data-tree-act.
for (const root of [$("#wsp-tree"), $("#wsp-ed"), $("#wsp-empty")]) {
  root?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-tree-act]");
    if (!b) return;
    const act = b.dataset.treeAct;
    if (act.startsWith("tpl:")) kitCreateTemplate(act.slice(4));
    else if (act === "harvest") kitHarvestReply();
    else if (act === "builder") openAppBuilder();
    else if (act === "agent") kitTab("chat", { user: true });
    else if (act === "clear-filter") { wsp.filter = ""; $("#wsp-fq").value = ""; wspRenderTree(); }
    else if (act.startsWith("open:")) wspEdit(act.slice(5));
  });
}

// Long-press a file row on touch to open its action sheet.
let holdTimer = 0, holdFired = false;
$("#wsp-tree")?.addEventListener("pointerdown", (e) => {
  if (e.pointerType !== "touch") return;
  const b = e.target.closest(".tr");
  holdFired = false;
  clearTimeout(holdTimer);
  if (b) holdTimer = setTimeout(() => { holdFired = true; kitFileMenu(b.dataset.p); }, 480);
});
for (const ev of ["pointerup", "pointercancel", "pointermove"]) $("#wsp-tree")?.addEventListener(ev, () => clearTimeout(holdTimer), { passive: true });
$("#wsp-tree")?.addEventListener("click", (e) => { if (holdFired) { e.stopImmediatePropagation(); e.preventDefault(); holdFired = false; } }, true);

// Symbol bar acts on pointerdown so tapping a key never drops the caret/keyboard.
$("#wsp-ed")?.addEventListener("pointerdown", (e) => {
  const b = e.target.closest("[data-sym]");
  if (!b) return;
  e.preventDefault();
  const ed = $("#wi-ed"), sym = b.dataset.sym;
  if (!ed) return;
  haptic(4);
  if (sym === "undo" || sym === "redo") { ed.focus({ preventScroll: true }); try { document.execCommand(sym); } catch { toast(sym + " unavailable", true); } }
  else if (sym === "tab") { if (!kitIndent(ed, false)) kitInsertToken(ed, "  "); }
  else if (sym === "untab") kitIndent(ed, true);
  else if (sym === "comment") kitToggleComment(ed, wsp.editing || "");
  else if (sym === "save") wspSaveFile();
  else if (sym === "find") kitFindUI();
  else if (sym === "format") kitFormatEditor();
  else if (sym === "snippet") { if (wspIsMobile()) kitTab("tools", { user: true }); else kitOpen(true); kit.cat = "snip"; $("#wsp-kit-q").value = ""; renderKit(); }
  else kitInsertToken(ed, sym);
});

// Preview sub-bar helpers.
for (const b of $$("[data-vp-set]")) b.addEventListener("click", () => {
  wsp.vp = b.dataset.vpSet;
  wspLayout(); wspSave(); haptic(5);
  requestAnimationFrame(() => wspLayout());
});
$("#wsp-inspect-btn")?.addEventListener("click", () => {
  if (!$("#wsp-frame").srcdoc) { toast("load the preview first, then tap Inspect", true); return; }
  kit.inspect = !kit.inspect;
  $("#wsp-inspect-btn").setAttribute("aria-pressed", String(kit.inspect));
  $("#wsp-stage").classList.toggle("inspecting", kit.inspect);
  $("#wsp-inspect-card").hidden = true;
  $("#wsp-frame").contentWindow?.postMessage({ __wsp: "inspect", on: kit.inspect }, "*");
  if (kit.inspect) toast("tap any element in the preview to inspect or restyle it");
});

// Console REPL form + history.
$("#wsp-repl")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const inp = $("#wsp-repl-in");
  const v = inp.value;
  inp.value = "";
  kitReplRun(v);
});
$("#wsp-repl-in")?.addEventListener("keydown", (e) => {
  if (e.key === "ArrowUp" && kit.replHist.length) { e.preventDefault(); kit.replIdx = Math.min(kit.replHist.length - 1, kit.replIdx + 1); e.target.value = kit.replHist[kit.replIdx]; }
  else if (e.key === "ArrowDown" && kit.replHist.length) { e.preventDefault(); kit.replIdx = Math.max(-1, kit.replIdx - 1); e.target.value = kit.replIdx < 0 ? "" : kit.replHist[kit.replIdx]; }
});

// Toolkit search, category pills, cards and output actions.
$("#wsp-kit-q")?.addEventListener("input", renderKit);
$("#wsp-kit")?.addEventListener("click", (e) => {
  const cat = e.target.closest("[data-kcat]");
  if (cat) { kit.cat = cat.dataset.kcat; renderKit(); return; }
  const c = e.target.closest("[data-kact]");
  if (c) { kitAction(c.dataset.kact, c.dataset.id)?.catch?.((err) => toast(err.message, true)); return; }
  const ko = e.target.closest("[data-ko]");
  if (!ko) return;
  const a = ko.dataset.ko;
  if (a === "close") kitOutClose();
  else if (a === "goto") { const p = ko.dataset.p; if (p) wspGoto({ path: p, line: Number(ko.dataset.l) || 1, col: Number(ko.dataset.c) || 1 }); }
  else if (a === "fix") wspFix();
  else if (a === "console") kitTab("console", { user: true });
  else if (a === "retest") kitRunTests();
  else if (a === "gentests") kitAction("ai", "tests");
  else if (a === "fixtests") {
    const failed = (kit.lastTestResults?.results || []).filter((r) => !r.ok).map((r) => `- ${r.name}: ${r.failure?.message || "failed"}`).join("\n");
    stagePrompt(`Fix the failing workspace browser tests:\n${failed}\n\nInspect the app and test files with fs_read, fix the underlying app bug (or a wrong test assumption) with fs_patch, then re-run app_test {all: true} until green.`, true);
  }
  else if (a === "qtool") kitQuickToolForm(ko.dataset.n);
  else if (a === "sendres" && kit.lastToolResult) stagePrompt(`Use this ${kit.lastToolResult.name} result for "${kit.lastToolResult.query}":\n\n\`\`\`json\n${JSON.stringify(kit.lastToolResult.result, null, 2).slice(0, 5000)}\n\`\`\`\n\n`);
  else if (a === "copyres" && kit.lastToolResult) copyText(JSON.stringify(kit.lastToolResult.result, null, 2));
});

// Horizontal swipe on non-editor panels moves through the mobile dock;
// a downward pull on the workspace grab handle minimizes back to chat.
let swipe = null;
const SWIPE_PANELS = new Set(["chat", "files", "code", "preview", "console", "tools"]);
function swipeTargetOk(e) {
  if (e.target.closest("#wsp-bar, #wsp-dock")) return false;
  if (e.target.closest("input, textarea, select, iframe, pre, .wsp-symbar, .wsp-recent, .kit-cats, .ko-tabs, [contenteditable]")) return false;
  if (wsp.mtab === "preview") return false; // live app owns its touches
  return SWIPE_PANELS.includes(wsp.mtab);
}
$("#v-chat")?.addEventListener("touchstart", (e) => {
  if (!wsp.open || !wspIsMobile() || e.touches.length !== 1) { swipe = null; return; }
  const t = e.touches[0];
  if (e.target.closest("#wsp-bar")) swipe = { x: t.clientX, y: t.clientY, bar: true };
  else if (swipeTargetOk(e)) swipe = { x: t.clientX, y: t.clientY, bar: false };
  else swipe = null;
}, { passive: true });
$("#v-chat")?.addEventListener("touchend", (e) => {
  if (!swipe || !e.changedTouches.length) return;
  const t = e.changedTouches[0], dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
  const wasBar = swipe.bar;
  swipe = null;
  if (wasBar && dy > 72 && Math.abs(dy) > Math.abs(dx) * 1.4) { kitMinimize(); return; }
  if (wasBar || Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
  const i = WSP_TABS.indexOf(wsp.mtab);
  const next = WSP_TABS[(i + (dx < 0 ? 1 : WSP_TABS.length - 1)) % WSP_TABS.length];
  kitTab(next, { user: true });
}, { passive: true });

// Keep build status text mirrored into badges and device pills.
new MutationObserver(() => kitSync()).observe($("#wsp-stat"), { childList: true, characterData: true, subtree: true });

// Escape closes the toolkit overlay / inspector before anything else.
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !wsp.open) return;
  if (kit.inspect) { kitSetInspect(false); e.stopPropagation(); }
  else if (!wspIsMobile() && !$("#wsp-kit").hidden) { kitOpen(false); e.stopPropagation(); }
}, true);

cmd("workspace toolkit", () => { openWorkspace(null, "tools"); }, "builder");
cmd("workspace run tests", () => { openWorkspace(null, "tools"); kitRunTests(); }, "builder");
cmd("workspace check project", () => { openWorkspace(null, "tools"); kitStaticCheck(); }, "builder");
cmd("save reply code to workspace", () => { openWorkspace(null, "files"); kitHarvestReply(); }, "builder");
kitRenderRecent();
kitSync();
