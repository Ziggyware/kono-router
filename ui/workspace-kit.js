// =====================================================================
// WORKSPACE STUDIO KIT
// Immersive mobile shell (auto-open on programming intent, bottom dock,
// gestures, hardware back), live file helpers, touch code editor tools,
// reply-code harvesting, console REPL, element inspector, and a searchable
// toolkit of verification, AI, snippet, project and router-plane helpers.
// =====================================================================
// Hooks implemented in this file are hoisted function declarations; hooks implemented
// in later workspace-kit-*.js slices are registered in workspace-kit-wiring.js before
// any DOM listeners can fire (see Object.assign(wspKit, …)).
const wspKit = globalThis.wspKit = {
  intent: wspProgrammingIntent,
  tab: kitTab,
  boot: kitBoot,
  minimize: kitMinimize,
  onSend: kitOnSend,
  onBusy: kitOnBusy,
  onToolActivity: kitOnToolActivity,
  onGate: kitOnGate,
  onTurnDone: kitOnTurnDone,
  onRestored: kitOnRestored,
  onSession: kitOnSession,
  onShow: kitOnShow,
  onViewport: kitOnViewport,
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

function kitOnSend(text, isBuilder = false, opts = {}) {
  if (opts?.auto) { kit.ready = false; kitSync(); return; } // background auto-fix never yanks tabs or wipes activity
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

function kitOnBusy() { kitSync(); if (!chatCtl) setTimeout(kitSync, (globalThis.konoTiming?.('timing_workspace_kit_1') ?? 400)); }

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

function kitOnTurnDone(k, _m, probePromise) {
  if (k?.touched) {
    // Await the trailing probe's settled static + runtime results (no 1100 ms race).
    const epoch = chatGeneration;
    Promise.resolve(probePromise).catch(() => null).then(() => {
      if (epoch !== chatGeneration) return;
      kit.ready = Boolean(wspEntry()) && !wspHasErrors();
      kitSync();
      if (wsp.open && !kit.userSwitched && !["preview", "code"].includes(wsp.mtab)) fabShow();
      else if (!wsp.open) haptic(12);
    });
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


function kitAgentPanel(show) {
  const panel = $("#wsp-agent");
  if (!panel) return;
  $("#wsp")?.classList.toggle("agent-on", Boolean(show));
  panel.hidden = !show;
  if (!show) return;
  const state = $("#wsp-agent-txt")?.textContent?.trim() || "ready";
  $("#wsp-agent-state").textContent = state;
  $("#wsp-agent-body").innerHTML =
    `<div><span>model</span><b>${esc($("#cmodel")?.value || "")}</b></div>` +
    `<div><span>files</span><b>${liveWsFiles().length}</b></div>` +
    `<div><span>last tool</span><b>${esc(kit.lastTool || "none yet")}</b></div>` +
    `<p>Agent chat is on the left. Send a message there; files, code, preview and console stay in this workspace.</p>`;
}

function kitTab(name, { user = false } = {}) {
  if (!WSP_TABS.includes(name)) return;
  if (user) { kit.userSwitched = true; fabHide(); haptic(6); }
  wsp.mtab = name;
  $("#wsp").dataset.mtab = name;
  $("#v-chat").dataset.mtab = name;
  if (!wspIsMobile()) {
    if (name === "tools") { kitAgentPanel(false); kitOpen($("#wsp-kit").hidden); kitSync(); return; }
    kitOpen(false);
    kitAgentPanel(name === "chat");
    if (name === "chat") { foldSet($("#chat-col"), false); const col = $("#chat-col"); col.classList.add("agent-flash"); setTimeout(() => col.classList.remove("agent-flash"), 900); const th = $("#thread"); if (th) th.scrollTop = th.scrollHeight; kitSync(); return; }
    if (name === "files") { foldSet($("#wsp-left"), false); $("#wsp-tree").focus(); kitSync(); return; }
    if (name === "console") { wspConOpen(true); $("#wsp-con")?.scrollIntoView({ block: "nearest" }); kitSync(); return; }
    if (name === "preview") { wspChoosePane("preview"); wspBuild(); kitSync(); return; }
    if (name === "code") {
      if (wsp.editing) wspChoosePane("edit");
      else { const p = kitBestEditableFile(); if (p) wspEdit(p); else { foldSet($("#wsp-left"), false); toast("create or select a file first"); } }
      kitSync(); return;
    }
  }
  kitAgentPanel(false);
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
    wspBuild();
    requestAnimationFrame(() => wspLayout());
  } else if (name === "console") {
    wspConOpen(true);
    const b = $("#wsp-con-b"); b.scrollTop = b.scrollHeight;
    $("#wsp-con")?.scrollIntoView({ block: "nearest" });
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

