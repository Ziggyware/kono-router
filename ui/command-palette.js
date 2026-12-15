// Visual Studio-style find popup (Ctrl+K / Ctrl+Shift+P): one surface for
// every command, every setting/configuration and value, every tool with
// its properties and values (ui/command-palette-index.js), quick-open
// files, Find in Files and Find in Chat.
// Prefixes like VS:  > commands   # settings   ! tools   @ symbol
// : go to line   ? help. Mode tabs + Alt+1..7 switch; Ctrl+P files,
// Ctrl+Shift+F find in files, Ctrl+Alt+F find in chat. Commands
// registered elsewhere via cmd() are included automatically; this file
// registers the rest of the app.
(function commandPalette() {
  const pal = $("#pal"), q = $("#palq"), list = $("#pall");
  if (!pal || !q || !list) return;
  const MODES = [
    ["all", "All", "Search commands, settings, tools and files…  ( > commands · # settings · ! tools · @ symbol · : line · ? help )"],
    ["commands", "Commands", "Type a command name…"],
    ["settings", "Settings", "Search every setting, configuration and value…"],
    ["tools", "Tools", "Search every tool, property and value…"],
    ["files", "Files", "Type a file name…"],
    ["find-files", "Find in Files", "Find in workspace files…"],
    ["find-chat", "Find in Chat", "Find in this conversation…"],
  ];
  let mode = "all", items = [], sel = 0, seq = 0, findTimer = 0;
  const opts = { caseSensitive: false, wholeWord: false, regex: false };

  // ---- chrome: mode tabs + find options row (VS tool-window style) ----
  const bar = document.createElement("div");
  bar.className = "pal-modes"; bar.setAttribute("role", "tablist"); bar.setAttribute("aria-label", "Find mode");
  bar.innerHTML = MODES.map(([id, label], i) =>
    `<button type="button" role="tab" data-palmode="${id}" aria-selected="${id === mode}" title="${label} (Alt+${i + 1})">${label}</button>`).join("")
    + `<span class="pal-status" id="pal-status" role="status" aria-live="polite"></span>`;
  const optRow = document.createElement("div");
  optRow.className = "pal-opts"; optRow.hidden = true;
  optRow.innerHTML = `<button type="button" data-palopt="caseSensitive" aria-pressed="false" title="Match case">Aa</button>`
    + `<button type="button" data-palopt="wholeWord" aria-pressed="false" title="Match whole word">ab|</button>`
    + `<button type="button" data-palopt="regex" aria-pressed="false" title="Use regular expression">.*</button>`
    + `<label class="pal-files-filter">files to include <input id="pal-files-filter" spellcheck="false" placeholder="*.ts; src/; !dist/" aria-label="Files to include filter"></label>`;
  list.before(bar, optRow);
  const status = bar.querySelector("#pal-status");
  const hint = pal.querySelector(".phint");
  if (hint) hint.innerHTML = `<span><kbd>↑</kbd><kbd>↓</kbd> navigate</span><span><kbd>↵</kbd> open</span>`
    + `<span><kbd>Alt</kbd>+<kbd>1–7</kbd> mode</span><span><kbd>&gt;</kbd> commands</span><span><kbd>#</kbd> settings</span><span><kbd>!</kbd> tools</span><span><kbd>@</kbd> symbol</span>`
    + `<span><kbd>:</kbd> line</span><span><kbd>esc</kbd> close</span>`;

  const call = (name, ...args) => { try { return globalThis[name]?.(...args); } catch { return undefined; } };
  const click = (sel2) => $(sel2)?.click();
  const fuzzy = (query, text) => {
    // VS-style subsequence match with word-start / consecutive bonuses.
    const t = text.toLowerCase(); let score = 0, at = -1;
    for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
      let ti = 0, prev = -2;
      for (const ch of word) {
        const found = t.indexOf(ch, ti);
        if (found < 0) return -1;
        score += found === prev + 1 ? 3 : (found === 0 || /[\s\-_/.]/.test(t[found - 1]) ? 2 : 1);
        prev = found; ti = found + 1; at = found;
      }
      score -= Math.min(10, word.length ? at / 12 : 0);
    }
    return score;
  };
  const mark = (text, query) => {
    const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
    if (i < 0) return esc(text);
    return esc(text.slice(0, i)) + "<mark>" + esc(text.slice(i, i + query.length)) + "</mark>" + esc(text.slice(i + query.length));
  };

  function render() {
    sel = Math.min(sel, Math.max(0, items.length - 1));
    list.innerHTML = items.length
      ? items.map((it, i) => it.head
        ? `<li class="pal-head" aria-hidden="true">${esc(it.head)}</li>`
        : `<li role="option" data-i="${i}" aria-selected="${i === sel}" title="${esc(it.title || it.name)}">`
          + `<span class="pal-ico" aria-hidden="true">${esc(it.icon || "›")}</span>`
          + `<span class="pal-main"><span class="pal-name">${it.html || esc(it.name)}</span>`
          + (it.sub ? `<span class="pal-sub">${esc(it.sub)}</span>` : "") + `</span>`
          + (it.hint ? `<small>${esc(it.hint)}</small>` : "") + `</li>`).join("")
      : `<li class="pal-empty" aria-disabled="true">${esc(status.dataset.empty || "No results")}</li>`;
    list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }
  const setItems = (next, emptyMsg = "No results") => { items = next; sel = 0; status.dataset.empty = emptyMsg; render(); };

  // ---- sources ----
  function commandItems(query) {
    const seen = new Set(), out = [];
    for (const c of commands) {
      const key = c.name.toLowerCase();
      if (seen.has(key)) continue; seen.add(key);
      const score = query ? fuzzy(query, c.name + " " + (c.hint || "")) : 0;
      if (score >= 0) out.push({ name: c.name, hint: c.hint || "command", icon: ">", score, run: c.run });
    }
    return out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  }
  function fileItems(query) {
    const files = (typeof wsFiles !== "undefined" ? wsFiles : []).filter((f) => !/(^|\/)\.gitkeep$/.test(f.path));
    const out = [];
    for (const f of files) {
      const name = f.path.split("/").pop();
      const score = query ? Math.max(fuzzy(query, name) * 2, fuzzy(query, f.path)) : 0;
      if (score >= 0) out.push({
        name, sub: f.path, hint: typeof wspSize === "function" ? wspSize(f.bytes) : "", icon: "▤", score,
        run: () => openWorkspace(f.path),
      });
    }
    return out.sort((a, b) => b.score - a.score || a.sub.localeCompare(b.sub)).slice(0, 80);
  }
  function symbolItems(query) {
    const ed = $("#wi-ed");
    if (!ed || typeof wsp === "undefined" || !wsp.editing) return [{ name: "Open a file first", hint: "symbol", icon: "@", run: () => openWorkspace(null, "code") }];
    const re = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|namespace|def|fn|func)\s+([A-Za-z_$][\w$]*)|^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/;
    const out = [], lines = ed.value.split("\n");
    for (let i = 0; i < lines.length && out.length < 200; i++) {
      const m = lines[i].match(re); if (!m) continue;
      const name = m[1] || m[2], score = query ? fuzzy(query, name) : 0;
      if (score >= 0) out.push({
        name, sub: `${wsp.editing}:${i + 1}`, hint: "symbol", icon: "ƒ", score,
        run: () => { openWorkspace(null, "code"); wspEdit(wsp.editing, false, { line: i + 1 }); },
      });
    }
    return out.sort((a, b) => b.score - a.score);
  }
  function helpItems() {
    return [
      [">", "Commands — every command in the app", "commands"],
      ["#", "Settings — every setting, configuration and value", "settings"],
      ["!", "Tools — every tool, property and value", "tools"],
      ["", "Files — quick open workspace files (Ctrl+P)", "files"],
      ["@", "Symbol in the open file", null],
      [":", "Go to line in the open file", null],
      ["", "Find in Files (Ctrl+Shift+F)", "find-files"],
      ["", "Find in Chat (Ctrl+Alt+F)", "find-chat"],
    ].map(([prefix, name, target]) => ({
      name, hint: prefix || "mode", icon: "?", run: () => { if (target) setMode(target, true); },
      keepOpen: Boolean(target),
    }));
  }

  // ---- find in files (reuses the bounded workspace search) ----
  async function findInFiles(query) {
    const mine = ++seq;
    if (query.length < 2) { status.textContent = ""; setItems([], "Type at least 2 characters to search files"); return; }
    status.textContent = "searching…";
    try {
      const filters = $("#pal-files-filter")?.value || "";
      const summary = await wiWorkspaceFind(query, filters,
        { ...opts, exclude: [], quiet: true, onRows: (rows) => {
          if (mine !== seq) return;
          const grouped = []; let lastFile = "";
          for (const r of rows) {
            if (r.loc.path !== lastFile) { grouped.push({ head: r.loc.path }); lastFile = r.loc.path; }
            const snippet = r.text.slice(r.text.indexOf("  ") + 2);
            grouped.push({
              name: snippet, html: mark(snippet, opts.regex ? "" : query),
              sub: `${r.loc.path}:${r.loc.line}:${r.loc.col || 1}`, hint: "file", icon: "≡",
              run: () => { openWorkspace(null, "code"); wspEdit(r.loc.path, false, { line: r.loc.line, col: r.loc.col || 1 }); },
            });
          }
          setItems(grouped, "No matches in workspace files");
        } },
        () => mine === seq && !pal.hidden);
      if (mine === seq) status.textContent = summary || "";
    } catch (e) {
      if (mine === seq) { status.textContent = ""; setItems([], e.message || String(e)); }
    }
  }

  // ---- find in chat ----
  function findInChat(query) {
    seq++;
    if (query.length < 2) { status.textContent = ""; setItems([], "Type at least 2 characters to search this chat"); return; }
    const needle = opts.caseSensitive ? query : query.toLowerCase();
    const out = [];
    const msgs = (typeof conv !== "undefined" && Array.isArray(conv.messages)) ? conv.messages : [];
    msgs.forEach((m, i) => {
      const raw = typeof textOf === "function" ? textOf(m.content) : "";
      const hay = opts.caseSensitive ? raw : raw.toLowerCase();
      let at = hay.indexOf(needle), count = 0, first = at;
      while (at >= 0 && count < 999) { count++; at = hay.indexOf(needle, at + Math.max(1, needle.length)); }
      if (!count) return;
      const snippet = raw.slice(Math.max(0, first - 60), first + query.length + 90).replace(/\s+/g, " ").trim();
      out.push({
        name: snippet, html: mark(snippet, query),
        sub: `${m.role === "user" ? "You" : m.role === "tool" ? `tool · ${m.name || ""}` : "Assistant"} · message ${i + 1}`,
        hint: count > 1 ? `${count} hits` : "chat", icon: "💬",
        run: () => {
          go("chat");
          const el = $(`#thread > article[data-i="${i}"]`);
          if (!el) { toast("message is not rendered yet", true); return; }
          el.querySelector("details.rs")?.setAttribute("open", "");
          el.scrollIntoView?.({ block: "center", behavior: "smooth" });
          el.classList.remove("pal-flash"); void el.offsetWidth; el.classList.add("pal-flash");
          setTimeout(() => el.classList.remove("pal-flash"), 2400);
        },
      });
    });
    status.textContent = out.length ? `${out.length} message${out.length === 1 ? "" : "s"}` : "";
    setItems(out, "No matches in this chat");
  }

  // ---- settings/tools index (command-palette-index.js) ----
  let toolsLoading = false;
  function ensureTools() {
    if (toolsLoading || (typeof toolList !== "undefined" && toolList.length)) return;
    if (typeof loadTools !== "function") return;
    toolsLoading = true;
    Promise.resolve(loadTools()).catch(() => {}).finally(() => {
      toolsLoading = false;
      if (!pal.hidden) refresh();
    });
  }
  const sourceItems = (kind, query) =>
    globalThis.konoPaletteSources?.[kind]?.(query, fuzzy) ?? [];

  // ---- mode engine ----
  function refresh() {
    const raw = q.value;
    const prefix = raw[0];
    if (prefix === ">" || prefix === "#" || prefix === "!" || prefix === "@" || prefix === ":" || prefix === "?") {
      const query = raw.slice(1).trim();
      status.textContent = "";
      if (prefix === ">") setItems(commandItems(query).slice(0, 160), "No matching commands");
      else if (prefix === "#") setItems(sourceItems("settings", query).slice(0, 200), "No matching settings");
      else if (prefix === "!") { ensureTools(); setItems(sourceItems("tools", query).slice(0, 200), "No matching tools — loading…"); }
      else if (prefix === "@") setItems(symbolItems(query), "No symbols in the open file");
      else if (prefix === "?") setItems(helpItems());
      else {
        const n = Number(query);
        setItems(query && Number.isInteger(n) && n > 0
          ? [{ name: `Go to line ${n}`, hint: "editor", icon: ":", run: () => { openWorkspace(null, "code"); if (wsp.editing) wspEdit(wsp.editing, false, { line: n }); } }]
          : [], "Type a line number");
      }
      return;
    }
    const query = raw.trim();
    if (mode === "commands") { status.textContent = ""; setItems(commandItems(query).slice(0, 200), "No matching commands"); }
    else if (mode === "settings") {
      const found = sourceItems("settings", query);
      status.textContent = `${found.length} settings & values`;
      setItems(found.slice(0, 200), "No matching settings");
    }
    else if (mode === "tools") {
      ensureTools();
      const found = sourceItems("tools", query);
      status.textContent = `${found.length} tools, properties & values`;
      setItems(found.slice(0, 200), "No matching tools — loading…");
    }
    else if (mode === "files") { status.textContent = ""; setItems(fileItems(query), "No workspace files yet"); }
    else if (mode === "find-chat") findInChat(query);
    else if (mode === "find-files") {
      clearTimeout(findTimer);
      findTimer = setTimeout(() => findInFiles(query), 280);
      if (query.length < 2) findInFiles(query);
    } else {
      status.textContent = "";
      const cmds = commandItems(query).slice(0, query ? 40 : 40);
      const settings = query ? sourceItems("settings", query).slice(0, 40) : [];
      const tools = query ? sourceItems("tools", query).slice(0, 40) : [];
      if (query) ensureTools();
      const files = fileItems(query).slice(0, query ? 30 : 20);
      setItems([
        ...(cmds.length ? [{ head: "Commands" }, ...cmds] : []),
        ...(settings.length ? [{ head: "Settings & values" }, ...settings] : []),
        ...(tools.length ? [{ head: "Tools & values" }, ...tools] : []),
        ...(files.length ? [{ head: "Files" }, ...files] : []),
      ], "No commands, settings, tools or files match");
    }
  }
  function setMode(next, keepQuery = false) {
    mode = next;
    for (const b of bar.querySelectorAll("[data-palmode]")) b.setAttribute("aria-selected", String(b.dataset.palmode === mode));
    optRow.hidden = mode !== "find-files" && mode !== "find-chat";
    q.placeholder = MODES.find(([id]) => id === mode)[2];
    if (!keepQuery) q.value = "";
    sel = 0; refresh(); q.focus();
  }
  palOpen = (next = "all") => { pal.hidden = false; setMode(MODES.some(([id]) => id === next) ? next : "all"); q.select(); };
  palClose = () => { pal.hidden = true; seq++; clearTimeout(findTimer); };
  palRender = refresh;
  function runSel(i) {
    const it = items[i];
    if (!it || it.head) return;
    if (!it.keepOpen) palClose();
    try { it.run?.(); } catch (e) { toast("command failed: " + (e.message || e), true); }
    if (it.keepOpen) q.focus();
  }
  palRun = runSel;
  const move = (dir) => {
    if (!items.length) return;
    let next = sel;
    do { next = (next + dir + items.length) % items.length; } while (items[next]?.head && next !== sel);
    sel = next; render();
  };

  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-palmode]");
    if (b) setMode(b.dataset.palmode, true);
  });
  optRow.addEventListener("click", (e) => {
    const b = e.target.closest("[data-palopt]");
    if (!b) return;
    opts[b.dataset.palopt] = !opts[b.dataset.palopt];
    b.setAttribute("aria-pressed", String(opts[b.dataset.palopt]));
    refresh(); q.focus();
  });
  $("#pal-files-filter")?.addEventListener("input", () => { if (mode === "find-files") refresh(); });
  q.oninput = () => { sel = 0; refresh(); };
  q.onkeydown = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "PageDown") { e.preventDefault(); for (let i = 0; i < 10; i++) move(1); }
    else if (e.key === "PageUp") { e.preventDefault(); for (let i = 0; i < 10; i++) move(-1); }
    else if (e.key === "Enter") { e.preventDefault(); runSel(sel); }
    else if (e.key === "Escape") { e.preventDefault(); palClose(); }
    else if (e.altKey && /^[1-7]$/.test(e.key)) { e.preventDefault(); setMode(MODES[Number(e.key) - 1][0], true); }
  };
  list.onclick = (e) => { const li = e.target.closest("[data-i]"); if (li) runSel(Number(li.dataset.i)); };
  list.onmousemove = (e) => {
    const li = e.target.closest("[data-i]");
    if (li && Number(li.dataset.i) !== sel) { sel = Number(li.dataset.i); render(); }
  };
  pal.onclick = (e) => { if (e.target.id === "pal") palClose(); };
  addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
    if (mod && e.shiftKey && key === "p") { e.preventDefault(); pal.hidden ? palOpen("commands") : palClose(); }
    else if (mod && !e.shiftKey && key === "p") { e.preventDefault(); pal.hidden ? palOpen("files") : palClose(); }
    else if (mod && e.shiftKey && key === "f") { e.preventDefault(); palOpen("find-files"); }
    else if (e.ctrlKey && e.altKey && key === "f") { e.preventDefault(); palOpen("find-chat"); }
  });

  // ---- every command in the app ----
  const C = (name, run, hint) => cmd(name, run, hint);
  const ws = (tab) => () => openWorkspace(null, tab);
  const edCmd = (fn) => () => { openWorkspace(null, "code"); fn(); };
  // Find surfaces
  C("Find: Commands", () => palOpen("commands"), "Ctrl+Shift+P");
  C("Find: Settings and Values", () => palOpen("settings"), "#");
  C("Find: Tools, Properties and Values", () => palOpen("tools"), "!");
  C("Find: Quick Open File", () => palOpen("files"), "Ctrl+P");
  C("Find in Files", () => palOpen("find-files"), "Ctrl+Shift+F");
  C("Find in Chat", () => palOpen("find-chat"), "Ctrl+Alt+F");
  C("Find: Symbol in File", () => { palOpen("all"); q.value = "@"; refresh(); }, "@");
  C("Go to Line", () => { palOpen("all"); q.value = ":"; refresh(); }, "Ctrl+G");
  C("Find in Current File", edCmd(() => globalThis.wspKit?.findUI?.()), "Ctrl+F");
  C("Replace in Current File", edCmd(() => globalThis.wspKit?.findUI?.({ replace: true })), "Ctrl+H");
  C("Find in Workspace (editor bar)", edCmd(() => globalThis.wspKit?.findUI?.({ scope: "workspace" })), "find");
  // Chat
  C("Chat: New Chat", () => { go("chat"); newChat(); }, "chat");
  C("Chat: Focus Message Input", () => { go("chat"); $("#cinput")?.focus(); }, "chat");
  C("Chat: Send Message", () => { go("chat"); click("#csend"); }, "chat");
  C("Chat: Stop Generating", () => click("#cstop"), "chat");
  C("Chat: Export Conversation JSON", () => call("exportChat"), "chat");
  C("Chat: Conversation History", () => { go("chat"); click("#chat-rail-toggle"); }, "chat");
  C("Chat: Project Library", () => { go("chat"); click("#chat-rail-library"); }, "chat");
  C("Chat: Jump to Latest Message", () => { go("chat"); click("#jump"); }, "chat");
  C("Chat: Jump to Top", () => { go("chat"); $("#thread")?.scrollTo({ top: 0, behavior: "smooth" }); }, "chat");
  C("Chat: Choose Model", () => { go("chat"); click("#cmodel-toggle"); $("#cmodel")?.focus(); }, "chat");
  C("Chat: Upload Image", () => { go("chat"); click("#cfile"); }, "chat");
  C("Chat: Upload File", () => { go("chat"); click("#cupload"); }, "chat");
  C("Chat: Compare Models", () => { go("chat"); click("#cparallel-run"); }, "chat");
  C("Chat: Expand Message Editor", () => { go("chat"); click("#cexpand"); }, "chat");
  C("Chat: Run a Tool", () => call("openChatToolsDrawer"), "chat");
  // Workspace / views
  for (const [label, tab] of [["Agent", "chat"], ["Files", "files"], ["Code", "code"], ["Preview", "preview"], ["Console", "console"], ["Tools / Toolkit", "tools"]])
    C(`Workspace: Show ${label}`, ws(tab), "workspace");
  C("Workspace: Open Studio", () => openWorkspace(), "workspace");
  C("Workspace: Minimize", () => click("#wsp-close"), "workspace");
  C("Workspace: New File", () => { openWorkspace(null, "files"); click("#wsp-f-new"); }, "workspace");
  C("Workspace: New Folder", () => { openWorkspace(null, "files"); click("#wsp-f-dir"); }, "workspace");
  C("Workspace: Collapse / Expand All Folders", () => { openWorkspace(null, "files"); click("#wsp-f-toggle"); }, "workspace");
  C("Workspace: Filter Files", () => { openWorkspace(null, "files"); $("#wsp-fq")?.focus(); }, "workspace");
  C("Workspace: Refresh Files", () => { openWorkspace(); wsRefresh(true); }, "workspace");
  C("Workspace: Project / GitHub / Export", () => { openWorkspace(); click("#wsp-more"); }, "workspace");
  C("Workspace: Reload Preview", () => { openWorkspace(null, "preview"); click("#wsp-reload"); }, "workspace");
  C("Workspace: Toggle Live Rebuild", () => { openWorkspace(); click("#wsp-live"); }, "workspace");
  C("Workspace: Inspect Preview Element", () => { openWorkspace(null, "preview"); click("#wsp-inspect-btn"); }, "workspace");
  C("Workspace: Pop Out Preview", () => { openWorkspace(null, "preview"); click("#wsp-pop"); }, "workspace");
  for (const layout of ["tab", "vertical", "horizontal"])
    C(`Workspace: Layout ${layout}`, () => { openWorkspace(null, "preview"); const s = $("#wsp-layout"); if (s) { s.value = layout; s.dispatchEvent(new Event("change", { bubbles: true })); } }, "workspace");
  for (const vp of ["auto", "390", "768", "1280"])
    C(`Preview: Viewport ${vp === "auto" ? "fit" : vp + "px"}`, () => { openWorkspace(null, "preview"); const s = $("#wsp-vp"); if (s) { s.value = vp; s.dispatchEvent(new Event("change", { bubbles: true })); } }, "preview");
  C("Console: Clear", () => { openWorkspace(null, "console"); call("wspConClear"); }, "console");
  C("Console: Fix Errors with AI", () => { openWorkspace(null, "console"); click("#wsp-con-fix"); }, "console");
  C("Console: Focus REPL", () => { openWorkspace(null, "console"); $("#wsp-repl-in")?.focus(); }, "console");
  C("Toolkit: Run Tests", () => { openWorkspace(null, "tools"); call("kitRunTests"); }, "builder");
  C("Toolkit: Check Project", () => { openWorkspace(null, "tools"); call("kitStaticCheck"); }, "builder");
  C("Toolkit: Save Reply Code to Workspace", () => { openWorkspace(null, "files"); call("kitHarvestReply"); }, "builder");
  // Editor
  C("Editor: Save File", edCmd(() => call("wspSaveFile")), "Ctrl+S");
  C("Editor: Revert File", edCmd(() => click('#wsp-ed [data-e="revert"]')), "editor");
  C("Editor: Go to Definition", edCmd(() => call("wiGoDef")), "editor");
  C("Editor: Find References / Occurrences", edCmd(() => call("wiSemanticRefs")), "editor");
  C("Editor: Rename Symbol", edCmd(() => call("wiRename")), "editor");
  C("Editor: Move Value to File", edCmd(() => call("wiMoveValue")), "editor");
  C("Editor: Object Lifecycle", edCmd(() => call("wiObjectLifecycle")), "editor");
  C("Editor: Diagnostics", edCmd(() => call("wiDiagnostics")), "editor");
  C("Editor: Error List", () => { openWorkspace(null, "console"); click("#wsp-tool-errors"); }, "F8");
  C("Editor: Output Window", () => { openWorkspace(null, "console"); click("#wsp-tool-output"); }, "editor");
  C("Editor: Toggle Word Wrap", edCmd(() => click('#wsp-ed [data-e="wrap"]')), "editor");
  C("Editor: Ask AI About File", edCmd(() => globalThis.wspKit?.askAboutFile?.()), "editor");
  C("Editor: Context Actions", edCmd(() => click('#wsp-ed [data-e="actions"]')), "editor");
  C("Editor: Close File", edCmd(() => call("wspCloseFile")), "editor");
  // App / views / help
  for (const v of VIEWS) C(`View: ${v[0].toUpperCase() + v.slice(1)}`, () => go(v), "view");
  C("Media: Generate Image", () => { go("media"); click("#mgo"); }, "media");
  C("Media: Focus Image Prompt", () => { go("media"); $("#mprompt")?.focus(); }, "media");
  C("Tools: Reload Tool List", () => { go("tools"); click("#tp-reload"); }, "tools");
  C("Tools: Search Tools", () => { go("tools"); $("#tp-q")?.focus(); }, "tools");
  C("Traces: Toggle Live", () => { go("traces"); call("toggleLive"); }, "traces");
  C("App Builder Studio", () => call("openAppBuilder"), "builder");
  C("Options: Open Settings", () => { go("chat"); openSettings(); }, "options");
  C("Options: Connection Settings", () => click("#conn"), "options");
  C("Help: Keyboard Shortcuts", () => call("openKeys"), "?");
  C("Help: Changelog", () => call("openChangelog"), "help");
  C("Help: API Reference", () => window.open("/docs", "_blank", "noopener"), "help");
  C("Theme: Cycle Auto / Dark / Light", () => call("cycleTheme"), "theme");
  // Options pages + every theme, straight from the preference schema
  for (const b of $$(".settings-nav button[data-settings-target]")) {
    const label = b.textContent.trim();
    C(`Options: ${label}`, () => { go("chat"); openSettings(); requestAnimationFrame(() => b.click()); }, "options");
  }
  const setPref = (key, value) => {
    preferences = parsePreferences({ ...preferences, [key]: value });
    persistPreferences(PREFERENCES[key]?.group);
    applyPreferences();
    toast(`${PREFERENCES[key]?.label || key}: ${PREFERENCES[key]?.choices?.[value] || value}`);
  };
  for (const [value, label] of Object.entries(PREFERENCES.uiTheme?.choices || {}))
    C(`Theme: ${label}`, () => setPref("uiTheme", value), "interface theme");
  for (const [value, label] of Object.entries(PREFERENCES.editorTheme?.choices || {}))
    C(`Editor Theme: ${label}`, () => setPref("editorTheme", value), "editor theme");
  globalThis.konoPalette = { open: palOpen, close: palClose, setMode, modes: MODES.map(([id]) => id) };
})();
