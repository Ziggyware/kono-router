// Chat-settings revamp acceptance tests (Packet C — tests FIRST).
// Covers: per-component mode customization — components discovered from the
// generated code index (component-map.json, emitted by `deno task index`),
// served at GET /component-map.json; active-component detection from the
// message / open workspace file / recent tool calls; the OVERRIDE merge rule
// (component modes replace global modes for the turn, never union); the
// server log carrying the active component; the panel section; ceilings.
//
// Run: deno test --unstable-kv -A tests/chat_settings_packet_c_test.ts
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { createRequire } from "node:module";
import vm from "node:vm";
import { app } from "../main.ts";
import { turnLogLine } from "../routes/chat/turn-meta.ts";

const read = (rel: string) => Deno.readTextFile(new URL("../" + rel, import.meta.url));
const html = await read("index.html");
const taskModesSrc = await read("ui/task-modes.js");
const componentsSrc = await read("ui/task-modes-components.js").catch(() => "");
const chatRenderSettingsSrc = await read("ui/chat-render-settings.js");
const completeSrc = await read("ui/chat-complete.js");
const codeIndexMd = await read("CODE_INDEX.md");

const COMPONENT_MAP = {
  fingerprint: "test-fingerprint",
  features: [
    { id: "chat-completions", title: "Chat Completions & Streaming", files: ["routes/chat/setup.ts", "routes/chat/idle.ts", "ui/chat-complete.js"] },
    { id: "tool-plane-core", title: "Tool Plane Core", files: ["routes/tools.ts", "tool-plane/execute.ts"] },
    { id: "routing-mesh", title: "Routing Mesh", files: ["catalog-sync.ts"] },
  ],
  fileFeatures: {
    "routes/chat/setup.ts": ["chat-completions"],
    "routes/chat/idle.ts": ["chat-completions"],
    "ui/chat-complete.js": ["chat-completions"],
    "routes/tools.ts": ["tool-plane-core"],
    "tool-plane/execute.ts": ["tool-plane-core"],
    "catalog-sync.ts": ["routing-mesh", "shared-contracts"],
  },
};

// ---- the generated component map: discovered, not hand-typed ----

Deno.test("packet C: component-map.json is generated from the index and covers the repo", async () => {
  const raw = await read("component-map.json");
  const map = JSON.parse(raw) as {
    fingerprint: string;
    features: { id: string; title: string; files: string[] }[];
    fileFeatures: Record<string, string[]>;
  };
  assert(typeof map.fingerprint === "string" && map.fingerprint.length > 0, "map carries a fingerprint");
  const mdFp = /fingerprint: ([0-9a-f]+)/.exec(codeIndexMd)?.[1];
  assertEquals(map.fingerprint, mdFp, "component-map fingerprint must match CODE_INDEX.md (regenerate with `deno task index`)");
  assertEquals(map.features.length, 22, "one component per index feature");
  for (const f of map.features) {
    assert(typeof f.id === "string" && f.id.length > 0, "feature needs an id");
    assert(typeof f.title === "string" && f.title.length > 0, `feature ${f.id} needs a title`);
    assert(Array.isArray(f.files) && f.files.length > 0, `feature ${f.id} needs files`);
  }
  assert((map.fileFeatures["routes/chat/setup.ts"] ?? []).includes("chat-completions"),
    "routes/chat/setup.ts must map to chat-completions");
  assertEquals(map.fileFeatures["catalog-sync.ts"]?.[0], "routing-mesh",
    "a multi-feature file maps to its first feature");
});

Deno.test("packet C: GET /component-map.json serves the generated map", async () => {
  const res = await app.request("/component-map.json");
  assertEquals(res.status, 200, `expected 200, got ${res.status}`);
  assertStringIncludes(res.headers.get("content-type") ?? "", "application/json");
  const map = await res.json() as { features: { id: string; title: string }[]; fileFeatures: Record<string, string[]> };
  assertEquals(map.features.length, 22, "22 features");
  const chat = map.features.find((f) => f.id === "chat-completions");
  assert(chat && chat.title.length > 0, "chat-completions has a title");
  assert((map.fileFeatures["routes/chat/setup.ts"] ?? []).includes("chat-completions"), "setup.ts maps");
});

// ---- pure component core (node:vm over the real ui files) ----

