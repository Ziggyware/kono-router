// ---- durable workspace ------------------------------------------------------
// One panel for application building: the router-side durable files (the fs
// tools' namespace for this browser session), a conversation library (the
// dashboard otherwise keeps exactly one live chat), GitHub sync through the
// Contents API (the token lives only in this browser's local storage and is
// only ever sent to api.github.com), and local development via zip export /
// file import.
const wsDrawer = $("#workspace-drawer");
let wsFiles = [], wsCur = null;

// Execute batching/coalescing + pacing: wsExec calls are grouped into
// ONE POST /v1/tools/execute {calls:[...]} (server cap 16, stateful
// calls ordered server-side, pure calls parallel), and batches go out
// at most once every 2s (timing_execute_batch) — calls arriving during
// the wait join the pending batch instead of each becoming its own
// request. The first batch after an idle gap goes immediately, so an
// isolated call is never delayed; only bursts are paced. Identical
// read-only calls dedupe while queued OR in flight. Long-poll / wait
// tools never coalesce or pace — they would hold the batch response
// (app_runner's own long-poll + idle gap paces it; app_debug/app_test
// are explicit user/agent actions).
const WS_EXEC_BATCH_MAX = 16;
const WS_EXEC_DEDUPE = new Set(["fs_list", "fs_read", "ws_check"]);
const WS_EXEC_DIRECT = new Set(["app_runner", "app_debug", "app_test"]);
// Every workspace tool call has a deadline. They share one serialized queue, so a
// connection that goes silent (QUIC idle timeout, black-holed route) must fail
// that call and let the queue move on instead of freezing every later call.
const WS_EXEC_TIMEOUT_MS = 90_000;
const WS_EXEC_DIRECT_TIMEOUT_MS = { app_runner: 60_000, app_debug: 120_000, app_test: 300_000 };
const wsExecStats = { calls: 0, requests: 0, deduped: 0, batched: 0 };
globalThis.wsExecStats = wsExecStats;
let wsExecQueue = [];
let wsExecScheduled = false;
let wsExecLastAt = -Infinity;
let wsExecChain = Promise.resolve();
const wsExecInflightReads = new Map();
// File-list freshness. Every mutating workspace call bumps wsListEpoch (when it is
// queued AND when it settles), and every full listing records the epoch it started
// under. A listing is "fresh" only while no local write has happened since it began
// and it is younger than its max age, so a cached listing can never hide our own
// writes. Callers that react to changes made elsewhere (agent rounds, GitHub sync,
// another tab) never pass a max age and always list.
let wsListEpoch = 0;
let wsListLast = null; // { epoch, at, value } — the last full, unfiltered listing
const WS_LIST_TTL_MS = 1500;
const wsListFresh = (maxAgeMs) => Boolean(wsListLast && wsListLast.epoch === wsListEpoch && Date.now() - wsListLast.at < maxAgeMs);
const wsMutates = (name) => !WS_EXEC_DEDUPE.has(name) && !WS_EXEC_DIRECT.has(name);
const wsExecPaceMs = () => globalThis.konoTiming?.('timing_execute_batch') ?? 2000;
async function wsExecPaceWait() {
  const wait = wsExecLastAt + wsExecPaceMs() - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}
