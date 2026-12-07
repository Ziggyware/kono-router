// =====================================================================
// PEOPLE CHAT (COMMUNITY PEER CHAT)
// =====================================================================
const COMM_MESSAGE_LIMIT = 20_000;
const COMM_MAX_RENDERED = 200;
const COMM_ROOM_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
let commRoom = "general";
let commMessages = [];
let commStreamCtl = null;
let commRetryTimer = 0;
let commRetryAttempt = 0;
let commLoadGeneration = 0;
let commUnseenCount = 0;
let commSending = false;
const commChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kono-community") : null;

function validCommRoom(value) {
  return typeof value === "string" && COMM_ROOM_RE.test(value);
}

function normalizeCommMessages(items, room) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const valid = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim() ||
        typeof item.content !== "string" || (item.room && item.room !== room) || seen.has(item.id)) continue;
    seen.add(item.id);
    valid.push({ ...item, room });
  }
  valid.sort((a, b) => {
    const at = Date.parse(a.createdAt ?? ""), bt = Date.parse(b.createdAt ?? "");
    if (!Number.isFinite(at)) return Number.isFinite(bt) ? 1 : 0;
    if (!Number.isFinite(bt)) return -1;
    return at - bt;
  });
  return valid.slice(-COMM_MAX_RENDERED);
}

function parseCommunitySse(buffer, chunk, final = false) {
  let text = buffer + chunk;
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = text.split("\n\n");
  let rest = blocks.pop() ?? "";
  if (final && rest) { blocks.push(rest); rest = ""; }
  const messages = [];
  for (const block of blocks) {
    const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) continue;
    try {
      const event = JSON.parse(data);
      if (event?.type === "message" && event.message) messages.push(event.message);
    } catch { /* Ignore malformed or non-JSON SSE events; a later frame can recover. */ }
  }
  return { buffer: rest, messages };
}

function getCommUser() {
  let user = store.get("comm_user", "");
  if (typeof user !== "string" || !user.trim()) {
    user = "User-" + Math.floor(1000 + Math.random() * 9000);
    store.set("comm_user", user);
  }
  return user;
}

function setCommStatus(state, text) {
  const status = $("#comm-conn-status");
  if (status) { status.textContent = text; status.dataset.state = state; }
  const dot = $(".comm-dot");
  if (dot) dot.className = `comm-dot ${state}`;
}

function setCommFeedback(text, state = "") {
  const feedback = $("#comm-feedback");
  if (!feedback) return;
  feedback.textContent = text;
  feedback.dataset.state = state;
}

function commNearBottom(thread, threshold = 90) {
  return !thread || thread.scrollHeight - thread.clientHeight - thread.scrollTop <= threshold;
}

function updateCommJumpButton() {
  const button = $("#comm-jump-latest");
  if (!button) return;
  button.hidden = commUnseenCount === 0;
  button.textContent = commUnseenCount > 0 ? `${commUnseenCount} new · Latest ↓` : "Latest ↓";
}

function scrollCommToLatest() {
  const thread = $("#comm-thread");
  if (!thread) return;
  thread.scrollTop = thread.scrollHeight;
  commUnseenCount = 0;
  updateCommJumpButton();
}

