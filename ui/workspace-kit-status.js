// ---- 4. live status sync -------------------------------------------------------
function badge(el, text, cls = "") {
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || "";
  el.className = "wd-badge" + (cls ? " " + cls : "");
}

function kitSync() {
  if (typeof wsp === "undefined" || typeof document === "undefined" || !document.body) return;
  const mobileOpen = Boolean(wsp.open && wspIsMobile() && current === "chat");
  document.body.classList.toggle("wsp-mobile-open", mobileOpen);
  const live = liveWsFiles();
  const bytes = live.reduce((a, f) => a + (f.bytes || 0), 0);
  const stat = ($("#wsp-stat")?.textContent || "").trim();
  const building = wsp.building || /^building/i.test(stat);
  const errors = wspErrorCount(), warnings = wspWarningCount();
  const findings = errors + warnings;

  // Header
  const meta = $("#wsp-meta");
  if (meta) {
    meta.textContent = chatCtl
      ? (kit.lastTool ? `running ${kit.lastTool}` : "agent thinking…")
      : errors ? `${errors} error${errors > 1 ? "s" : ""}${warnings ? ` · ${warnings} warning${warnings > 1 ? "s" : ""}` : ""} · ${live.length} files`
      : warnings ? `${warnings} warning${warnings > 1 ? "s" : ""} · review with AI`
      : building ? "building preview…"
      : live.length ? `${live.length} file${live.length === 1 ? "" : "s"} · ${wspSize(bytes)}`
      : "";
    meta.className = errors && !chatCtl ? "err" : warnings && !chatCtl ? "warn" : chatCtl || building ? "busy" : "";
  }
  const chip = $("#wsp-agent-chip"), chipTxt = $("#wsp-agent-txt");
  if (chip) {
    chip.classList.toggle("busy", Boolean(chatCtl));
    chip.setAttribute("aria-selected", String(wsp.open && wsp.mtab === "chat"));
    if (chipTxt) chipTxt.textContent = chatCtl ? (kit.lastTool || "working…") : "Agent";
  }
  const saveTop = $("#wsp-save-top");
  if (saveTop) {
    saveTop.hidden = !(wsp.open && wspIsMobile() && wsp.mtab === "code" && wsp.editing && !wsp.cache.get(wsp.editing)?.binary);
    saveTop.classList.toggle("dirty", Boolean(wsp.dirty));
    saveTop.title = wsp.dirty ? "Save changes" : "Saved";
  }
  $("#wsp-kit-btn")?.setAttribute("aria-pressed", String(!$("#wsp-kit").hidden));
  for (const b of $$("#wsp-dock [data-wtab]")) b.setAttribute("aria-selected", String(b.dataset.wtab === wsp.mtab));

  // Dock badges
  const chatDot = $("#wdb-chat");
  if (chatDot) { chatDot.hidden = !chatCtl; chatDot.textContent = ""; chatDot.className = "wd-badge dot pulse"; }
  badge($("#wdb-files"), live.length ? (live.length > 99 ? "99+" : String(live.length)) : "", "soft");
  badge($("#wdb-code"), wsp.dirty ? "●" : "", "warn");
  const pvDot = $("#wdb-preview");
  if (pvDot) { pvDot.hidden = !(kit.ready && !wspHasErrors()); pvDot.className = "wd-badge dot ok"; }
  badge($("#wdb-console"), findings ? String(findings) : "", errors ? "err" : warnings ? "warn" : "");

  // Single workspace launcher in the chat topbar
  const pill = $("#ws-pill"), pillTxt = $("#ws-pill-txt"), pillN = $("#ws-pill-n");
  const hasActivity = live.length > 0 || Boolean(chatCtl) || wspHasFindings();
  if (pill) {
    pill.classList.toggle("active", hasActivity);
    pill.classList.toggle("busy", Boolean(chatCtl));
    pill.classList.toggle("err", Boolean(errors && !chatCtl));
    pill.classList.toggle("warn", Boolean(!errors && warnings && !chatCtl));
    pillTxt.textContent = chatCtl ? (kit.lastTool ? kit.lastTool.split(",")[0] : "Building…") : errors ? `${errors} error${errors > 1 ? "s" : ""}` : warnings ? `${warnings} warning${warnings > 1 ? "s" : ""}` : live.length ? `${live.length} file${live.length === 1 ? "" : "s"}` : "Workspace";
    pillN.hidden = true;
  }
}

function kitOnFiles() { kitSync(); }
function kitOnTree() { kitRenderRecent(); kitSync(); }
function kitOnConsole() { kitSync(); }
function kitOnError() { kitSync(); }
function kitOnEditor() { kitSync(); }