async function wsExecFlush() {
  wsExecScheduled = false;
  const queue = wsExecQueue;
  wsExecQueue = [];
  for (let i = 0; i < queue.length; i += WS_EXEC_BATCH_MAX) {
    const chunk = queue.slice(i, i + WS_EXEC_BATCH_MAX);
    await wsExecPaceWait();
    wsExecLastAt = Date.now();
    wsExecStats.requests++;
    if (chunk.length > 1) wsExecStats.batched += chunk.length;
    try {
      // Read-only batches retry transient gateway failures (host
      // deploy restart answering 502/503 HTML, edge 429, network):
      // re-listing/re-reading is idempotent, so the tools 502 during a
      // restart rides out instead of surfacing. Any mutating call in
      // the chunk disables retry — its outcome would be unknown.
      const readOnly = chunk.every((c) => WS_EXEC_DEDUPE.has(c.name));
      let d;
      for (let attempt = 0; ; attempt++) {
        try {
          d = await req("/v1/tools/execute", {
            method: "POST", admin: true, timeoutMs: WS_EXEC_TIMEOUT_MS,
            body: chunk.length === 1
              ? { name: chunk[0].name, arguments: chunk[0].args }
              : { calls: chunk.map((c) => ({ name: c.name, arguments: c.args })) },
          });
          break;
        } catch (e) {
          const transient = [408, 425, 429, 502, 503, 504].includes(e?.status) ||
            ["host-restart", "rate-limit", "network", "html"].includes(e?.kind) || e?.breakerOpen;
          if (!readOnly || !transient || attempt >= 4) throw e;
          const floor = e?.retryAfterSec ? Math.min(60000, e.retryAfterSec * 1000) : 0;
          await new Promise((r) => setTimeout(r, Math.max(floor, [500, 1500, 4000, 10000][attempt])));
          wsExecLastAt = Date.now();
        }
      }
      chunk.forEach((c, j) => {
        const r = d.results?.[j] ?? {};
        if (r.ok) c.resolve(r.result);
        else c.reject(new Error(r.error || r.code || (c.name + " failed")));
      });
    } catch (e) {
      for (const c of chunk) c.reject(e);
    }
  }
}
function wsExec(name, args) {
  wsExecStats.calls++;
  if (WS_EXEC_DIRECT.has(name)) {
    wsExecStats.requests++;
    return req("/v1/tools/execute", { method: "POST", admin: true, timeoutMs: WS_EXEC_DIRECT_TIMEOUT_MS[name] ?? WS_EXEC_TIMEOUT_MS, body: { name, arguments: args } })
      .then((d) => {
        const r = d.results?.[0] ?? {};
        if (!r.ok) throw new Error(r.error || r.code || (name + " failed"));
        return r.result;
      });
  }
  const entry = { name, args };
  if (wsMutates(name)) wsListEpoch++;
  if (WS_EXEC_DEDUPE.has(name)) {
    entry.dedupeKey = name + "\0" + JSON.stringify(args ?? {});
    const hit = wsExecInflightReads.get(entry.dedupeKey);
    if (hit) { wsExecStats.deduped++; return hit; }
  }
  entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
  if (entry.dedupeKey) {
    wsExecInflightReads.set(entry.dedupeKey, entry.promise);
    const clear = () => { if (wsExecInflightReads.get(entry.dedupeKey) === entry.promise) wsExecInflightReads.delete(entry.dedupeKey); };
    entry.promise.then(clear, clear);
  }
  if (wsMutates(name)) { const bump = () => { wsListEpoch++; }; entry.promise.then(bump, bump); }
  wsExecQueue.push(entry);
  if (!wsExecScheduled) {
    wsExecScheduled = true;
    // Serialized on the chain: a flush never overlaps the previous one,
    // so the 2s spacing holds between every pair of batch requests.
    wsExecChain = wsExecChain.then(() => wsExecFlush()).catch(() => {});
  }
  return entry.promise;
}
/** Explicit batch for sequential loops: chunked at the server cap.
 *  settled=false: resolves results[], throws first error (all calls
 *  still attempted). settled=true: resolves {ok,result|error}[]. */
