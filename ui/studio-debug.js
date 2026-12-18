// ---- save the running app back to the workspace --------------------------
// The assembled document carries its origins in data-sbx markers, so it
// can be split back into the files it came from: marked style/script
// blocks become their own files again, and what remains becomes the
// page (index.html, or the sandbox title when that names an .html
// file). A single unmarked block saves as one file. The console bridge
// is never saved — this works from currentSandboxCode, the source from
// before wrapping and transpiling, so TypeScript saves as TypeScript.
async function sbxSaveToWorkspace() {
  const src = currentSandboxCode || "";
  if (!src.trim()) { toast("Nothing to save yet", true); return; }
  const files = [];
  let doc = src;
  const take = (re) => {
    doc = doc.replace(re, (full, name, body) => { files.push({ path: name, content: body.replace(/^\n+/, "").replace(/\s+$/, "") + "\n" }); return ""; });
  };
  take(/<style data-sbx="([^"]+)"[^>]*>([\s\S]*?)<\/style>/gi);
  take(/<[s]cript data-sbx="([^"]+)"[^>]*>([\s\S]*?)<\/[s]cript>/gi);
  const rest = doc.trim();
  if (rest) {
    const title = $("#sandbox-app-title").textContent || "";
    const mainName = /\.html?$/i.test(title) ? title : (files.length ? "index.html" : (/\.[\w]+$/.test(title) ? title : "sandbox-app.html"));
    files.unshift({ path: mainName, content: rest + "\n" });
  }
  if (!files.length) { toast("Nothing to save", true); return; }
  try {
    for (const f of files) await wsExec("fs_write", { path: f.path, content: f.content });
    toast(`Saved ${files.length} file${files.length === 1 ? "" : "s"} to the workspace: ${files.map((f) => f.path).join(", ")}`);
    await wsRefresh(true);
    $("#app-sandbox-modal")?.close();
    openWorkspace(null, files.some((f) => WSP_RUN.test(f.path)) ? "preview" : "files");
  } catch (e) { toast("Save to workspace failed: " + e.message, true); }
}
$("#sb-save-ws")?.addEventListener("click", sbxSaveToWorkspace);

