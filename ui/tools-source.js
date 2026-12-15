// Tools view source panel: exact tool source, Save tool, workspace
// round-trip and chat handoff. Loaded after ui/tools.js; shares its
// toolList/tpOpen/renderTools globals.
// ---- tool source: view, edit, save, workspace + chat round-trip ----
// Source state survives list refreshes (run/toggle reload the registry)
// so an unsaved edit is never wiped by a usage-count refresh.
// tpSources (name -> {data,text,dirty,loading,status,error}) is declared in ui/tools.js
const TP_BODY_MARKER = "// --- KONO tool body ---";

function tpSourceHtml(t) {
  const s = tpSources.get(t.name);
  const d = s?.data;
  const meta = !d ? (s?.loading ? "loading source…" : "source not loaded")
    : d.dynamic ? `forged · namespace ${d.namespace || "shared"}${d.updated_at ? " · updated " + new Date(d.updated_at).toLocaleString() : ""}`
    : d.path ? `${d.path}:${d.start_line}–${d.end_line}` : "runtime function (source tree unavailable)";
  return `<div class="tp-source-box">
    <div class="tp-source-head"><span>Source code</span><span class="tp-dim">${esc(meta)}</span></div>
    ${d?.note ? `<div class="tp-stats">${esc(d.note)}</div>` : ""}
    <textarea class="tp-source" rows="14" spellcheck="false" aria-label="Source code for ${esc(t.name)}" ${d ? "" : "disabled"}>${esc(s?.text ?? "")}</textarea>
    <div class="tp-actions tp-source-actions">
      <button type="button" class="tp-btn tp-save-tool" data-act="save-tool" ${d ? "" : "disabled"}>Save tool</button>
      <button type="button" class="tp-btn" data-act="open-workspace" ${d ? "" : "disabled"}>Open in workspace</button>
      <button type="button" class="tp-btn" data-act="load-workspace" ${d ? "" : "disabled"}>Load workspace copy</button>
      <button type="button" class="tp-btn" data-act="edit-chat" ${d ? "" : "disabled"}>Edit with chat</button>
      <button type="button" class="tp-btn" data-act="copy-source" ${d ? "" : "disabled"}>Copy source</button>
      <span class="tp-source-stat ${s?.error ? "bad" : ""}" role="status">${esc(s?.status ?? (s?.dirty ? "unsaved edits" : ""))}</span>
    </div>
  </div>`;
}

async function tpLoadSource(t, force = false) {
  const existing = tpSources.get(t.name);
  if (existing?.loading || (existing?.data && !force)) return existing;
  const state = existing ?? { text: "", dirty: false, status: "" };
  state.loading = true;
  state.error = false;
  tpSources.set(t.name, state);
  try {
    const d = await req(`/v1/tools/${encodeURIComponent(t.name)}/source`,
      { admin: true, purpose: `load ${t.name} source` });
    state.data = d;
    if (!state.dirty) state.text = d.source ?? "";
    state.status = state.dirty ? "unsaved edits (source reloaded underneath)" : "";
  } catch (e) {
    state.error = true;
    state.status = "source failed: " + e.message;
  } finally {
    state.loading = false;
    if (tpOpen === t.name) renderTools();
  }
  return state;
}

