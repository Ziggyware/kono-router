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
  if (!list.length) { box.innerHTML = `<div class="dim" style="font-size:12px">No saved conversations yet.</div>`; return; }
  box.innerHTML = list.map((c) => `<div class="row" style="gap:6px;border:1px solid var(--line);border-radius:10px;padding:7px 9px">
    <div style="min-width:0"><div style="font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(c.title || "Conversation")}</div>
    <div class="dim" style="font-size:10.5px">${c.count ?? (c.messages ?? []).length} messages · ${esc(new Date(c.saved || 0).toLocaleString())}${c.localOnly ? " · local only" : ""}</div></div>
    <span class="grow"></span>
    <button class="btn q" data-conv-load="${esc(c.id)}" style="font-size:10.5px;padding:2px 8px">Load</button>
    <button class="btn q" data-conv-del="${esc(c.id)}" style="font-size:10.5px;padding:2px 8px">Delete</button>
  </div>`).join("");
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
$("#ws-convs")?.addEventListener("click", async (e) => {
  const load = e.target.closest("[data-conv-load]");
  if (load) {
    const id = load.dataset.convLoad;
    let item = null;
    try { item = await req("/v1/conversations/" + encodeURIComponent(id)); } catch { /* fall back to the local copy */ }
    if (!item || !Array.isArray(item.messages)) item = localLib().find((c) => c.id === id) ?? null;
    if (!item) { toast("conversation not found", true); return; }
    conv.messages = JSON.parse(JSON.stringify(item.messages ?? []));
    conv.savedAt = item.saved || Date.now();
    saveConv(); renderThread(); updateModelHint();
    if (item.session) switchChatSession(item.session);
    closeSheets(); go("chat");
    toast("conversation loaded");
    return;
  }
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
function ghSave() { store.set("gh", { repo: $("#gh-repo").value.trim(), branch: $("#gh-branch").value.trim() || "main", token: $("#gh-token").value }); }
function ghLoad() { const c = ghCfg(); $("#gh-repo").value = c.repo || ""; $("#gh-branch").value = c.branch || "main"; $("#gh-token").value = c.token || ""; }
for (const id of ["#gh-repo", "#gh-branch", "#gh-token"]) $(id)?.addEventListener("change", ghSave);
const ghPath = (path) => path.split("/").map(encodeURIComponent).join("/");
async function ghApi(path, opts = {}) {
  const { token } = ghCfg();
  const res = await fetch("https://api.github.com" + path, { ...opts, headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: "Bearer " + token } : {}), ...(opts.body ? { "Content-Type": "application/json" } : {}) } });
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return res.status === 204 ? null : res.json();
}
function b64encodeText(str) { const bytes = new TextEncoder().encode(str); let bin = ""; for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(bin); }
function b64decodeText(b) { const bin = atob(String(b).replace(/\s/g, "")); return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); }

$("#gh-push")?.addEventListener("click", async () => {
  ghSave();
  const { repo, branch } = ghCfg();
  const stat = $("#gh-stat");
  if (!repo.includes("/")) { stat.textContent = "set owner/repo first"; return; }
  stat.textContent = "pushing…";
  try {
    const list = await wsExec("fs_list", { limit: 200 });
    let done = 0, skipped = 0;
    for (const file of list.files ?? []) {
      if (file.bytes > 900000) { skipped++; continue; }
      const read = await wsExec("fs_read", { path: file.path });
      if (read.binary) { skipped++; continue; }
      let sha;
      try { sha = (await ghApi(`/repos/${repo}/contents/${ghPath(file.path)}?ref=${encodeURIComponent(branch)}`)).sha; } catch { /* new file */ }
      await ghApi(`/repos/${repo}/contents/${ghPath(file.path)}`, { method: "PUT", body: JSON.stringify({ message: "sync from kono workspace", branch, content: b64encodeText(read.content ?? ""), ...(sha ? { sha } : {}) }) });
      done++;
      stat.textContent = `pushing… ${done}`;
    }
    stat.textContent = `pushed ${done} file(s)${skipped ? `, skipped ${skipped} (binary or too large)` : ""}`;
    toast("workspace pushed to GitHub");
  } catch (e) { stat.textContent = "push failed: " + e.message; }
});
$("#gh-pull")?.addEventListener("click", async () => {
  ghSave();
  const { repo, branch } = ghCfg();
  const stat = $("#gh-stat");
  if (!repo.includes("/")) { stat.textContent = "set owner/repo first"; return; }
  stat.textContent = "pulling…";
  try {
    const tree = await ghApi(`/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    const blobs = (tree.tree ?? []).filter((n) => n.type === "blob").slice(0, 100);
    let done = 0, skipped = 0;
    for (const node of blobs) {
      if ((node.size ?? 0) > 512000) { skipped++; continue; }
      const file = await ghApi(`/repos/${repo}/contents/${ghPath(node.path)}?ref=${encodeURIComponent(branch)}`);
      if (file.encoding !== "base64" || typeof file.content !== "string") { skipped++; continue; }
      await wsExec("fs_write", { path: node.path, content: b64decodeText(file.content) });
      done++;
      stat.textContent = `pulling… ${done}`;
    }
    stat.textContent = `pulled ${done} file(s)${skipped ? `, skipped ${skipped}` : ""}`;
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
      const read = await wsExec("fs_read", { path: file.path });
      if (read.binary) continue;
      files.push({ name: file.path, bytes: new TextEncoder().encode(read.content ?? "") });
    }
    if (!files.length) { toast("workspace is empty", true); return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(zipStore(files));
    a.download = "kono-workspace.zip";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast(`downloaded ${files.length} file(s)`);
  } catch (e) { toast("zip failed: " + e.message, true); }
});
$("#ws-import-btn")?.addEventListener("click", () => $("#ws-import").click());
$("#ws-import")?.addEventListener("change", async (e) => {
  const files = [...(e.target.files ?? [])];
  e.target.value = "";
  let done = 0;
  for (const file of files) {
    try { await wsExec("fs_write", { path: file.name, content: await file.text() }); done++; } catch { /* counted below */ }
  }
  toast(done ? `imported ${done} file(s) into the workspace` : "nothing imported", !done);
  wsRefresh();
});