function componentsVm() {
  const store = new Map<string, unknown>();
  const ctx = vm.createContext({
    $: () => null,
    document: undefined,
    store: {
      get: (k: string, d: unknown) => (store.has(k) ? store.get(k) : d),
      set: (k: string, v: unknown) => void store.set(k, v),
      del: (k: string) => void store.delete(k),
    },
    console,
  });
  vm.runInContext(taskModesSrc + "\n;globalThis.__tm = { TASK_MODES, mergeModes, deriveSettings, normalizeModes };", ctx, { filename: "ui/task-modes.js" });
  vm.runInContext(
    componentsSrc +
      "\n;globalThis.__tmc = { normalizeComponentModes, componentForPath, extractPathsFromText, toolCallPaths, detectActiveComponent, readComponentModes, setComponentModes, clearComponentModes, effectiveModesForTurn, componentTitle, getComponentMapSync };",
    ctx,
    { filename: "ui/task-modes-components.js" },
  );
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
  const tmc = (ctx as unknown as { __tmc: Record<string, (...a: never[]) => unknown> }).__tmc;
  const call = (name: string) => (...args: unknown[]) => plain((tmc[name] as (...a: unknown[]) => unknown)(...args));
  return {
    store,
    normalizeComponentModes: call("normalizeComponentModes"),
    componentForPath: call("componentForPath"),
    extractPathsFromText: call("extractPathsFromText"),
    toolCallPaths: call("toolCallPaths"),
    detectActiveComponent: call("detectActiveComponent"),
    readComponentModes: call("readComponentModes"),
    setComponentModes: call("setComponentModes"),
    clearComponentModes: call("clearComponentModes"),
    effectiveModesForTurn: call("effectiveModesForTurn"),
    componentTitle: call("componentTitle"),
  };
}

Deno.test("packet C: normalizeComponentModes drops unknown features and modes", () => {
  const t = componentsVm();
  const featureIds = ["chat-completions", "tool-plane-core"];
  assertEquals(t.normalizeComponentModes({
    "chat-completions": ["find", "fix"],
    "tool-plane-core": ["secure", "bogus-mode"],
    "not-a-feature": ["build"],
    "routing-mesh": [],
  }, featureIds), { "chat-completions": ["find", "fix"], "tool-plane-core": ["secure"] });
  assertEquals(t.normalizeComponentModes(null, featureIds), {});
  assertEquals(t.normalizeComponentModes({ "chat-completions": ["find", "find", "fix"] }, featureIds),
    { "chat-completions": ["find", "fix"] }, "duplicate modes dedupe");
});

Deno.test("packet C: componentForPath maps exact, prefix, and unknown paths", () => {
  const t = componentsVm();
  assertEquals(t.componentForPath("routes/chat/setup.ts", COMPONENT_MAP), "chat-completions", "exact match");
  assertEquals(t.componentForPath("catalog-sync.ts", COMPONENT_MAP), "routing-mesh", "first feature wins for multi-feature files");
  assertEquals(t.componentForPath("routes/chat/turn-meta.ts", COMPONENT_MAP), "chat-completions",
    "unlisted file under a listed directory maps by longest prefix");
  assertEquals(t.componentForPath("routes/chat/deep/nested/file.ts", COMPONENT_MAP), "chat-completions",
    "deeper unlisted paths still map by prefix");
  assertEquals(t.componentForPath("./routes/chat/setup.ts", COMPONENT_MAP), "chat-completions", "leading ./ is stripped");
  assertEquals(t.componentForPath("/routes/chat/setup.ts", COMPONENT_MAP), "chat-completions", "leading / is stripped");
  assertEquals(t.componentForPath("routes\\chat\\setup.ts", COMPONENT_MAP), "chat-completions", "backslashes normalize");
  assertEquals(t.componentForPath("docs/unknown.md", COMPONENT_MAP), null, "no prefix match → null, never a guess");
  assertEquals(t.componentForPath("", COMPONENT_MAP), null, "empty path → null");
  assertEquals(t.componentForPath("routes/chat/setup.ts", null), null, "no map → null");
});