// ---- sandbox debug rendering ----------------------------------------------
// Console lines stay one-liners, but errors render as debug cards: the
// message, the parsed call stack, the containing function, and the
// source line with its surrounding lines — resolved against the exact
// document loaded in the frame (currentSandboxDoc), so line numbers
// line up with what actually ran.
function sbxParseStack(stack) {
  if (!stack) return [];
  const frames = [];
  for (const raw of String(stack).split("\n").slice(0, 12)) {
    const m = raw.match(/at\s+(?:(.+?)\s+\()?[^()\s]*:(\d+):(\d+)\)?\s*$/) || raw.match(/^\s*(?:(.+?)@)?[^@\s]*:(\d+):(\d+)\s*$/);
    if (m) frames.push({ fn: (m[1] || "(anonymous)").trim(), line: Number(m[2]), col: Number(m[3]) });
  }
  return frames;
}
function sbxOriginAt(lines, lineNo) {
  for (let i = Math.min(lineNo, lines.length) - 1; i >= 0; i--) {
    const m = lines[i].match(/data-sbx="([^"]+)"/);
    if (m) return m[1];
  }
  return "assembled document";
}
function sbxContainingFn(lines, lineNo) {
  const pats = [/function\s+([A-Za-z_$][\w$]*)\s*\(/, /([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\()/, /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/, /class\s+([A-Za-z_$][\w$]*)/];
  for (let i = Math.min(lineNo, lines.length) - 1; i >= 0; i--) {
    for (const re of pats) { const m = lines[i].match(re); if (m) return m[1]; }
  }
  return "(top level)";
}
const sbxLogRows = new Map();
function sbxRenderLog(d) {
  const logs = $("#sandbox-logs");
  if (!logs) return;
  for (const entry of (typeof wspExpandConsole === "function" ? wspExpandConsole(d) : [d])) sbxRenderLogEntry(entry, logs);
}
function sbxRenderLogEntry(d, logs) {
  const key = typeof wspConsoleKey === "function"
    ? wspConsoleKey(d, d.line ? { path: "sandbox", line: d.line } : null)
    : `${d.level}|${d.text}|${d.line || 0}`;
  const prev = sbxLogRows.get(key);
  if (prev?.row?.isConnected) {
    prev.count += Math.max(1, Number(d.count) || 1);
    prev.badge.textContent = ` ×${prev.count}`;
    prev.badge.hidden = false;
    return;
  }
  if (d.kind === "shader" && !d.shaderFmt && typeof wspLocate === "function") {
    const loc = wspLocate(d);
    if (loc?.path) d = { ...d, text: `${loc.path}:${loc.line || d.shaderLine} (shader line ${d.shaderLine}): ${String(d.text).replace(/^Shader (error|warning) \(line \d+\):\s*/i, "")}` };
  }
  const frames = d.level === "error" ? sbxParseStack(d.stack) : [];
  const lineNo = d.line || frames[0]?.line || 0;
  if (d.level !== "error" || !lineNo) {
    const line = document.createElement("div");
    if (d.level === "warn") line.style.color = "#d29922";
    if (d.level === "error") line.style.color = "#f47067";
    line.style.whiteSpace = "pre-wrap";
    line.textContent = (d.level === "log" || d.level === "info" ? "" : d.level.toUpperCase() + "  ") + d.text + (d.level === "error" && frames.length ? "\n" + frames.map((f) => `  at ${f.fn} (line ${f.line}:${f.col})`).join("\n") : "");
    logs.appendChild(line);
  } else {
    const lines = currentSandboxDoc ? currentSandboxDoc.split("\n") : [];
    const origin = sbxOriginAt(lines, lineNo);
    const fn = sbxContainingFn(lines, lineNo);
    const from = Math.max(1, lineNo - 3), to = Math.min(lines.length, lineNo + 3);
    const ctx = [];
    for (let n = from; n <= to; n++) ctx.push({ n, text: lines[n - 1] ?? "", hot: n === lineNo });
    const card = document.createElement("div");
    card.className = "dbg-card";
    card.innerHTML = `<div style="color:#f47067"><b>⛔ ${esc(d.text)}</b></div>
      <div class="dbg-frame">at line ${lineNo}${(d.col || frames[0]?.col) ? ":" + (d.col || frames[0].col) : ""} · in ${esc(origin)} · inside <b>${esc(fn)}</b>()</div>
      ${frames.length ? `<div>${frames.slice(0, 6).map((f) => `<div class="dbg-frame">↳ ${esc(f.fn)} — line ${f.line}:${f.col}</div>`).join("")}</div>` : ""}
      <pre class="dbg-ctx">${ctx.map((c) => `<span style="display:block" class="${c.hot ? "dbg-hot" : ""}">${c.hot ? "▶" : " "} ${String(c.n).padStart(4)} │ ${esc(c.text)}</span>`).join("")}</pre>`;
    logs.appendChild(card);
    const panel = $("#sandbox-console");
    if (panel) panel.hidden = false;
  }
  const row = logs.lastElementChild;
  const badge = document.createElement("span");
  badge.className = "cl-count";
  badge.hidden = !(Number(d.count) > 1);
  badge.textContent = ` ×${Math.max(1, Number(d.count) || 1)}`;
  row?.appendChild(badge);
  if (row) sbxLogRows.set(key, { row, badge, count: Math.max(1, Number(d.count) || 1) });
  const panel = $("#sandbox-console");
  if (panel) panel.scrollTop = panel.scrollHeight;
}

// Console stream from the preview frame
window.addEventListener("message", (e) => {
  const frame = $("#sandbox-iframe");
  if (!frame || e.source !== frame.contentWindow) return;
  const d = e.data;
  if (!d || d.__sbx !== 1) return;
  sbxRenderLog(d);
});

// ---- move & resize ------------------------------------------------------
const sbxModal = $("#app-sandbox-modal");
function sbxPin(modal) {
  if (modal.dataset.pinned) return;
  const r = modal.getBoundingClientRect();
  modal.style.left = r.left + "px";
  modal.style.top = r.top + "px";
  modal.style.width = r.width + "px";
  modal.style.height = r.height + "px";
  modal.style.right = "auto";
  modal.style.bottom = "auto";
  modal.dataset.pinned = "1";
}
function sbxDrag(handle, onMove) {
  handle.addEventListener("pointerdown", (e) => {
    if (matchMedia("(max-width: 860px)").matches) return; // full-screen sheet on narrow screens
    if (sbxModal.classList.contains("fullscreen")) return;
    if (e.target.closest("button")) return;
    e.preventDefault();
    sbxPin(sbxModal);
    const sx = e.clientX, sy = e.clientY;
    const r = sbxModal.getBoundingClientRect();
    handle.setPointerCapture(e.pointerId);
    sbxModal.classList.add("sbx-live");
    const move = (ev) => onMove(ev.clientX - sx, ev.clientY - sy, r);
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      sbxModal.classList.remove("sbx-live");
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });
}
if (sbxModal) {
  const header = $(".sandbox-header", sbxModal);
  if (header) sbxDrag(header, (dx, dy, r) => {
    const nx = Math.min(Math.max(r.left + dx, 60 - r.width), innerWidth - 60);
    const ny = Math.min(Math.max(r.top + dy, 0), innerHeight - 40);
    sbxModal.style.left = nx + "px";
    sbxModal.style.top = ny + "px";
  });
  const grip = $("#sb-resize", sbxModal);
  if (grip) sbxDrag(grip, (dx, dy, r) => {
    const nw = Math.min(Math.max(r.width + dx, Math.min(360, innerWidth - r.left)), innerWidth - r.left);
    const nh = Math.min(Math.max(r.height + dy, Math.min(280, innerHeight - r.top)), innerHeight - r.top);
    sbxModal.style.width = nw + "px";
    sbxModal.style.height = nh + "px";
  });
  // Click on the backdrop dismisses, like the other dialogs
  sbxModal.addEventListener("click", (e) => { if (e.target === sbxModal) sbxModal.close(); });
}

$("#sb-close")?.addEventListener("click", () => $("#app-sandbox-modal").close());
$("#sb-fullscreen")?.addEventListener("click", () => $("#app-sandbox-modal").classList.toggle("fullscreen"));
$("#sb-reload")?.addEventListener("click", () => {
  const frame = $("#sandbox-iframe");
  frame.srcdoc = currentSandboxDoc || sbxWrap(currentSandboxCode);
  toast("Reloaded sandbox");
});
$("#sb-copy-code")?.addEventListener("click", () => {
  navigator.clipboard.writeText(currentSandboxCode).then(() => toast("Copied application code"));
});
$("#sb-toggle-console")?.addEventListener("click", () => {
  const c = $("#sandbox-console");
  c.hidden = !c.hidden;
});
$("#sb-clear-console")?.addEventListener("click", () => {
  $("#sandbox-logs").innerHTML = "";
  sbxLogRows.clear();
});

