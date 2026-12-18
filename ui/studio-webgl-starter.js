// Reference raw-WebGL2 starter (no libraries). The studio hands this to the model as
// "Starter template — build from this structure", so it demonstrates the conventions
// the prompts ask for, in running code:
//   * GLSL ES 3.00, `#version 300 es` as the first bytes, shaders named for error logs
//   * parallel shader compile: create + compile + link EVERYTHING first, only then ask
//     for the results (KHR_parallel_shader_compile -> poll COMPLETION_STATUS_KHR)
//   * right-handed world/view, column-major matrices, NDC z in [-1,1], standard depth
//   * UBO for shared camera data, VAO, instancing, immutable allocations, no per-frame garbage
//   * DPR-correct drawing buffer, ResizeObserver + resolution media query, context loss
//   * unit-suffixed names (_m, _deg, _rad, _px, _s) and a self-test of the projection maths
const WEBGL2_STARTER = String.raw`<canvas id="gl" style="display:block;width:100%;height:min(70vh,560px);background:#0a0d14;border-radius:8px" aria-label="3D scene: rotating cubes"></canvas>
<p id="msg" role="status" style="font:13px system-ui;color:#9aa4b2;margin:8px 0 0"></p>
<script>
(() => {
"use strict";
const canvas = document.getElementById("gl"), msg = document.getElementById("msg");

// ---- math: column-major mat4, right-handed world/view (camera looks down -z) ----------
const mat4 = {
  // Maps view-space z in [-near_m, -far_m] to NDC z in [-1, +1] (WebGL clip space).
  perspective(fovY_rad, aspect, near_m, far_m) {
    const f = 1 / Math.tan(fovY_rad / 2), nf = 1 / (near_m - far_m), o = new Float32Array(16);
    o[0] = f / aspect; o[5] = f; o[10] = (far_m + near_m) * nf; o[11] = -1; o[14] = 2 * far_m * near_m * nf;
    return o;
  },
  lookAt(eye_m, target_m, up) {
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const z = norm(sub(eye_m, target_m)), x = norm(cross(up, z)), y = cross(z, x);
    return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye_m), -dot(y, eye_m), -dot(z, eye_m), 1]);
  },
  mul(a, b, o = new Float32Array(16)) { // o = a * b
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
    return o;
  },
  project(m, p) { // [x,y,z] -> NDC after the perspective divide
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    return [0, 1, 2].map((r) => (m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]) / w);
  },
};
// Calculations get tests with hand-computed expectations (README: how to run).
function selfTest() {
  const near_m = 0.1, far_m = 60, P = mat4.perspective((60 * Math.PI) / 180, 2, near_m, far_m);
  const near = mat4.project(P, [0, 0, -near_m]), far = mat4.project(P, [0, 0, -far_m]);
  const side = mat4.project(P, [Math.tan(Math.PI / 6) * 2 * 5, 0, -5]); // right edge at 5 m: tan(30deg) * aspect * 5
  const ok = Math.abs(near[2] + 1) < 1e-4 && Math.abs(far[2] - 1) < 1e-4 && Math.abs(side[0] - 1) < 1e-4;
  if (!ok) console.error("projection self-test failed", { near, far, side });
  return ok;
}

// ---- shaders -----------------------------------------------------------------------------
// '#version 300 es' must be the very first bytes: join lines, never start a template literal on a new line.
const camera_block = ["layout(std140) uniform Camera {", "  mat4 uViewProj;", "  vec4 uEye_m;", "};"];
const SHADERS = {
  cubes: {
    vert: ["#version 300 es", "precision highp float;",
      "layout(location = 0) in vec3 aPos;", "layout(location = 1) in vec3 aNormal;",
      "layout(location = 2) in vec3 aOffset_m;", "layout(location = 3) in float aPhase_rad;",
      ...camera_block, "uniform float uTime_s;",
      "out vec3 vNormal;", "out vec3 vWorld_m;",
      "void main() {",
      "  float a = uTime_s * 0.6 + aPhase_rad;",
      "  float c = cos(a), s = sin(a);",
      "  mat3 R = mat3(c, 0.0, -s,  0.0, 1.0, 0.0,  s, 0.0, c); // rotation about +y, columns listed",
      "  vec3 world_m = R * (aPos * 0.35) + aOffset_m;",
      "  vWorld_m = world_m;",
      "  vNormal = R * aNormal;",
      "  gl_Position = uViewProj * vec4(world_m, 1.0);",
      "}"].join("\n"),
    frag: ["#version 300 es", "precision highp float;",
      "in vec3 vNormal;", "in vec3 vWorld_m;", ...camera_block, "uniform vec2 uNearFar_m;",
      "out vec4 fragColor;",
      "// gl_FragCoord.z is window depth in [0,1] (depthRange 0..1) of NDC z in [-1,1].",
      "float linearDepth_m(float d) {",
      "  float zNdc = d * 2.0 - 1.0;",
      "  return 2.0 * uNearFar_m.x * uNearFar_m.y / (uNearFar_m.y + uNearFar_m.x - zNdc * (uNearFar_m.y - uNearFar_m.x));",
      "}",
      "void main() {",
      "  vec3 n = normalize(vNormal);",
      "  float diffuse = max(dot(n, normalize(vec3(0.4, 0.8, 0.5))), 0.0);",
      "  vec3 base = 0.55 + 0.45 * cos(vec3(0.0, 2.0, 4.0) + vWorld_m.x * 0.5 + vWorld_m.z * 0.3);",
      "  float fog = smoothstep(8.0, 22.0, linearDepth_m(gl_FragCoord.z));",
      "  fragColor = vec4(mix(base * (0.18 + 0.82 * diffuse), vec3(0.04, 0.05, 0.08), fog), 1.0);",
      "}"].join("\n"),
  },
};

// Shaders are named "<program>.vert" / ".frag": driver logs are printed as name(line): message with context.
function printLog(name, source, log, failed) {
  const lines = source.split("\n");
  for (const m of String(log || "").matchAll(/(ERROR|WARNING):\s*\d+:(\d+):\s*(.*)/g)) {
    const n = +m[2], ctx = [n - 2, n - 1, n].filter((i) => i >= 1).map((i) => (i === n ? "> " : "  ") + i + " | " + (lines[i - 1] || "")).join("\n");
    (m[1] === "ERROR" ? console.error : console.warn)(name + "(" + n + "): " + m[1].toLowerCase() + ": " + m[3] + "\n" + ctx);
  }
  if (failed && !/ERROR/.test(log || "")) console.error(name + ": failed without a log: " + log);
}

// Parallel compile: issue every compile and link first, THEN read results. Reading
// COMPILE_STATUS / LINK_STATUS / info logs immediately after each call forces the driver
// to finish that shader before the next starts. Poll COMPLETION_STATUS_KHR when available.
async function buildPrograms(gl, defs) {
  const ext = gl.getExtension("KHR_parallel_shader_compile");
  const jobs = Object.entries(defs).map(([name, d]) => {
    const make = (type, src, file) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return { s, src, file }; };
    const vs = make(gl.VERTEX_SHADER, d.vert, name + ".vert"), fs = make(gl.FRAGMENT_SHADER, d.frag, name + ".frag");
    const prog = gl.createProgram();
    gl.attachShader(prog, vs.s); gl.attachShader(prog, fs.s); gl.linkProgram(prog);
    return { name, vs, fs, prog };
  });
  if (ext) { // bounded: a driver that never reports completion must not hang start-up
    const done = (j) => { const v = gl.getProgramParameter(j.prog, ext.COMPLETION_STATUS_KHR); return v === null || v === true; };
    for (const t0 = performance.now(); !jobs.every(done) && performance.now() - t0 < 15000;) await new Promise(requestAnimationFrame);
  }
  const out = {};
  for (const j of jobs) {
    for (const part of [j.vs, j.fs]) {
      const ok = gl.getShaderParameter(part.s, gl.COMPILE_STATUS);
      printLog(part.file, part.src, gl.getShaderInfoLog(part.s), !ok); // warnings are logged even on success
      if (!ok) throw new Error("shader " + part.file + " failed to compile (see console)");
    }
    if (!gl.getProgramParameter(j.prog, gl.LINK_STATUS)) throw new Error("program " + j.name + " failed to link: " + gl.getProgramInfoLog(j.prog));
    gl.deleteShader(j.vs.s); gl.deleteShader(j.fs.s); // the linked program keeps what it needs
    out[j.name] = j.prog;
  }
  return out;
}

// ---- geometry (24 vertices so each face has its own normal) ----------------------------
function cubeGeometry() {
  const faces = [[[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]], [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]], [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]]];
  const v = [], idx = [];
  faces.forEach(([n, u, w], f) => {
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) v.push(n[0] + u[0] * a + w[0] * b, n[1] + u[1] * a + w[1] * b, n[2] + u[2] * a + w[2] * b, ...n);
    const o = f * 4; idx.push(o, o + 1, o + 2, o, o + 2, o + 3); // counter-clockwise seen from outside
  });
  return { vertices: new Float32Array(v), indices: new Uint16Array(idx) };
}

// ---- renderer ----------------------------------------------------------------------------
let state = null, running = false, raf = 0;
const near_m = 0.1, far_m = 60, fovY_rad = (55 * Math.PI) / 180;
const viewProj = new Float32Array(16), cameraData = new Float32Array(20); // mat4 + vec4, std140

async function init() {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false, powerPreference: "high-performance" });
  if (!gl) { msg.textContent = "WebGL2 is not available in this browser."; return; }
  msg.textContent = "compiling shaders…";
  const programs = await buildPrograms(gl, SHADERS);
  const prog = programs.cubes;
  const uTime = gl.getUniformLocation(prog, "uTime_s"), uNearFar = gl.getUniformLocation(prog, "uNearFar_m");
  gl.uniformBlockBinding(prog, gl.getUniformBlockIndex(prog, "Camera"), 0);

  const geo = cubeGeometry(), vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, geo.vertices, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  const ibo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geo.indices, gl.STATIC_DRAW);
  const spacing_m = 1.6, half = 3, inst = [];
  for (let i = -half; i <= half; i++) for (let j = -half; j <= half; j++) inst.push(i * spacing_m, 0, j * spacing_m, (i * 7 + j * 13) * 0.35);
  const ivbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, ivbo); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(inst), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(2, 1);
  gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 16, 12); gl.vertexAttribDivisor(3, 1);
  gl.bindVertexArray(null);
  const ubo = gl.createBuffer(); gl.bindBuffer(gl.UNIFORM_BUFFER, ubo); gl.bufferData(gl.UNIFORM_BUFFER, cameraData.byteLength, gl.DYNAMIC_DRAW);
  gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);

  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.clearDepth(1);
  gl.enable(gl.CULL_FACE); gl.frontFace(gl.CCW);
  state = { gl, prog, vao, ubo, uTime, uNearFar, count: inst.length / 4, indexCount: geo.indices.length, width_px: 0, height_px: 0 };
  resize();
  msg.textContent = "WebGL2 · " + state.count + " instanced cubes · " + (gl.getExtension("KHR_parallel_shader_compile") ? "parallel shader compile" : "sequential shader compile");
  if (!running) { running = true; raf = requestAnimationFrame(frame); }
}

function resize() {
  if (!state) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2); // cap: fill rate grows with dpr squared
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (w !== canvas.width || h !== canvas.height) { canvas.width = w; canvas.height = h; }
  state.width_px = state.gl.drawingBufferWidth; state.height_px = state.gl.drawingBufferHeight;
}

let last_ms = 0, time_s = 0;
function frame(now_ms) {
  raf = requestAnimationFrame(frame);
  if (!state) return;
  const dt_s = Math.min(0.1, (now_ms - last_ms) / 1000 || 0); last_ms = now_ms; time_s += dt_s;
  const { gl } = state;
  gl.viewport(0, 0, state.width_px, state.height_px);
  gl.clearColor(0.04, 0.05, 0.08, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  const aspect = state.width_px / state.height_px, eye_m = [0, 3.4, 9.5];
  mat4.mul(mat4.perspective(fovY_rad, aspect, near_m, far_m), mat4.lookAt(eye_m, [0, 0, 0], [0, 1, 0]), viewProj);
  cameraData.set(viewProj, 0); cameraData.set([...eye_m, 1], 16);
  gl.bindBuffer(gl.UNIFORM_BUFFER, state.ubo); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, cameraData);
  gl.useProgram(state.prog); gl.uniform1f(state.uTime, time_s); gl.uniform2f(state.uNearFar, near_m, far_m);
  gl.bindVertexArray(state.vao);
  gl.drawElementsInstanced(gl.TRIANGLES, state.indexCount, gl.UNSIGNED_SHORT, 0, state.count);
}

new ResizeObserver(resize).observe(canvas);
(function watchDpr() { matchMedia("(resolution: " + devicePixelRatio + "dppx)").addEventListener("change", () => { resize(); watchDpr(); }, { once: true }); })();
canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); state = null; msg.textContent = "graphics context lost — restoring…"; });
canvas.addEventListener("webglcontextrestored", () => init().catch(fail));
const fail = (e) => { msg.textContent = "Graphics error: " + e.message; console.error(e); };

if (selfTest()) init().catch(fail);
})();
</script>`;