function kitRenderRecent() {
  const box = $("#wsp-recent");
  if (!box) return;
  const paths = (wsp.recent || []).filter((p) => wsFiles.some((f) => f.path === p && !f.path.endsWith(".gitkeep"))).slice(0, 8);
  if (!paths.length) { box.hidden = true; box.replaceChildren(); return; }
  box.hidden = false;
  box.innerHTML = `<span class="wr-lbl">changed</span>` + paths.map((p) => `<button type="button" class="wr-chip${wsp.editing === p ? " on" : ""}" data-recent="${esc(p)}" title="${esc(p)}">${kitFileIcon({ dir: false, name: p.split("/").pop(), path: p })}<span>${esc(p.split("/").pop())}</span></button>`).join("");
}

// ---- 5. file-type icons & rich empty states ------------------------------------
function kitFileKind(path) {
  const p = String(path || "").toLowerCase();
  if (/\.html?$/.test(p)) return ["html", "&lt;/&gt;"];
  if (/\.(css|scss|sass|less)$/.test(p)) return ["css", "#"];
  if (/\.(tsx?|mts|cts)$/.test(p)) return ["ts", "TS"];
  if (/\.(m?js|cjs|jsx)$/.test(p)) return [/\.test\./.test(p) ? "test" : "js", "JS"];
  if (/\.test\.(json|js|ts)$/.test(p)) return ["test", "✓"];
  if (/\.json[cf]?$/.test(p)) return ["json", "{}"];
  if (/\.(md|markdown|txt)$/.test(p)) return ["md", "MD"];
  if (/\.(png|jpe?g|gif|webp|avif|ico)$/.test(p)) return ["img", "▦"];
  if (/\.svg$/.test(p)) return ["svg", "◇"];
  if (/\.py$/.test(p)) return ["py", "PY"];
  if (/\.(sh|bash|zsh)$/.test(p)) return ["sh", "$_"];
  if (/\.(sql|db|sqlite)$/.test(p)) return ["sql", "DB"];
  if (/\.(ya?ml|toml|ini|env|lock)$/.test(p) || /(^|\/)\./.test(p)) return ["cfg", "⚙"];
  return ["file", "·"];
}
function kitFileIcon(r) {
  if (r.dir) return `<span class="fi fi-dir">${wsIcon("folder")}</span>`;
  const [kind, label] = kitFileKind(r.path || r.name);
  return `<span class="fi fi-ext fi-${kind}" aria-hidden="true">${label}</span>`;
}

