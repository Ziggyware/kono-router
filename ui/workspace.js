// ---- durable workspace ------------------------------------------------------
// One panel for application building: the router-side durable files (the fs
// tools' namespace for this browser session), a conversation library (the
// dashboard otherwise keeps exactly one live chat), GitHub sync through the
// Contents API (the token lives only in this browser's local storage and is
// only ever sent to api.github.com), and local development via zip export /
// file import.
const wsDrawer = $("#workspace-drawer");
let wsFiles = [], wsCur = null;

async function wsExec(name, args) {
  const d = await req("/v1/tools/execute", { method: "POST", admin: true, body: { name, arguments: args } });
  const r = d.results?.[0] ?? {};
  if (!r.ok) throw new Error(r.error || r.code || (name + " failed"));
  return r.result;
}

// ---- file & folder tree -----------------------------------------------------
// The workspace is a project, not a bag of paths: render it as a tree
// (folders as collapsible <details>, files as open buttons) in the
// Workspace drawer.
function buildFileTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push(file);
  }
  return root;
}
function fileTreeHTML(node) {
  const dirs = [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, child]) => `<details class="ft-dir" open><summary>📁 ${esc(name)}/</summary><div class="ft-files">${fileTreeHTML(child)}</div></details>`).join("");
  const files = node.files.slice().sort((a, b) => a.path.localeCompare(b.path))
    .map((file) => `<button class="btn q" data-ws-open="${esc(file.path)}" style="justify-content:flex-start;font-size:11.5px;${file.path === wsCur ? "border-color:var(--acc-line);color:var(--acc)" : ""}"><span style="font-family:var(--mono)">${esc(file.path.split("/").pop())}</span><span class="dim" style="margin-left:auto">${file.bytes} B</span></button>`).join("");
  return dirs + files;
}
function renderFileTrees() {
  const html = wsFiles.length ? fileTreeHTML(buildFileTree(wsFiles)) : `<div class="dim" style="font-size:12px">No files yet — ask the chat to build something (the agent writes here with its fs tools), create a file below, pull from GitHub, or import.</div>`;
  const box = $("#ws-files");
  if (box) box.innerHTML = html;
}
function renderWsFiles() { renderFileTrees(); globalThis.wspKit?.onFiles?.(); }

// ---- create / update activity ----------------------------------------------
// Each refresh diffs the new snapshot against the previous one, so file
// generation and edits (the agent's, GitHub pulls, your own saves) show
// up as an activity feed instead of silently changing the list.
let wsPrev = null;
const wsActivity = [];
function noteWsActivity(kind, path) {
  wsActivity.unshift({ kind, path, t: Date.now() });
  if (wsActivity.length > 12) wsActivity.length = 12;
  const html = wsActivity.map((a) => `<div class="ws-act">${a.kind === "created" ? "✚ created" : a.kind === "updated" ? "✎ updated" : "✖ deleted"} ${esc(a.path)} <span class="dim">${new Date(a.t).toLocaleTimeString()}</span></div>`).join("");
  const box = $("#ws-activity");
  if (box) box.innerHTML = html;
}
function diffWsFiles(next) {
  if (!wsPrev) { wsPrev = new Map(next.map((f) => [f.path, f.bytes + ":" + (f.mtime || "")])); return; }
  const seen = new Set();
  for (const f of next) {
    seen.add(f.path);
    const sig = f.bytes + ":" + (f.mtime || "");
    if (!wsPrev.has(f.path)) noteWsActivity("created", f.path);
    else if (wsPrev.get(f.path) !== sig) noteWsActivity("updated", f.path);
    wsPrev.set(f.path, sig);
  }
  for (const path of [...wsPrev.keys()]) if (!seen.has(path)) { noteWsActivity("deleted", path); wsPrev.delete(path); }
}

// While a panel is open, quietly re-list every few seconds so files the
// agent generates appear (and announce themselves) without a manual
// refresh. Stops when all sheets close.
// Split-pane state; layout and preferences persist, selection and build state do not.
const wsp = Object.assign({ open: false, entry: "", live: true, vp: "auto", chat: 0.44, tree: 260, treeH: 0.58, con: 160 }, store.get("wsp", {}),
  { tab: "preview", mtab: "files", filter: "", recent: [], sel: null, editing: null, dirty: false, buffer: null, stale: null, ask: null, page: "", doc: "", cache: new Map(), sig: "", sigs: null, flash: new Set(), rows: [], logs: 0, errs: 0, warns: 0, timer: 0, building: false, queued: false, reloadEditor: false, autofix: true, fixArmed: 0 });
wsp.wrap = Boolean(store.get("wsp.wrap"));
wsp.collapsed = new Set(Array.isArray(wsp.collapsed) ? wsp.collapsed : []);
wsp.autofix = Boolean(store.get("wsp.autofix", true));
let wsWatchTimer = null;
let wsRefreshFlight = null;
function wsWatch(on) {
  // Files change during agent replies; local edits and completed tool rounds
  // explicitly refresh. Do not poll indefinitely while the app is idle.
  if (on && !wsWatchTimer) wsWatchTimer = setInterval(() => {
    if (document.hidden || !chatCtl || wsRefreshFlight) return;
    if (!(wsDrawer?.classList.contains("open") || (wsp.open && current === "chat"))) return;
    wsRefresh(true);
  }, (globalThis.konoTiming?.('timing_workspace_1') ?? 5000));
  if (!on && wsWatchTimer && !wsp.open) { clearInterval(wsWatchTimer); wsWatchTimer = null; }
}

async function wsRefresh(quiet = false) {
  const session = sessionId();
  // Coalesce overlapping refreshes in the same namespace. A caller arriving
  // during a refresh requests one trailing refresh, so writes aren't missed.
  if (wsRefreshFlight) {
    if (wsRefreshFlight.session === session) {
      wsRefreshFlight.again = true;
      return wsRefreshFlight.promise;
    }
    await wsRefreshFlight.promise;
    if (session !== sessionId()) return;
  }
  const flight = { session, again: false, promise: null };
  wsRefreshFlight = flight;
  flight.promise = (async () => {
    const box = $("#ws-files");
    if (!quiet && box) box.innerHTML = `<div class="dim" style="font-size:12px">loading…</div>`;
    do {
      flight.again = false;
      try {
        const r = await wsExec("fs_list", { limit: 1000 });
        if (session !== sessionId()) return;
        wsFiles = r.files ?? [];
        wsp.ssig = r.sig || "";
        diffWsFiles(wsFiles);
        renderWsFiles();
        wspOnFiles();
      } catch (e) {
        if (session !== sessionId()) return;
        if (!quiet && box) box.innerHTML = `<div class="dim" style="font-size:12px">Could not list the workspace: ${esc(e.message)}</div>`;
      }
    } while (flight.again && session === sessionId());
  })();
  try { await flight.promise; } finally { if (wsRefreshFlight === flight) wsRefreshFlight = null; }
}

