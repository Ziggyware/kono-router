/** GLSL / HLSL / WGSL static validation for ws_check.
 * Heuristic but targeted at the errors that actually break shaders:
 * GLSL float*int operand mismatch (ESSL1 has no implicit int->float),
 * version-gated builtins, missing main/precision, brace balance;
 * HLSL GLSL-isms + unknown semantics; WGSL stage/entry shape.
 * Diagnostics carry the real filename + source line. */
import type { Diagnostic } from "./syntax.ts";

export const SHADER_RE = /\.(glsl|frag|vert|geom|comp|tesc|tese|hlsl|hlsli|fx|cg|cginc|wgsl|shader)$/i;
export const shaderLang = (path: string): "glsl" | "hlsl" | "wgsl" =>
  /\.(hlsl|hlsli|fx|cg|cginc)$/i.test(path) ? "hlsl" : /\.wgsl$/i.test(path) ? "wgsl" : "glsl";

const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));

function balance(path: string, src: string, off: number, out: Diagnostic[]) {
  const stack: { ch: string; line: number }[] = [];
  const close: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
  src.split("\n").forEach((text, i) => {
    for (const ch of text) {
      if ("{([".includes(ch)) stack.push({ ch, line: i + 1 + off });
      else if (close[ch]) {
        const top = stack.pop();
        if (!top || top.ch !== close[ch]) out.push({ path, line: i + 1 + off, col: 1, severity: "error", source: "syntax", message: `unmatched '${ch}' in shader` });
      }
    }
  });
  for (const s of stack.slice(0, 3)) out.push({ path, line: s.line, col: 1, severity: "error", source: "syntax", message: `unclosed '${s.ch}' in shader` });
}


/** vec2/3/4 constructor calls on one (comment-stripped) source line, with
 *  balanced-paren argument lists. A constructor split across lines is not
 *  matched — per-line analysis stays sound, multiline ctors stay silent. */
function scanVecConstructors(line: string): Array<{ n: number; args: string[] }> {
  const out: Array<{ n: number; args: string[] }> = [];
  const re = /\bvec([234])\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    let depth = 1, i = re.lastIndex;
    const start = i;
    while (i < line.length && depth > 0) {
      const ch = line[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      if (depth > 0) i++;
    }
    if (depth !== 0) { re.lastIndex = i; continue; }
    const inner = line.slice(start, i);
    const args: string[] = [];
    let cur = "", d = 0;
    for (const ch of inner) {
      if (ch === "(" || ch === "[") d++;
      else if (ch === ")" || ch === "]") d--;
      if (ch === "," && d === 0) { args.push(cur.trim()); cur = ""; continue; }
      cur += ch;
    }
    args.push(cur.trim());
    out.push({ n: Number(m[1]), args });
    re.lastIndex = i + 1;
  }
  return out;
}

/** Components contributed by one constructor argument, or null when the
 *  expression cannot be typed (function calls, nested constructors,
 *  arbitrary arithmetic) — the caller stays silent instead of guessing.
 *  A swizzle is always a vector of the swizzle length; a handle on a
 *  declared variable uses its declared width. */
function glslArgComponents(arg: string, vecComps: Map<string, number>, scalarVars: Set<string>, matVars: Set<string>): number | "mat" | null {
  const a = arg.trim();
  if (!a) return null;
  const swizzle = a.match(/^[A-Za-z_]\w*(?:\.\w+)*\.([xyzwrgba]{1,4})$/);
  if (swizzle) return swizzle[1].length;
  if (scalarVars.has(a)) return 1;
  if (vecComps.has(a)) return vecComps.get(a)!;
  if (matVars.has(a)) return "mat";
  if (/^-?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[fF]?$/.test(a)) return 1;
  if (/^gl_(FragCoord|Position|NormalMatrix)$/.test(a)) return 4;
  if (/^gl_PointCoord$/.test(a)) return 2;
  if (/^gl_(PointSize|FrontFacing|FragDepth|VertexID|InstanceID|Layer|ViewportIndex)$/.test(a)) return 1;
  return null;
}

