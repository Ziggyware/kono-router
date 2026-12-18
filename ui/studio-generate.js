// ---- generation modes -------------------------------------------------------
// The spec's abstraction levels. A mode is a directive: single-file modes
// answer in chat; workspace modes send the agent into the durable
// workspace with its fs tools to read, write and patch real files.
const BUILD_MODES = [
  { id: "app", icon: "⚡", name: "Single-file App", multi: false, desc: "A complete app in one HTML file, ready for the sandbox.", directive: "CRITICAL INSTRUCTIONS:\n- Output the entire complete single-file HTML application inside a single html code block.\n- Zero placeholders, zero TODOs. Must run directly in the browser immediately.\n- Ensure beautiful modern UI with styling, responsive layout, and robust state management." },
  { id: "synthesis", icon: "🧠", name: "Architectural Synthesis", multi: false, desc: "Architecture first — decisions, trade-offs, data model, API contracts, as ADRs.", directive: "Do NOT write the application yet. Produce the architecture in ADR form: for each major choice (structure, state management, data model, API contracts, deployment) give context, the decision, alternatives considered, trade-offs and consequences. End with the ordered build plan you would execute next." },
  { id: "scaffold", icon: "🏗️", name: "Scaffold Project", multi: true, desc: "A multi-file project written into the durable workspace.", directive: "Scaffold a complete multi-file project. Use your fs_write tool to create every file in the durable workspace — project layout, configs, entry points, base modules, README — instead of pasting one giant code block. Work in dependency order: first shared types/contracts and utilities, then core modules, then entry points and UI, keeping each file small, focused and complete (no placeholders, no TODO stubs). Then run ws_check, add tests for the critical paths in the project's own test style, run them with app_test, and fix every failure before finishing. Finish with a summary of the tree you created and how to run it." },
  { id: "feature", icon: "🧩", name: "Feature Implementation", multi: true, desc: "Build a feature into the existing workspace project.", directive: "Implement the feature in the existing workspace project: first read the relevant files with fs_list, fs_grep and fs_read, match the project's existing patterns, then write or patch files with fs_write and fs_patch. Add tests for the new behavior in the project's own test style. Finish with a summary of the files changed." },
  { id: "refactor", icon: "🔧", name: "Refactor & Modernize", multi: true, desc: "Migrate the workspace code toward a target state.", directive: "Refactor the workspace code toward the stated target state. Read before you write (fs_list, fs_grep, fs_read), make the smallest coherent set of patches with fs_patch, keep behavior identical unless the goal says otherwise, and list every file changed with the reason." },
  { id: "security", icon: "🛡️", name: "Security Hardening", multi: true, desc: "Audit the workspace code and patch the findings.", directive: "Audit the workspace code for security issues — injection, XSS, unsafe HTML sinks, secrets committed in code, missing input validation, unsafe dependencies. Read the code with your fs tools, rank findings by severity, patch the critical and high ones with fs_patch, and report what you fixed and what remains." },
  { id: "performance", icon: "📈", name: "Performance Optimization", multi: true, desc: "Find the bottlenecks in the workspace code and fix them.", directive: "Profile the workspace code by reading it with your fs tools: find the real bottlenecks — bundle weight, render churn, repeated computation, unoptimized assets, chatty network calls. Patch the highest-impact ones and explain each change with the expected gain and how to verify it." },
  { id: "tests", icon: "🧪", name: "Test Generation", multi: true, desc: "Tests for the workspace code, in its own style.", directive: "Generate tests for the workspace code. Read the code first with your fs tools, match the project's existing test framework and style, cover the critical paths and the edge cases you find, and write the test files with fs_write. List what each test proves." },
  { id: "docs", icon: "📚", name: "Documentation Sync", multi: true, desc: "Docs and ADR entries generated from the workspace code.", directive: "Generate documentation from the actual workspace code — read it with your fs tools and never invent APIs: README sections, an API / endpoint reference, and an ADR log entry for the current architecture. Write the docs as Markdown files into the workspace (docs/ or README.md) with fs_write." },
];
let selMode = store.get("builder_mode", "app");
if (!BUILD_MODES.some((mm) => mm.id === selMode)) selMode = "app";

