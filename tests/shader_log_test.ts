// Shader compile/link logs as `file(line): error: msg` + context, the frame-side
// capture that feeds them, and the other console error classes (network,
// rejections, canvas readbacks), plus the three.js / #version static checks.
import { checkProject } from "../toolbox/check.ts";
import { toolPreamble, WEBGL_PRACTICE } from "../tool-plane/projections.ts";

function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }
const read = (p: string) => Deno.readTextFile(new URL(`../${p}`, import.meta.url));

// deno-lint-ignore no-explicit-any
async function loadShl(): Promise<any> {
  return new Function(`${await read("ui/shader-log.js")}; return { shlParseLog, shlLocate, shlContext, shlHint, shlEntries };`)();
}
// deno-lint-ignore no-explicit-any
async function loadConsole(): Promise<any> {
  const src = `${await read("ui/shader-log.js")}\n${await read("ui/console-dedupe.js")}\n`;
  return new Function("wsp", `${src}; return { wspExpandConsole, wspConsoleKey, wspConsoleHint, wspShaderLocate };`)({ cache: new Map() });
}

const FRAG = [
  "#version 300 es", "precision highp float;", "in vec3 vN;", "out vec4 fragColor;", "void main() {",
  "  float d = max(dot(normalize(vN), vec3(0.0, 1.0, 0.0)), 0.0);", "  vec3 c = normal * d;", "  fragColor = vec4(c, 1.0);", "}",
].join("\n");

Deno.test("shader log: ANGLE, NVIDIA and Mesa line formats parse, warnings keep their level", async () => {
  const { shlParseLog } = await loadShl();
  const a = shlParseLog("ERROR: 0:7: 'normal' : undeclared identifier\nWARNING: 0:3: 'x' : unused\nERROR: 1 compilation errors.  No code generated.\n");
  assert(a.length === 2 && a[0].line === 7 && a[0].level === "error" && a[1].level === "warning", JSON.stringify(a));
  const n = shlParseLog('0(12) : error C1008: undefined variable "x"\n0(14) : warning C7050: "y" might be used before being set');
  assert(n[0].line === 12 && n[0].message.includes("C1008") && n[1].level === "warning" && n[1].line === 14, JSON.stringify(n));
  const m = shlParseLog("0:9(5): error: 'z' undeclared");
  assert(m[0].line === 9 && m[0].level === "error", JSON.stringify(m));
  const link = shlParseLog("ERROR: Varyings with the same name but different type, or statically used varyings in fragment shader are not declared in vertex shader: vUv\n");
  assert(link[0].line === 0 && /vUv/.test(link[0].message), JSON.stringify(link));
});

