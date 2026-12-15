// Standard-library browser: search/browse the served TypeScript
// declaration libraries (browser ES2022+DOM, ES5 core, DOM) —
// top-level declarations and interface/class members, with the
// declaration text, doc summary, and insert-name. Lazy: the library
// text is fetched and indexed only when the browser is opened.
const STDLIB_LIBRARIES = [
  { id: "browser", label: "Browser · ES2022 + DOM", url: "/ui/editor-lib.browser-5.9.3.d.ts" },
  { id: "es5", label: "ES5 core", url: "/ui/editor-lib.es5-5.9.3.d.ts" },
  { id: "dom", label: "DOM", url: "/ui/editor-lib.dom-5.9.3.d.ts" },
];

function stdlibStrip(line) {
  return line.replace(/\/\*.*?\*\//g, "").replace(/\/\/.*$/, "")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
}
function stdlibDoc(lines, at) {
  // JSDoc block immediately above the declaration.
  let end = at - 1;
  while (end >= 0 && lines[end].trim() === "") end--;
  if (end < 0 || !lines[end].includes("*/")) return "";
  let start = end;
  while (start >= 0 && !lines[start].includes("/**")) start--;
  if (start < 0) return "";
  const text = lines.slice(start, end + 1).join("\n")
    .replace(/\/\*\*|\*\//g, "").replace(/^\s*\*\s?/gm, "").trim();
  const first = text.split(/\n\s*\n/)[0].replace(/\s+/g, " ").trim();
  return first.length > 240 ? first.slice(0, 240) + "…" : first;
}
const STDLIB_TOP = /^\s*(?:export\s+)?(?:declare\s+)?(abstract\s+class|interface|class|enum|namespace|type|function|const|var|let)\s+([A-Za-z_$][\w$]*)/;
const STDLIB_MODULE = /^\s*(?:declare\s+)?module\s+["']([^"']+)["']/;
const STDLIB_MEMBER = /^\s*(?:(?:public|private|protected|static|readonly|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*(\?)?\s*(\(|:)/;

function stdlibParse(text) {
  const lines = String(text).split("\n");
  const entries = [];
  let depth = 0, parent = null, parentDepth = -1;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i], code = stdlibStrip(raw);
    const before = depth;
    for (const ch of code) { if (ch === "{") depth++; else if (ch === "}") depth--; }
    if (parent && before <= parentDepth && depth <= parentDepth) parent = null;
    if (before === 0) {
      const mod = STDLIB_MODULE.exec(raw);
      const top = mod ? null : STDLIB_TOP.exec(raw);
      if (mod || top) {
        const kind = mod ? "module" : top[1].replace("abstract ", "");
        const name = mod ? mod[1] : top[2];
        entries.push({ name, kind, parent: "", line: i, sig: raw.trim().replace(/\s*\{\s*$/, ""), doc: stdlibDoc(lines, i) });
        if ((kind === "interface" || kind === "class" || kind === "namespace" || kind === "enum" || kind === "module") && depth > 0) {
          parent = name; parentDepth = 0;
        }
        continue;
      }
    }
    if (parent && before === parentDepth + 1) {
      const m = STDLIB_MEMBER.exec(raw);
      if (m && !/^(if|for|while|return|new|typeof)$/.test(m[1])) {
        entries.push({
          name: m[1], kind: m[3] === "(" ? "method" : "property", parent,
          line: i, sig: raw.trim().replace(/;$/, ""), doc: stdlibDoc(lines, i),
        });
      }
    }
  }
  return { lines, entries };
}

function stdlibSearch(index, query, kind = "", cap = 200) {
  const q = String(query || "").trim().toLowerCase();
  const out = [];
  for (const e of index.entries) {
    if (kind && e.kind !== kind) continue;
    if (q) {
      const name = e.name.toLowerCase(), full = (e.parent ? e.parent + "." : "") + name;
      const rank = name === q ? (e.parent ? 0.5 : 0) : name.startsWith(q) ? 1 : full.includes(q) ? 2
        : e.sig.toLowerCase().includes(q) ? 3 : -1;
      if (rank < 0) continue;
      out.push({ ...e, rank });
    } else if (!e.parent) out.push({ ...e, rank: 1 });
  }
  out.sort((a, b) => a.rank - b.rank || a.name.length - b.name.length || a.name.localeCompare(b.name));
  return { total: out.length, items: out.slice(0, cap) };
}

function stdlibDeclaration(index, entry, capLines = 80) {
  const { lines } = index;
  let depth = 0, started = false;
  const out = [];
  for (let i = entry.line; i < lines.length && out.length < capLines; i++) {
    out.push(lines[i]);
    const code = stdlibStrip(lines[i]);
    for (const ch of code) { if (ch === "{") { depth++; started = true; } else if (ch === "}") depth--; }
    if (started && depth <= 0) break;
    if (!started && /;\s*$/.test(code)) break;
  }
  return out.join("\n").trimEnd();
}

globalThis.editorStdlibCore = { STDLIB_LIBRARIES, stdlibParse, stdlibSearch, stdlibDeclaration };

// ---- panel UI (browser only) ----
if (typeof document !== "undefined") {
  if (!document.getElementById("stdlib-style")) {
    const style = document.createElement("style");
    style.id = "stdlib-style";
    style.textContent = "/* Standard-library browser panel. */ .stdlib-panel { position:fixed; top:4px; right:4px; bottom:4px; z-index:140; width:min(560px,96vw); display:flex; flex-direction:column; gap:4px; padding:4px; box-sizing:border-box; background:var(--ui-surface,#0d1526); color:var(--ui-text,#e6edf3); border:1px solid var(--ui-border,#2a3a55); font-size:12.5px; } .stdlib-panel[hidden] { display:none; } .stdlib-head { display:flex; align-items:center; gap:4px; padding:0 4px; } .stdlib-count { flex:1; min-width:0; color:var(--ui-muted,#8b98ad); font-size:11.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .stdlib-close { min-width:32px; min-height:32px; background:none; border:0; color:inherit; font-size:16px; cursor:pointer; } .stdlib-controls { display:flex; flex-wrap:wrap; gap:4px; } .stdlib-controls select, .stdlib-controls input { min-height:32px; min-width:0; padding:0 4px; box-sizing:border-box; } .stdlib-q { flex:1 1 160px; } .stdlib-list { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; display:flex; flex-direction:column; } .stdlib-item { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:2px 4px; text-align:left; background:none; border:0; border-bottom:1px solid var(--ui-border,#2a3a55); color:inherit; padding:4px; min-height:36px; cursor:pointer; } .stdlib-item:hover, .stdlib-item:focus-visible { background:var(--ui-raised,#16233c); outline:none; } .stdlib-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .stdlib-kind-tag { color:var(--ui-accent,#58a6ff); font-size:11px; text-transform:uppercase; } .stdlib-sig { grid-column:1 / -1; color:var(--ui-muted,#8b98ad); font-family:var(--mono,monospace); font-size:11.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .stdlib-note { padding:4px; color:var(--ui-muted,#8b98ad); } .stdlib-detail { flex:none; max-height:46%; overflow:auto; overscroll-behavior:contain; border-top:1px solid var(--ui-border,#2a3a55); padding:4px; } .stdlib-detail-head { display:flex; align-items:center; gap:4px; flex-wrap:wrap; } .stdlib-detail-head button { min-height:28px; padding:0 4px; cursor:pointer; } .stdlib-doc { margin:4px 0; color:var(--ui-muted,#8b98ad); } .stdlib-decl { margin:0; padding:4px; overflow:auto; font-family:var(--mono,monospace); font-size:11.5px; line-height:1.45; white-space:pre; }";
    document.head.appendChild(style);
  }
  const cache = new Map();
  let panel = null, insertName = null;
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

  async function loadLibrary(id) {
    if (!cache.has(id)) {
      const lib = STDLIB_LIBRARIES.find((l) => l.id === id) || STDLIB_LIBRARIES[0];
      const res = await fetch(lib.url);
      if (!res.ok) throw new Error(`library unavailable (${res.status})`);
      cache.set(id, stdlibParse(await res.text()));
    }
    return cache.get(id);
  }

  globalThis.openStdlibBrowser = async (query = "", onInsert = null) => {
    insertName = onInsert;
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "stdlib-panel";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-label", "Standard library browser");
      panel.innerHTML = `
        <div class="stdlib-head"><strong>Standard libraries</strong><span class="stdlib-count"></span>
          <button type="button" class="stdlib-close" aria-label="Close standard library browser">×</button></div>
        <div class="stdlib-controls">
          <select class="stdlib-lib" aria-label="Library">${STDLIB_LIBRARIES.map((l) => `<option value="${l.id}">${esc(l.label)}</option>`).join("")}</select>
          <select class="stdlib-kind" aria-label="Kind"><option value="">All kinds</option>
            ${["interface", "class", "function", "const", "type", "enum", "namespace", "module", "method", "property"].map((k) => `<option>${k}</option>`).join("")}</select>
          <input class="stdlib-q" type="search" placeholder="Search declarations…" aria-label="Search standard library" autocomplete="off" spellcheck="false">
        </div>
        <div class="stdlib-list" role="listbox" aria-label="Declarations"></div>
        <div class="stdlib-detail" hidden></div>`;
      document.body.appendChild(panel);
      panel.querySelector(".stdlib-close").onclick = () => { panel.hidden = true; };
      panel.addEventListener("keydown", (e) => { if (e.key === "Escape") panel.hidden = true; });
      for (const sel of [".stdlib-lib", ".stdlib-kind"]) panel.querySelector(sel).onchange = () => render();
      panel.querySelector(".stdlib-q").oninput = () => render();
    }
    panel.hidden = false;
    const q = panel.querySelector(".stdlib-q");
    if (query) q.value = query;
    q.focus(); q.select();
    await render();

    async function render() {
      const list = panel.querySelector(".stdlib-list");
      const count = panel.querySelector(".stdlib-count");
      const detail = panel.querySelector(".stdlib-detail");
      detail.hidden = true;
      list.innerHTML = `<div class="stdlib-note">Loading library…</div>`;
      let index;
      try { index = await loadLibrary(panel.querySelector(".stdlib-lib").value); }
      catch (err) { list.innerHTML = `<div class="stdlib-note">${esc(err.message || err)}</div>`; return; }
      const { total, items } = stdlibSearch(index, q.value, panel.querySelector(".stdlib-kind").value);
      count.textContent = `${index.entries.length} declarations · ${total} match${total === 1 ? "" : "es"}`;
      list.innerHTML = items.length ? items.map((e, i) =>
        `<button type="button" class="stdlib-item" data-i="${i}" role="option">
           <span class="stdlib-name">${e.parent ? esc(e.parent) + "." : ""}${esc(e.name)}</span>
           <span class="stdlib-kind-tag">${esc(e.kind)}</span>
           <span class="stdlib-sig">${esc(e.sig)}</span></button>`).join("")
        : `<div class="stdlib-note">No declarations match.</div>`;
      list.querySelectorAll(".stdlib-item").forEach((btn) => {
        btn.onclick = () => {
          const e = items[Number(btn.dataset.i)];
          detail.hidden = false;
          detail.innerHTML = `<div class="stdlib-detail-head"><strong>${e.parent ? esc(e.parent) + "." : ""}${esc(e.name)}</strong>
              <span class="stdlib-kind-tag">${esc(e.kind)}</span>
              ${insertName ? `<button type="button" class="stdlib-insert">Insert name</button>` : ""}
              <button type="button" class="stdlib-copy">Copy declaration</button></div>
            ${e.doc ? `<p class="stdlib-doc">${esc(e.doc)}</p>` : ""}
            <pre class="stdlib-decl">${esc(stdlibDeclaration(index, e))}</pre>`;
          detail.querySelector(".stdlib-copy").onclick = () =>
            navigator.clipboard?.writeText(stdlibDeclaration(index, e));
          const ins = detail.querySelector(".stdlib-insert");
          if (ins) ins.onclick = () => { insertName(e.name); panel.hidden = true; };
          detail.scrollIntoView({ block: "nearest" });
        };
      });
    }
  };
}
