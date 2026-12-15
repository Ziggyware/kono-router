// ---- 9. live preview console REPL & element inspector --------------------------
function replAppend(kind, text, node) {
  const body = $("#wsp-con-b");
  const row = document.createElement("div");
  row.className = "cl repl-" + kind;
  if (node && typeof conValueEl === "function") {
    row.append(document.createTextNode(kind === "err" ? "✕ " : "← "), conValueEl(node));
  } else row.textContent = text;
  const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  body.appendChild(row);
  while (body.childElementCount > 500) body.firstChild?.remove();
  if (stick) body.scrollTop = body.scrollHeight;
}

async function kitReplRun(expr) {
  const code = String(expr || "").trim();
  if (!code) return;
  if (!wspEntry()) { toast("no runnable entry point — add index.html or main.js first", true); return; }
  kit.replHist = [code, ...kit.replHist.filter((x) => x !== code)].slice(0, 40);
  store.set("wsp.replHist", kit.replHist);
  kit.replIdx = -1;
  replAppend("in", "› " + code);
  const fr = $("#wsp-frame");
  if (!fr.srcdoc || wsp.builtSig !== wsp.ssig) {
    replAppend("meta", "… building current workspace");
    await wspProbe({ force: true });
  }
  if (!fr.srcdoc || !fr.contentWindow) { replAppend("err", "✕ preview did not load"); return; }
  const id = "e" + (++kit.replSeq);
  await new Promise((resolve) => {
    const timer = setTimeout(() => { kit.pendingEval.delete(id); replAppend("err", "✕ evaluation timed out — reload the preview and try again"); resolve(); }, (globalThis.konoTiming?.('timing_workspace_kit_recipes_1') ?? 4000));
    kit.pendingEval.set(id, () => { clearTimeout(timer); resolve(); });
    fr.contentWindow.postMessage({ __wsp: "eval", id, expr: code }, "*");
  });
}

function kitSetInspect(on) {
  kit.inspect = Boolean(on);
  $("#wsp-inspect-btn")?.setAttribute("aria-pressed", String(kit.inspect));
  $("#wsp-stage")?.classList.toggle("inspecting", kit.inspect);
  if (!on) $("#wsp-frame")?.contentWindow?.postMessage({ __wsp: "inspect", on: false }, "*");
}

function kitOnFrameMessage(d) {
  if (d.__wsp === "eval_result") {
    const done = kit.pendingEval.get(d.id);
    if (!done) return;
    kit.pendingEval.delete(d.id);
    replAppend(d.ok ? "out" : "err", (d.ok ? "← " : "✕ ") + (d.text ?? "undefined"), d.node);
    done();
    return;
  }
  if (d.__wsp === "inspect_hit") {
    kitSetInspect(false);
    const card = $("#wsp-inspect-card");
    if (!card) return;
    const st = d.styles || {};
    card.hidden = false;
    card.innerHTML = `<div class="wic-h"><code>${esc(d.selector || d.tag)}</code><span class="grow"></span><button type="button" class="wsp-icon-btn" data-wic="close" aria-label="Close inspector">${wsIcon("x")}</button></div>
      <div class="wic-meta"><span>${esc(d.tag)} · ${d.rect?.w ?? "?"}×${d.rect?.h ?? "?"}</span>${st.font ? `<span>${esc(st.font)}</span>` : ""}${st.radius && st.radius !== "0px" ? `<span>r ${esc(st.radius)}</span>` : ""}</div>
      <div class="wic-swatches"><span><i style="background:${esc(st.color || "#fff")}"></i>text ${esc(st.color || "")}</span><span><i style="background:${esc(st.background || "transparent")}"></i>bg ${esc(st.background || "")}</span></div>
      ${d.text ? `<div class="wic-text">${esc(d.text)}</div>` : ""}
      <div class="wic-acts"><button type="button" class="btn" data-wic="ai">${wsIcon("sparkles")} Restyle with AI</button><button type="button" class="btn q" data-wic="copy">Copy selector</button>${d.src && wsFiles.some((f) => f.path === d.src) ? `<button type="button" class="btn q" data-wic="src">Edit ${esc(d.src)}</button>` : ""}</div>`;
    card.onclick = (e) => {
      const a = e.target.closest("[data-wic]")?.dataset.wic;
      if (a === "close") card.hidden = true;
      else if (a === "copy") copyText(d.selector || d.tag);
      else if (a === "src") { card.hidden = true; wspEdit(d.src); }
      else if (a === "ai") {
        card.hidden = true;
        stagePrompt(`Restyle the element matching \`${d.selector}\` (<${d.tag}>${d.text ? `, text: "${d.text.slice(0, 80)}"` : ""}) in the workspace app${d.src ? ` (loaded from ${d.src})` : ""}. Current computed styles: color ${st.color}, background ${st.background}, font ${st.font}, padding ${st.padding}, radius ${st.radius}. Locate its CSS/markup with fs_grep and update it with fs_patch so it looks profoundly modern and mobile-friendly: `);
      }
    };
  }
}