Deno.test("shader log: file(line): message, then three lines ending on the offending one", async () => {
  const { shlEntries } = await loadShl();
  const files = new Map([["shaders/lit.frag", { content: FRAG }]]);
  const [e] = shlEntries({ stage: "fragment", source: FRAG, log: "ERROR: 0:7: 'normal' : undeclared identifier\nERROR: 0:7: '*' : wrong operand types\n" }, files);
  const lines = e.text.split("\n");
  assert(lines[0] === "shaders/lit.frag(7): error: 'normal' : undeclared identifier", lines[0]);
  assert(lines[1] === "shaders/lit.frag(7): error: '*' : wrong operand types", `same line = one block: ${lines[1]}`);
  assert(/^ {2}5 \| void main\(\) \{$/.test(lines[2]) && /^ {2}6 \| {3}float d/.test(lines[3]) && /^> 7 \| {3}vec3 c = normal \* d;$/.test(lines[4]), lines.slice(2, 5).join("|"));
  assert(lines.length === 6 && /^ {2}hint: /.test(lines[5]), `3 context lines + hint: ${lines.length}`);
  assert(e.level === "error" && e.kind === "shader" && e.loc.path === "shaders/lit.frag" && e.loc.line === 7 && e.shaderFmt, JSON.stringify(e));
});

Deno.test("shader log: a warning stays a warning and file lines map through a template literal", async () => {
  const { shlEntries } = await loadShl();
  const js = "const SRC = `" + FRAG + "`;\nexport default SRC;\n";
  const files = new Map([["src/shaders.js", { content: "// shaders\n" + js }]]);
  const [w] = shlEntries({ stage: "fragment", source: FRAG, log: "WARNING: 0:6: 'max' : unused" }, files);
  assert(w.level === "warn", w.level);
  assert(w.text.startsWith("src/shaders.js(7): warning: 'max' : unused"), w.text);
  assert(w.text.includes("> 7 |   float d"), "context numbers are FILE lines, not shader lines:\n" + w.text);
});

Deno.test("shader log: runtime-assembled source (prefix, ${} includes) is found by line text", async () => {
  const { shlLocate } = await loadShl();
  const file = "const body = `\n  vec3 c = normal * d;\n  fragColor = vec4(c, 1.0);\n`;\nconst src = '#version 300 es\\n' + head + body;\n";
  const src = "#version 300 es\nprecision highp float;\nvec3 c = normal * d;\n  fragColor = vec4(c, 1.0);\n";
  const hit = shlLocate(src.replace("vec3 c", "  vec3 c"), 3, new Map([["a.js", file]]));
  assert(hit && hit.path === "a.js" && hit.line === 2, JSON.stringify(hit));
  assert(shlLocate("void main() {}\n", 1, new Map([["a.js", file]])) === null, "no match -> null, not a guess");
});

Deno.test("shader log: unmatched source falls back to <stage shader>(line) with its own context", async () => {
  const { shlEntries } = await loadShl();
  const [e] = shlEntries({ stage: "vertex", source: "#version 300 es\nin vec4 p;\nvoid main(){ gl_Position = p }", log: "ERROR: 0:3: '}' : syntax error" }, new Map());
  assert(e.text.startsWith("<vertex shader>(3): error: '}' : syntax error"), e.text);
  assert(e.text.includes("> 3 | void main(){ gl_Position = p }") && e.loc === undefined, e.text);
  const link = shlEntries({ stage: "program", label: "<shader program link>", source: "", log: "ERROR: Varyings with the same name: vUv" }, new Map());
  assert(link[0].text.startsWith("<shader program link>: error:"), link[0].text);
});

Deno.test("shader log: hints for the costly mistakes", async () => {
  const { shlHint } = await loadShl();
  assert(/first characters|very first/.test(shlHint("'#version' : #version directive must occur on the first line of the shader", "", "fragment")), "#version first");
  assert(/out vec4/.test(shlHint("'gl_FragColor' : undeclared identifier", "#version 300 es\n", "fragment")), "gl_FragColor in ES 3.00");
  assert(/texture\(\)/.test(shlHint("'texture2D' : no matching overloaded function found", "#version 300 es\n", "fragment")), "texture2D");
  assert(shlHint("'foo' : undeclared identifier", "", "fragment") === "", "no hint when nothing specific is known");
});

Deno.test("console: frame payloads expand into formatted shader entries and dedupe by text", async () => {
  const c = await loadConsole();
  const d = { level: "error", kind: "shader", text: "raw", count: 1, shader: { stage: "fragment", source: FRAG, log: "ERROR: 0:7: 'normal' : undeclared identifier" } };
  const out = c.wspExpandConsole(d);
  assert(out.length === 1 && out[0].shaderFmt && out[0].text.startsWith("<fragment shader>(7): error:"), JSON.stringify(out));
  assert(c.wspShaderLocate(out[0], { path: "x.js", line: 9 }).line === 9, "formatted entries are not re-mapped");
  assert(c.wspConsoleKey(out[0], null) === c.wspConsoleKey(c.wspExpandConsole(d)[0], null), "same log -> same key");
  const raw = c.wspExpandConsole({ level: "error", text: "ERROR: 0:7: 'normal' : undeclared identifier" });
  assert(raw[0].kind === "shader" && raw[0].shaderLine === 7, "app-logged raw logs still get the legacy treatment");
});

Deno.test("console hints: view transition, three CDN, willReadFrequently, network", async () => {
  const c = await loadConsole();
  const hint = (message: string, kind?: string) => c.wspConsoleHint({ message, kind });
  assert(/document\.hidden/.test(hint("Uncaught (in promise) InvalidStateError: Transition was aborted because of invalid state. Document hidden")), "view transition");
  assert(/raw WebGL2/.test(hint("Failed to load resource: the server responded with a status of 404 https://esm.sh/three@0.170.0/es2022/three.module.js")), "three");
  assert(/willReadFrequently: true/.test(hint("Canvas2D: Multiple readback operations using getImageData are faster with the willReadFrequently attribute set to true.")), "canvas2d");
  assert(/never reached a server/.test(hint("/v1/tools/execute: net error (POST) Failed to fetch — ERR_NAME_NOT_RESOLVED", "network")), "network");
});

Deno.test("frame diagnostics: self-contained, wired into the bridge, covers each console error class", async () => {
  const diag = await read("ui/sbx-diag.js");
  const src = new Function(`${diag}; return SBX_DIAG_SRC;`)() as string;
  new Function("send", "post", src); // parses as a function body
  assert(!/<\/script/i.test(src), "must not close the bridge script tag");
  for (const needle of ["compileShader", "linkProgram", "getShaderInfoLog", "getProgramInfoLog", "KHR_parallel_shader_compile", "getImageData", "willReadFrequently", "XMLHttpRequest", "PerformanceObserver", "webglcontextlost", "probeModule", "describe"]) {
    assert(src.includes(needle), `sbx-diag covers ${needle}`);
  }
  const bridge = await read("ui/studio-generate.js");
  assert(bridge.includes("${SBX_DIAG_SRC}") && bridge.includes("Uncaught (in promise)") && bridge.includes("__sbxApi.probeModule"), "bridge wiring");
  assert(!bridge.includes('el.getContext("2d"'), "the visual probe must not read back from the page's own canvas");
  const html = await read("index.html");
  assert(html.indexOf("sbx-diag.js") < html.indexOf("studio-generate.js"), "diag source loads before the bridge");
  assert(html.indexOf("shader-log.js") < html.indexOf("console-dedupe.js"), "formatter loads before the console");
  assert(html.includes("/ui/net-watch.js"), "router fetch watcher loaded");
});

Deno.test("view transitions: never start while hidden and every promise is handled", async () => {
  const nav = await read("ui/ui2-nav.js");
  assert(/!document\.hidden/.test(nav) && nav.includes("t.ready?.catch") && nav.includes("updateCallbackDone?.catch"), "ui2-nav guards");
});

Deno.test("static checks: three.js imports warn, #version after a newline is an error", async () => {
  const r = await checkProject(new Map([
    ["index.html", '<script type="importmap">{"imports":{"three":"https://esm.sh/three@0.170.0"}}</script><script type="module" src="a.js"></script>'],
    ["a.js", "import * as THREE from 'three';\nconst f = `\n#version 300 es\nprecision highp float;\nout vec4 o;\nvoid main(){ o = vec4(1.0); }`;\nconsole.log(f, THREE);\n"],
    ["ok.js", "const f = `#version 300 es\nprecision highp float;\nout vec4 o;\nvoid main(){ o = vec4(1.0); }`;\nconsole.log(f);\n"],
  ]));
  assert(r.diagnostics.some((d) => d.path === "index.html" && d.severity === "warning" && /three\.js is not used/.test(d.message)), JSON.stringify(r.diagnostics));
  assert(r.diagnostics.some((d) => d.path === "a.js" && /three\.js is not used/.test(d.message)), "js import");
  assert(r.diagnostics.some((d) => d.path === "a.js" && d.severity === "error" && /#version must be the very first line/.test(d.message)), JSON.stringify(r.diagnostics));
  assert(!r.diagnostics.some((d) => d.path === "ok.js" && /#version/.test(d.message)), "inline #version first is fine");
});

Deno.test("prompts: no three.js, WebGL2 knowledge covers handedness, depth range and direction", () => {
  for (const k of ["Never use three.js", "#version 300 es", "HANDEDNESS", "left-handed", "column-major", "DEPTH", "depthRange", "Reversed-Z", "GREATER", "EXT_clip_control", "DEPTH_COMPONENT32F", "COMPILE_STATUS", "file(line)".replace("file(line)", "path/name.ext(123)")]) {
    assert(WEBGL_PRACTICE.includes(k), `WEBGL_PRACTICE mentions ${k}`);
  }
  const p = toolPreamble(["fs_patch", "fs_read"]);
  assert(p.includes("WEBGL / 3D PRACTICE") && !/esm\.sh\/three/.test(p) && !/React\/Three/.test(p), "preamble carries the practice, no three importmap advice");
});

Deno.test("starter: raw WebGL2 template compiles every shader before reading any result, projection self-test passes", async () => {
  const file = await read("ui/studio-webgl-starter.js");
  const html = new Function(`${file}; return WEBGL2_STARTER;`)() as string;
  assert(!/three|babylon/i.test(html.replace(/never three/gi, "")), "no 3D library");
  assert(html.includes('"#version 300 es"') && html.includes("layout(std140) uniform Camera"), "ES 3.00 + UBO");
  assert(html.includes("KHR_parallel_shader_compile") && html.includes("COMPLETION_STATUS_KHR") && html.includes("drawElementsInstanced"), "parallel compile + instancing");
  // Order inside buildPrograms: every compileShader/linkProgram precedes the first status query.
  const build = html.slice(html.indexOf("async function buildPrograms"), html.indexOf("// ---- geometry"));
  assert(build.lastIndexOf("gl.linkProgram") < build.indexOf("gl.getShaderParameter") && build.lastIndexOf("gl.compileShader") < build.indexOf("COMPLETION_STATUS_KHR"), "results are read after all compiles are issued");
  assert(/performance\.now\(\) - t0 < 15000/.test(build), "completion polling is bounded");
  // Run the script with stubs: WebGL2 unavailable -> message, but the maths self-test must pass.
  const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
  const errors: unknown[] = [], msg = { textContent: "" };
  const canvas = { getContext: () => null, addEventListener() {}, clientWidth: 100, clientHeight: 100 };
  const fakeDoc = { getElementById: (id: string) => (id === "gl" ? canvas : msg) };
  new Function("document", "console", "ResizeObserver", "matchMedia", "devicePixelRatio", "requestAnimationFrame", "performance", script)(
    fakeDoc, { error: (...a: unknown[]) => errors.push(a), warn() {} }, class { observe() {} }, () => ({ addEventListener() {} }), 1, () => 0, performance,
  );
  await new Promise((r) => setTimeout(r, 0));
  assert(errors.length === 0, "self-test failed: " + JSON.stringify(errors));
  assert(/WebGL2 is not available/.test(msg.textContent), msg.textContent);
  assert((await read("ui/studio.js")).includes('id: "webgl2-raw"') && (await read("index.html")).indexOf("studio-webgl-starter.js") < (await read("index.html")).indexOf("/ui/studio.js"), "template registered, script loads first");
  assert(/PERFORMANCE/.test(WEBGL_PRACTICE) && /COMPLETION_STATUS_KHR/.test(WEBGL_PRACTICE) && /texStorage2D/.test(WEBGL_PRACTICE) && /webglcontextrestored/.test(WEBGL_PRACTICE), "prompt covers parallel compile and the other optimizations");
});

Deno.test("frame diagnostics: the parallel-compile flag only follows a real extension, and apps' own file(line) logs are not repeated", async () => {
  const d = await read("ui/sbx-diag.js");
  assert(/name === "KHR_parallel_shader_compile" && ext\)/.test(d), "flag set only when the extension exists");
  assert(/v === null \|\| v === true/.test(d), "null completion status counts as done");
  assert(d.includes('"msg|"'), "echo matches name(line): error: msg printed by the app");
});