function connectCommSSE() {
  if (commRetryTimer) { clearTimeout(commRetryTimer); commRetryTimer = 0; }
  if (commStreamCtl) commStreamCtl.abort();
  if (navigator.onLine === false) { setCommStatus("offline", "Offline · waiting for network"); return; }
  const room = commRoom;
  const ctl = new AbortController();
  commStreamCtl = ctl;
  (async () => {
    let connectedAt = 0;
    try {
      const url = new URL("/v1/community/stream", location.origin);
      url.searchParams.set("room", room);
      const res = await fetch(url.toString(), { headers: headers(false, false), signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error("stream HTTP " + res.status);
      if (ctl !== commStreamCtl || room !== commRoom) return;
      setCommStatus("online", "Online · live chat");
      connectedAt = Date.now();
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          const tail = dec.decode();
          const parsed = parseCommunitySse(buffer, tail, true);
          for (const message of parsed.messages) appendCommMessage(message);
          break;
        }
        const parsed = parseCommunitySse(buffer, dec.decode(value, { stream: true }));
        buffer = parsed.buffer;
        for (const message of parsed.messages) appendCommMessage(message);
      }
      throw new Error("stream ended");
    } catch {
      if (ctl.signal.aborted || ctl !== commStreamCtl) return;
      if (typeof connectedAt === "number" && Date.now() - connectedAt >= 30_000) commRetryAttempt = 0;
      setCommStatus("reconnecting", "Reconnecting · retrying shortly");
      const delay = Math.min(30_000, 1_000 * (2 ** Math.min(commRetryAttempt++, 5)));
      commRetryTimer = setTimeout(() => {
        commRetryTimer = 0;
        if (commStreamCtl === ctl && commRoom === room) connectCommSSE();
      }, delay);
    }
  })();
}

function stopCommSSE() {
  if (commRetryTimer) { clearTimeout(commRetryTimer); commRetryTimer = 0; }
  commStreamCtl?.abort();
  commStreamCtl = null;
  setCommStatus("paused", "Paused · open chat to reconnect");
}

function initCommunityChat() {
  const usernameInput = $("#comm-username");
  if (usernameInput) {
    usernameInput.value = getCommUser();
    usernameInput.addEventListener("change", () => {
      const v = usernameInput.value.trim().slice(0, 32) || getCommUser();
      usernameInput.value = v;
      store.set("comm_user", v);
      toast(`Handle updated to ${v}`);
    });
  }

  const channels = $("#comm-channels");
  const customRooms = store.get("comm_rooms", []);
  if (channels && Array.isArray(customRooms)) {
    const existing = new Set($$("#comm-channels [data-room]").map((button) => button.dataset.room));
    for (const room of customRooms) {
      if (!validCommRoom(room) || existing.has(room) || existing.size >= 100) continue;
      const button = document.createElement("button");
      button.className = "comm-channel-btn";
      button.dataset.room = room;
      button.textContent = `# ${room}`;
      channels.append(button);
      existing.add(room);
    }
  }

  const savedRoom = store.get("comm_room", "general");
  if (validCommRoom(savedRoom) && channels?.querySelector(`[data-room="${CSS.escape(savedRoom)}"]`)) selectCommRoom(savedRoom, false);
  const drafts = store.get("comm_drafts", {});
  const input = $("#comm-input");
  if (input) {
    input.value = drafts && typeof drafts[commRoom] === "string" ? drafts[commRoom] : "";
    updateCommComposer();
    input.addEventListener("input", () => {
      const values = store.get("comm_drafts", {});
      const next = values && typeof values === "object" && !Array.isArray(values) ? values : {};
      next[commRoom] = input.value.slice(0, COMM_MESSAGE_LIMIT);
      store.set("comm_drafts", next);
      updateCommComposer();
    });
  }

  if (commChannel) {
    commChannel.onmessage = (e) => {
      if (e.data?.room === commRoom && e.data?.message) appendCommMessage(e.data.message);
    };
  }
  connectCommSSE();
  loadCommMessages();
}

function updateCommComposer() {
  const input = $("#comm-input"), counter = $("#comm-char-count"), button = $("#comm-send-btn");
  if (!input) return;
  input.value = input.value.slice(0, COMM_MESSAGE_LIMIT);
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  if (counter) counter.textContent = `${input.value.length.toLocaleString()} / ${COMM_MESSAGE_LIMIT.toLocaleString()}`;
  if (button) button.disabled = commSending || !input.value.trim();
}