function tpWorkspacePath(t, state) {
  return state?.data?.workspace_path || `tools/${t.name}.${t.dynamic ? "tool.js" : "tool.ts"}`;
}
function tpWorkspaceContent(t, state, text) {
  const d = state.data;
  if (d.dynamic) {
    return `// KONO tool source: ${t.name} (forged)\n` +
      `// Edit the body below the marker. "Save tool" in the Tools view applies it live;\n` +
      `// chat can apply it with forge_tool using this definition and the body below.\n` +
      `// definition: ${JSON.stringify(d.definition ?? { name: t.name })}\n` +
      `${TP_BODY_MARKER}\n${text}${text.endsWith("\n") ? "" : "\n"}`;
  }
  return `// KONO tool source: ${t.name} (built-in snapshot)\n` +
    `// Origin: ${d.path ? `${d.path}:${d.start_line}-${d.end_line}` : "runtime function"}\n` +
    `// Editing/saving this copy does not hot-swap the live built-in; patch the\n` +
    `// repo source (or a linked kono-router checkout) and deploy to apply it.\n\n` +
    `${text}${text.endsWith("\n") ? "" : "\n"}`;
}
function tpParseWorkspace(t, state, content) {
  const text = String(content ?? "");
  if (state?.data?.dynamic) {
    const at = text.indexOf(TP_BODY_MARKER);
    return at >= 0 ? text.slice(at + TP_BODY_MARKER.length).replace(/^\r?\n/, "") : text;
  }
  if (text.startsWith("// KONO tool source:")) {
    const blank = text.indexOf("\n\n");
    if (blank >= 0) return text.slice(blank + 2);
  }
  return text;
}
async function tpWsWrite(path, content) {
  if (typeof wsExec === "function") return wsExec("fs_write", { path, content });
  const d = await req("/v1/tools/execute", { method: "POST", admin: true, body: { name: "fs_write", arguments: { path, content } } });
  const r = d.results?.[0] ?? {};
  if (!r.ok) throw new Error(r.error || "workspace write failed");
  return r.result;
}
async function tpWsRead(path) {
  if (typeof wsReadFull === "function") return (await wsReadFull(path)).content ?? "";
  const d = await req("/v1/tools/execute", { method: "POST", admin: true, body: { name: "fs_read", arguments: { path, limit: 5000 } } });
  const r = d.results?.[0] ?? {};
  if (!r.ok) throw new Error(r.error || "workspace read failed");
  return r.result?.content ?? "";
}
// Write the workspace copy unless one already exists with different
// content — chat/workspace edits are never silently overwritten.
async function tpEnsureWorkspace(t, state, text) {
  const path = tpWorkspacePath(t, state);
  try {
    const existing = await tpWsRead(path);
    if (tpParseWorkspace(t, state, existing) !== text) return { path, existing: true };
    return { path, existing: false };
  } catch (e) {
    if (!/no such file|not found/i.test(e.message || "")) throw e;
  }
  await tpWsWrite(path, tpWorkspaceContent(t, state, text));
  return { path, existing: false };
}
function tpSourceRowText(row, t) {
  const state = tpSources.get(t.name);
  const text = row.querySelector(".tp-source")?.value ?? state?.text ?? "";
  if (state) state.text = text;
  return { state, text };
}
function tpSetSourceStatus(t, status, error = false) {
  const state = tpSources.get(t.name);
  if (state) { state.status = status; state.error = error; }
  const el = [...document.querySelectorAll(".tp-row")]
    .find((r) => r.dataset.tool === t.name)?.querySelector(".tp-source-stat");
  if (el) { el.textContent = status; el.className = "tp-source-stat" + (error ? " bad" : ""); }
}