async function wsExecMany(calls, opts = {}) {
  const mut = calls.some((c) => wsMutates(c.name));
  if (mut) wsListEpoch++;
  try { return await wsExecManyRaw(calls, opts); } finally { if (mut) wsListEpoch++; }
}
async function wsExecManyRaw(calls, { settled = false } = {}) {
  const out = [];
  for (let i = 0; i < calls.length; i += WS_EXEC_BATCH_MAX) {
    const chunk = calls.slice(i, i + WS_EXEC_BATCH_MAX);
    await wsExecPaceWait();
    wsExecLastAt = Date.now();
    wsExecStats.calls += chunk.length;
    wsExecStats.requests++;
    if (chunk.length > 1) wsExecStats.batched += chunk.length;
    // Read-only chunks retry transient gateway failures like wsExec;
    // any mutating call disables retry (outcome would be unknown).
    const readOnly = chunk.every((c) => WS_EXEC_DEDUPE.has(c.name));
    let d;
    for (let attempt = 0; ; attempt++) {
      try {
        d = await req("/v1/tools/execute", {
          method: "POST", admin: true, timeoutMs: WS_EXEC_TIMEOUT_MS,
          body: { calls: chunk.map((c) => ({ name: c.name, arguments: c.args ?? c.arguments })) },
        });
        break;
      } catch (e) {
        const transient = [408, 425, 429, 502, 503, 504].includes(e?.status) ||
          ["host-restart", "rate-limit", "network", "html"].includes(e?.kind) || e?.breakerOpen;
        if (!readOnly || !transient || attempt >= 4) throw e;
        const floor = e?.retryAfterSec ? Math.min(60000, e.retryAfterSec * 1000) : 0;
        await new Promise((r) => setTimeout(r, Math.max(floor, [500, 1500, 4000, 10000][attempt])));
        wsExecLastAt = Date.now();
      }
    }
    chunk.forEach((c, j) => {
      const r = d.results?.[j] ?? {};
      if (settled) out.push(r.ok ? { ok: true, result: r.result } : { ok: false, error: new Error(r.error || r.code || (c.name + " failed")) });
      else if (r.ok) out.push(r.result);
      else out.push(new Error(r.error || r.code || (c.name + " failed")));
    });
  }
  if (!settled) {
    const err = out.find((v) => v instanceof Error);
    if (err) throw err;
  }
  return out;
}
globalThis.wsExecMany = wsExecMany;

/** The whole-workspace listing for readers that only need the rows (zip, GitHub
 *  push/pull, search, analysis). All of them share ONE canonical request
 *  (`limit: 1000`, sliced to what the caller asked for) so concurrent readers
 *  dedupe, and a listing younger than WS_LIST_TTL_MS with no local write since is
 *  reused instead of fetched again. */
async function wsListFiles(limit = 1000) {
  const cap = Math.max(1, Math.min(1000, Number(limit) || 1000));
  const slice = (r) => (r && Array.isArray(r.files) && r.files.length > cap ? { ...r, count: cap, files: r.files.slice(0, cap) } : r);
  if (wsListFresh(WS_LIST_TTL_MS)) { wsExecStats.listReused = (wsExecStats.listReused ?? 0) + 1; return slice(wsListLast.value); }
  const epoch = wsListEpoch;
  const r = await wsExec("fs_list", { limit: 1000 });
  wsListLast = { epoch, at: Date.now(), value: r };
  return slice(r);
}
globalThis.wsListFiles = wsListFiles;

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
  if (box && box._html !== html) { box.innerHTML = html; box._html = html; }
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
const wsp = Object.assign({ open: false, entry: "", live: true, vp: "auto", chat: 0.44, tree: 200, treeH: 0.58, con: 160, pane: 0.5 }, store.get("wsp", {}),
  { tab: "preview", mtab: "files", filter: "", recent: [], sel: null, editing: null, dirty: false, buffer: null, stale: null, ask: null, page: "", doc: "", cache: new Map(), sig: "", sigs: null, flash: new Set(), rows: [], logs: 0, errs: 0, warns: 0, timer: 0, building: false, queued: false, reloadEditor: false, autofix: true, fixArmed: 0 });