Deno.test("packet C: extractPathsFromText finds repo paths in prose, ignores bare names", () => {
  const t = componentsVm();
  assertEquals(t.extractPathsFromText("fix the bug in `routes/chat/setup.ts` please"),
    ["routes/chat/setup.ts"], "backticked path");
  assertEquals(t.extractPathsFromText("see routes/chat/setup.ts:123 and ui/chat-complete.js"),
    ["routes/chat/setup.ts", "ui/chat-complete.js"], "line suffix stripped, order kept");
  assertEquals(t.extractPathsFromText("the chat component is slow"), [], "prose without a path finds nothing");
  assertEquals(t.extractPathsFromText("see setup.ts for details"), [], "a bare filename is not a repo path");
  assertEquals(t.extractPathsFromText("routes/chat/setup.ts and routes/chat/setup.ts again"),
    ["routes/chat/setup.ts"], "duplicates dedupe, first order kept");
});

Deno.test("packet C: toolCallPaths extracts file args from tool calls", () => {
  const t = componentsVm();
  const calls = [
    { function: { name: "fs_read", arguments: JSON.stringify({ path: "routes/tools.ts" }) } },
    { function: { name: "fs_patch", arguments: JSON.stringify({ path: "ui/chat-complete.js", patch: "@@ -1 +1 @@" }) } },
    { function: { name: "calculate", arguments: JSON.stringify({ expression: "1+1" }) } },
    { function: { name: "fs_read", arguments: "{not json" } },
  ];
  assertEquals(t.toolCallPaths(calls), ["routes/tools.ts", "ui/chat-complete.js"],
    "path args in order; non-path calls and malformed JSON skipped");
  assertEquals(t.toolCallPaths([]), [], "no calls → no paths");
});

Deno.test("packet C: detectActiveComponent ranks message > active file > tool calls", () => {
  const t = componentsVm();
  const base = { map: COMPONENT_MAP, messageText: "", activeFile: null as string | null, toolCalls: [] as unknown[] };
  assertEquals(t.detectActiveComponent({ ...base, messageText: "fix routes/tools.ts" }), "tool-plane-core", "message mention wins");
  assertEquals(t.detectActiveComponent({
    ...base,
    messageText: "fix routes/tools.ts",
    activeFile: "routes/chat/setup.ts",
    toolCalls: [{ function: { name: "fs_read", arguments: JSON.stringify({ path: "catalog-sync.ts" }) } }],
  }), "tool-plane-core", "message beats active file and tool calls");
  assertEquals(t.detectActiveComponent({ ...base, activeFile: "routes/chat/setup.ts" }), "chat-completions", "active file next");
  assertEquals(t.detectActiveComponent({
    ...base,
    toolCalls: [{ function: { name: "fs_read", arguments: JSON.stringify({ path: "routes/tools.ts" }) } }],
  }), "tool-plane-core", "tool calls last");
  assertEquals(t.detectActiveComponent({
    ...base, messageText: "fix docs/unknown.md", activeFile: "routes/chat/setup.ts",
  }), "chat-completions", "an unmappable mention falls through to the next signal");
  assertEquals(t.detectActiveComponent(base), null, "no signal → null, never a guess");
  assertEquals(t.detectActiveComponent({ ...base, map: null }), null, "no map → null");
});

// ---- the override merge rule ----

Deno.test("packet C: component modes OVERRIDE global modes for the turn, never union", () => {
  const t = componentsVm();
  // Global Expand/Build (full tools) + component Find bugs (read-only):
  // the turn must be read-only — the component assignment replaces the
  // global modes outright. A union would have lifted read-only.
  assertEquals(t.effectiveModesForTurn({
    globalModes: ["build"],
    componentModes: { "chat-completions": ["find"] },
    component: "chat-completions",
  }), { modes: ["find"], component: "chat-completions" });
  // No assignment on the detected component → globals apply.
  assertEquals(t.effectiveModesForTurn({
    globalModes: ["build"],
    componentModes: { "tool-plane-core": ["secure"] },
    component: "chat-completions",
  }), { modes: ["build"], component: null });
  // No component detected → globals apply.
  assertEquals(t.effectiveModesForTurn({
    globalModes: ["build", "tests"],
    componentModes: { "chat-completions": ["find"] },
    component: null,
  }), { modes: ["build", "tests"], component: null });
  // Multi-select combination semantics survive inside a component:
  // find + fix → full tools, strictest verify, deepest work style.
  const eff = t.effectiveModesForTurn({
    globalModes: ["build"],
    componentModes: { "chat-completions": ["find", "fix"] },
    component: "chat-completions",
  }) as { modes: string[]; component: string | null };
  assertEquals(eff.modes, ["find", "fix"]);
  assertEquals(t.componentTitle(COMPONENT_MAP, "chat-completions"), "Chat Completions & Streaming");
  assertEquals(t.componentTitle(COMPONENT_MAP, "nope"), "nope", "unknown feature falls back to its id");
});