const STARTER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Workspace App</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, -apple-system, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: radial-gradient(80% 60% at 50% 0%, #1d2a12, #07090c 70%); color: #eef1f6; }
    main { width: min(420px, calc(100% - 32px)); padding: 28px; border: 1px solid rgba(255,255,255,.1); border-radius: 24px; background: rgba(255,255,255,.04); backdrop-filter: blur(18px); text-align: center; }
    h1 { margin: 0 0 8px; font-size: 26px; letter-spacing: -.03em; }
    p { margin: 0 0 20px; color: #9aa5b5; line-height: 1.55; }
    button { min-height: 46px; padding: 0 22px; border: 0; border-radius: 14px; background: #c9ff4a; color: #0a1200; font: 700 15px system-ui; cursor: pointer; }
    #count { font-variant-numeric: tabular-nums; color: #c9ff4a; }
  </style>
</head>
<body>
  <main>
    <h1>Ready to build</h1>
    <p>This app is running live from your durable workspace. Edit <code>index.html</code> or ask the agent for anything.</p>
    <button id="tap" type="button">Tapped <span id="count">0</span> times</button>
  </main>
  <script type="module">
    let n = Number(localStorage.getItem("taps") || 0);
    const out = document.querySelector("#count");
    out.textContent = n;
    document.querySelector("#tap").addEventListener("click", () => {
      out.textContent = ++n;
      localStorage.setItem("taps", String(n));
    });
  </script>
</body>
</html>
`;

const FILE_TEMPLATES = {
  html: { path: "index.html", content: STARTER_HTML },
  js: {
    path: "app.js",
    content: [
      "// ES module — import from index.html or main entry",
      "export function init(root = document.body) {",
      "  const el = document.createElement('p');",
      "  el.textContent = 'Hello from app.js';",
      "  root.appendChild(el);",
      "}",
      "",
      "init();",
      "",
    ].join("\n"),
  },
  ts: {
    path: "main.ts",
    content: [
      "interface Options {",
      "  name?: string;",
      "}",
      "",
      "export function greet({ name = 'world' }: Options = {}): string {",
      "  return 'Hello, ' + name + '!';",
      "}",
      "",
      "console.log(greet());",
      "",
    ].join("\n"),
  },
  css: {
    path: "style.css",
    content: [
      ":root {",
      "  --bg: #07090c;",
      "  --fg: #eef1f6;",
      "  --acc: #c9ff4a;",
      "  color-scheme: dark;",
      "}",
      "",
      "*, *::before, *::after { box-sizing: border-box; }",
      "body { margin: 0; min-height: 100dvh; background: var(--bg); color: var(--fg); font-family: system-ui, sans-serif; }",
      "",
    ].join("\n"),
  },
  json: { path: "data.json", content: '{\n  "name": "workspace",\n  "items": []\n}\n' },
  md: {
    path: "README.md",
    content: [
      "# Project",
      "",
      "## Getting started",
      "",
      "Open index.html in the live preview.",
      "",
      "## Structure",
      "",
      "- index.html — entry point",
      "- style.css — theme tokens and layout",
      "- app.js — application logic",
      "",
    ].join("\n"),
  },
  test: { path: "tests/app.test.json", content: '[\n  {\n    "name": "app renders without errors",\n    "steps": [\n      { "wait_for": "body" },\n      { "expect": "body", "visible": true }\n    ]\n  }\n]\n' },
  react: {
    path: "main.tsx",
    content: [
      "// React + TypeScript — bare imports resolve in the preview.",
      "import { useState } from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "",
      "function App() {",
      "  const [n, setN] = useState(0);",
      "  return (",
      "    <main style={{ fontFamily: 'system-ui', padding: 24 }}>",
      "      <h1>React app</h1>",
      "      <button onClick={() => setN(n + 1)}>Tapped {n} times</button>",
      "    </main>",
      "  );",
      "}",
      "",
      "createRoot(document.getElementById('root')!).render(<App />);",
      "",
    ].join("\n"),
  },
  vue: {
    path: "vue-main.js",
    content: [
      "// Vue 3 runtime build — template strings compile in the preview.",
      "import { createApp, ref } from 'vue';",
      "",
      "createApp({",
      "  setup() {",
      "    const n = ref(0);",
      "    return { n };",
      "  },",
      "  template: `<main style=\"font-family:system-ui;padding:24px\">",
      "    <h1>Vue app</h1>",
      "    <button @click=\"n++\">Tapped {{ n }} times</button>",
      "  </main>`,",
      "}).mount('#app');",
      "",
    ].join("\n"),
  },
  game: {
    path: "game.html",
    content: [
      "<!DOCTYPE html>",
      "<html lang=\"en\"><head><meta charset=\"utf-8\">",
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
      "<title>Canvas game</title>",
      "<style>body{margin:0;background:#07090c;color:#eef1f6;font-family:system-ui}canvas{display:block;margin:auto;background:#0d1117}</style>",
      "</head><body>",
      "<canvas id=\"game\" width=\"480\" height=\"320\"></canvas>",
      "<script type=\"module\">",
      "const ctx = document.querySelector('#game').getContext('2d');",
      "let x = 40, vx = 2;",
      "function frame() {",
      "  ctx.clearRect(0, 0, 480, 320);",
      "  x += vx; if (x > 440 || x < 20) vx = -vx;",
      "  ctx.fillStyle = '#c9ff4a';",
      "  ctx.beginPath(); ctx.arc(x, 160, 16, 0, Math.PI * 2); ctx.fill();",
      "  requestAnimationFrame(frame);",
      "}",
      "frame();",
      "<\/script></body></html>",
      "",
    ].join("\n"),
  },
  svg: {
    path: "logo.svg",
    content: [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" role="img" aria-label="Logo">',
      '  <rect width="120" height="120" rx="24" fill="#0d1117"/>',
      '  <circle cx="60" cy="60" r="34" fill="none" stroke="#c9ff4a" stroke-width="8"/>',
      '  <circle cx="60" cy="60" r="10" fill="#c9ff4a"/>',
      "</svg>",
      "",
    ].join("\n"),
  },
};

function uniqueWsPath(path) {
  if (!wsFiles.some((f) => f.path === path)) return path;
  const dot = path.lastIndexOf(".");
  const stem = dot > 0 ? path.slice(0, dot) : path, ext = dot > 0 ? path.slice(dot) : "";
  for (let i = 2; i < 100; i++) if (!wsFiles.some((f) => f.path === `${stem}-${i}${ext}`)) return `${stem}-${i}${ext}`;
  return `${stem}-${Date.now().toString(36)}${ext}`;
}

