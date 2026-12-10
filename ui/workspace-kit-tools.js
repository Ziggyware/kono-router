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
    wspAdoptStatic(diags, r.sig);
    const errs = diags.filter((d) => d.severity === "error").length;
    const warns = diags.filter((d) => d.severity === "warning").length;
    const pkgs = (r.packages || []).join(", ");
    const title = errs ? `${errs} error${errs > 1 ? "s" : ""} found` : warns ? `${warns} warning${warns > 1 ? "s" : ""} to review` : "Static check clean";
    kitOut(koHead(title, `${diags.length} diagnostic${diags.length === 1 ? "" : "s"}${r.entry ? " · entry " + r.entry : ""}${pkgs ? " · packages: " + pkgs : ""}`)
      + (diags.length ? diagRows(diags) + `<div class="ko-foot"><button type="button" class="btn" data-ko="fix">${wsIcon("sparkles")} Fix / review with AI</button></div>` : `<div class="ko-ok">${wsIcon("check")} No static errors or warnings.</div>`));
  } catch (e) { kitOut(koHead("Static check failed") + `<div class="ko-err">${esc(e.message)}</div>`); }
}

async function kitRuntimeDebug() {
  kitOut(koHead("Runtime debug", "Building the app and collecting live browser errors…") + `<div class="ko-loading"><i></i>Running preview probe + app_debug…</div>`);
  try {
    await wspProbe({ force: true });
    const r = await wsExec("app_debug", { wait_ms: (globalThis.konoTiming?.('timing_manual_debug_wait') ?? 4000) });
    const st = r.static?.diagnostics ?? [];
    wspAdoptStatic(st, r.sig);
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
  const poll = setInterval(() => wspRunnerTick(true), (globalThis.konoTiming?.('timing_workspace_kit_tools_1') ?? 1200));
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
    wspAdoptTests(r.results, r.sig);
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
const kitGrep = (q) => {
  // Open the unified find surface (workspace scope) so find-in-file and
  // find-in-files share one UI. The server fs_grep tool remains available in
  // the quick tool bar for raw regex/advanced cases.
  openWorkspace(wsp.editing || null, wspIsMobile() ? "code" : undefined);
  requestAnimationFrame(() => globalThis.wspKit?.findUI?.({ scope: "workspace", query: q || "", autoSearch: Boolean(q) }));
};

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
    ["fix", "sparkles", "sparkles", "Fix errors & warnings with AI", wspHasFindings() ? `${wspErrorCount()} error(s) · ${wspWarningCount()} warning(s) ready to review` : "Send diagnostics to the agent"],
    ["autofix", "toggle", "wand", `Auto-fix: ${wsp.autofix ? "on" : "off"}`, "Automatically fix new build errors and reviewable warnings"],
    ["rebuild", "refresh", "refresh", "Rebuild preview", "Clear cache & re-run entry point"],
  ].filter(([, , , t, d]) => (kit.cat === "all" || kit.cat === "verify") && match(t, d, "verify check debug test"));

  const aiItems = AI_RECIPES.filter((r) => (kit.cat === "all" || kit.cat === "ai") && match(r.title, r.desc, r.prompt));
  const editItems = [
    ["find", "", "search", "Find in files", "Unified find/replace across the current file and workspace"],
    ["format", "", "braces", "Format open file", "JSON, JS/TS, CSS & HTML indentation"],
    ["def", "", "chev-r", "Go to definition", "Symbol at the editor caret"],
    ["rename", "", "file", "Rename symbol", "Refactor across every file"],
    ["wrap", "", "code", `Line wrap: ${wsp.wrap ? "on" : "off"}`, "Toggle editor soft wrap"],
    ["transpile", "", "code", "Transpile TS/JSX → JS", "Write compiled sibling .js file"],
    ["jump", "", "terminal", "Jump to line", "Scroll editor to a line number"],
    ["parallel-refactor", "", "sparkles", "Parallel refactor review", "Read-only specialist lanes → one coordinated implementation"],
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
    sec("verify", "Build & verify", "real checks on your files", `<div class="kit-grid">${verifyItems.map(([a, id, ic, t, d]) => card(a, id, ic, t, d, a === "fix" && wspHasFindings() ? "hot" : "")).join("")}</div>`)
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
  if (act === "fix") { if (wspHasFindings()) return wspFix(); return kitRuntimeDebug(); }
  if (act === "autofix") {
    wsp.autofix = !wsp.autofix; store.set("wsp.autofix", wsp.autofix);
    clearTimeout(wsp.fixTimer); wsp.fixArmed = 0; wsp.autoChain = 0; wsp.chainWarned = false;
    if (wsp.autofix) { wsp.fixSig = ""; wspConBadge(); } // enabling evaluates existing errors and warnings right away
    const eb = $("#wi-autofix");
    if (eb) { eb.setAttribute("aria-pressed", String(wsp.autofix)); eb.textContent = `auto-fix ${wsp.autofix ? "on" : "off"}`; }
    const p = $("#pauto-fix"); if (p) { p.checked = wsp.autofix; if (typeof saveParams === "function") saveParams(); }
    renderKit(); toast(`auto-fix ${wsp.autofix ? "on" : "off"}`); return;
  }
  if (act === "rebuild") { wsp.cache.clear(); wsReadFailures.clear(); await wsRefresh(true); kitTab("preview", { user: true }); wspBuild(); return; }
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
  if (act === "find") { openWorkspace(wsp.editing || null, wspIsMobile() ? "code" : undefined); return requestAnimationFrame(() => globalThis.wspKit?.findUI?.({ scope: "workspace", query: ($("#wi-ed") && wiWordAtCaret()) || "" , autoSearch: false })); }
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
  if (act === "parallel-refactor") return editorAgenticReview();
  if (act === "askfile") return kitAskAboutFile();
  if (act.startsWith("tpl:")) return kitCreateTemplate(act.slice(4));
  if (act === "analyze") { wsDrawerOpen(); analyzeWorkspace(); return; }
  if (act === "builder") return openAppBuilder();
  if (act === "import") { $("#ws-import")?.click(); return; }
  if (act === "zip") { $("#ws-zip")?.click(); return; }
  if (act === "github") { wsDrawerOpen(); setTimeout(() => $("#gh-repo")?.scrollIntoView({ block: "center", behavior: "smooth" }), (globalThis.konoTiming?.('timing_workspace_kit_tools_2') ?? 250)); return; }
  if (act === "saveconv") { $("#ws-save-conv")?.click(); return; }
  if (act === "harvest") return kitHarvestReply();
  if (act === "autodesktop") { store.set("wsp.autoDesktop", !store.get("wsp.autoDesktop", false)); renderKit(); return; }
  if (act === "restorepv") { store.set("wsp.restorePreview", !store.get("wsp.restorePreview")); renderKit(); return; }
}

