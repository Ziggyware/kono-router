// =====================================================================
// CHAT TOOLS INTEGRATION & DRAWER
// =====================================================================
const chatToolsDrawer = $("#chat-tools-drawer");
async function openChatToolsDrawer(preselectedTool = null) {
  // Await the registry load: building the select from a still-empty
  // toolList was why the drawer could open with no tools in it.
  if (!toolList.length) await loadTools();
  const sel = $("#chat-tool-select");
  sel.innerHTML = toolList.map((t) => `<option value="${esc(t.name)}">${esc(t.name)} (${esc(t.kind)})</option>`).join("");
  if (preselectedTool && toolList.some((t) => t.name === preselectedTool)) {
    sel.value = preselectedTool;
  }
  updateChatToolDrawerFields();
  openSheet(chatToolsDrawer);
}
function updateChatToolDrawerFields() {
  const name = $("#chat-tool-select").value;
  const tool = toolList.find((t) => t.name === name);
  $("#chat-tool-desc").textContent = tool?.description || "";
  const ex = TOOL_EXAMPLES[name]?.request ?? exampleArgs(name);
  $("#chat-tool-args").value = JSON.stringify(ex, null, 2);
  $("#chat-tool-res-preview").hidden = true;
}
$("#chat-tool-select")?.addEventListener("change", updateChatToolDrawerFields);
$("#chat-tool-load-ex")?.addEventListener("click", updateChatToolDrawerFields);