async function tpSaveTool(row, t) {
  const { state, text } = tpSourceRowText(row, t);
  if (!state?.data) return;
  if (!text.trim()) { tpSetSourceStatus(t, "source is empty — not saved", true); return; }
  tpSetSourceStatus(t, "saving tool…");
  try {
    const path = tpWorkspacePath(t, state);
    await tpWsWrite(path, tpWorkspaceContent(t, state, text));
    if (state.data.dynamic) {
      const saved = await req(`/v1/tools/${encodeURIComponent(t.name)}/source`,
        { method: "PUT", admin: true, body: { code: text } });
      state.data = { ...state.data, source: text, updated_at: saved.updated_at };
      state.dirty = false;
      tpSetSourceStatus(t, `saved live · workspace ${path}`);
      toast(`${t.name} saved and live`);
      await loadTools();
      tpSetSourceStatus(t, `saved live · workspace ${path}`);
    } else {
      state.dirty = false;
      tpSetSourceStatus(t, `saved workspace copy ${path} · live built-in unchanged until repo patch deploys`);
      toast(`${t.name} workspace copy saved`);
    }
  } catch (e) {
    tpSetSourceStatus(t, "save failed: " + e.message, true);
  }
}
async function tpOpenWorkspace(row, t) {
  const { state, text } = tpSourceRowText(row, t);
  if (!state?.data) return;
  try {
    const { path, existing } = await tpEnsureWorkspace(t, state, text);
    if (existing) toast(`${path} already has edits — opening that copy, not overwriting it`);
    if (typeof openWorkspace === "function") openWorkspace(path);
    else { go("chat"); toast(`workspace copy: ${path}`); }
  } catch (e) { tpSetSourceStatus(t, "open failed: " + e.message, true); }
}
async function tpLoadWorkspace(row, t) {
  const { state } = tpSourceRowText(row, t);
  if (!state?.data) return;
  const path = tpWorkspacePath(t, state);
  try {
    const content = await tpWsRead(path);
    state.text = tpParseWorkspace(t, state, content);
    state.dirty = state.text !== (state.data.source ?? "");
    state.status = `loaded workspace copy ${path}${state.dirty ? " · unsaved edits" : ""}`;
    state.error = false;
    renderTools();
  } catch (e) { tpSetSourceStatus(t, "load failed: " + e.message, true); }
}
async function tpEditWithChat(row, t) {
  const { state, text } = tpSourceRowText(row, t);
  if (!state?.data) return;
  try {
    const { path, existing } = await tpEnsureWorkspace(t, state, text);
    const d = state.data;
    const apply = d.dynamic
      ? `Apply the finished edit live with forge_tool: use this definition ${JSON.stringify(d.definition ?? { name: t.name })} and the code below the "${TP_BODY_MARKER}" marker as \`code\`. Then run the tool once with safe arguments to verify it, and report the result.`
      : `This is a built-in tool (origin ${d.path ? `${d.path}:${d.start_line}-${d.end_line}` : "runtime"}). Edit the workspace copy; if a linked kono-router checkout is in the workspace, apply the same patch to the origin file there and run its tests. Do not claim the live built-in changed — that happens only when the repo patch deploys.`;
    const prompt = `Edit the ${d.dynamic ? "forged" : "built-in"} tool \`${t.name}\`: [describe the change]\n\n` +
      `Workspace copy: \`${path}\`${existing ? " (it already contains edits — read it first and preserve them)" : ""}. ` +
      `Read it with fs_read, make the change with fs_patch, and keep the header/marker intact. ${apply}`;
    if (typeof stagePrompt === "function") stagePrompt(prompt);
    else {
      go("chat");
      const inp = $("#cinput");
      inp.value = prompt;
      if (typeof autosize === "function") autosize(inp);
      inp.focus();
    }
    const inp = $("#cinput");
    const at = inp?.value.indexOf("[describe the change]") ?? -1;
    if (inp && at >= 0) inp.setSelectionRange(at, at + "[describe the change]".length);
  } catch (e) { tpSetSourceStatus(t, "chat handoff failed: " + e.message, true); }
}

$("#tp-list")?.addEventListener("click", (e) => {
  const row = e.target.closest(".tp-row");
  if (!row) return;
  const t = toolList.find((x) => x.name === row.dataset.tool);
  if (!t) return;
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "save-tool") return tpSaveTool(row, t);
  if (act === "open-workspace") return tpOpenWorkspace(row, t);
  if (act === "load-workspace") return tpLoadWorkspace(row, t);
  if (act === "edit-chat") return tpEditWithChat(row, t);
  if (act === "copy-source") {
    const { text } = tpSourceRowText(row, t);
    return navigator.clipboard?.writeText(text)
      .then(() => tpSetSourceStatus(t, "source copied"))
      .catch((err) => tpSetSourceStatus(t, "copy failed: " + err.message, true));
  }
  });
$("#tp-list")?.addEventListener("input", (e) => {
  if (!e.target.classList?.contains("tp-source")) return;
  const row = e.target.closest(".tp-row");
  const t = toolList.find((x) => x.name === row?.dataset.tool);
  const state = t && tpSources.get(t.name);
  if (!state) return;
  state.text = e.target.value;
  state.dirty = state.text !== (state.data?.source ?? "");
  tpSetSourceStatus(t, state.dirty ? "unsaved edits" : "");
});
