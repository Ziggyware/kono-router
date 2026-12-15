// conversation library: named snapshots of the one live conversation.
// The router is the durable home (/v1/conversations); the localStorage
// library stays as cache and offline fallback, and entries that exist
// only locally are marked as such instead of claiming a save happened.
let convRemote = null; // server snapshot list; null while unknown/unreachable
const localLib = () => store.get("chat_library", []);
function convListMerged() {
  const byId = new Map();
  for (const c of localLib()) byId.set(c.id, { ...c, localOnly: true });
  for (const it of convRemote ?? []) {
    const ex = byId.get(it.id);
    byId.set(it.id, { id: it.id, title: it.title, saved: it.saved, count: it.count, session: ex?.session, messages: ex?.messages, localOnly: false });
  }
  return [...byId.values()].sort((a, b) => (b.saved || 0) - (a.saved || 0));
}
function paintConvList() {
  const box = $("#ws-convs");
  if (!box) return;
  const list = convListMerged();
  const html = !list.length
    ? `<div class="dim" style="font-size:12px">No saved conversations yet.</div>`
    : list.map((c) => `<div class="row" style="gap:6px;border:1px solid var(--line);border-radius:10px;padding:4px 4px">
    <div style="min-width:0"><div style="font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c.title || "Conversation")}</div>
    <div class="dim" style="font-size:10.5px">${c.count ?? (c.messages ?? []).length} messages · ${esc(new Date(c.saved || 0).toLocaleString())}${c.localOnly ? " · local only" : ""}</div></div>
    <span class="grow"></span>
    <button class="btn q" data-conv-load="${esc(c.id)}" style="font-size:10.5px;padding:2px 4px">Load</button>
    <button class="btn q" data-conv-del="${esc(c.id)}" style="font-size:10.5px;padding:2px 4px">Delete</button>
  </div>`).join("");
  if (box._konoHtml !== html) { box._konoHtml = html; box.innerHTML = html; }
  paintChatRail();
}
function currentConvItem() {
  const msgs = (typeof conv !== "undefined" && Array.isArray(conv.messages)) ? conv.messages : [];
  if (!msgs.length) return null;
  const first = msgs.find((m) => m.role === "user");
  const title = (typeof first?.content === "string" ? first.content : "Current conversation").slice(0, 60) || "Current conversation";
  return { id: "__current", title, count: msgs.length, saved: conv.savedAt || Date.now(), current: true };
}
function paintChatRail() {
  const box = $("#chat-rail-list");
  if (!box) return;
  const open = typeof openConvRailItems === "function" ? openConvRailItems() : [];
  const openHtml = open.map((c) => `<button type="button" class="chat-rail-item${c.current ? " current" : ""}" data-open-conv="${esc(c.id)}" aria-current="${c.current}"><span>${c.running ? "● " : c.unread ? "◆ " : ""}${esc(c.title || "Conversation")}</span><small>${c.count} messages${c.current ? " · current" : ""}${c.running ? " · running" : c.unread ? " · new reply" : ""}${c.queued ? ` · ${c.queued} queued` : ""}</small></button>`).join("");
  const saved = convListMerged();
  const savedHtml = saved.length ? `<div class="chat-rail-head"><b>Saved</b></div>` + saved.slice(0, 40).map((c) => `<button type="button" class="chat-rail-item" data-rail-conv="${esc(c.id)}"><span>${esc(c.title || "Conversation")}</span><small>${c.count ?? (c.messages ?? []).length} messages${c.localOnly ? " · local" : ""}</small></button>`).join("") : "";
  const html = (openHtml || savedHtml) ? openHtml + savedHtml : `<div class="chat-rail-empty">No conversations yet.</div>`;
  if (box._konoHtml === html) return; // no data change → no view update
  box._konoHtml = html;
  box.innerHTML = html;
}
async function refreshConvList() {
  try { const d = await req("/v1/conversations"); convRemote = d.items ?? []; }
  catch { convRemote = null; }
  paintConvList();
}
function renderWsConvs() { paintConvList(); refreshConvList(); }
$("#ws-save-conv")?.addEventListener("click", async () => {
  if (!conv.messages.length) { toast("the current conversation is empty", true); return; }
  const first = conv.messages.find((m) => m.role === "user");
  const title = (typeof first?.content === "string" ? first.content : "Conversation").slice(0, 60) || "Conversation";
  const snap = { id: "c" + Date.now().toString(36), title, saved: Date.now(), session: sessionId(), messages: persistedConv().messages };
  const cacheLocally = () => { const lib = localLib(); lib.unshift(snap); return store.set("chat_library", lib.slice(0, 30)); };
  try {
    const r = await req("/v1/conversations", { method: "POST", body: { id: snap.id, title: snap.title, saved: snap.saved, messages: snap.messages, session: snap.session } });
    if (r?.id) snap.id = r.id;
    cacheLocally();
    if (convRemote) convRemote.unshift({ id: snap.id, title: snap.title, saved: snap.saved, count: snap.messages.length });
    renderWsConvs();
    toast("conversation saved to the library");
  } catch (e) {
    const reason = /too large/i.test(e.message) ? "server request too large" : "server unavailable";
    if (cacheLocally()) { renderWsConvs(); toast("saved locally only — " + reason, true); }
    else toast("conversation could not be saved — storage full and " + reason, true);
  }
});