async function loadCommMessages({ quiet = false } = {}) {
  const room = commRoom;
  const generation = ++commLoadGeneration;
  const thread = $("#comm-thread");
  const wasAtBottom = commNearBottom(thread);
  const oldScroll = thread?.scrollTop ?? 0;
  if (!quiet) setCommFeedback(`Loading #${room}…`, "loading");
  try {
    const d = await req(`/v1/community/messages?room=${encodeURIComponent(room)}&limit=${COMM_MAX_RENDERED}`);
    if (generation !== commLoadGeneration || room !== commRoom) return;
    if (!d || d.ok !== true || !Array.isArray(d.messages)) throw new Error("Invalid message history response");
    commMessages = normalizeCommMessages(d.messages, room);
    renderCommThread({ follow: wasAtBottom, scrollTop: oldScroll });
    setCommFeedback(commMessages.length ? `Loaded ${commMessages.length} messages in #${room}.` : `No messages in #${room} yet. Start the conversation.`, "ready");
  } catch (err) {
    if (generation !== commLoadGeneration || room !== commRoom) return;
    setCommFeedback(`Could not load #${room}: ${err.message}. Your draft is safe; use Refresh to try again.`, "error");
  }
}

function renderCommThread({ follow = true, scrollTop = 0 } = {}) {
  const thread = $("#comm-thread");
  if (!thread) return;
  thread.replaceChildren();
  commMessages.forEach((msg) => appendCommMessageEl(msg, thread));
  if (follow) scrollCommToLatest();
  else thread.scrollTop = scrollTop;
  const countEl = $("#comm-msg-count");
  if (countEl) countEl.textContent = `${commMessages.length} messages`;
}

function appendCommMessage(msg) {
  if (!msg || typeof msg.id !== "string" || !msg.id || typeof msg.content !== "string" || msg.room !== commRoom) return;
  if (commMessages.some((item) => item.id === msg.id)) return;
  const thread = $("#comm-thread");
  const follow = commNearBottom(thread);
  commMessages = normalizeCommMessages([...commMessages, msg], commRoom);
  const isLast = commMessages.at(-1)?.id === msg.id;
  if (thread && isLast) appendCommMessageEl(msg, thread);
  else renderCommThread({ follow, scrollTop: thread?.scrollTop ?? 0 });
  if (follow) scrollCommToLatest();
  else if (msg.user !== getCommUser()) commUnseenCount++;
  updateCommJumpButton();
  const countEl = $("#comm-msg-count");
  if (countEl) countEl.textContent = `${commMessages.length} messages`;
}

$("#comm-thread")?.addEventListener("scroll", () => {
  if (commNearBottom($("#comm-thread"))) { commUnseenCount = 0; updateCommJumpButton(); }
});
$("#comm-jump-latest")?.addEventListener("click", scrollCommToLatest);
$("#comm-input")?.addEventListener("input", updateCommComposer);
addEventListener("offline", () => {
  if (commRetryTimer) { clearTimeout(commRetryTimer); commRetryTimer = 0; }
  commStreamCtl?.abort();
  commStreamCtl = null;
  setCommStatus("offline", "Offline · message history remains available");
});
addEventListener("online", () => {
  if (current === "community" && $("#cpage-chat") && !$("#cpage-chat").hidden && (commStreamCtl?.signal.aborted || !commStreamCtl)) connectCommSSE();
});

