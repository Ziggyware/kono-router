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