// Proper tool calling for the chat drawer: the tool runs on the router's
// tool plane, and the call + result enter the conversation as a real
// tool exchange (assistant tool_calls -> tool message) that the model
// sees in context — never as text pasted into the composer, and never
// as a prose "please use this tool" directive. In normal chat the model
// calls tools itself via tools:"auto"; this drawer is for running one
// specific tool yourself.
async function runChatTool(continueAfter) {
  const name = $("#chat-tool-select").value;
  if (!name) { toast("pick a tool first", true); return; }
  let args;
  try { args = JSON.parse($("#chat-tool-args").value); }
  catch { toast("parameters must be valid JSON", true); return; }
  toast(`Running ${name}…`);
  try {
    const d = await req("/v1/tools/execute", { method: "POST", admin: true, body: { name, arguments: args } });
    const r = d.results?.[0] ?? {};
    const payload = r.ok ? r.result : { error: r.error || r.code || "tool failed" };
    const code = $("#chat-tool-preview-code");
    code.textContent = JSON.stringify(payload, null, 2);
    code.style.color = r.ok ? "" : "#e06c5f";
    $("#chat-tool-res-preview").hidden = false;
    const callId = "call_" + Date.now().toString(36) + Math.floor(Math.random() * 1e4);
    conv.messages.push({ role: "assistant", content: "", tool_calls: [{ id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    conv.messages.push({ role: "tool", tool_call_id: callId, name, content: JSON.stringify(payload) });
    saveConv(); renderThread();
    closeSheets();
    toast(r.ok ? `${name} ran — its result is in the conversation` : `${name} failed — the error is in the conversation`, !r.ok);
    if (continueAfter && !chatCtl) complete();
  } catch (err) {
    toast(`Tool execute error: ${err.message}`, true);
  }
}
$("#chat-tool-run-insert")?.addEventListener("click", () => runChatTool(false));
$("#chat-tool-run-continue")?.addEventListener("click", () => runChatTool(true));

// =====================================================================
// APP BUILDER STUDIO & LIVE SANDBOX RUNNER
// =====================================================================
const DEFAULT_TECHNIQUES = [
  { id: "spa-single", name: "Single-File Standalone SPA", cat: "Architecture", desc: "Complete HTML5 + CSS + ES2024 single-file app with zero build step.", rules: "Produce a single self-contained HTML file with embedded CSS and modern JavaScript. All styling and logic must be inline or via reliable ESM imports. Never leave placeholder code." },
  { id: "reactive-comp", name: "Component-Driven Reactive", cat: "Architecture", desc: "Modular state-driven UI components with clean unidirectional data flow.", rules: "Structure the app into reusable components with declarative state bindings and reactive re-rendering." },
  { id: "micro-widget", name: "Micro-App Embed Widget", cat: "Embed", desc: "Self-contained sandboxed widget with postMessage event bus.", rules: "Create an isolated widget that fits into dashboards or iframes with responsive boundaries." },
  { id: "api-runner", name: "API-Driven Tool Runner", cat: "Dashboard", desc: "Client-first control surface communicating with REST APIs & tools.", rules: "Include interactive controls, live parameter testing, network latency monitoring, and response viewing." },
  { id: "tdd-spec", name: "Step-by-Step TDD Architecture", cat: "Testing", desc: "Specification-driven build with embedded test runner and verified assertions.", rules: "Write test cases and an embedded test assertion suite that proves functionality and shows all green tests." },
  { id: "offline-pwa", name: "Offline-First Local Storage", cat: "Persistence", desc: "Client-side application using localStorage / IndexedDB with export/import.", rules: "Persist all user data and state to localStorage with automatic schema migration, import, and export." },
  { id: "compound-intel", name: "Compounding Intelligence", cat: "Architecture", desc: "Every build records its decisions and recalls prior ones — the architecture improves with use.", rules: "Work the pipeline: understand intent, decide the architecture explicitly, generate, then validate. Honor the ARCHITECTURAL MEMORY section when one is provided. Prefer patterns prior builds proved; call out any deliberate deviation and why." },
];

const DEFAULT_TECHNOLOGIES = [
  { id: "preact-tailwind", name: "Preact + Tailwind CSS", cat: "UI Framework", desc: "Reactive component UI with Tailwind styling via ESM.", tags: '<script src="https://cdn.tailwindcss.com"><\/script>\n<script type="module" src="https://esm.sh/htm/preact/standalone"><\/script>', template: '<div id="app"></div>\n<script type="module">\nimport { html, render, useState } from "https://esm.sh/htm/preact/standalone";\nfunction App() {\n  const [count, setCount] = useState(0);\n  return html`<div class="p-6 max-w-sm mx-auto bg-slate-900 text-white rounded-xl shadow-lg flex flex-col items-center gap-4">\n    <h1 class="text-xl font-bold">Preact + Tailwind</h1>\n    <button class="px-4 py-2 bg-emerald-500 rounded font-semibold" onClick=${() => setCount(count + 1)}>Count: ${count}</button>\n  </div>`;\n}\nrender(html`<${App} />`, document.getElementById("app"));\n<\/script>' },
  { id: "alpine-pico", name: "Alpine.js + PicoCSS", cat: "Minimalist UI", desc: "Minimal declarative reactivity with semantic responsive styling.", tags: '<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@picocss/pico@2/css/pico.min.css">\n<script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.x.x/dist/cdn.min.js"><\/script>', template: '<main class="container" x-data="{ count: 0 }">\n  <h2>Alpine + PicoCSS</h2>\n  <button @click="count++" x-text="`Clicked: ${count}`"></button>\n</main>' },
  { id: "vanilla-modules", name: "Vanilla ES2024 + CSS Modules", cat: "Native Web", desc: "Modern native web components, CSS Grid/Flexbox, zero dependencies.", tags: '', template: '<div class="app-container">\n  <h1>Vanilla Modern App</h1>\n  <button id="btn">Click me</button>\n</div>' },
  { id: "petite-vue", name: "Vue 3 Petite + UnoCSS", cat: "Progressive UI", desc: "Progressive minimal reactive framework with instant inline templates.", tags: '<script src="https://unpkg.com/petite-vue" defer init><\/script>', template: '<div v-scope="{ count: 0 }">\n  <button @click="count++">{{ count }}</button>\n</div>' },
  { id: "canvas-2d", name: "HTML5 Canvas 2D / WebGL", cat: "Graphics & Games", desc: "High performance double-buffered 2D canvas with animation loop.", tags: '', template: '<canvas id="c" width="600" height="400" style="background:#111;border-radius:8px"></canvas>' },
  { id: "webgl2-raw", name: "Raw WebGL2 (no libraries)", cat: "Graphics & Games", desc: "GLSL ES 3.00, parallel shader compile, instancing, UBO camera, DPR-correct resize, context-loss recovery, tested projection maths. Never three.js.", tags: '', template: WEBGL2_STARTER },
  { id: "chart-viz", name: "Chart.js / Visual Analytics", cat: "Data Viz", desc: "Interactive telemetry and data visualization charts.", tags: '<script src="https://cdn.jsdelivr.net/npm/chart.js"><\/script>', template: '<canvas id="myChart"></canvas>' },
  { id: "nov2026-baseline", name: "Nov 2026 Baseline — SolidJS + Hono + Bun", cat: "Full-stack", desc: "State-of-the-art project baseline (SolidJS 2 + Vinxi, UnoCSS, Ark UI, TanStack Store/Query, Hono 4.6, Turso + Drizzle, Better Auth, PartyKit). For multi-file project modes written into the workspace — not the single-file sandbox.", tags: "", template: "" },
];

let selTechnique = DEFAULT_TECHNIQUES[0].id;
let selTech = DEFAULT_TECHNOLOGIES[0].id;

const appBuilderDrawer = $("#app-builder-drawer");
function openAppBuilder() {
  renderAppBuilderLists();
  builderBriefOpen();
  openSheet(appBuilderDrawer);
}

function getSavedTechniques() {
  return store.get("user_techniques", []);
}
function getSavedTechnologies() {
  return store.get("user_tech", []);
}

function renderAppBuilderLists() {
  const techniques = [...DEFAULT_TECHNIQUES, ...getSavedTechniques()];
  const techList = [...DEFAULT_TECHNOLOGIES, ...getSavedTechnologies()];

  const tecContainer = $("#builder-techniques-list");
  if (tecContainer) {
    tecContainer.innerHTML = techniques.map((t) => `
      <div class="tech-card ${t.id === selTechnique ? "selected" : ""}" data-technique="${esc(t.id)}">
        <div class="tech-card-h">
          <b>${esc(t.name)}</b>
          <span class="badge ${t.custom ? "adm" : ""}" style="font-size:9.5px">${t.custom ? "custom" : esc(t.cat)}</span>
        </div>
        <div class="tech-card-desc">${esc(t.desc)}</div>
      </div>
    `).join("");
  }

  const techContainer = $("#builder-tech-list");
  if (techContainer) {
    techContainer.innerHTML = techList.map((t) => `
      <div class="tech-card ${t.id === selTech ? "selected" : ""}" data-tech="${esc(t.id)}">
        <div class="tech-card-h">
          <b>${esc(t.name)}</b>
          <span class="badge ${t.custom ? "adm" : ""}" style="font-size:9.5px">${t.custom ? "custom" : esc(t.cat)}</span>
        </div>
        <div class="tech-card-desc">${esc(t.desc)}</div>
      </div>
    `).join("");
  }
}

$("#builder-techniques-list")?.addEventListener("click", (e) => {
  const card = e.target.closest("[data-technique]");
  if (card) {
    selTechnique = card.dataset.technique;
    renderAppBuilderLists();
  }
});
$("#builder-tech-list")?.addEventListener("click", (e) => {
  const card = e.target.closest("[data-tech]");
  if (card) {
    selTech = card.dataset.tech;
    renderAppBuilderLists();
  }
});

$("#builder-presets")?.addEventListener("change", (e) => {
  if (e.target.value) $("#builder-prompt").value = e.target.value;
});

$("#btn-generate-app")?.addEventListener("click", async () => {
  if (chatCtl) { toast("wait for the current reply to finish first", true); return; }
  if (builderBriefSession !== sessionId()) { builderBriefOpen(); toast("Chat changed; review the current project brief before generating", true); return; }
  const pmax = $("#pmax").value.trim();
  if (pmax && (!Number.isSafeInteger(Number(pmax)) || Number(pmax) < 1 || Number(pmax) > 32768)) { toast("max tokens must be a whole number from 1 to 32768", true); return; }
  const allTechniques = [...DEFAULT_TECHNIQUES, ...getSavedTechniques()];
  const allTech = [...DEFAULT_TECHNOLOGIES, ...getSavedTechnologies()];
  const technique = allTechniques.find((t) => t.id === selTechnique) || DEFAULT_TECHNIQUES[0];
  const tech = allTech.find((t) => t.id === selTech) || DEFAULT_TECHNOLOGIES[0];
  const goal = $("#builder-prompt").value.trim() || "Interactive Kanban Board application with local storage persistence and responsive design";
  const mode = BUILD_MODES.find((mm) => mm.id === selMode) || BUILD_MODES[0];
  const brief = builderBriefCurrent();
  const buildSession = sessionId();
  // Architectural memory: decisions and lessons from prior builds ride
  // into this generation (the compounding loop's read side). Best-effort.
  let memoryBlock = "";
  try {
    const rec = await wsExec("memory_recall", { query: goal, tags: ["app-builder"], k: 5 });
    const rows = rec.memories ?? rec.results ?? rec.rows ?? [];
    const texts = rows.map((r) => r.text).filter(Boolean).slice(0, 5);
    if (texts.length) memoryBlock = "ARCHITECTURAL MEMORY (decisions and lessons from prior builds — honor them unless the goal overrides them):\n" + texts.map((t) => "- " + t).join("\n");
  } catch { /* best-effort */ }
  if (sessionId() !== buildSession) { toast("Chat changed while preparing the build; review the brief and try again", true); return; }

  // The build runs on the tool plane: without it there is no workspace,
  // no fs_write and no server build gate — turn it on, don't degrade.
  if (!$("#pauto").checked) {
    $("#pauto").checked = true; saveParams();
    toast("builder needs the tool plane — router tools turned on");
  }

  // Phased work, in order. Synthesis is planning-only, so it keeps its
  // directive as-is; every build mode specifies, implements into the
  // durable workspace, and only then answers — the old one-shot prompt
  // asked for the whole app as a chat code block, which bypassed the
  // workspace and the build gate entirely.
  const phases = mode.id === "synthesis" ? [] : [
    ``,
    `WORK IN PHASES, IN THIS ORDER:`,
    `PHASE 1 — SPEC: before writing any code, use fs_write to save .appbuilder/spec.md containing the feature list, the data/state model, the file plan, and an acceptance checklist for this build.`,
    mode.multi
      ? `PHASE 2 — IMPLEMENT: build the application into the durable workspace with fs_write and fs_patch, following the spec's file plan. Only after every file is written, finish with a short build summary: the files created or changed and the verification results.`
      : `PHASE 2 — IMPLEMENT: write the complete application as the workspace file index.html with fs_write; if it is too large for one call, write the first part with fs_write and append the rest with fs_patch. Only after the file is written, finish with a final reply that contains the complete app in a single html code block (so it can be previewed) plus a short build summary.`,
    `PHASE 3 — VERIFY: call app_debug with wait_ms 6000 and fix every static and runtime error it reports; if the project has tests, run app_test {all: true} and fix until they pass, re-running after each fix. The build is done only when it runs clean. If the verification tools are unavailable, say so plainly in the summary — never claim the build is verified when it is not.`,
    `README: always create README.md in the project root with fs_write — summary, features, requirements, configuration, build instructions, run instructions, test instructions, project structure, usage and license — and update it before the final summary.`,
    `CALCULATIONS: where the code calculates anything, write test cases that assert the expected values (hand-computed, with tolerance). For WebGL/canvas/graphics, handle screen size, devicePixelRatio/DPI, projection and view transforms and world-to-screen scale, and name variables with their unit (width_mm, pixel_pitch_um, distance_km, size_px) with unit comments.`,
    `WEBGL / 3D: never use three.js or any CDN 3D library (esm.sh modules 404 in the preview). Write raw WebGL2 with GLSL ES 3.00 ('#version 300 es' as the very first bytes, in/out, out vec4 fragColor, texture()). State the handedness (NDC is left-handed, view space usually right-handed with the projection doing the flip; column-major matrices; clip = P*V*M*v), use the standard depth convention (clearDepth 1.0, depthFunc LEQUAL, depth range [0,1] from NDC [-1,1], big near plane) and reversed-Z only with a float depth buffer plus EXT_clip_control. Compile every shader first and read the results afterwards (KHR_parallel_shader_compile: poll COMPLETION_STATUS_KHR when available); instance repeated meshes, put camera data in a std140 UBO, cache uniform locations, allocate nothing per frame, cap devicePixelRatio, recover from context loss. The 'Raw WebGL2 (no libraries)' template shows all of this. Check COMPILE_STATUS/LINK_STATUS and throw the info log with the shader's file name; the console prints 'file(line): error: message' with source context.`,
    mode.multi ? `Work in parallel where the job splits: use agent_team (builders on independent areas, a tester writing tests, a reviewer at the end) — the verify phase above still decides when the build is done.` : ``,
  ];

  const appPrompt = [
    `Please build a complete, production-grade interactive application based on the following specifications:`,
    ``,
    `BUILD TECHNIQUE: ${technique.name}`,
    `Technique Guidelines: ${technique.rules}`,
    ``,
    `TECHNOLOGY STACK: ${tech.name}`,
    tech.tags ? `Includes tags / imports: ${tech.tags}` : ``,
    tech.template ? `Starter template — build from this structure:\n${tech.template}` : ``,
    ``,
    `APPLICATION REQUIREMENTS:`,
    goal,
    ``,
    `GENERATION MODE: ${mode.name}`,
    mode.directive,
    ...phases,
    builderBriefPrompt(brief, mode.id === "synthesis"),
    memoryBlock,
  ].filter(Boolean).join("\n");
  recordBuildDecision(mode, technique, tech, goal);

  $("#cmodel").value = KONO_CONFIG.models.code;
  store.set("cmodel", KONO_CONFIG.models.code);
  // Builder request: complete() sends the phased prompt as a fresh wire
  // context with an explicit budget and kono_builder set; the thread
  // itself records only the goal, in short display form.
  builderReq = { prompt: appPrompt, continuations: 0 };
  $("#cinput").value = `[App Builder · ${mode.name}] ${goal}`;
  autosize($("#cinput"));
  closeSheets();
  go("chat");
  sendChat();
});