async function loadConversation(id) {
  let item = null;
  try { item = await req("/v1/conversations/" + encodeURIComponent(id)); } catch { /* use the local copy when offline */ }
  if (!item || !Array.isArray(item.messages)) item = localLib().find((c) => c.id === id) ?? null;
  if (!item) { toast("conversation not found", true); return; }
  // Open alongside existing conversations (never aborts a live reply).
  // Reuse the open state for this session when there is one.
  const existing = item.session ? [...openConvs.values()].find((c) => c.session === item.session) : null;
  if (existing) { switchToConv(existing); }
  else if (typeof MAX_OPEN_CONVS !== "undefined" && openConvs.size >= MAX_OPEN_CONVS) {
    toast(`Already ${MAX_OPEN_CONVS} conversations open — close one before loading another`, true);
    return;
  } else {
    const cs = makeConvState({ session: item.session || undefined, convObj: { messages: restoreTimelines(JSON.parse(JSON.stringify(item.messages ?? []))), savedAt: item.saved || Date.now() } });
    switchToConv(cs);
    saveConv(cs);
  }
  closeSheets(); go("chat");
  toast("conversation loaded");
}
const chatRail = $("#chat-rail"), chatRailToggle = $("#chat-rail-toggle");
function closeMobileChatRail() {
  if (!matchMedia("(max-width:700px)").matches || !chatRail || !chatRailToggle) return;
  chatRail.hidden = true;
  chatRailToggle.setAttribute("aria-expanded", "false");
  chatRailToggle.setAttribute("aria-label", "Show conversation history");
  chatRailToggle.title = "Show conversation history";
  store.set("chat.rail", false);
}
$("#chat-rail-list")?.addEventListener("click", async (e) => {
  const open = e.target.closest("[data-open-conv]");
  if (open) { switchToConv(openConvs.get(open.dataset.openConv)); closeMobileChatRail(); return; }
  const item = e.target.closest("[data-rail-conv]");
  if (item) { await loadConversation(item.dataset.railConv); closeMobileChatRail(); }
});
if (chatRail && chatRailToggle) {
  chatRail.hidden = !store.get("chat.rail", false);
  const syncRail = () => {
    const open = !chatRail.hidden;
    chatRailToggle.setAttribute("aria-expanded", String(open));
    chatRailToggle.setAttribute("aria-label", `${open ? "Hide" : "Show"} conversation history`);
    chatRailToggle.title = `${open ? "Hide" : "Show"} conversation history`;
    store.set("chat.rail", open);
  };
  chatRailToggle.addEventListener("click", () => { chatRail.hidden = !chatRail.hidden; syncRail(); if (!chatRail.hidden) renderWsConvs(); });
  $("#chat-rail-new")?.addEventListener("click", () => { $("#cnew")?.click(); closeMobileChatRail(); });
  $("#chat-rail-library")?.addEventListener("click", () => wsDrawerOpen());
  syncRail();
  if (!chatRail.hidden) renderWsConvs();
}