const FLOAT_TYPES = /\b(?:float|vec[234]|mat[234](?:x[234])?)\b/;
function glslCheck(path: string, src: string, off: number, out: Diagnostic[], embedded: boolean) {
  const lines = src.split("\n");
  const es300 = /#version\s+300\s+es/.test(src);
  // ES 3.00 drivers (ANGLE) reject the shader when anything, a newline from a
  // template literal included, precedes #version: "must occur on the first line".
  const verAt = src.search(/#version\s+\d+/);
  if (verAt > 0 && src.slice(0, verAt).trim() === "") {
    out.push({ path, line: 1 + off, col: 1, severity: "error", source: "syntax", message: "#version must be the very first line of the shader: remove the leading newline/indent before it (a template literal that starts on the next line needs .trim())" });
  }
  const floatVars = new Set<string>(), intVars = new Set<string>();
  const vecComps = new Map<string, number>(), matVars = new Set<string>(), scalarVars = new Set<string>();
  lines.forEach((text, i) => {
    const line = i + 1 + off;
    const decl = text.match(/\b(?:uniform|varying|attribute|in|out|const|highp|mediump|lowp)?\s*(float|vec[234]|mat[234]|int|ivec[234]|uint|bool)\s+([A-Za-z_]\w*)/);
    if (decl) {
      const [, type, name] = decl;
      (/^(int|ivec|uint)/.test(type) ? intVars : floatVars).add(name);
      // Component accounting for vector/matrix constructors: a vecN variable
      // is N components, a matrix is opaque (legal only as a lone argument),
      // everything else scalar is 1.
      const vecN = /^(?:i|u|b)?vec([234])$/.exec(type);
      if (vecN) vecComps.set(name, Number(vecN[1]));
      else if (/^mat[234]/.test(type)) matVars.add(name);
      else scalarVars.add(name);
    }
    if (es300 && /\bgl_FragColor\b/.test(text)) out.push({ path, line, col: 1, severity: "error", source: "syntax", message: "gl_FragColor does not exist in GLSL ES 3.00; declare `out vec4` and write it" });
    if (es300 && /\b(texture2D|textureCube|varying|attribute)\b/.test(text)) out.push({ path, line, col: 1, severity: "error", source: "syntax", message: `'${text.match(/\b(texture2D|textureCube|varying|attribute)\b/)![1]}' does not exist in GLSL ES 3.00; use texture()/in/out` });
    if (!es300 && /^\s*(in|out)\s+(vec|float|mat)/.test(text) && /#version/.test(src) === false && /\.(frag|vert)$/i.test(path)) {
      // in/out qualifiers are ES 3.00; WebGL1 shaders need attribute/varying.
      out.push({ path, line, col: 1, severity: "warning", source: "syntax", message: "in/out qualifiers need `#version 300 es` (WebGL2); WebGL1 uses attribute/varying" });
    }
    // float * int (the line-92 class): binary op mixing a float-typed
    // operand (float literal/var/vec) with an int literal/var, no cast.
    // Mask exponent literals whole first: 1.0e-1 must not parse as
    // `1.0 e - 1` (float - int false positive from either side).
    const code = text.replace(/\b(?:float|int)\s*\([^)]*\)/g, "0.0")
      .replace(/(?:\d+\.\d*|\.\d+|\d+)[eE][+-]?\d+/g, "0.0");
    const intLit = String.raw`(?<![\w.])\d+(?![\w.])`;
    // Exponent literals are floats whole: 1.0e-1 / 1e-1 / .5e+2 / 2E3 must
    // not parse as `1.0 e - 1` (float - int false positive).
    const floatLit = String.raw`(?:\d+\.\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|\d+[eE][+-]?\d+)`;
    const floatSide = String.raw`(?:${floatLit}|\b(?:${[...floatVars].join("|") || "gl_FragColor|gl_Position|gl_FragCoord"})\b(?:\.\w+)?)`;
    const intSide = String.raw`(?:${intLit}|\b(?:${[...intVars].join("|") || "gl_VertexID"})\b)`;
    if (new RegExp(`${floatSide}\\s*[-+*/]\\s*${intSide}\\b`).test(code) || new RegExp(`(?:^|[-+*/(=,])\\s*${intSide}\\s*[-+*/]\\s*${floatSide}`).test(code)) {
      out.push({ path, line, col: 1, severity: "error", source: "syntax", message: `GLSL operand type mismatch (float vs int): ESSL has no implicit int->float conversion; use a float literal (1.0, not 1) or float() cast — ${text.trim().slice(0, 90)}` });
    }
    // vecN(...) component accounting: vec4(vec3, float) and friends are
    // valid GLSL — count actual components (declared variables, swizzles,
    // literals) instead of raw arguments, and stay silent on expressions
    // the check cannot type rather than guess.
    for (const call of scanVecConstructors(text)) {
      if (call.args.length === 0 || !call.args[0]) continue;
      const want = call.n;
      const comps: Array<number | "mat" | null> = call.args.map((arg) => glslArgComponents(arg, vecComps, scalarVars, matVars));
      if (comps.some((c) => c === "mat" || c === null)) continue; // vecN(matN) is legal; unknown expressions are not judgeable — stay silent
      const sum = (comps as number[]).reduce((n, c) => n + c, 0);
      if (call.args.length === 1) {
        if (sum === 1 || sum === want) continue;
        out.push({ path, line, col: 1, severity: "error", source: "syntax", message: `vec${want} constructor with one ${sum}-component argument needs 1 (splat) or ${want} components` });
        continue;
      }
      if (sum !== want) {
        out.push({ path, line, col: 1, severity: "error", source: "syntax", message: `vec${want} constructor builds ${sum} components from its arguments, expected ${want}` });
      }
    }
  });
  if (!embedded && /\.(frag|vert|geom|comp)$/i.test(path) && !/\bvoid\s+main\s*\(/.test(src)) {
    out.push({ path, line: 1, col: 1, severity: "error", source: "syntax", message: `${path} has no void main() entry point` });
  }
  if (/\.frag$/i.test(path) && !es300 && !/precision\s+\w+\s+float/.test(src)) {
    out.push({ path, line: 1, col: 1, severity: "warning", source: "syntax", message: "fragment shader has no default float precision; add `precision mediump float;` (required in WebGL1)" });
  }
}

const HLSL_SEMANTICS = /^(SV_[A-Za-z]+|POSITION|COLOR|TEXCOORD|NORMAL|TANGENT|BINORMAL|BLENDWEIGHT|BLENDINDICES|PSIZE|FOG|DEPTH|VPOS|VFACE)\d*$/i;
function hlslCheck(path: string, src: string, off: number, out: Diagnostic[]) {
  src.split("\n").forEach((text, i) => {
    const line = i + 1 + off;
    const glslism = text.match(/\b(gl_FragColor|gl_Position|gl_FragCoord|texture2D|varying|attribute|precision\s+\w+\s+float)\b/);
    if (glslism) out.push({ path, line, col: 1, severity: "error", source: "syntax", message: `'${glslism[1]}' is GLSL, not HLSL; use semantics (SV_Target/SV_Position), Texture2D.Sample(), and cbuffer uniforms` });
    for (const m of text.matchAll(/:\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?=[;,){])/g)) {
      if (/^(register|packoffset)$/i.test(m[1])) continue;
      if (/^[A-Z][A-Z0-9_]*\d*$/.test(m[1]) && !HLSL_SEMANTICS.test(m[1])) {
        out.push({ path, line, col: 1, severity: "warning", source: "syntax", message: `unknown HLSL semantic '${m[1]}'` });
      }
    }
    if (/\bstruct\s+\w+\s*\{/.test(text) && !/};/.test(src.slice(src.indexOf(text)))) {
      out.push({ path, line, col: 1, severity: "warning", source: "syntax", message: "HLSL struct must end with `};`" });
    }
  });
  if (/\.(hlsl|fx)$/i.test(path) && !/\b\w+\s+(main|VSMain|PSMain|CSMain|vert|frag)\s*\(/.test(src) && !/technique/.test(src)) {
    out.push({ path, line: 1, col: 1, severity: "warning", source: "syntax", message: `${path} has no obvious entry point (main/VSMain/PSMain/CSMain)` });
  }
}

function wgslCheck(path: string, src: string, off: number, out: Diagnostic[]) {
  src.split("\n").forEach((text, i) => {
    const line = i + 1 + off;
    const ism = text.match(/\b(gl_FragColor|gl_Position|SV_Target|SV_Position|texture2D|cbuffer)\b/);
    if (ism) out.push({ path, line, col: 1, severity: "error", source: "syntax", message: `'${ism[1]}' is not WGSL; use @location/@builtin(position) and textureSample()` });
  });
  if (!/@(vertex|fragment|compute)\b/.test(src)) {
    out.push({ path, line: 1, col: 1, severity: "warning", source: "syntax", message: `${path} has no @vertex/@fragment/@compute entry point` });
  }
}


export interface ShaderPart { part: number; parts: number; startLine: number; endLine: number; text: string }
/** Split a shader over `max` chars into numbered parts at appropriate
 * boundaries: top-level (brace depth 0) blank lines first, then any line
 * boundary. Parts are exact slices — combineShaderParts(parts) === input,
 * byte for byte, so the editor/agent can reassemble safely. Numbering is
 * metadata only; nothing is inserted into the source. */
export function splitShaderParts(text: string, max = 4096): ShaderPart[] {
  const src = String(text ?? "");
  if (src.length <= max) return [{ part: 1, parts: 1, startLine: 1, endLine: src.split("\n").length, text: src }];
  const lines = src.split("\n");
  // Brace depth at end of each line (comments stripped).
  const clean = strip(src).split("\n");
  const depth: number[] = [];
  let d = 0;
  for (const l of clean) { for (const c of l) { if (c === "{") d++; else if (c === "}") d = Math.max(0, d - 1); } depth.push(d); }
  const raw: { startLine: number; endLine: number; text: string }[] = [];
  let start = 0, size = 0;
  for (let i = 0; i < lines.length; i++) {
    size += lines[i].length + 1;
    const last = i === lines.length - 1;
    if (!last && size >= max) {
      // Prefer the nearest top-level boundary at/after this line within
      // the next 40 lines; otherwise cut here (line boundary, exact).
      let cut = i;
      for (let j = i; j < Math.min(lines.length - 1, i + 40); j++) {
        if (depth[j] === 0 && lines[j].trim() === "") { cut = j; break; }
        if (depth[j] === 0 && j > i) { cut = j - 1; break; }
      }
      raw.push({ startLine: start + 1, endLine: cut + 1, text: lines.slice(start, cut + 1).join("\n") + "\n" });
      start = cut + 1; size = lines.slice(start, i + 1).reduce((n, l) => n + l.length + 1, 0);
      i = Math.max(i, start - 1);
    }
  }
  if (start < lines.length) raw.push({ startLine: start + 1, endLine: lines.length, text: lines.slice(start).join("\n") });
  return raw.map((r, i) => ({ part: i + 1, parts: raw.length, ...r }));
}
export const combineShaderParts = (parts: ShaderPart[]): string =>
  [...parts].sort((a, b) => a.part - b.part).map((p) => p.text).join("");

export function shaderCheck(path: string, text: string, lineOffset = 0, lang = shaderLang(path), embedded = false): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (text.length > 512_000) {
    return [{ path, line: 1, col: 1, severity: "warning", source: "syntax", message: `${path} is ${Math.round(text.length / 1024)} KB; shader validation skipped past 512 KB (split the shader or validate the entry file)` }];
  }
  const src = strip(text);
  balance(path, src, lineOffset, out);
  if (text.length > 4096) {
    // Large shader: validate numbered parts (exact slices, true line
    // offsets), combine diagnostics. Whole-file checks (main/precision/
    // entry) run once on the full text via the part containing them.
    const parts = splitShaderParts(text, 4096);
    for (const part of parts) {
      const partOut: Diagnostic[] = [];
      const partSrc = strip(part.text);
      if (lang === "hlsl") hlslCheck(path, partSrc, lineOffset + part.startLine - 1, partOut);
      else if (lang === "wgsl") wgslCheck(path, partSrc, lineOffset + part.startLine - 1, partOut);
      else glslCheck(path, partSrc, lineOffset + part.startLine - 1, partOut, true);
      for (const diag of partOut) out.push({ ...diag, message: `[part ${part.part}/${part.parts}] ${diag.message}` });
    }
    if (lang === "glsl" && !embedded && /\.(frag|vert|geom|comp)$/i.test(path) && !/\bvoid\s+main\s*\(/.test(src)) {
      out.push({ path, line: 1, col: 1, severity: "error", source: "syntax", message: `${path} has no void main() entry point` });
    }
    return out.slice(0, 40);
  }
  if (lang === "hlsl") hlslCheck(path, src, lineOffset, out);
  else if (lang === "wgsl") wgslCheck(path, src, lineOffset, out);
  else glslCheck(path, src, lineOffset, out, embedded);
  return out.slice(0, 40);
}

/** Shader template literals embedded in JS/TS: validate with the host
 * filename + true source line, so ws_check names app.js:93, not "shader". */
export function embeddedShaderChecks(path: string, content: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const m of content.matchAll(/`([^`]*)`/g)) {
    if (!/\b(?:void\s+main|gl_FragColor|gl_Position|precision\s+\w+\s+float|#version\s+\d)/.test(m[1])) continue;
    const off = content.slice(0, m.index).split("\n").length - 1;
    out.push(...shaderCheck(path, m[1], off, "glsl", true));
  }
  return out;
}