// ---- 10. snippets & AI recipes -------------------------------------------------
const SNIPPETS = [
  { id: "fetch", title: "fetch JSON + timeout", lang: "js", code: "async function fetchJSON(url, { timeout = 8000, ...opts } = {}) {\n  const ctl = new AbortController();\n  const timer = setTimeout(() => ctl.abort(), timeout);\n  try {\n    const res = await fetch(url, { ...opts, signal: ctl.signal });\n    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);\n    return await res.json();\n  } finally {\n    clearTimeout(timer);\n  }\n}" },
  { id: "store", title: "Reactive localStorage store", lang: "js", code: "function createStore(key, initial) {\n  let state;\n  try { state = { ...initial, ...JSON.parse(localStorage.getItem(key) || \"{}\") }; }\n  catch { state = { ...initial }; }\n  const subs = new Set();\n  return {\n    get: () => state,\n    set(patch) {\n      state = { ...state, ...(typeof patch === \"function\" ? patch(state) : patch) };\n      localStorage.setItem(key, JSON.stringify(state));\n      subs.forEach((fn) => fn(state));\n    },\n    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },\n  };\n}" },
  { id: "debounce", title: "Debounce & throttle", lang: "js", code: "const debounce = (fn, ms = 200) => {\n  let t;\n  return (...args) => {\n    clearTimeout(t);\n    t = setTimeout(() => fn(...args), ms);\n  };\n};\n\nconst throttle = (fn, ms = 100) => {\n  let last = 0;\n  return (...args) => {\n    const now = performance.now();\n    if (now - last >= ms) { last = now; fn(...args); }\n  };\n};" },
  { id: "delegate", title: "Event delegation", lang: "js", code: "document.addEventListener(\"click\", (e) => {\n  const btn = e.target.closest(\"[data-action]\");\n  if (!btn) return;\n  const { action, id } = btn.dataset;\n  // handle action + id here\n});" },
  { id: "canvas", title: "Canvas 2D DPR loop", lang: "js", code: "const canvas = document.querySelector(\"canvas\");\nconst ctx = canvas.getContext(\"2d\");\nfunction resize() {\n  const dpr = Math.min(devicePixelRatio || 1, 2);\n  const r = canvas.getBoundingClientRect();\n  canvas.width = Math.round(r.width * dpr);\n  canvas.height = Math.round(r.height * dpr);\n  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);\n}\nnew ResizeObserver(resize).observe(canvas);\nfunction frame(t) {\n  const { width, height } = canvas.getBoundingClientRect();\n  ctx.clearRect(0, 0, width, height);\n  // draw using CSS pixel coordinates\n  requestAnimationFrame(frame);\n}\nrequestAnimationFrame(frame);" },
  { id: "reveal", title: "IntersectionObserver reveal", lang: "js", code: "const io = new IntersectionObserver((entries) => {\n  for (const entry of entries) {\n    if (entry.isIntersecting) {\n      entry.target.classList.add(\"visible\");\n      io.unobserve(entry.target);\n    }\n  }\n}, { threshold: 0.15 });\ndocument.querySelectorAll(\".reveal\").forEach((el) => io.observe(el));" },
  { id: "glass", title: "Glass surface + tokens", lang: "css", code: ".glass-card {\n  background: linear-gradient(160deg, rgba(255,255,255,.07), rgba(255,255,255,.02));\n  border: 1px solid rgba(255,255,255,.1);\n  border-radius: 20px;\n  backdrop-filter: blur(20px) saturate(160%);\n  -webkit-backdrop-filter: blur(20px) saturate(160%);\n  box-shadow: 0 1px 0 rgba(255,255,255,.06) inset, 0 24px 48px -24px rgba(0,0,0,.7);\n}" },
  { id: "safegrid", title: "Responsive auto-grid", lang: "css", code: ".auto-grid {\n  display: grid;\n  grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));\n  gap: clamp(12px, 2.5vw, 24px);\n  padding: clamp(14px, 3vw, 32px);\n  padding-bottom: calc(clamp(14px, 3vw, 32px) + env(safe-area-inset-bottom));\n}" },
  { id: "motion", title: "Reduced-motion transition", lang: "css", code: ".pressable {\n  transition: transform .16s cubic-bezier(.22,1,.36,1), box-shadow .2s ease;\n  touch-action: manipulation;\n  -webkit-tap-highlight-color: transparent;\n}\n.pressable:active { transform: scale(.97); }\n@media (prefers-reduced-motion: reduce) {\n  .pressable { transition: none; }\n}" },
  { id: "component", title: "Preact component (ESM)", lang: "jsx", code: "import { h, render } from \"https://esm.sh/preact\";\nimport { useState } from \"https://esm.sh/preact/hooks\";\n\nfunction Counter() {\n  const [count, setCount] = useState(0);\n  return (\n    <button class=\"btn\" onClick={() => setCount(count + 1)}>\n      Count: {count}\n    </button>\n  );\n}\n\nrender(<Counter />, document.getElementById(\"app\"));" },
  { id: "unit", title: "Unit test (app_test)", lang: "js", code: "describe(\"math\", () => {\n  it(\"adds numbers\", () => {\n    expect(1 + 2).toBe(3);\n  });\n\n  it(\"handles empty input\", () => {\n    expect([].length).toBe(0);\n  });\n});" },
  { id: "dialog", title: "Accessible modal open/close", lang: "js", code: "function openDialog(dialog) {\n  if (dialog.open) return;\n  dialog.showModal();\n  const onKey = (e) => { if (e.key === \"Escape\") dialog.close(); };\n  dialog.addEventListener(\"keydown\", onKey);\n  dialog.addEventListener(\"click\", (e) => { if (e.target === dialog) dialog.close(); });\n  dialog.addEventListener(\"close\", () => dialog.removeEventListener(\"keydown\", onKey), { once: true });\n}" },
];