$("#ws-convs")?.addEventListener("click", async (e) => {
  const load = e.target.closest("[data-conv-load]");
  if (load) { await loadConversation(load.dataset.convLoad); return; }
  const del = e.target.closest("[data-conv-del]");
  if (del) {
    const id = del.dataset.convDel;
    store.set("chat_library", localLib().filter((c) => c.id !== id));
    if (convRemote) convRemote = convRemote.filter((c) => c.id !== id);
    try { await req("/v1/conversations/" + encodeURIComponent(id), { method: "DELETE" }); } catch { /* the local removal stands */ }
    renderWsConvs();
  }
});

// GitHub sync (Contents API; token stays in this browser)
function ghCfg() { return store.get("gh", { repo: "", branch: "main", token: "" }); }
function ghSave() { store.set("gh", { repo: $("#gh-repo").value.trim(), branch: $("#gh-branch").value.trim() || "main", token: $("#gh-token").value, message: $("#gh-message")?.value.trim() || "Sync from kono workspace" }); }
function ghLoad() { const c = ghCfg(); $("#gh-repo").value = c.repo || ""; $("#gh-branch").value = c.branch || "main"; $("#gh-token").value = c.token || ""; $("#gh-message").value = c.message || "Sync from kono workspace"; }
for (const id of ["#gh-repo", "#gh-branch", "#gh-token", "#gh-message"]) $(id)?.addEventListener("change", ghSave);
const ghRepoValid = (repo) => {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)$/.exec(String(repo || ""));
  return Boolean(m) && !/^\.{1,2}$/.test(m[2]);
};
$("#gh-branches")?.addEventListener("click", async () => {
  ghSave();
  const { repo } = ghCfg(), stat = $("#gh-stat");
  if (!ghRepoValid(repo)) { stat.textContent = "set a valid owner/repo first"; return; }
  stat.textContent = "loading branches…";
  try {
    const branches = await ghApi(`/repos/${repo}/branches?per_page=100`);
    $("#gh-branch-list").innerHTML = branches.map((b) => `<option value="${esc(b.name)}"></option>`).join("");
    stat.textContent = `loaded ${branches.length} branch(es)`;
  } catch (e) { stat.textContent = "branch lookup failed: " + e.message; }
});
const ghPath = (path) => path.split("/").map(encodeURIComponent).join("/");
async function ghApi(path, opts = {}) {
  const { token } = ghCfg();
  const res = await fetch("https://api.github.com" + path, { ...opts, headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.body ? { "Content-Type": "application/json" } : {}) } });
  if (!res.ok) {
    const reset = res.headers.get("x-ratelimit-reset");
    const hint = (res.status === 403 || res.status === 429) && reset
      ? ` (rate limit; resets ${new Date(Number(reset) * 1000).toLocaleTimeString()})` : "";
    throw new Error(`GitHub ${res.status}${hint}: ${(await res.text()).slice(0, 160)}`);
  }
  return res.status === 204 ? null : res.json();
}
function b64encodeText(str) { const bytes = new TextEncoder().encode(str); let bin = ""; for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(bin); }
function b64decodeText(b) { const bin = atob(String(b).replace(/\s/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); }

$("#gh-push")?.addEventListener("click", async () => {
  ghSave();
  const { repo, branch } = ghCfg();
  const stat = $("#gh-stat");
  if (!ghRepoValid(repo)) { stat.textContent = "set a valid owner/repo first"; return; }
  stat.textContent = "checking workspace changes…";
  try {
    const list = await wsExec("fs_list", { limit: 200 });
    const pending = [];
    let skipped = 0, unchanged = 0;
    const message = ghCfg().message || "Sync from kono workspace";
    for (const file of list.files ?? []) {
      if (file.bytes > 900000) { skipped++; continue; }
      const read = await wsReadFull(file.path);
      if (read.binary) { skipped++; continue; }
      const content = read.content ?? "";
      let sha;
      try {
        const existing = await ghApi(`/repos/${repo}/contents/${ghPath(file.path)}?ref=${encodeURIComponent(branch)}`);
        sha = existing.sha;
        if (existing.encoding === "base64" && typeof existing.content === "string" && b64decodeText(existing.content) === content) { unchanged++; continue; }
      } catch (e) { if (!String(e.message).includes("GitHub 404")) throw e; /* new file */ }
      pending.push({ path: file.path, sha, content });
    }
    if (!pending.length) {
      stat.textContent = `no changes to push${unchanged ? ` · ${unchanged} unchanged` : ""}${skipped ? ` · skipped ${skipped}` : ""}`;
      return;
    }
    const preview = pending.slice(0, 20).map((f) => `${f.sha ? "~" : "+"} ${f.path}`).join("\n");
    const more = pending.length > 20 ? `\n… and ${pending.length - 20} more` : "";
    if (!confirm(`Review push to ${repo}:${branch} (${pending.length} changed file(s))\n\n${preview}${more}\n\nEach file creates a separate commit with: “${message}”\nContinue?`)) {
      stat.textContent = `push cancelled · ${pending.length} changed file(s) not sent`;
      return;
    }
    let done = 0;
    for (const file of pending) {
      await ghApi(`/repos/${repo}/contents/${ghPath(file.path)}`, { method: "PUT", body: JSON.stringify({ message, branch, content: b64encodeText(file.content), ...(file.sha ? { sha: file.sha } : {}) }) });
      done++;
      stat.textContent = `pushing… ${done}/${pending.length}`;
    }
    stat.textContent = `pushed ${done} file(s)${unchanged ? ` · ${unchanged} unchanged` : ""}${skipped ? ` · skipped ${skipped} (binary or too large)` : ""}`;
    toast("workspace pushed to GitHub");
  } catch (e) {
    const collision = String(e.message).includes("GitHub 409") || String(e.message).includes("GitHub 422");
    stat.textContent = (collision ? "push conflict — branch changed during sync; refresh and retry: " : "push failed: ") + e.message;
  }
});
$("#gh-pull")?.addEventListener("click", async () => {
  ghSave();
  const { repo, branch } = ghCfg();
  const stat = $("#gh-stat");
  if (!ghRepoValid(repo)) { stat.textContent = "set a valid owner/repo first"; return; }
  stat.textContent = "checking for conflicts…";
  try {
    const tree = await ghApi(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    if (tree.truncated) throw new Error("GitHub tree is truncated; narrow the pull to a smaller repository");
    const blobs = (tree.tree ?? []).filter((n) => n.type === "blob").slice(0, 100);
    const local = await wsExec("fs_list", { limit: 500 });
    const localPaths = new Set((local.files ?? []).map((f) => f.path));
    const incoming = [];
    let skipped = 0, conflicts = 0;
    for (const node of blobs) {
      if ((node.size ?? 0) > 512000) { skipped++; continue; }
      const file = await ghApi(`/repos/${repo}/contents/${ghPath(node.path)}?ref=${encodeURIComponent(branch)}`);
      if (file.encoding !== "base64" || typeof file.content !== "string") { skipped++; continue; }
      const content = b64decodeText(file.content);
      if (localPaths.has(node.path)) {
        const current = await wsReadFull(node.path);
        if (current.binary) { skipped++; continue; }
        if ((current.content ?? "") === content) continue;
        conflicts++;
      }
      incoming.push({ path: node.path, content });
    }
    if (conflicts && !confirm(`${conflicts} existing local file(s) differ from GitHub. Replace those files with the selected branch? This cannot be undone.`)) {
      stat.textContent = `pull cancelled · ${conflicts} conflicting file(s) left untouched`;
      return;
    }
    let done = 0;
    for (const file of incoming) {
      await wsExec("fs_write", { path: file.path, content: file.content });
      done++;
      stat.textContent = `pulling… ${done}/${incoming.length}`;
    }
    stat.textContent = `pulled ${done} file(s)${conflicts ? ` · replaced ${conflicts} existing file(s)` : ""}${skipped ? ` · skipped ${skipped}` : ""}`;
    wsRefresh();
    toast("workspace pulled from GitHub");
  } catch (e) { stat.textContent = "pull failed: " + e.message; }
});

// local development: zip export (store-only, no compression library needed)
function crc32(bytes) {
  let t = crc32.t;
  if (!t) { t = crc32.t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } }
  let c = ~0;
  for (const b of bytes) c = t[(c ^ b) & 255] ^ (c >>> 8);
  return (~c) >>> 0;
}
function zipStore(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const push = (u8) => { parts.push(u8); offset += u8.length; };
  const u16 = (n) => new Uint8Array([n & 255, (n >>> 8) & 255]);
  const u32 = (n) => new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
  const cat = (...arrs) => { const out = new Uint8Array(arrs.reduce((a, x) => a + x.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; };
  for (const file of files) {
    const name = enc.encode(file.name);
    const crc = crc32(file.bytes);
    const localOffset = offset;
    push(cat(u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0x21), u32(crc), u32(file.bytes.length), u32(file.bytes.length), u16(name.length), u16(0), name));
    push(file.bytes);
    central.push(cat(u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0x21), u32(crc), u32(file.bytes.length), u32(file.bytes.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(localOffset), name));
  }
  const cdStart = offset;
  for (const c of central) push(c);
  push(cat(u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length), u32(offset - cdStart), u32(cdStart), u16(0)));
  return new Blob(parts, { type: "application/zip" });
}
$("#ws-zip")?.addEventListener("click", async () => {
  try {
    const list = await wsExec("fs_list", { limit: 200 });
    const files = [];
    for (const file of list.files ?? []) {
      const read = await wsReadFull(file.path);
      files.push({ name: file.path, bytes: read.binary
        ? Uint8Array.from(atob(read.content ?? ""), (ch) => ch.charCodeAt(0))
        : new TextEncoder().encode(read.content ?? "") });
    }
    if (!files.length) { toast("workspace is empty", true); return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(zipStore(files));
    a.download = "kono-workspace.zip";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), (globalThis.konoTiming?.('timing_library_1') ?? 4000));
    toast(`downloaded ${files.length} file(s)`);
  } catch (e) { toast("zip failed: " + e.message, true); }
});
// Upload files, folders, and zip archives (user Dec 14). Zip is unpacked
// in-browser (stored + deflate via DecompressionStream, no dependency);
// folder uploads preserve relative paths.
async function unzipEntries(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const dv = new DataView(buf.buffer);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a zip file");
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const size = dv.getUint32(off + 20, true);
    const nameLen = dv.getUint16(off + 28, true);
    const extraLen = dv.getUint16(off + 30, true);
    const commentLen = dv.getUint16(off + 32, true);
    const localOff = dv.getUint32(off + 42, true);
    const name = new TextDecoder().decode(buf.subarray(off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || name.includes("__MACOSX")) continue;
    const lNameLen = dv.getUint16(localOff + 26, true);
    const lExtraLen = dv.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + size);
    let bytes;
    if (method === 0) bytes = comp;
    else if (method === 8) {
      const stream = new Blob([comp]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    } else continue;
    out.push({ path: name, text: new TextDecoder().decode(bytes) });
  }
  return out;
}
async function importUploads(files) {
  let done = 0, failed = 0;
  for (const file of files) {
    try {
      if (/\.zip$/i.test(file.name)) {
        for (const entry of await unzipEntries(file)) {
          try { await wsExec("fs_write", { path: entry.path, content: entry.text }); done++; } catch { failed++; }
        }
      } else {
        await wsExec("fs_write", { path: file.webkitRelativePath || file.name, content: await file.text() });
        done++;
      }
    } catch { failed++; }
  }
  toast(done ? `imported ${done} file(s)${failed ? `, ${failed} failed` : ""}` : "nothing imported", !done);
  wsRefresh();
}
$("#ws-import-btn")?.addEventListener("click", () => $("#ws-import").click());
$("#ws-import-dir-btn")?.addEventListener("click", () => $("#ws-import-dir").click());
for (const id of ["#ws-import", "#ws-import-dir"]) {
  $(id)?.addEventListener("change", async (e) => {
    const files = [...(e.target.files ?? [])];
    e.target.value = "";
    if (files.length) await importUploads(files);
  });
}

