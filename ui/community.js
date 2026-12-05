// =====================================================================
// PEOPLE CHAT (COMMUNITY PEER CHAT)
// =====================================================================
let commRoom = "general";
let commMessages = [];
let commStreamCtl = null;
const commChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("kono-community") : null;

function getCommUser() {
  let user = store.get("comm_user", "");
  if (!user) {
    user = "User-" + Math.floor(1000 + Math.random() * 9000);
    store.set("comm_user", user);
  }
  return user;
}

function initCommunityChat() {
  const usernameInput = $("#comm-username");
  if (usernameInput) {
    usernameInput.value = getCommUser();
    usernameInput.addEventListener("change", () => {
      const v = usernameInput.value.trim() || "Anonymous";
      store.set("comm_user", v);
      toast(`Handle updated to ${v}`);
    });
  }

  // BroadcastChannel listener
  if (commChannel) {
    commChannel.onmessage = (e) => {
      if (e.data?.room === commRoom && e.data?.message) {
        appendCommMessage(e.data.message);
      }
    };
  }

  connectCommSSE();
  loadCommMessages();
}

function connectCommSSE() {
  // EventSource cannot send an Authorization header and the /v1/* auth
  // middleware requires one, so the stream always 401'd. Stream it with
  // fetch() instead and parse the SSE frames here.
  if (commStreamCtl) commStreamCtl.abort();
  const ctl = new AbortController();
  commStreamCtl = ctl;
  (async () => {
    try {
      const url = new URL("/v1/community/stream", location.origin);
      url.searchParams.set("room", commRoom);
      const res = await fetch(url.toString(), { headers: headers(false, false), signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error("stream HTTP " + res.status);
      const st = $("#comm-conn-status");
      if (st) st.textContent = "Online (SSE)";
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
              const j = JSON.parse(line.slice(5).trim());
              if (j.type === "message" && j.message) appendCommMessage(j.message);
            } catch { /* comment/keepalive frame */ }
          }
        }
      }
      throw new Error("stream ended");
    } catch (e) {
      if (ctl.signal.aborted) return;
      const st = $("#comm-conn-status");
      if (st) st.textContent = "Reconnecting (Relay active)";
      setTimeout(() => { if (commStreamCtl === ctl && current === "community") connectCommSSE(); }, 3500);
    }
  })();
}

async function loadCommMessages() {
  try {
    const d = await req(`/v1/community/messages?room=${encodeURIComponent(commRoom)}&limit=100`);
    commMessages = d.messages ?? [];
    renderCommThread();
  } catch (err) {
    console.error("loadCommMessages error", err);
  }
}

function renderCommThread() {
  const thread = $("#comm-thread");
  if (!thread) return;
  thread.innerHTML = "";
  commMessages.forEach((msg) => appendCommMessageEl(msg, thread));
  thread.scrollTop = thread.scrollHeight;
  const countEl = $("#comm-msg-count");
  if (countEl) countEl.textContent = `${commMessages.length} messages`;
}

function appendCommMessage(msg) {
  if (commMessages.some((m) => m.id === msg.id)) return;
  commMessages.push(msg);
  const thread = $("#comm-thread");
  if (thread) {
    appendCommMessageEl(msg, thread);
    thread.scrollTop = thread.scrollHeight;
    const countEl = $("#comm-msg-count");
    if (countEl) countEl.textContent = `${commMessages.length} messages`;
  }
}