const AI_RECIPES = [
  { id: "tests", title: "Write & run tests", desc: "Unit + UI tests via app_test", icon: "check", send: true, prompt: "Write thorough tests for this workspace app: unit tests in tests/*.test.js for pure logic and a browser UI flow in tests/app.test.json using app_test steps ({click}, {type}, {expect}, {wait_for}). Then run app_test {all: true} and fix every failure until all tests pass." },
  { id: "mobile", title: "Mobile-first pass", desc: "Touch targets, safe-area, dvh", icon: "sliders", send: true, prompt: "Audit this workspace app for mobile usability and upgrade it: 44px+ touch targets, safe-area-inset padding, 100dvh layout, no horizontal overflow at 360px, inputs at 16px+ to prevent iOS zoom, touch-friendly gestures, and responsive breakpoints. Apply the edits with fs_patch and verify with app_debug." },
  { id: "a11y", title: "Accessibility audit", desc: "ARIA, focus, contrast, keyboard", icon: "eye", prompt: "Audit this workspace app for accessibility (WCAG 2.2 AA): semantic landmarks, labels on every control, visible :focus-visible states, keyboard navigation, focus trapping in modals, color contrast, and prefers-reduced-motion. Fix every issue with fs_patch and summarize the changes." },
  { id: "perf", title: "Performance pass", desc: "Rendering, layout thrash, load", icon: "pulse", prompt: "Profile and optimize this workspace app's performance: eliminate layout thrashing, debounce expensive handlers, lazy-load non-critical work, avoid unnecessary re-renders, respect devicePixelRatio caps on canvas, and pause animations when document.hidden. Apply fixes with fs_patch." },
  { id: "polish", title: "Visual & motion polish", desc: "Micro-interactions, depth, type", icon: "sparkles", prompt: "Elevate this workspace app's visual design to flagship quality: cohesive design tokens, refined typography scale, layered glass/surface depth, purposeful micro-interactions, empty/loading/error states, and reduced-motion fallbacks — without breaking existing functionality." },
  { id: "pwa", title: "Offline & persistence", desc: "Local state, export/import, PWA", icon: "save", prompt: "Make this workspace app resilient offline: persist user state safely in localStorage with schema versioning and migration, add JSON export/import, handle storage quota errors gracefully, and add a web app manifest if appropriate." },
  { id: "security", title: "Security review", desc: "XSS, injection, unsafe HTML", icon: "bug", prompt: "Security-review this workspace: find any XSS sinks (innerHTML/outerHTML/document.write/eval), unsafe URL handling, injection risks, prototype pollution, or exposed secrets. Replace unsafe patterns with safe DOM/text APIs and validation using fs_patch." },
  { id: "refactor", title: "Refactor open file", desc: "Clean structure, no behavior change", icon: "braces", file: true, prompt: "Refactor for clarity and maintainability: extract cohesive functions/components, remove dead code and duplication, improve naming and error handling, while preserving exact external behavior. Run ws_check afterwards." },
  { id: "types", title: "Add TypeScript types", desc: "Convert JS module to typed TS", icon: "file", file: true, prompt: "Convert this JavaScript file to strict, idiomatic TypeScript (rename to .ts and update imports): precise interfaces/types for data and function signatures, no `any` unless unavoidable, and verify with ws_check." },
  { id: "explain", title: "Explain architecture", desc: "Map data flow & file roles", icon: "book", prompt: "Read the workspace and explain its architecture concisely: entry point, file responsibilities, state/data flow, external dependencies, and the riskiest spots to change next." },
  { id: "readme", title: "Generate README & docs", desc: "Setup, API, file map", icon: "file", prompt: "Generate a polished README.md for this workspace from the actual code: what it does, features, file structure, how to run/develop locally, keyboard shortcuts, browser support, and extension points. Write it with fs_write." },
  { id: "bugs", title: "Hunt edge-case bugs", desc: "Null states, races, bad input", icon: "search", file: true, prompt: "Hunt for real bugs in this code: null/undefined access, async race conditions, event listener leaks, off-by-one errors, invalid input, and storage failures. Fix each confirmed bug with fs_patch and verify with ws_check." },
  { id: "feature", title: "Add a feature", desc: "Describe what to add next", icon: "plus", prompt: "Add this feature to the workspace app (keep the existing design language and verify with app_debug after implementing): " },
  { id: "commit", title: "Commit message", desc: "Conventional commit from diff", icon: "git", prompt: "Review the current workspace files and recent changes, then write a crisp Conventional Commit message (type(scope): summary + concise bullet body of what changed and why)." },
];