function renderBuildModes() {
  const box = $("#builder-modes");
  if (!box) return;
  box.innerHTML = BUILD_MODES.map((mm) => `
      <div class="tech-card ${mm.id === selMode ? "selected" : ""}" data-mode="${esc(mm.id)}">
        <div class="tech-card-h">
          <b>${mm.icon} ${esc(mm.name)}</b>
          <span class="badge" style="font-size:9.5px">${mm.multi ? "workspace" : "chat"}</span>
        </div>
        <div class="tech-card-desc">${esc(mm.desc)}</div>
      </div>`).join("");
}
renderBuildModes();
$("#builder-modes")?.addEventListener("click", (e) => {
  const card = e.target.closest("[data-mode]");
  if (card) { selMode = card.dataset.mode; store.set("builder_mode", selMode); renderBuildModes(); }
});

// The compounding loop's write side: every generation records what was
// decided — a project config and an ADR in the workspace, plus a memory
// the next build recalls. All best-effort; a write failure never blocks
// the generation itself.
async function recordBuildDecision(mode, technique, tech, goal) {
  const stamp = new Date().toISOString();
  try {
    let adrN = 1;
    try { const l = await wsExec("fs_list", { path: "docs/adr" }); adrN = (l.files ?? []).length + 1; } catch { /* first ADR */ }
    const slug = (goal || mode.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || mode.id;
    const adr = [
      `# ADR-${String(adrN).padStart(3, "0")} — ${goal.slice(0, 80) || mode.name}`,
      ``,
      `- Date: ${stamp}`,
      `- Mode: ${mode.name}`,
      `- Technique: ${technique.name}`,
      `- Technology: ${tech.name}`,
      ``,
      `## Goal`,
      goal,
      ``,
      `## Decision`,
      `Generated in ${mode.name} mode with the ${technique.name} technique on ${tech.name}. Machine-readable configuration lives in .appbuilder/config.json; prior decisions are recalled into every new generation prompt.`,
      ``,
    ].join("\n");
    await wsExec("fs_write", { path: `docs/adr/ADR-${String(adrN).padStart(3, "0")}-${slug}.md`, content: adr });
    await wsExec("fs_write", { path: ".appbuilder/config.json", content: JSON.stringify({ updated: stamp, mode: mode.id, technique: technique.id, technology: tech.id, last_goal: goal }, null, 2) });
  } catch { /* workspace writes are best-effort */ }
  try {
    await wsExec("memory_write", { text: `App build decision (${stamp.slice(0, 10)}): mode=${mode.name}; technique=${technique.name}; technology=${tech.name}; goal: ${goal.slice(0, 240)}`, tags: ["app-builder", "mode:" + mode.id], kind: "decision", importance: 0.6 });
  } catch { /* memory is best-effort */ }
}

// Form modals (New Technique / New Technology / New Channel) are REAL
// dialogs. They used to carry the .sheet class, whose CSS parks the element
// off-screen (translateY(102%), visibility:hidden) until an .open class
// lands — so showModal() produced an invisible modal whose backdrop blocked
// every click: the whole page froze. Keep them sheet-free, guard re-entry,
// and wire their close buttons to dialog.close().
function openFormModal(sel) { const d = $(sel); if (d && !d.open) d.showModal(); }
for (const sel of ["#custom-technique-modal", "#custom-technology-modal", "#comm-channel-modal"]) {
  const d = $(sel);
  d?.querySelector("[data-close]")?.addEventListener("click", () => d.close());
}

// Custom Technique modal
$("#btn-add-technique")?.addEventListener("click", () => {
  openFormModal("#custom-technique-modal");
});
$("#btn-save-technique")?.addEventListener("click", (e) => {
  e.preventDefault();
  const name = $("#tech-name-in").value.trim();
  const cat = $("#tech-cat-in").value.trim() || "Custom";
  const desc = $("#tech-desc-in").value.trim();
  const rules = $("#tech-rules-in").value.trim();
  if (!name || !desc) { toast("Name and description required", true); return; }
  const id = "custom-" + name.toLowerCase().replace(/[^a-z0-9]/g, "-") + "-" + Date.now().toString(36);
  const list = getSavedTechniques();
  list.push({ id, name, cat, desc, rules, custom: true });
  store.set("user_techniques", list);
  selTechnique = id;
  $("#custom-technique-modal").close();
  renderAppBuilderLists();
  toast(`Saved custom technique "${name}" locally`);
});

// Custom Technology modal
$("#btn-add-tech")?.addEventListener("click", () => {
  openFormModal("#custom-technology-modal");
});
$("#btn-save-tech")?.addEventListener("click", (e) => {
  e.preventDefault();
  const name = $("#t-name-in").value.trim();
  const cat = $("#t-cat-in").value.trim() || "Custom";
  const desc = $("#t-desc-in").value.trim();
  const tags = $("#t-tags-in").value.trim();
  const template = $("#t-template-in").value.trim();
  if (!name || !desc) { toast("Name and description required", true); return; }
  const id = "custom-tech-" + name.toLowerCase().replace(/[^a-z0-9]/g, "-") + "-" + Date.now().toString(36);
  const list = getSavedTechnologies();
  list.push({ id, name, cat, desc, tags, template, custom: true });
  store.set("user_tech", list);
  selTech = id;
  $("#custom-technology-modal").close();
  renderAppBuilderLists();
  toast(`Saved custom technology "${name}" locally`);
});

// Export / Import Tech Pack
$("#btn-export-techpack")?.addEventListener("click", () => {
  const pack = { techniques: getSavedTechniques(), technologies: getSavedTechnologies() };
  const blob = new Blob([JSON.stringify(pack, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "kono-techpack.json";
  a.click();
  toast("Exported custom tech pack");
});

$("#btn-import-techpack")?.addEventListener("click", () => {
  $("#techpack-file-in").click();
});
$("#techpack-file-in")?.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      const data = JSON.parse(ev.target.result);
      if (Array.isArray(data.techniques)) store.set("user_techniques", data.techniques);
      if (Array.isArray(data.technologies)) store.set("user_tech", data.technologies);
      renderAppBuilderLists();
      toast("Imported custom tech pack successfully");
    } catch (err) { toast("Invalid pack JSON: " + err.message, true); }
  };
  reader.readAsText(file);
});