function appendCommMessageEl(msg, thread) {
  const card = document.createElement("div");
  card.className = "comm-msg-card";
  card.dataset.id = msg.id;
  
  const avatar = msg.avatar || msg.user?.slice(0, 1)?.toUpperCase() || "U";
  const time = msg.createdAt ? new Date(msg.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  const lines = (msg.content.match(/\n/g) || []).length + 1;
  const isLong = lines > 6 || msg.content.length > 380;

  card.innerHTML = `
    <div class="comm-msg-avatar">${esc(avatar)}</div>
    <div class="comm-msg-body">
      <div class="comm-msg-head">
        <span class="comm-msg-user">${esc(msg.user || "Anonymous")}</span>
        <span class="comm-msg-time">${esc(time)}</span>
      </div>
      <div class="comm-msg-text md ${isLong ? "clamped" : ""}"></div>
      ${isLong ? `<button class="btn-expand-msg" data-act="toggle-comm-expand">Show more (${lines} lines) ▾</button>` : ""}
      <div class="comm-reactions">
        <button class="comm-reaction-chip" data-emoji="👍">👍 <span class="cnt">1</span></button>
        <button class="comm-reaction-chip" data-emoji="🚀">🚀 <span class="cnt">1</span></button>
        <button class="comm-reaction-chip comm-reaction-add" data-act="add-reaction">+ 😀</button>
      </div>
    </div>
  `;

  renderMd($(".comm-msg-text", card), msg.content, true);

  if (isLong) {
    const btn = card.querySelector(".btn-expand-msg");
    const textEl = card.querySelector(".comm-msg-text");
    btn.onclick = () => {
      const clamped = textEl.classList.toggle("clamped");
      btn.textContent = clamped ? `Show more (${lines} lines) ▾` : "Show less ▴";
    };
  }

  thread.appendChild(card);
}

async function sendCommMessage() {
  const input = $("#comm-input");
  const content = input.value.trim();
  if (!content) return;
  const user = getCommUser();
  const msgObj = {
    room: commRoom,
    user,
    content,
    avatar: "💬",
  };
  input.value = "";
  input.style.height = "auto";
  try {
    const d = await req("/v1/community/messages", { method: "POST", body: msgObj });
    if (d.ok && d.message) {
      appendCommMessage(d.message);
      commChannel?.postMessage({ room: commRoom, message: d.message });
    }
  } catch (err) {
    toast(`Send failed: ${err.message}`, true);
  }
}

$("#comm-send-btn")?.addEventListener("click", sendCommMessage);
$("#comm-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendCommMessage();
  }
});
$("#comm-refresh-btn")?.addEventListener("click", loadCommMessages);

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
  if (!btn) return;
  for (const b of $$("#comm-channels button")) b.classList.toggle("active", b === btn);
  commRoom = btn.dataset.room;
  $("#comm-room-title").textContent = `# ${commRoom}`;
  const inp = $("#comm-input");
  if (inp) inp.placeholder = `Message #${commRoom} (Enter to send, Shift+Enter for new line)...`;
  closeCommChannels(false);
  connectCommSSE();
  loadCommMessages();
});

$("#comm-add-channel")?.addEventListener("click", () => {
  openFormModal("#comm-channel-modal");
});
$("#btn-create-channel")?.addEventListener("click", (e) => {
  e.preventDefault();
  const name = $("#new-channel-name").value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!name) return;
  const list = $("#comm-channels");
  const btn = document.createElement("button");
  btn.className = "comm-channel-btn";
  btn.dataset.room = name;
  btn.innerHTML = `<span class="hash">#</span> ${esc(name)}`;
  list.appendChild(btn);
  $("#comm-channel-modal").close();
  btn.click();
  toast(`Joined #${name}`);
});

$("#comm-share-app")?.addEventListener("click", () => {
  const input = $("#comm-input");
  input.value += `Hey everyone, check out this application built with kono-router App Builder:\n\`\`\`html\n<!DOCTYPE html>\n<html>\n<head><title>Community App</title></head>\n<body><h1>Hello from App Builder!</h1></body>\n</html>\n\`\`\`\n`;
  input.focus();
});

$("#comm-share-tool")?.addEventListener("click", () => {
  const input = $("#comm-input");
  input.value += `Executed tool call snippet:\n\`\`\`json\n{\n  "tool": "calculate",\n  "expression": "(23 * 19) + 14",\n  "result": 451\n}\n\`\`\`\n`;
  input.focus();
});

$("#comm-insert-code")?.addEventListener("click", () => {
  const input = $("#comm-input");
  input.value += `\`\`\`typescript\n// Paste code here\n\`\`\`\n`;
  input.focus();
});

// Reactions
$("#comm-thread")?.addEventListener("click", (e) => {
  const chip = e.target.closest(".comm-reaction-chip");
  if (!chip) return;
  const cnt = chip.querySelector(".cnt");
  if (cnt) {
    cnt.textContent = String(Number(cnt.textContent) + 1);
    chip.classList.add("sel");
  } else if (chip.dataset.act === "add-reaction") {
    const parent = chip.closest(".comm-reactions");
    const b = document.createElement("button");
    b.className = "comm-reaction-chip sel";
    b.innerHTML = `🔥 <span class="cnt">1</span>`;
    parent.insertBefore(b, chip);
  }
});