let commCardSeq = 0;
function appendCommMessageEl(msg, thread) {
  const card = document.createElement("article");
  card.className = "comm-msg-card";
  card.dataset.id = msg.id;
  const avatar = typeof msg.avatar === "string" && msg.avatar ? msg.avatar : msg.user?.slice(0, 1)?.toUpperCase() || "U";
  const stamp = Date.parse(msg.createdAt ?? "");
  const time = Number.isFinite(stamp) ? new Date(stamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  const lines = (msg.content.match(/\n/g) || []).length + 1;
  const isLong = lines > 6 || msg.content.length > 380;
  const textId = `comm-message-content-${++commCardSeq}`;
  const reactions = msg.reactions && typeof msg.reactions === "object" ? Object.entries(msg.reactions)
    .filter(([emoji, count]) => emoji && Number.isSafeInteger(Number(count)) && Number(count) > 0)
    .map(([emoji, count]) => `<span class="comm-reaction-chip" aria-label="${esc(emoji)} · ${Number(count)} reactions">${esc(emoji)} <span class="cnt">${Number(count)}</span></span>`).join("") : "";
  card.innerHTML = `
    <div class="comm-msg-avatar" aria-hidden="true">${esc(avatar)}</div>
    <div class="comm-msg-body">
      <div class="comm-msg-head">
        <span class="comm-msg-user">${esc(msg.user || "Anonymous")}</span>
        ${time ? `<time class="comm-msg-time" datetime="${esc(new Date(stamp).toISOString())}">${esc(time)}</time>` : ""}
      </div>
      <div id="${textId}" class="comm-msg-text md ${isLong ? "clamped" : ""}"></div>
      ${isLong ? `<button class="btn-expand-msg" type="button" aria-expanded="false" aria-controls="${textId}">Show more (${lines} lines) ▾</button>` : ""}
      ${reactions ? `<div class="comm-reactions" aria-label="Reactions">${reactions}</div>` : ""}
    </div>
  `;
  renderMd($(".comm-msg-text", card), msg.content, true);
  if (isLong) {
    const button = card.querySelector(".btn-expand-msg");
    const text = card.querySelector(".comm-msg-text");
    button.onclick = () => {
      const expanded = button.getAttribute("aria-expanded") !== "true";
      text.classList.toggle("clamped", !expanded);
      button.setAttribute("aria-expanded", String(expanded));
      button.textContent = expanded ? "Show less ▴" : `Show more (${lines} lines) ▾`;
    };
  }
  thread.appendChild(card);
}

function saveCommDraft(room = commRoom) {
  const input = $("#comm-input");
  const stored = store.get("comm_drafts", {});
  const drafts = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  if (input) drafts[room] = input.value.slice(0, COMM_MESSAGE_LIMIT);
  store.set("comm_drafts", drafts);
}

function selectCommRoom(room, load = true) {
  const list = $("#comm-channels");
  if (!validCommRoom(room) || !list?.querySelector(`[data-room="${CSS.escape(room)}"]`)) return false;
  if (room !== commRoom) saveCommDraft(commRoom);
  const changed = room !== commRoom;
  commRoom = room;
  store.set("comm_room", room);
  for (const button of $$("#comm-channels [data-room]")) {
    const selected = button.dataset.room === room;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
  $("#comm-room-title").textContent = `# ${room}`;
  const input = $("#comm-input");
  if (input) {
    const drafts = store.get("comm_drafts", {});
    input.value = drafts && typeof drafts[room] === "string" ? drafts[room].slice(0, COMM_MESSAGE_LIMIT) : "";
    input.placeholder = `Message #${room} (Enter to send, Shift+Enter for new line)...`;
    updateCommComposer();
  }
  commMessages = [];
  commUnseenCount = 0;
  renderCommThread({ follow: true });
  updateCommJumpButton();
  closeCommChannels(false);
  if (changed && load) connectCommSSE();
  if (load) loadCommMessages();
  return true;
}

async function sendCommMessage() {
  const input = $("#comm-input");
  const content = input?.value.trim() ?? "";
  if (!input || !content || commSending) return;
  const room = commRoom;
  const msgObj = { room, user: getCommUser(), content, avatar: "💬" };
  commSending = true;
  updateCommComposer();
  setCommFeedback(`Sending to #${room}…`, "sending");
  try {
    const d = await req("/v1/community/messages", { method: "POST", body: msgObj });
    if (!d?.ok || !d.message) throw new Error("The server did not confirm the message.");
    if (room === commRoom) appendCommMessage(d.message);
    commChannel?.postMessage({ room, message: d.message });
    if (room === commRoom && input.value.trim() === content) {
      input.value = "";
      saveCommDraft(room);
      updateCommComposer();
    }
    if (room === commRoom) setCommFeedback(`Message sent to #${room}.`, "ready");
  } catch (err) {
    if (room === commRoom) setCommFeedback(`Send failed: ${err.message}. Your text is still here; retry when ready.`, "error");
  } finally {
    commSending = false;
    updateCommComposer();
  }
}

$("#comm-send-btn")?.addEventListener("click", sendCommMessage);
$("#comm-input")?.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendCommMessage();
  }
});
$("#comm-refresh-btn")?.addEventListener("click", () => loadCommMessages());