// Live App Sandbox Runner
let currentSandboxCode = "";   // app source as assembled from the message
let currentSandboxDoc = "";    // full document actually loaded (wrapped + console bridge)

// Injected into every preview document: forwards console output and page
// errors to the parent, where they land in the Sandbox Console panel. The
// iframe is sandboxed without allow-same-origin, so postMessage is the
// only channel; the parent checks e.source against the frame.
const SBX_BRIDGE = `<scr${"ipt"}>(function(){
  ${KONO_INSPECT_SRC}
  function fmt(a){ if (typeof a === "string") return a; if (a instanceof Error) return a.message; try { return JSON.stringify(a); } catch { try { return String(a); } catch { return "[object]"; } } }
  const seenErr = new Map();
  function post(level, text, args, extra){ try { parent.postMessage(Object.assign({ __sbx: 1, level, text, values: [...args].map(function(a){ try { return konoInspect(a); } catch (e) { return { t: "string", p: JSON.stringify(fmt(a)) }; } }) }, extra || {}), "*"); } catch {} }
  // Error/warn dedupe in-frame: a shader/animation loop erroring every
  // frame posts once, then a counted summary at most once a second.
  function send(level, args, extra){
    const text = [...args].map(fmt).join(" ");
    if (level !== "error" && level !== "warn") { post(level, text, args, extra); return true; }
    if (typeof __sbxApi !== "undefined" && __sbxApi.echo && __sbxApi.echo(level, text)) return false;
    const key = level + "|" + ((extra && extra.kind) || "") + "|" + text.replace(/0x[0-9a-f]+/gi, "0x…").replace(/\s+/g, " ").slice(0, 600);
    const now = Date.now(), prev = seenErr.get(key);
    if (prev && now - prev.at < 1000) {
      prev.pending++;
      if (!prev.timer) prev.timer = setTimeout(function(){
        prev.timer = 0; prev.at = Date.now();
        if (prev.pending) { post(level, text, args, Object.assign({}, extra || {}, { count: prev.pending })); prev.pending = 0; }
      }, 1000 - (now - prev.at));
      return false;
    }
    if (seenErr.size > 200) for (const [k, v] of seenErr) if (now - v.at > 60000) seenErr.delete(k);
    seenErr.set(key, { at: now, pending: 0, timer: 0 });
    post(level, text, args, extra);
    return true;
  }
  function errExtra(e, line, col, file){ const o = {}; if (e && e.stack) o.stack = String(e.stack); if (line) o.line = line; if (col) o.col = col; if (file) o.file = String(file).slice(0, 300); return o; }
  for (const k of ["log","info","warn","error","debug"]) { const orig = console[k] ? console[k].bind(console) : () => {}; console[k] = (...a) => { const bad = a.find((x) => x instanceof Error); if (send(k === "debug" ? "log" : k, a, bad ? errExtra(bad) : (k === "error" || k === "warn") ? { site: String(new Error().stack || "") } : null)) orig(...a); }; }
  ${SBX_DIAG_SRC}
  // Capture phase: element load failures (scripts, styles, images) do not bubble.
  addEventListener("error", (e) => {
    const t = e.target;
    if (e instanceof ErrorEvent || !t || t === window || !t.getAttribute) { send("error", [e.message || "Script error"], Object.assign({ kind: "exception" }, errExtra(e.error, e.lineno, e.colno, e.filename))); return; }
    const tag = (t.tagName || "resource").toLowerCase(), ref = t.getAttribute("data-sbx") || t.getAttribute("src") || t.getAttribute("href") || "";
    send("error", ["Failed to load <" + tag + "> " + (ref || "(inline module: one of its imports failed)")], { kind: "resource", ref: ref.slice(0, 300) });
    if (tag === "script" && t.type === "module") __sbxApi.probeModule(t);
  }, true);
  addEventListener("unhandledrejection", (e) => send("error", ["Uncaught (in promise) " + __sbxApi.describe(e.reason)], Object.assign({ kind: "rejection" }, e.reason instanceof Error ? errExtra(e.reason) : null)));
  // Rendered-output probe: is the app actually showing something, or a blank
  // all-black / all-white frame (blocked script, failed render, empty body)?
  // Samples visible text, element boxes, computed colors and canvas pixels
  // inside the frame; the parent reports it and the build gate refuses to
  // sign off a blank output as success.
  function visualProbe(){
    try {
      const body = document.body; if (!body) return;
      const colors = new Set(); let visible = 0, textChars = 0, media = 0, canvasPainted = 0, canvasUnknown = 0;
      const near = (rgb, v) => rgb.every((c) => Math.abs(c - v) <= 8);
      const parse = (s) => { const m = /rgba?\\(([^)]+)\\)/.exec(s || ""); if (!m) return null; const p = m[1].split(",").map(Number); return p.length >= 3 && (p[3] === undefined || p[3] > 0.05) ? p.slice(0, 3) : null; };
      const addColor = (s) => { const c = parse(s); if (c) colors.add(c.join(",")); };
      const rootStyle = getComputedStyle(document.documentElement), bodyStyle = getComputedStyle(body);
      addColor(rootStyle.backgroundColor); addColor(bodyStyle.backgroundColor);
      const els = body.querySelectorAll("*");
      for (let i = 0; i < els.length && i < 600; i++) {
        const el = els[i], r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05) continue;
        visible++;
        addColor(cs.backgroundColor);
        if (el.children.length === 0) { const t = (el.textContent || "").trim(); if (t) { textChars += t.length; addColor(cs.color); } }
        if ((el.tagName === "IMG" || el.tagName === "VIDEO" || el.tagName === "SVG") && r.width >= 8 && r.height >= 8) media++;
        if (el.tagName === "CANVAS" && el.width > 0 && el.height > 0) {
          try {
            // Never getContext/getImageData on the page's own canvas: that creates
            // a context the app did not ask for and trips Chrome's "multiple
            // readbacks ... willReadFrequently" warning in the app's console.
            // Copy 2D canvases into a scratch canvas that is ours to read.
            const kind = __sbxApi.canvasKind(el);
            if (kind === "") continue;
            if (kind !== "2d") { canvasUnknown++; continue; }
            const S = 24, scratch = document.createElement("canvas");
            scratch.width = S; scratch.height = S;
            const sctx = scratch.getContext("2d", { willReadFrequently: true });
            sctx.drawImage(el, 0, 0, S, S);
            const px = sctx.getImageData(0, 0, S, S).data;
            let painted = 0;
            for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 12) { painted++; colors.add(px[i] + "," + px[i + 1] + "," + px[i + 2]); }
            if (painted > 2) canvasPainted++;
          } catch { canvasUnknown++; }
        }
      }
      if (!colors.size) colors.add("255,255,255"); // transparent root over the default white canvas
      const rgbs = [...colors].map((s) => s.split(",").map(Number));
      const allBlack = rgbs.every((c) => near(c, 0)), allWhite = rgbs.every((c) => near(c, 255));
      const hasContent = textChars > 0 || media > 0 || canvasPainted > 0;
      const verdict = canvasUnknown > 0 && textChars === 0 && media === 0 && canvasPainted === 0 ? "unknown"
        : allBlack ? "blank-black" : allWhite ? "blank-white"
        : hasContent || visible > 0 ? "ok" : "blank";
      parent.postMessage({ __sbx: 1, kind: "visual", level: "log", text: "", visual: { verdict, visible_elements: visible, text_chars: textChars, media, canvas_painted: canvasPainted, canvas_unknown: canvasUnknown, colors: [...colors].slice(0, 12) } }, "*");
    } catch {}
  }
  addEventListener("load", () => { setTimeout(visualProbe, 650); setTimeout(visualProbe, 2400); });
})();<\/script>`;

