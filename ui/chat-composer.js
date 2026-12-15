// ---- composer menu ----
const cmenu = $("#cmenu"), cmenuBtn = $("#cmenu-btn");
function cmenuOpen(on) {
  cmenu.hidden = !on;
  cmenuBtn.setAttribute("aria-expanded", String(on));
  if (on) $("button", cmenu).focus();
}
cmenuBtn.onclick = () => cmenuOpen(cmenu.hidden);
document.addEventListener("pointerdown", (e) => { if (!cmenu.hidden && !e.target.closest(".cmenu-wrap")) cmenuOpen(false); });
cmenu.addEventListener("keydown", (e) => {
  const items = $$("button", cmenu), i = items.indexOf(document.activeElement);
  if (e.key === "Escape") { cmenuOpen(false); cmenuBtn.focus(); }
  else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus(); }
});
cmenu.addEventListener("click", (e) => {
  const b = e.target.closest("[data-cm]");
  if (!b) return;
  cmenuOpen(false);
  ({ parallel: () => runParallel(), builder: () => openAppBuilder(), image: () => $("#cfile").click(), file: () => $("#cupload").click(), new: () => newChat() })[b.dataset.cm]?.();
});
// Files go into this chat's durable workspace (uploads/), byte-exact, and the
// composer gets a reference the agent can read with fs_read.
async function uploadFiles(files) {
  const done = [];
  for (const file of files) {
    if (file.size > 2 * 1024 * 1024) { toast(`${file.name}: over the 2 MiB workspace file limit`, true); continue; }
    const path = "uploads/" + file.name.replace(/[^\w.\-]+/g, "_");
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      await wsExec("fs_write", { path, content: btoa(bin), encoding: "base64" });
      done.push(`${path} (${file.size} B)`);
    } catch (err) { toast(`upload ${file.name} failed: ${err.message}`, true); }
  }
  if (!done.length) return;
  const input = $("#cinput");
  const caret = [input.selectionStart, input.selectionEnd, input.selectionDirection,
    input.scrollTop, input.scrollLeft];
  input.value = (input.value ? input.value.replace(/\s*$/, "\n") : "") + done.map((d) => `[uploaded to workspace: ${d}]`).join("\n") + "\n";
  autosize(input); input.focus({ preventScroll: true });
  // Appending upload notes must not yank the caret from where the
  // user was typing.
  try { input.setSelectionRange(caret[0], caret[1], caret[2]); } catch { /* unsupported */ }
  input.scrollTop = caret[3]; input.scrollLeft = caret[4];
  toast(`uploaded ${done.length} file${done.length > 1 ? "s" : ""} to this chat's workspace`);
  if (wsp.open) wsRefresh(true);
}
$("#cupload").onchange = (e) => { uploadFiles([...e.target.files]); e.target.value = ""; };

// ---- attachments ----
function renderAttach() {
  $("#attach").innerHTML = attachments.map((u, i) => `<span><img src="${esc(u)}" alt="attachment ${i + 1}"><button data-i="${i}" aria-label="Remove attachment">×</button></span>`).join("");
}
$("#attach").onclick = (e) => { const b = e.target.closest("[data-i]"); if (b) { attachments.splice(Number(b.dataset.i), 1); renderAttach(); } };
function addFiles(files) {
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    const r = new FileReader();
    r.onload = () => { attachments.push(r.result); renderAttach(); };
    r.readAsDataURL(file);
  }
}
$("#cfile").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };
$("#cinput").addEventListener("paste", (e) => { const fl = [...e.clipboardData.files]; if (fl.length) { e.preventDefault(); addFiles(fl); } });
const chatView = $("#v-chat");
chatView.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); chatView.classList.add("drop"); } });
chatView.addEventListener("dragleave", (e) => { if (e.target === chatView || !chatView.contains(e.relatedTarget)) chatView.classList.remove("drop"); });
chatView.addEventListener("drop", (e) => { e.preventDefault(); chatView.classList.remove("drop"); addFiles(e.dataTransfer.files); });

function switchChatSession(id) {
  store.set("chat_session", id);
  clearTimeout(wsp.timer);
  wsp.cache.clear(); wsp.sel = null; wsp.editing = null; wsp.dirty = false; wsp.entry = ""; wsp.page = ""; wsp.doc = ""; wsp.sig = ""; wsp.sigs = null; wsp.ssig = ""; wsp.run = null;
  wsFiles = []; wsPrev = null;
  $("#wsp-frame").srcdoc = "";
  $("#wsp-empty").hidden = false;
  wspConClear();
  wsp.recent = []; wsp.filter = ""; wsp.mtab = "files";
  renderWsFiles();
  globalThis.wspKit?.onSession?.();
  if (wsp.open) { wspRenderTree(); wspInspect(); wsRefresh(true).then(() => wspBuild()); }
}
function newChat() {
  // Multiple conversations: new chat opens alongside the current one;
  // a live reply keeps streaming in its own conversation.
  wspGuard(() => { openNewConv(); }, "Start new chat");
}
$("#cnew").onclick = newChat;
$("#cexport").onclick = exportChat;
$("#set-export").onclick = exportChat;
enter.chat = () => { if (!thread.childElementCount && conv.messages.length) renderThread(); if (innerWidth > 860) $("#cinput").focus(); };
cmd("new chat", () => { go("chat"); newChat(); });
cmd("toggle settings", () => { go("chat"); openSettings(); }, "chat");