// Mobile channels drawer (scoped inside the Community view so bottom nav stays usable)
const MQ_COMM_MOBILE = matchMedia("(max-width: 860px)");
const commSide = $("#comm-side"), commSideScrim = $("#comm-side-scrim"), commChannelsBtn = $("#comm-channels-btn");
function setCommChannels(open) {
  if (!commSide) return;
  if (open && commSide.classList.contains("folded")) foldSet(commSide, false, false);
  commSide.classList.toggle("mobile-open", open);
  if (commSideScrim) commSideScrim.hidden = !open;
  commChannelsBtn?.setAttribute("aria-expanded", String(open));
}
function closeCommChannels(restoreFocus = true) {
  const wasOpen = Boolean(commSide?.classList.contains("mobile-open"));
  if (wasOpen) {
    setCommChannels(false);
    if (restoreFocus) commChannelsBtn?.focus({ preventScroll: true });
  }
  return wasOpen;
}
globalThis.closeCommChannels = closeCommChannels;
commChannelsBtn?.addEventListener("click", () => setCommChannels(!commSide.classList.contains("mobile-open")));
$("#comm-side-close")?.addEventListener("click", () => closeCommChannels());
commSideScrim?.addEventListener("click", () => closeCommChannels());
MQ_COMM_MOBILE.addEventListener?.("change", (e) => { if (!e.matches) closeCommChannels(false); });

// Channel switching
$("#comm-channels")?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-room]");
  if (btn) selectCommRoom(btn.dataset.room);
});

$("#comm-add-channel")?.addEventListener("click", () => {
  openFormModal("#comm-channel-modal");
});
$("#new-channel-name")?.addEventListener("input", (e) => e.target.setCustomValidity(""));
$("#form-comm-channel")?.addEventListener("submit", (e) => {
  e.preventDefault();
  $("#btn-create-channel").click();
});
$("#btn-create-channel")?.addEventListener("click", (e) => {
  e.preventDefault();
  const input = $("#new-channel-name");
  const name = input.value.trim().toLowerCase();
  const list = $("#comm-channels");
  if (!validCommRoom(name)) { input.setCustomValidity("Use 1–32 letters, numbers, underscores, or hyphens; start with a letter or number."); input.reportValidity(); return; }
  input.setCustomValidity("");
  if (list.querySelector(`[data-room="${CSS.escape(name)}"]`)) { input.setCustomValidity("That channel already exists."); input.reportValidity(); return; }
  const rooms = store.get("comm_rooms", []);
  const customRooms = Array.isArray(rooms) ? rooms.filter(validCommRoom) : [];
  if (list.querySelectorAll("[data-room]").length >= 100) { input.setCustomValidity("The channel limit of 100 has been reached."); input.reportValidity(); return; }
  const button = document.createElement("button");
  button.className = "comm-channel-btn";
  button.dataset.room = name;
  button.textContent = `# ${name}`;
  list.appendChild(button);
  store.set("comm_rooms", [...new Set([...customRooms, name])]);
  $("#comm-channel-modal").close();
  input.value = "";
  selectCommRoom(name);
  toast(`Joined #${name}`);
});

function insertCommSnippet(text) {
  const input = $("#comm-input");
  if (!input) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText(text, start, end, "end");
  input.focus();
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

$("#comm-share-app")?.addEventListener("click", () => insertCommSnippet(`Hey everyone, check out this application built with kono-router App Builder:\n\`\`\`html\n<!DOCTYPE html>\n<html>\n<head><title>Community App</title></head>\n<body><h1>Hello from App Builder!</h1></body>\n</html>\n\`\`\`\n`));
$("#comm-share-tool")?.addEventListener("click", () => insertCommSnippet(`Executed tool call snippet:\n\`\`\`json\n{\n  "tool": "calculate",\n  "expression": "(23 * 19) + 14",\n  "result": 451\n}\n\`\`\`\n`));
$("#comm-insert-code")?.addEventListener("click", () => insertCommSnippet(`\`\`\`typescript\n// Paste code here\n\`\`\`\n`));

