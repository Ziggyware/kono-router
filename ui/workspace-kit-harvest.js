// ---- 6. harvest code blocks from the latest assistant reply (pure parser) ------
// Shared, side-effect-free reply file parsing and path rules.
const WspReplyCode = {
  path(value) {
    if (!value || /[\\:\x00-\x1f]/.test(value) || value.startsWith('/')) return null;
    const parts = value.split('/');
    if (parts.includes('..')) return null;
    const clean = parts.filter(p => p && p !== '.').join('/');
    return clean && /^[A-Za-z0-9_@./-]+$/.test(clean) ? clean : null;
  },
  label(before) {
    const line = before.trimEnd().split(/\r?\n/).at(-1) || '';
    const text = line.replace(/^\s*#{1,6}\s+/, '').replace(/\*\*/g, '').trim();
    const value = text.replace(/\s*\([^)]*\)\s*:?$/, '').replace(/:$/, '').trim().replace(/^`([^`]+)`$/, '$1');
    return /\.[A-Za-z0-9]+$/.test(value) || /^(?:Dockerfile|Makefile|LICENSE)$/.test(value) ? this.path(value) : null;
  },
  *blocks(source) {
    const lines = source.match(/[^\n]*\n|[^\n]+$/g) || [];
    let offset = 0, open = null;
    for (const line of lines) {
      const bare = line.replace(/\r?\n$/, '');
      if (!open) {
        const m = bare.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
        if (m && !(m[1][0] === '`' && m[2].includes('`'))) open = { fence:m[1], info:m[2].trim(), start:offset, body:offset + line.length };
      } else {
        const close = bare.match(/^ {0,3}(`+|~+)[ \t]*$/);
        if (close && close[1][0] === open.fence[0] && close[1].length >= open.fence.length) {
          yield { info:open.info, code:source.slice(open.body, offset), before:source.slice(0,open.start) };
          open = null;
        }
      }
      offset += line.length;
    }
  },
  relative(from, to) {
    const a = from.split('/').slice(0,-1), b = to.split('/');
    while (a.length && b.length && a[0] === b[0]) { a.shift(); b.shift(); }
    return '../'.repeat(a.length) + b.join('/');
  },
};
function wspHarvestBlocks(markdown) {
  const src = String(markdown || ""), out = [], used = new Set();
  const dedupe = (p) => {
    const slash = p.lastIndexOf('/'), dot = p.lastIndexOf('.');
    const at = dot > slash ? dot : p.length;
    let next = p, n = 2;
    while (used.has(next)) next = `${p.slice(0,at)}-${n++}${p.slice(at)}`;
    used.add(next); return next;
  };
  let n = 0;
  for (const block of WspReplyCode.blocks(src)) {
    const info = block.info, lang = info.split(/[\s:{"']/)[0].toLowerCase() || '';
    const code = block.code;
    if (!code.trim()) continue;
    n++;
    const firstLine = code.split(/\r?\n/,1)[0].trim();
    const comment = firstLine.match(/^(?:\/\/|\/\*+|<!--|#)\s*(?:(?:file(?:name)?|path)\s*:\s*)?([^\s]+?\.[a-z0-9]+)\s*(?:\*+\/|-->)?\s*$/i)?.[1];
    const metadata = info.match(/(?:^|\s)(?:title|file)=(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);
    const supplied = comment || (metadata && (metadata[1] || metadata[2] || metadata[3]));
    const named = WspReplyCode.path(supplied);
    // Never turn an explicitly unsafe filename into a different saved file.
    if (supplied && !named) continue;
    let path = named || WspReplyCode.label(block.before);
    if (!path) {
      if (["html", "xml"].includes(lang) || /<!doctype html|<html[\s>]/i.test(code)) path = used.has("index.html") ? "page.html" : "index.html";
      else if (["css", "scss", "sass"].includes(lang)) path = "style.css";
      else if (["tsx"].includes(lang)) path = "App.tsx";
      else if (["jsx"].includes(lang)) path = "App.jsx";
      else if (["ts", "typescript"].includes(lang)) path = "main.ts";
      else if (["js", "javascript", "mjs", "node", ""].includes(lang) && /\b(?:const|let|function|import|export|document\.|window\.)/.test(code)) path = "app.js";
      else if (["py", "python"].includes(lang)) path = "main.py";
      else if (["json"].includes(lang) || (/^[\[{][\s\S]*[\]}]$/.test(code.trim()) && lang === "")) path = "data.json";
      else if (["sql"].includes(lang)) path = "schema.sql";
      else if (["sh", "bash", "shell", "zsh"].includes(lang)) path = "run.sh";
      else if (["yaml", "yml"].includes(lang)) path = "config.yml";
      else if (["md", "markdown"].includes(lang)) path = "NOTES.md";
      else if (["svg"].includes(lang) || /^<svg[\s>]/i.test(code.trim())) path = "asset.svg";
      else path = `snippet-${n}.txt`;
    }
    out.push({ path: dedupe(path), content: code, lang });
  }
  // Single HTML + CSS/JS blocks without explicit tags get linked so the preview runs as one app.
  const html = out.find((b) => /\.html?$/i.test(b.path));
  if (html && out.length > 1) {
    const hasScriptSource = /<script[^>]*\bsrc=/i.test(html.content);
    for (const b of out) {
      if (b === html) continue;
      const ref = WspReplyCode.relative(html.path, b.path);
      if (html.content.includes(ref)) continue;
      if (/\.m?js$/i.test(b.path) && out.some((o) => o !== b && /\.m?js$/i.test(o.path) && new RegExp(`(?:from|import)\\s*["'\`][^"'\`]*${ref.replace(/[.]/g, "\\.")}["'\`]`).test(o.content))) continue;
      if (/\.css$/i.test(b.path)) {
        const tag = `<link rel="stylesheet" href="${ref}">`;
        html.content = /<\/head>/i.test(html.content) ? html.content.replace(/<\/head>/i, `  ${tag}\n</head>`) : tag + "\n" + html.content;
      } else if (/\.m?js$/i.test(b.path) && !hasScriptSource) {
        const mod = /\b(?:import|export)\b/.test(b.content) ? ' type="module"' : " defer";
        const tag = `<script${mod} src="${ref}"></script>`;
        html.content = /<\/body>/i.test(html.content) ? html.content.replace(/<\/body>/i, `  ${tag}\n</body>`) : html.content + "\n" + tag + "\n";
      }
    }
  }
  return out;
}

function kitLastAssistantText() {
  for (let i = conv.messages.length - 1; i >= 0; i--) if (conv.messages[i].role === "assistant" && typeof conv.messages[i].content === "string" && conv.messages[i].content) return conv.messages[i].content;
  return "";
}
function kitReplyCodeCount() { return wspHarvestBlocks(kitLastAssistantText()).length; }

async function kitHarvestReply() {
  const blocks = wspHarvestBlocks(kitLastAssistantText());
  if (!blocks.length) { toast("no code blocks in the latest reply", true); return; }
  try {
    const written = [];
    for (const b of blocks) {
      const path = uniqueWsPath(b.path);
      await wsExec("fs_write", { path, content: b.content });
      written.push(path);
    }
    await wsRefresh(true);
    wsp.recent = [...written.reverse(), ...(wsp.recent || [])].slice(0, 8);
    toast(`saved ${written.length} file${written.length > 1 ? "s" : ""} from the reply`);
    if (wspEntry()) kitTab("preview", { user: true });
    else { wspRenderTree(); wspEdit(written[0]); }
  } catch (e) { toast("save from reply failed: " + e.message, true); }
}

// ---- 7. file action sheet (touch + desktop) ------------------------------------
const fileSheet = $("#wsp-file-sheet");
function kitFileMenu(path) {
  if (!path) return;
  wsp.sel = path;
  wspRenderTree();
  const isDir = path.endsWith("/");
  const f = wsFiles.find((x) => x.path === path);
  if (!isDir && !f) return;
  $("#wsp-file-sheet-title").textContent = path;
  const base = isDir ? path : wspDir(path);
  const runnable = !isDir && WSP_RUN.test(path);
  const rows = [
    !isDir && { act: "open", icon: "code", label: "Open in editor", desc: `${f.lines ?? "—"} lines · ${wspSize(f.bytes)}` },
    (isDir || /\.(?:[cm]?[jt]s|[jt]sx|css|html?|json)$/i.test(path)) && { act: "boost", icon: "sparkles", label: `Boost ${isDir ? "folder" : "file"}`, desc: "Configure priorities, compatibility, exclusions and automatic application" },
    runnable && { act: "entry", icon: "play", label: wspEntry() === path ? "Run in live preview" : "Set as entry & run", desc: path },
    !isDir && { act: "ai", icon: "sparkles", label: "Ask AI about this file", desc: "Explain, fix, test or restyle in chat" },
    { act: "newfile", icon: "plus", label: isDir ? "New file here" : "New file in folder", desc: base || "/" },
    isDir && { act: "newdir", icon: "folder", label: "New subfolder", desc: base },
    { act: "rename", icon: "file", label: "Rename / move", desc: path },
    !isDir && { act: "duplicate", icon: "copy", label: "Duplicate file", desc: "Copy with a new name" },
    !isDir && { act: "copypath", icon: "braces", label: "Copy path", desc: path },
    !isDir && { act: "download", icon: "download", label: "Download", desc: path.split("/").pop() },
    { act: "delete", icon: "x", label: `Delete ${isDir ? "folder" : "file"}`, desc: "Cannot be undone", bad: true },
  ].filter(Boolean);
  $("#wsp-file-sheet-body").innerHTML = rows.map((r) => `<button type="button" class="ws-act-row${r.bad ? " bad" : ""}" data-fact="${r.act}" data-p="${esc(path)}">${wsIcon(r.icon)}<span class="grow"><b>${esc(r.label)}</b><small>${esc(r.desc || "")}</small></span>${wsIcon("chev-r")}</button>`).join("");
  openSheet(fileSheet);
  haptic(8);
}

function kitSheetPrompt(title, label, value, verb, onSubmit) {
  $("#wsp-file-sheet-title").textContent = title;
  $("#wsp-file-sheet-body").innerHTML = `<form class="ws-sheet-form" id="ws-sheet-form">
    <label class="lbl" for="ws-sheet-in">${esc(label)}</label>
    <input id="ws-sheet-in" class="tool-form-in" spellcheck="false" autocapitalize="off" value="${esc(value)}" required>
    <div class="row" style="justify-content:flex-end;margin-top:10px"><button type="button" class="btn q" data-close>Cancel</button><button type="submit" class="btn">${esc(verb)}</button></div>
  </form>`;
  openSheet(fileSheet);
  const inp = $("#ws-sheet-in");
  inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length);
  $("#ws-sheet-form").onsubmit = async (e) => {
    e.preventDefault();
    const v = inp.value.trim().replace(/^\/+/, "");
    if (!v) return;
    closeSheets();
    await onSubmit(v);
  };
}

fileSheet?.addEventListener("click", async (e) => {
  if (e.target.closest("[data-close]")) { closeSheets(); return; }
  const b = e.target.closest("[data-fact]");
  if (!b) return;
  const p = b.dataset.p, act = b.dataset.fact;
  const isDir = p.endsWith("/");
  const base = isDir ? p : wspDir(p);
  if (act === "boost") { closeSheets(); globalThis.boostOneShot?.(p); return; }
  if (act === "delete") { closeSheets(); wspDelete(p); return; }
  if (act === "open") { closeSheets(); wspEdit(p); return; }
  if (act === "entry") {
    closeSheets();
    if (wspEntry() !== p) { wsp.entry = p; wsp.page = ""; wspSave(); }
    kitTab("preview", { user: true });
    wspBuild();
    return;
  }
  if (act === "ai") { closeSheets(); wspEdit(p); setTimeout(() => kitAskAboutFile(), (globalThis.konoTiming?.('timing_workspace_kit_harvest_1') ?? 120)); return; }
  if (act === "copypath") { closeSheets(); copyText(p); return; }
  if (act === "download") { closeSheets(); wspDownload(p); return; }
  if (act === "newfile") {
    kitSheetPrompt("New file", "File path", base, "Create", async (v) => {
      if (v.endsWith("/")) { toast("name the file, not a folder", true); return; }
      await wsExec("fs_write", { path: uniqueWsPath(v), content: "" }).then(async () => { await wsRefresh(true); wspEdit(v); }).catch((err) => toast(err.message, true));
    });
    return;
  }
  if (act === "newdir") {
    kitSheetPrompt("New folder", "Folder path", base, "Create folder", async (v) => {
      const dir = v.replace(/\/+$/, "");
      await wsExec("fs_write", { path: dir + "/.gitkeep", content: "" });
      wsp.collapsed.delete(dir + "/"); wsp.sel = dir + "/";
      await wsRefresh(true); wspInspect(); kitTab("files");
      toast(`created ${dir}/`);
    });
    return;
  }
  if (act === "duplicate") {
    kitSheetPrompt("Duplicate file", "New file path", uniqueWsPath(p), "Duplicate", async (v) => {
      const r = await wsReadFull(p);
      await wsExec("fs_write", { path: v, content: r.content ?? "", ...(r.binary ? { encoding: "base64" } : {}) });
      await wsRefresh(true); wspEdit(v); toast(`duplicated → ${v}`);
    });
    return;
  }
  if (act === "rename") {
    kitSheetPrompt("Rename / move", "New path", p, "Move", async (v) => {
      if (v === p) return;
      try {
        if (isDir) {
          const to = v.replace(/\/*$/, "/");
          const moving = wsFiles.filter((f) => f.path.startsWith(p));
          for (const f of moving) await wspMove(f.path, to + f.path.slice(p.length));
          if (wsp.editing?.startsWith(p)) wsp.editing = to + wsp.editing.slice(p.length);
          wsp.sel = to;
        } else {
          if (wsp.editing === p && wsp.dirty) await wsExec("fs_write", { path: p, content: $("#wi-ed").value });
          await wspMove(p, v);
          if (wsp.editing === p) { wsp.editing = v; wsp.dirty = false; wsp.buffer = null; wsp.cache.delete(p); }
          wsp.sel = v;
        }
        wspSave(); await wsRefresh(true); wspInspect();
        if (wsp.editing) wspRenderEditor(true);
        toast(`moved → ${v}`);
      } catch (err) { toast("move failed: " + err.message, true); }
    });
  }
});