Deno.test("packet C: a read-only component assignment yields the restricted tool set", () => {
  const t = componentsVm();
  // End-to-end through the real derivation: component [find] must derive
  // readonly tools even though the globals are [build] (full tools).
  const ctx = vm.createContext({
    $: () => null,
    document: undefined,
    store: { get: () => null, set: () => true, del: () => {} },
    console,
  });
  vm.runInContext(taskModesSrc, ctx, { filename: "ui/task-modes.js" });
  vm.runInContext(componentsSrc, ctx, { filename: "ui/task-modes-components.js" });
  const out = JSON.parse(JSON.stringify(vm.runInContext(
    `(() => { const eff = effectiveModesForTurn({ globalModes: ["build"], componentModes: { "chat-completions": ["find"] }, component: "chat-completions" }); const d = deriveSettings(eff.modes, {}, undefined, { componentLabel: componentTitle(${JSON.stringify(COMPONENT_MAP)}, "chat-completions") }); return { modes: d.modes, tools: d.tools, toolNames: d.toolNames, gate: d.gate, summary: d.summary }; })()`,
    ctx,
  ))) as { modes: string[]; tools: string; toolNames: string[] | null; gate: string; summary: string };
  assertEquals(out.modes, ["find"]);
  assertEquals(out.tools, "readonly");
  assert(Array.isArray(out.toolNames) && out.toolNames.length > 0, "read-only component turn sends the restricted tool list");
  assert(!out.toolNames.includes("fs_write"), "fs_write must not be in a read-only component turn");
  assertEquals(out.gate, "off", "read-only forces the gate off");
  assertStringIncludes(out.summary, "Component: Chat Completions & Streaming", `summary must name the component: ${out.summary}`);
});

Deno.test("packet C: deriveSettings with a component label names the component in the summary", () => {
  const ctx = vm.createContext({
    $: () => null,
    document: undefined,
    store: { get: () => null, set: () => true, del: () => {} },
    console,
  });
  vm.runInContext(taskModesSrc, ctx, { filename: "ui/task-modes.js" });
  vm.runInContext(componentsSrc, ctx, { filename: "ui/task-modes-components.js" });
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as Record<string, unknown>;
  const withComp = plain(vm.runInContext(`deriveSettings(["build"], {}, undefined, { componentLabel: "Chat Completions & Streaming" })`, ctx));
  assertStringIncludes(String(withComp.summary), "Component: Chat Completions & Streaming");
  const without = plain(vm.runInContext(`deriveSettings(["build"])`, ctx));
  assert(!String(without.summary).includes("Component:"), "no component label → no component text in the summary");
});

// ---- server logging ----

Deno.test("packet C: turnLogLine carries the active component", () => {
  const base = {
    modes: ["find"], rounds: 64, gate: "off", gateRounds: 0, continueOn: true,
    tools: 42, readonly: true, preamble: true, rag: true, tests: 0,
    hasVerifier: false, compute: "single", traceId: "abc123",
  };
  assertStringIncludes(turnLogLine({ ...base, component: "chat-completions" }), "component=chat-completions");
  assertStringIncludes(turnLogLine(base), "component=none", "no component must read component=none, never blank");
});

Deno.test("packet C: setup.ts accepts kono_component and logs it", async () => {
  const setupSrc = await read("routes/chat/setup.ts");
  assert(/kono_component/.test(setupSrc), "setup.ts must read body.kono_component");
  assert(/"kono\.component"/.test(setupSrc), "setup.ts must set the kono.component trace attr");
  assert(/component/.test(setupSrc), "setup.ts must pass the component to the turn log");
});

// ---- send path + ceilings ----

Deno.test("packet C: generationSettings uses the effective component modes", () => {
  assert(/detectActiveComponent/.test(chatRenderSettingsSrc),
    "generationSettings must detect the active component");
  assert(/effectiveModesForTurn/.test(chatRenderSettingsSrc),
    "generationSettings must resolve effective modes through the override rule");
  assert(/componentLabel/.test(chatRenderSettingsSrc),
    "generationSettings must label the derived summary with the component");
  assert(/readComponentModes/.test(chatRenderSettingsSrc),
    "generationSettings must read the stored per-component assignments");
});

