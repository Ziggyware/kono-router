// ---- community tabs: dashboard · posts · chat ----
const commVoter = (() => { let v = store.get("comm_voter", ""); if (!v) { v = crypto.randomUUID(); store.set("comm_voter", v); } return v; })();
let cmTab = store.get("community.tab", "posts"), cmSort = "hot", cmOpen = null, commChatStarted = false;
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s < 60 ? "just now" : s < 3600 ? Math.floor(s / 60) + "m ago" : s < 86400 ? Math.floor(s / 3600) + "h ago" : Math.floor(s / 86400) + "d ago"; };
function showCommTab(name) {
  cmTab = name;
  store.set("community.tab", name);
  for (const b of $$("#v-community [data-ctab]")) {
    const on = b.dataset.ctab === name;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  for (const p of $$("#v-community [data-cpage]")) p.hidden = p.dataset.cpage !== name;
  if (name !== "chat") { closeCommChannels(false); stopCommSSE(); }
  if (name === "chat" && !commChatStarted) { commChatStarted = true; initCommunityChat(); }
  else if (name === "chat" && (!commStreamCtl || commStreamCtl.signal.aborted)) connectCommSSE();
  if (name === "posts") cmOpen ? openPost(cmOpen) : loadPosts();
  if (name === "dashboard") loadCommStats();
}
$("#v-community .cm-tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-ctab]"); if (b) showCommTab(b.dataset.ctab); });
function voteBox(p) {
  const cls = p.score > 0 ? "pos" : p.score < 0 ? "neg" : "";
  return `<div class="cm-vote" data-post="${esc(p.id)}"><button data-v="1" aria-pressed="${p.myVote === 1}" aria-label="Upvote">▲</button><b class="${cls}">${p.score}</b><button data-v="-1" aria-pressed="${p.myVote === -1}" aria-label="Downvote">▼</button></div>`;
}
async function loadPosts() {
  $("#cm-detail").hidden = true;
  $("#cm-list").hidden = false;
  $(".cm-bar").hidden = false;
  try {
    const j = await req(`/v1/community/posts?sort=${cmSort}&voter=${encodeURIComponent(commVoter)}`);
    const posts = j.posts ?? [];
    $("#cm-stat").textContent = `${posts.length} posts`;
    $("#cm-list").innerHTML = posts.length ? posts.map((p) => `<article class="cm-post">${voteBox(p)}<div><button class="cm-title" data-open="${esc(p.id)}">${esc(p.title)}</button>
      <div class="cm-meta"><b>${esc(p.user)}</b> · ${ago(p.createdAt)} · ${p.comments} comment${p.comments === 1 ? "" : "s"}</div>${p.body ? `<div class="cm-prev">${esc(p.body.slice(0, 300))}</div>` : ""}</div></article>`).join("")
      : `<div class="cm-empty">no posts yet — start the first thread</div>`;
  } catch (e) { $("#cm-list").innerHTML = `<div class="cm-empty no">${esc(e.message)}</div>`; }
}
async function openPost(id) {
  cmOpen = id;
  const box = $("#cm-detail");
  $("#cm-list").hidden = true;
  $(".cm-bar").hidden = true;
  $("#cm-compose").hidden = true;
  box.hidden = false;
  try {
    const j = await req(`/v1/community/posts/${encodeURIComponent(id)}?voter=${encodeURIComponent(commVoter)}`);
    const p = j.post;
    box.innerHTML = `<button class="cm-back" data-back>← all posts</button><article class="cm-post" style="border-top:1px solid var(--line)">${voteBox(p)}<div><div class="cm-title" style="cursor:default">${esc(p.title)}</div>
      <div class="cm-meta"><b>${esc(p.user)}</b> · ${ago(p.createdAt)} · ${p.comments} comment${p.comments === 1 ? "" : "s"}</div><div class="cm-body md"></div></div></article>
      <div class="cm-cmts">${(j.comments ?? []).map((c) => `<div class="cm-cmt"><div class="cm-meta"><b>${esc(c.user)}</b> · ${ago(c.createdAt)}</div><div class="md" data-c="${esc(c.id)}"></div></div>`).join("") || `<div class="cm-meta" style="padding:10px 0">no comments yet</div>`}</div>
      <form class="cm-cbox" data-comment="${esc(p.id)}"><textarea rows="3" maxlength="5000" placeholder="comment as ${esc(getCommUser())}" aria-label="Comment"></textarea><div><button class="btn" type="submit">comment</button></div></form>`;
    renderMd($(".cm-body", box), p.body || "", true);
    for (const c of j.comments ?? []) renderMd($(`[data-c="${CSS.escape(c.id)}"]`, box), c.body, true);
  } catch (e) { box.innerHTML = `<button class="cm-back" data-back>← all posts</button><div class="cm-empty no">${esc(e.message)}</div>`; }
}
$("#cm-detail").addEventListener("click", (e) => { if (e.target.closest("[data-back]")) { cmOpen = null; loadPosts(); } });
$("#cm-list").addEventListener("click", (e) => { const t = e.target.closest("[data-open]"); if (t) openPost(t.dataset.open); });
// Votes apply optimistically and reconcile with the server's count.
$("#v-community").addEventListener("click", async (e) => {
  const b = e.target.closest(".cm-vote button");
  if (!b) return;
  const box = b.closest(".cm-vote"), id = box.dataset.post, want = Number(b.dataset.v);
  const value = b.getAttribute("aria-pressed") === "true" ? 0 : want;
  try {
    const j = await req(`/v1/community/posts/${encodeURIComponent(id)}/vote`, { method: "POST", body: { voter: commVoter, value } });
    box.outerHTML = voteBox(j.post);
  } catch (err) { toast("vote failed: " + err.message, true); }
});
$("#v-community").addEventListener("submit", async (e) => {
  const f = e.target.closest("[data-comment]");
  if (!f) return;
  e.preventDefault();
  const ta = $("textarea", f), text = ta.value.trim();
  if (!text) return;
  try {
    await req(`/v1/community/posts/${encodeURIComponent(f.dataset.comment)}/comments`, { method: "POST", body: { user: getCommUser(), body: text } });
    openPost(f.dataset.comment);
  } catch (err) { toast("comment failed: " + err.message, true); }
});
$(".cm-sort").addEventListener("click", (e) => {
  const b = e.target.closest("[data-sort]");
  if (!b) return;
  cmSort = b.dataset.sort;
  for (const x of $$(".cm-sort [data-sort]")) x.setAttribute("aria-checked", String(x === b));
  loadPosts();
});
$("#cm-new").addEventListener("click", () => { const f = $("#cm-compose"); f.hidden = !f.hidden; $("#cm-as").textContent = getCommUser(); if (!f.hidden) $("#cm-title").focus(); });
$("#cm-cancel").addEventListener("click", () => { $("#cm-compose").hidden = true; });
$("#cm-compose").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("#cm-title").value.trim();
  if (!title) return;
  try {
    const j = await req("/v1/community/posts", { method: "POST", body: { user: getCommUser(), title, body: $("#cm-body").value } });
    $("#cm-title").value = ""; $("#cm-body").value = ""; $("#cm-compose").hidden = true;
    openPost(j.post.id);
  } catch (err) { toast("post failed: " + err.message, true); }
});
async function loadCommStats() {
  const box = $("#cm-dash");
  try {
    const j = await req("/v1/community/stats");
    const rows = (list, cols) => list.length ? `<table><tbody>${list.map((r) => `<tr>${cols(r)}</tr>`).join("")}</tbody></table>` : `<div class="dim">nothing yet</div>`;
    box.innerHTML = `<div class="cm-kpis">${[["members", j.members], ["active · 24h", j.active_24h], ["posts", j.posts], ["comments", j.comments], ["votes", j.votes], ["chat messages", j.messages]].map(([k, v]) => `<span><b>${v}</b>${k}</span>`).join("")}</div>
      <div class="cm-grid">
        <div class="td-card"><h4>Top posts</h4>${rows(j.top_posts, (p) => `<td class="l"><button class="cm-title" style="font-size:13px" data-goto-post="${esc(p.id)}">${esc(p.title)}</button><div class="cm-meta">${esc(p.user)} · ${p.comments} comments</div></td><td>${p.score}</td>`)}</div>
        <div class="td-card"><h4>Most active</h4>${rows(j.top_people, (p) => `<td class="l">${esc(p.user)}</td><td>${p.posts} posts</td><td>${p.comments} comments</td><td>${p.messages} msgs</td>`)}</div>
        <div class="td-card"><h4>Chat rooms</h4>${rows(Object.entries(j.rooms).map(([room, n]) => ({ room, n })), (r) => `<td class="l">#${esc(r.room)}</td><td>${r.n} messages</td>`)}</div>
      </div>`;
    $("#cm-stat").textContent = `${j.members} members`;
  } catch (e) { box.innerHTML = `<div class="cm-empty no">${esc(e.message)}</div>`; }
}
$("#cm-dash").addEventListener("click", (e) => { const b = e.target.closest("[data-goto-post]"); if (b) { showCommTab("posts"); openPost(b.dataset.gotoPost); } });
enter.community = () => showCommTab(cmTab);
leave.community = stopCommSSE;

