import { checkProject, shaderCheck } from "../toolbox/check.ts";
function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }

Deno.test("GLSL validation: float*int, version builtins, missing main/precision", async () => {
  const bad = shaderCheck("shaders/frag.glsl", "precision mediump float;\nvoid main(){ float x = 1.0 * 2; gl_FragColor = vec4(x); }");
  assert(bad.some((d) => d.path === "shaders/frag.glsl" && d.line === 2 && /float vs int/.test(d.message)), JSON.stringify(bad));
  const es = shaderCheck("a.frag", "#version 300 es\nvoid main(){ gl_FragColor = texture2D(t, uv); }");
  assert(es.filter((d) => d.severity === "error").length >= 2, JSON.stringify(es));
  const ok = shaderCheck("a.frag", "precision mediump float;\nvoid main(){ float x = 1.0 * 2.0; gl_FragColor = vec4(x); }");
  assert(!ok.some((d) => d.severity === "error"), JSON.stringify(ok));
  const proj = await checkProject(new Map([
    ["index.html", '<script type="module" src="app.js"></script>'],
    ["app.js", "const frag = `precision mediump float;\nvoid main(){ float y = 2.0 * 3; }`;\nconsole.log(frag);"],
    ["shaders/main.hlsl", "float4 main(float2 uv : TEXCOORD0) : SV_Target { return float4(uv, 0, 1); }"],
    ["bad.hlsl", "void main(){ gl_FragColor = vec4(1); }"],
  ]));
  assert(proj.diagnostics.some((d) => d.path === "app.js" && d.line === 2 && /float vs int/.test(d.message)), `embedded shader filename+line: ${JSON.stringify(proj.diagnostics)}`);
  assert(!proj.unchecked.some((p) => p.endsWith(".hlsl")), "hlsl checked, not unchecked");
  assert(proj.diagnostics.some((d) => d.path === "bad.hlsl" && /GLSL, not HLSL/.test(d.message)), JSON.stringify(proj.diagnostics));
  assert(!proj.diagnostics.some((d) => d.path === "shaders/main.hlsl" && d.severity === "error"), JSON.stringify(proj.diagnostics));
});

Deno.test("shader >4096 splits into numbered parts, combines byte-exact, diagnostics carry part+line", async () => {
  const { splitShaderParts, combineShaderParts } = await import("../toolbox/check.ts");
  const filler = Array.from({ length: 140 }, (_, i) => `float f${i}(float x) {\n  return x * 2.0 + ${i}.0;\n}\n`).join("\n");
  const text = `precision mediump float;\n${filler}\nvoid main() {\n  float y = 1.0 * 2;\n  gl_FragColor = vec4(y);\n}\n`;
  assert(text.length > 4096, "fixture over 4096");
  const parts = splitShaderParts(text, 4096);
  assert(parts.length >= 2 && parts.every((p, i) => p.part === i + 1 && p.parts === parts.length), JSON.stringify(parts.map((p) => p.part)));
  assert(combineShaderParts(parts) === text, "combine is byte-exact (editor safe)");
  assert(parts.every((p) => p.endLine >= p.startLine), "line ranges sane");
  const diags = shaderCheck("big.frag", text);
  const hit = diags.find((d) => /float vs int/.test(d.message));
  assert(hit && /\[part \d+\/\d+\]/.test(hit.message), `part-numbered diagnostic: ${JSON.stringify(diags)}`);
  assert(hit!.line === text.split("\n").findIndex((l) => l.includes("1.0 * 2")) + 1, `true line kept: ${hit!.line}`);
});

Deno.test("GLSL exponent literals are floats, not float-minus-int", async () => {
  const { shaderCheck } = await import("../toolbox/check/shader.ts");
  const ok = "precision mediump float;\nvoid main(){ float a = 1.0e-1 * 2.0; float b = 1e-1 + .5e+2; float c = 2E3 - 1.0; gl_FragColor = vec4(a + b + c); }";
  const diags = shaderCheck("a.frag", ok);
  if (diags.some((d: any) => /operand type mismatch/.test(d.message))) throw new Error(JSON.stringify(diags));
  const bad = "precision mediump float;\nvoid main(){ float a = 1.0e-1 * 2; gl_FragColor = vec4(a); }";
  if (!shaderCheck("a.frag", bad).some((d: any) => /operand type mismatch/.test(d.message))) throw new Error("real float*int after exponent literal missed");
});

Deno.test("GLSL vec constructors: component accounting, not argument counting", async () => {
  const { shaderCheck } = await import("../toolbox/check/shader.ts");
  // The exact false positives from the field report: vec4(vec3, float) is valid GLSL.
  const frag = shaderCheck("shaders/starfield.frag", "#version 300 es\nprecision highp float;\nin vec3 v_color;\nvoid main(){ vec3 color = v_color; vec4 fragColor = vec4(color, 1.0); }");
  assert(!frag.some((d) => d.severity === "error"), JSON.stringify(frag));
  const vert = shaderCheck("shaders/starfield.vert", "#version 300 es\nlayout(location = 0) in vec3 a_position;\nvoid main(){ vec4 world_pos = vec4(a_position, 1.0); gl_Position = world_pos; }");
  assert(!vert.some((d) => d.severity === "error"), JSON.stringify(vert));
  // Valid mixed constructors stay silent.
  const mixed = shaderCheck("m.frag", "precision mediump float;\nvoid main(){ vec3 c = vec3(0.5); vec4 d = vec4(0.1, c.xy, 1.0); vec4 e = vec4(c, 1.0); vec4 f = vec4(1.0); gl_FragColor = d + e + f; }");
  assert(!mixed.some((d) => d.severity === "error"), JSON.stringify(mixed));
  // Genuine mismatches still fail.
  const few = shaderCheck("a.frag", "precision mediump float;\nvoid main(){ vec3 a = vec3(1.0, 2.0); gl_FragColor = vec4(a); }");
  assert(few.some((d) => /vec3 constructor builds 2 components/.test(d.message)), JSON.stringify(few));
  const wide = shaderCheck("b.frag", "precision mediump float;\nvoid main(){ vec4 a = vec4(1.0, 2.0, 3.0); gl_FragColor = a; }");
  assert(wide.some((d) => /expected 4/.test(d.message)), JSON.stringify(wide));
  const narrow = shaderCheck("c.frag", "precision mediump float;\nvoid main(){ vec2 b = vec2(1.0, 2.0); vec4 a = vec4(b); gl_FragColor = a; }");
  assert(narrow.some((d) => /one 2-component argument/.test(d.message)), JSON.stringify(narrow));
  // Expressions the check cannot type stay silent (no blame for our blind spot).
  const unknown = shaderCheck("d.frag", "precision mediump float;\nvoid main(){ float y = 2.0; vec4 a = vec4(y * 2.0 + 1.0, y); gl_FragColor = a; }");
  assert(!unknown.some((d) => d.severity === "error"), JSON.stringify(unknown));
});