Deno.test("packet C: chat-complete.js sends kono_component and stays under the ceiling", () => {
  assert(/kono_component/.test(completeSrc), "complete() must send kono_component with the request");
  const bytes = new TextEncoder().encode(completeSrc).length;
  assert(bytes < 24000, `chat-complete.js is ${bytes} B — over the 24 KB ceiling; split it before growing it`);
});

Deno.test("packet C: task-modes files stay under the ceiling and the components module is a bundle slice", async () => {
  const tm = new TextEncoder().encode(taskModesSrc).length;
  assert(tm < 24000, `ui/task-modes.js is ${tm} B — over the 24 KB ceiling`);
  const tmc = new TextEncoder().encode(componentsSrc).length;
  assert(tmc > 0, "ui/task-modes-components.js must exist");
  assert(tmc < 24000, `ui/task-modes-components.js is ${tmc} B — over the 24 KB ceiling`);
  const order = [...html.matchAll(/<script\s+src="\/(ui\/[A-Za-z0-9_-]+\.js)"><\/script>/g)].map((m) => m[1]);
  const tmIdx = order.indexOf("ui/task-modes.js");
  assert(tmIdx >= 0, "task-modes.js must be loaded by index.html");
  assertEquals(order[tmIdx + 1], "ui/task-modes-components.js",
    "task-modes-components.js must load immediately after task-modes.js so it joins the task-modes bundle");
});

// ---- panel markup ----

Deno.test("packet C: panel has a per-component section stating the override rule", () => {
  for (const id of ["component-select", "component-mode-picker", "component-mode-summary", "component-assignments", "component-active-hint"]) {
    assert(html.includes(`id="${id}"`), `index.html must contain #${id}`);
  }
  assertStringIncludes(html, "its modes apply instead of the global modes",
    "the panel must state the override rule in plain words");
  assert(html.includes("Modes per component"), "the section must be titled 'Modes per component'");
});

// ---- JSDOM harness: the real panel + real UI slices ----