async function kitCreateTemplate(key) {
  const t = FILE_TEMPLATES[key];
  if (!t) return;
  try {
    const path = uniqueWsPath(t.path);
    await wsExec("fs_write", { path, content: t.content });
    await wsRefresh(true);
    toast(`created ${path}`);
    if (/\.html?$/i.test(path) || /^(main|index|app|vue-main)\./.test(path)) { wsp.entry = path; wspSave(); kitTab("preview", { user: true }); }
    else wspEdit(path);
  } catch (e) { toast("create failed: " + e.message, true); }
}

function kitTemplateButtons(keys = ["html", "react", "vue", "game", "js", "ts", "css", "svg", "json", "md", "test"]) {
  const labels = { html: "HTML app", js: "JS module", ts: "TypeScript", css: "CSS theme", json: "JSON data", md: "README", test: "UI test", react: "React TSX", vue: "Vue app", game: "Canvas game", svg: "SVG art" };
  return `<div class="ws-empty-grid">${keys.map((k) => `<button type="button" class="ws-empty-btn" data-tree-act="tpl:${k}">${kitFileIcon({ dir: false, path: FILE_TEMPLATES[k].path })}<span>+ ${labels[k]}</span></button>`).join("")}</div>`;
}

function kitTreeEmptyHTML() {
  if (wsp.filter) {
    return `<div class="ws-empty"><div class="ws-empty-orb">${wsIcon("search")}</div><b>No matching files</b><p>Nothing in this workspace matches “${esc(wsp.filter)}”.</p><button type="button" class="ws-link-btn" data-tree-act="clear-filter">Clear filter</button></div>`;
  }
  const blocks = kitReplyCodeCount();
  const feed = kit.toolLog.length
    ? `<div class="ws-live-feed">${kit.toolLog.slice(0, 5).map((t) => `<div><i></i><code>${esc(t.name)}</code><span>${new Date(t.t).toLocaleTimeString([], { minute: "2-digit", second: "2-digit" })}</span></div>`).join("")}</div>`
    : "";
  if (chatCtl) return "";
  return `<div class="ws-empty">
    <div class="ws-empty-orb">${wsIcon("braces")}</div>
    <b>Your project starts here</b>
    <p>Ask the agent to build or debug anything, start from a clean template, or pull code out of the chat.</p>
    ${kitTemplateButtons()}
    <div class="ws-empty-links">
      <button type="button" class="ws-link-btn" data-tree-act="builder">${wsIcon("wand")} App Builder</button>
      ${blocks ? `<button type="button" class="ws-link-btn acc" data-tree-act="harvest">${wsIcon("download")} Save ${blocks} code block${blocks > 1 ? "s" : ""} from reply</button>` : `<button type="button" class="ws-link-btn" data-tree-act="agent">${wsIcon("chat")} Ask agent to build</button>`}
    </div>
  </div>`;
}

function kitEditorEmptyHTML() {
  const files = liveWsFiles().filter((f) => ANALYZE_RE.test(f.path)).slice(0, 8);
  return `<div class="ws-empty">
    <div class="ws-empty-orb">${wsIcon("code")}</div>
    <b>${files.length ? "Open a file to edit" : "No file open"}</b>
    <p>${files.length ? "Pick a workspace file — it opens with syntax highlighting, a symbol bar and one-tap AI helpers." : "Create a file from a template or ask the agent to write code into the workspace."}</p>
    ${files.length ? `<div class="ws-open-list">${files.map((f) => `<button type="button" class="ws-open-row" data-tree-act="open:${esc(f.path)}">${kitFileIcon({ dir: false, path: f.path })}<span>${esc(f.path)}</span><small>${wspSize(f.bytes)}</small></button>`).join("")}</div>` : kitTemplateButtons()}
  </div>`;
}

function kitEmptyPreviewHTML() {
  const blocks = kitReplyCodeCount();
  return `<div class="ws-empty">
    <div class="ws-empty-orb">${wsIcon("eye")}</div>
    <b>${chatCtl ? "Preview warming up" : "No entry point yet"}</b>
    <p>${chatCtl ? "As soon as the agent writes index.html, main.js or main.tsx, the live preview builds here automatically." : "Add an index.html (or main.js / main.tsx) to see your app running live on this screen."}</p>
    <div class="ws-empty-links">
      <button type="button" class="ws-link-btn acc" data-tree-act="tpl:html">${wsIcon("plus")} Starter index.html</button>
      ${blocks ? `<button type="button" class="ws-link-btn" data-tree-act="harvest">${wsIcon("download")} Preview code from reply</button>` : `<button type="button" class="ws-link-btn" data-tree-act="agent">${wsIcon("sparkles")} Ask agent to build</button>`}
    </div>
  </div>`;
}