wsp.wrap = Boolean(store.get("wsp.wrap"));
if (!(wsp.tree > 0) || wsp.tree > 220) wsp.tree = Math.min(wsp.tree || 200, 220);
if (!(wsp.pane > 0.1 && wsp.pane < 0.9)) wsp.pane = 0.5;
wsp.collapsed = new Set(Array.isArray(wsp.collapsed) ? wsp.collapsed : []);
wsp.autofix = Boolean(store.get("wsp.autofix", true));
let wsWatchTimer = null;
let wsRefreshFlight = null;
let wsWatchTick = 0;
let wsWatchQuiet = 0;
const wsRefreshStats = { full: 0, unchanged: 0 };
globalThis.wsRefreshStats = wsRefreshStats;
function wsWatch(on) {
  // Files change during agent replies; local edits and completed tool rounds
  // explicitly refresh. Do not poll indefinitely while the app is idle.
  if (on && !wsWatchTimer) wsWatchTimer = setInterval(() => {
    // Poll while open even when idle: agent/background/other-tab writes
    // must refresh files + preview without a manual reload. Each poll is a
    // one-row listing compared with the last workspace sig (the full 1000-row
    // listing only runs when something changed), and a quiet workspace is
    // polled less often: every tick, then every 2nd, then every 4th (<= 60 s).
    if (document.hidden || wsRefreshFlight) return;
    if (!(wsDrawer?.classList.contains("open") || (wsp.open && current === "chat"))) return;
    if ((wsWatchTick++ % (1 << Math.min(wsWatchQuiet, 2))) !== 0) return;
    const before = wsp.ssig;
    wsRefresh(true, { ifChanged: true }).then(() => { wsWatchQuiet = wsp.ssig === before ? wsWatchQuiet + 1 : 0; });
  }, (globalThis.konoTiming?.('timing_workspace_1') ?? 15000));
  if (!on && wsWatchTimer && !wsp.open) { clearInterval(wsWatchTimer); wsWatchTimer = null; }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && wsp.open && current === "chat") { wsWatchQuiet = 0; wsRefresh(true, { ifChanged: true }); } });
window.addEventListener("focus", () => { if (wsp.open && current === "chat") wsRefresh(true, { ifChanged: true }); });

// wsRefresh(quiet, { ifChanged: true }) first asks for a one-row listing and compares
// its workspace sig with the last full listing; only a changed sig pays for the full
// 1000-row listing. Explicit user/agent actions call it without ifChanged and always
// list. A full caller joining an in-flight refresh still gets its trailing full pass.
async function wsRefresh(quiet = false, opts = {}) {
  // A caller that tolerates a recent listing (opts.maxAgeMs) is served by it when no
  // local write happened since it began. Everyone else always lists.
  if (opts.maxAgeMs > 0 && !wsRefreshFlight && wsp.ssig && wsListFresh(opts.maxAgeMs)) { wsRefreshStats.reused = (wsRefreshStats.reused ?? 0) + 1; return; }
  const session = sessionId();
  // Coalesce overlapping refreshes in the same namespace. A caller arriving
  // during a refresh requests one trailing refresh, so writes aren't missed.
  if (wsRefreshFlight) {
    if (wsRefreshFlight.session === session) {
      if (!opts.ifChanged) { wsRefreshFlight.again = true; wsRefreshFlight.full = true; }
      return wsRefreshFlight.promise;
    }
    await wsRefreshFlight.promise;
    if (session !== sessionId()) return;
  }
  const flight = { session, again: false, full: !opts.ifChanged, promise: null };
  wsRefreshFlight = flight;
  flight.promise = (async () => {
    const box = $("#ws-files");
    if (!quiet && box) box.innerHTML = `<div class="dim" style="font-size:12px">loading…</div>`;
    do {
      flight.again = false;
      try {
        if (opts.ifChanged && !flight.full && wsp.ssig) {
          const head = await wsExec("fs_list", { limit: 1 });
          if (session !== sessionId()) return;
          if (head?.sig && head.sig === wsp.ssig) { wsRefreshStats.unchanged++; continue; }
        }
        flight.full = false;
        wsRefreshStats.full++;
        const listEpoch = wsListEpoch;
        const r = await wsExec("fs_list", { limit: 1000 });
        if (session !== sessionId()) return;
        wsListLast = { epoch: listEpoch, at: Date.now(), value: r };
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

