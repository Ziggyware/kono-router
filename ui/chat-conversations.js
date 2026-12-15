// ---- multiple open conversations -------------------------------------------
// Each open conversation owns its messages, session (workspace / memory /
// RAG / server-current slot), draft, attachments, abort controller and
// run state. Switching swaps the active mirrors (conv / attachments /
// chatCtl) and the workspace session; a run in a background conversation
// keeps streaming into its own messages and is never aborted by switching
// or by starting another chat. The rail lists open conversations with
// running / unread state; saved snapshots stay below them.
const openConvs = new Map();
let activeConvId = "";
function convTitle(cs) {
  const first = cs.conv.messages.find((m) => m.role === "user");
  const text = typeof first?.content === "string" ? first.content
    : Array.isArray(first?.content) ? (first.content.find((b) => b.type === "text")?.text ?? "") : "";
  return (text.trim().slice(0, 60) || "New conversation");
}
const MAX_OPEN_CONVS = 12; // matches the persisted chats_v1 restore cap
function makeConvState({ id, session, convObj, draft = "", attachments: atts = [], linkedRepos = [], solutionProject = null } = {}) {
  // A duplicate id must never overwrite (and orphan the run of) the open
  // conversation already holding it.
  if (id && openConvs.has(id)) return openConvs.get(id);
  // A duplicate session would share one server-current slot / workspace /
  // memory scope between two tabs and cross-clobber: mint a fresh session
  // for the copy (its messages still come along).
  if (session && [...openConvs.values()].some((c) => c.session === session)) session = newSessionId();
  const cs = {
    id: id || ("open-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)),
    session: session || newSessionId(),
    conv: convObj && Array.isArray(convObj.messages) ? convObj : { messages: [], savedAt: 0 },
    draft, attachments: atts, ctl: null, userStopped: false,
    autoToolTurns: 0, generation: 0, scrollTop: null, scrollLeft: 0,
    caret: null, unread: false,
    workspaceDirty: false, parRunning: false, queue: [],
    linkedRepos: Array.isArray(linkedRepos) ? linkedRepos : [],
    solutionProject: typeof solutionProject === "string" ? solutionProject : null,
  };
  openConvs.set(cs.id, cs);
  return cs;
}
function activeConvState() { return openConvs.get(activeConvId); }
function isActiveConv(cs) { return cs && cs.id === activeConvId; }
function runningConvCount() { return [...openConvs.values()].filter((c) => c.ctl).length; }
// Mirror the active state's run controls into the globals the rest of
// the UI reads (workspace kit, autofix, editor agent all key off chatCtl
// for the ACTIVE workspace only — a background run must not block it).
function syncActiveMirrors() {
  const cs = activeConvState();
  if (!cs) return;
  conv = cs.conv;
  attachments = cs.attachments;
  chatCtl = cs.ctl;
  userStopped = cs.userStopped;
  autoToolTurns = cs.autoToolTurns;
  busy(Boolean(cs.ctl));
}
function stashActiveUi() {
  const cs = activeConvState();
  if (!cs) return;
  const input = $("#cinput");
  cs.draft = input?.value ?? cs.draft;
  // Composer caret/selection/scroll are per-conversation too: the
  // value assignment on switch would otherwise reset them.
  if (input) {
    cs.caret = {
      start: input.selectionStart, end: input.selectionEnd,
      dir: input.selectionDirection || "none",
      scrollTop: input.scrollTop, scrollLeft: input.scrollLeft,
    };
  }
  cs.attachments = attachments;
  cs.userStopped = userStopped;
  cs.autoToolTurns = autoToolTurns;
  if (typeof thread !== "undefined" && thread) {
    cs.scrollTop = thread.scrollTop;
    cs.scrollLeft = thread.scrollLeft;
  }
}
function switchToConv(cs, { focus = true } = {}) {
  if (!cs) return;
  if (isActiveConv(cs)) { syncActiveMirrors(); return; }
  stashActiveUi();
  chatGeneration++; // invalidate workspace-kit async work for the old view
  activeConvId = cs.id;
  cs.unread = false;
  store.set("chat_session", cs.session);
  store.set("chats_active", cs.id);
  syncActiveMirrors();
  const input = $("#cinput");
  if (input) { input.value = preferences.drafts ? (cs.draft || "") : ""; if (preferences.drafts) store.set("draft", cs.draft || ""); autosize(input); }
  renderAttach();
  $("#par-panel").hidden = true;
  switchChatSession(cs.session);
  renderThread(cs.scrollTop == null);
  if (cs.scrollTop != null && typeof thread !== "undefined") {
    thread.scrollTop = cs.scrollTop;
    thread.scrollLeft = cs.scrollLeft || 0;
    // Sync at-bottom state now, not on the async scroll event, so a
    // resize/stream paint cannot autoscroll a restored position.
    if (typeof syncThreadBottomState === "function") syncThreadBottomState();
  }
  updateModelHint();
  if (typeof paintChatRail === "function") paintChatRail();
  if (typeof paintQueueBar === "function") paintQueueBar();
  if (typeof paintLinkedRepos === "function") paintLinkedRepos();
  if (cs.workspaceDirty) { cs.workspaceDirty = false; if (wsp.open) wsRefresh(true); }
  if (input && cs.caret) {
    const len = input.value.length;
    try {
      input.setSelectionRange(
        Math.min(cs.caret.start ?? len, len),
        Math.min(cs.caret.end ?? cs.caret.start ?? len, len),
        cs.caret.dir);
    } catch { /* unsupported */ }
    input.scrollTop = cs.caret.scrollTop || 0;
    input.scrollLeft = cs.caret.scrollLeft || 0;
  }
  if (focus && innerWidth > 860) input?.focus({ preventScroll: true });
}
function openNewConv() {
  // Past the persisted cap, saveOpenConvsLocal would silently drop the
  // oldest open conversation on reload. Refuse visibly instead.
  if (openConvs.size >= MAX_OPEN_CONVS) {
    toast(`Already ${MAX_OPEN_CONVS} conversations open — close one before starting another`, true);
    return activeConvState();
  }
  const cs = makeConvState({});
  switchToConv(cs);
  saveConv(cs);
  toast(runningConvCount() ? "New chat — other conversation still running" : "New chat started with an empty workspace and memory scope");
  return cs;
}
function closeConv(id) {
  const cs = openConvs.get(id);
  if (!cs || openConvs.size <= 1) return;
  // Flush before dropping: the debounced server save and the local
  // open-convs record must see the latest messages, not a stale copy.
  if (typeof saveConv === "function") saveConv(cs);
  cs.queue = [];
  cs.generation++;
  cs.ctl?.abort();
  openConvs.delete(id);
  if (activeConvId === id) switchToConv([...openConvs.values()].at(-1));
  else if (typeof paintChatRail === "function") paintChatRail();
  if (typeof saveOpenConvsLocal === "function") saveOpenConvsLocal();
}
// Boot state: restore every open conversation saved locally (trimmed
// copies), else adopt the legacy single chat + session. Runs at load,
// before boot.js paints; the server restore then refreshes the active.
(function initOpenConvs() {
  const saved = store.get("chats_v1", null);
  const items = Array.isArray(saved?.items) ? saved.items.filter((i) => i && i.session && Array.isArray(i.messages)) : [];
  if (items.length) {
    for (const it of items.slice(0, MAX_OPEN_CONVS)) {
      makeConvState({ id: it.id, session: it.session, convObj: { messages: restoreTimelines(it.messages), savedAt: it.savedAt || 0 }, draft: it.draft || "", linkedRepos: it.linkedRepos || [], solutionProject: it.solutionProject ?? null });
    }
    const active = openConvs.get(saved.activeId) || [...openConvs.values()].at(-1);
    activeConvId = active.id;
    store.set("chat_session", active.session);
    conv = active.conv;
    attachments = active.attachments;
    return;
  }
  const cs = makeConvState({ session: sessionId(), convObj: conv, draft: preferences.drafts ? store.get("draft", "") : "" });
  activeConvId = cs.id;
})();
function openConvRailItems() {
  return [...openConvs.values()].map((cs) => ({
    id: cs.id, title: convTitle(cs), count: cs.conv.messages.length,
    current: isActiveConv(cs), running: Boolean(cs.ctl), unread: cs.unread, queued: cs.queue.length,
  })).reverse();
}
globalThis.konoOpenConvs = () => openConvRailItems();
globalThis.konoSwitchConv = (id) => switchToConv(openConvs.get(id));