let jsdom: any = null;
try {
  jsdom = createRequire("/tmp/tools/package.json")("jsdom");
} catch {
  try { jsdom = createRequire(import.meta.url)("jsdom"); } catch { /* optional local dep */ }
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

const UI_SLICES = [
  "ui/config.js",
  "ui/timing-settings.js",
  "ui/preferences.js",
  "ui/core.js",
  "ui/task-modes.js",
  "ui/task-modes-components.js",
  "ui/chat.js",
  "ui/chat-persistence.js",
  "ui/chat-render.js",
  "ui/chat-render-timeline.js",
  "ui/chat-render-timeline-live.js",
  "ui/chat-render-tools.js",
  "ui/chat-render-diff.js",
  "ui/chat-render-settings.js",
  "ui/chat-deadlines.js",
  "ui/models.js",
  "ui/models-budget.js",
  "ui/models-picker.js",
  "ui/preferences-view.js",
];

async function makeComponentHarness() {
  const { JSDOM } = jsdom;
  const dom = new JSDOM(html, { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  const { TextEncoder, TextDecoder } = await import("node:util");
  w.TextEncoder = TextEncoder;
  w.TextDecoder = TextDecoder;
  w.Response = globalThis.Response;
  w.Request = globalThis.Request;
  w.Headers = globalThis.Headers;
  w.AbortController = globalThis.AbortController;
  w.AbortSignal = globalThis.AbortSignal;
  if (!w.crypto?.randomUUID) Object.defineProperty(w, "crypto", { value: globalThis.crypto, configurable: true });
  w.matchMedia = () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.Element.prototype.scrollIntoView = function () {};
  w.fetch = async (url: string) => {
    if (String(url).includes("component-map.json")) {
      return new Response(JSON.stringify(COMPONENT_MAP), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const ctx = dom.getInternalVMContext();
  for (const p of UI_SLICES) {
    const src = await read(p);
    vm.runInContext(src, ctx, { filename: p });
  }
  // The components module fetches the map on init; let the microtask run.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  const run = (expr: string) => vm.runInContext(expr, ctx);
  const doc = w.document;
  const close = () => dom.window.close();
  return { dom, w, ctx, run, doc, close };
}

testUi("packet C panel: component select populates, modes persist per component", async () => {
  const h = await makeComponentHarness();
  try {
    const select = h.doc.querySelector("#component-select") as any;
    assert(select, "#component-select must exist");
    const options = [...select.querySelectorAll("option")].map((o: any) => o.value);
    for (const id of ["chat-completions", "tool-plane-core", "routing-mesh"]) {
      assert(options.includes(id), `component select must list ${id}`);
    }
    // Pick chat-completions and assign Find bugs + Fix bugs.
    select.value = "chat-completions";
    select.dispatchEvent(new h.w.Event("change", { bubbles: true }));
    const picker = h.doc.querySelector("#component-mode-picker") as any;
    const click = (mode: string) => {
      const btn = picker.querySelector(`button[data-component-mode="${mode}"]`);
      assert(btn, `component picker must have a ${mode} button`);
      btn.dispatchEvent(new h.w.Event("click", { bubbles: true }));
    };
    click("find");
    click("fix");
    const stored = JSON.parse(h.w.localStorage.getItem("nk.componentModes") ?? "null") as Record<string, string[]> | null;
    assertEquals(stored?.["chat-completions"], ["find", "fix"], "assignment must persist in the store");
    const summary = (h.doc.querySelector("#component-mode-summary") as any)?.textContent ?? "";
    assert(summary.includes("Find bugs") && summary.includes("Fix bugs"), `summary must show the assignment, got: ${summary}`);
    // Switching components keeps each assignment separate.
    select.value = "tool-plane-core";
    select.dispatchEvent(new h.w.Event("change", { bubbles: true }));
    const coreSummary = (h.doc.querySelector("#component-mode-summary") as any)?.textContent ?? "";
    assert(coreSummary.includes("global modes"), `an unassigned component must say it uses global modes, got: ${coreSummary}`);
    // Back to chat-completions: the assignment is still there.
    select.value = "chat-completions";
    select.dispatchEvent(new h.w.Event("change", { bubbles: true }));
    const back = (h.doc.querySelector("#component-mode-summary") as any)?.textContent ?? "";
    assert(back.includes("Find bugs"), `assignment must survive switching away and back, got: ${back}`);
    // The assignments list shows the one assigned component.
    const list = (h.doc.querySelector("#component-assignments") as any)?.textContent ?? "";
    assert(list.includes("Chat Completions"), `assignments list must name the assigned component, got: ${list}`);
  } finally {
    h.close();
  }
});

testUi("packet C send path: a message about a component uses that component's modes", async () => {
  const h = await makeComponentHarness();
  try {
    // Seed the assignment + the conversation: the user message names a
    // chat-completions file while the globals are Expand/Build.
    h.run(`store.set("componentModes", { "chat-completions": ["find"] })`);
    h.run(`store.set("modes", ["build"])`);
    h.run(`conv.messages.push({ role: "user", content: "fix the stall in routes/chat/setup.ts", _m: { created: Date.now() } })`);
    const out = JSON.parse(JSON.stringify(h.run(`generationSettings()`))) as {
      modes: string[]; component: string | null; componentLabel: string | null;
      tools: string; toolNames: string[] | null; gate: string; summary: string;
    };
    assertEquals(out.component, "chat-completions", `active component must be chat-completions, got ${out.component}`);
    assertEquals(out.modes, ["find"], "component modes replace the globals for this turn");
    assertEquals(out.tools, "readonly", "a read-only component turn must derive readonly tools");
    assert(Array.isArray(out.toolNames) && !out.toolNames.includes("fs_write"), "fs_write must not be declared");
    assertEquals(out.gate, "off", "read-only forces the gate off");
    assertStringIncludes(out.summary, "Component: Chat Completions & Streaming");
    // A message about nothing in the map falls back to the globals.
    h.run(`conv.messages.push({ role: "user", content: "how does routing work in general", _m: { created: Date.now() } })`);
    const out2 = JSON.parse(JSON.stringify(h.run(`generationSettings()`))) as { modes: string[]; component: string | null };
    assertEquals(out2.component, null, "no mappable path → no component");
    assertEquals(out2.modes, ["build"], "no component → global modes apply");
  } finally {
    h.close();
  }
});
