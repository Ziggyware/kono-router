// Shader compile/link logs -> `path(line): level: message` + source context.
//
// The preview frame hands the parent the raw driver log and the exact GLSL
// string given to gl.shaderSource (see sbx-diag.js). This file turns that
// into the console row a person (or the fixing model) can act on:
//
//   shaders/lit.frag(123): error: 'normal' : undeclared identifier
//       121 |   vec3 n = normalize(vNormal);
//       122 |   float d = max(dot(n, uLightDir), 0.0);
//     > 123 |   vec3 c = normal * d;
//
// Pure functions, no DOM: loaded as a classic script (globals prefixed shl)
// and imported directly by tests.

// One driver log line -> {level, line, message}. Formats seen in the wild:
//   ANGLE / Chrome / Firefox / Safari   ERROR: 0:12: 'x' : undeclared identifier
//   NVIDIA                              0(12) : error C1008: undefined variable "x"
//   Mesa                                0:12(5): error: 'x' undeclared
function shlParseLog(log) {
  const out = [];
  for (const raw of String(log || "").replace(/\0/g, "").split(/\r?\n/)) {
    const t = raw.trim();
    if (!t) continue;
    let m = /^(ERROR|WARNING):\s*(\d+):(\d+):\s*(.*)$/i.exec(t);
    if (m) { out.push({ level: m[1].toLowerCase() === "warning" ? "warning" : "error", unit: Number(m[2]), line: Number(m[3]), message: m[4].trim() }); continue; }
    m = /^(\d+)\((\d+)\)\s*:\s*(error|warning|fatal error)\b\s*([A-Z]?\d+)?\s*:?\s*(.*)$/i.exec(t);
    if (m) { out.push({ level: /warn/i.test(m[3]) ? "warning" : "error", unit: Number(m[1]), line: Number(m[2]), message: ((m[4] ? m[4] + ": " : "") + m[5]).trim() }); continue; }
    m = /^(\d+):(\d+)\(\d+\):\s*(error|warning)\s*:?\s*(.*)$/i.exec(t);
    if (m) { out.push({ level: m[3].toLowerCase() === "warning" ? "warning" : "error", unit: Number(m[1]), line: Number(m[2]), message: m[4].trim() }); continue; }
    if (/^(?:ERROR|WARNING):\s*\d+ (?:compilation )?(?:errors?|warnings?)\b/i.test(t)) continue; // driver summary line
    m = /^(ERROR|WARNING):\s*(.*)$/i.exec(t);   // link errors have no line
    if (m) { out.push({ level: m[1].toLowerCase() === "warning" ? "warning" : "error", unit: 0, line: 0, message: m[2].trim() }); continue; }
    if (out.length && !/^\d+ (?:compilation )?(?:errors?|warnings?)\b/i.test(t) && !/^[-=*]+$/.test(t)) out[out.length - 1].message += " " + t; // wrapped message
  }
  return out;
}

const shlLines = (text) => String(text ?? "").split(/\r\n|\r|\n/);
const shlNl = (text) => (String(text).match(/\n/g) || []).length;

// Which workspace file holds this GLSL, and where? files: Map or [[path, text]].
// Returns { path, line } for GLSL line `srcLine` (1-based), or null.
//  1. the source is a file (or a whole template literal inside one): exact match
//  2. the source was assembled at runtime (#version prefix, ${} includes): match
//     the offending line's text plus its neighbours
function shlLocate(source, srcLine, files) {
  const entries = files instanceof Map ? [...files] : Array.isArray(files) ? files : [];
  const list = entries.map(([path, f]) => [path, typeof f === "string" ? f : f?.content]).filter(([, c]) => typeof c === "string" && c.length < 600000);
  const src = String(source || "");
  if (!list.length || !src.trim()) return null;
  const body = src.replace(/^\s+/, ""), lead = shlNl(src.slice(0, src.length - body.length));
  const whole = body.replace(/\s+$/, "");
  if (whole.length >= 12) {
    // Shader files and template literals are preferred over any other incidental match.
    let best = null;
    for (const [path, content] of list) {
      const at = content.indexOf(whole);
      if (at < 0) continue;
      const rank = /\.(?:glsl|frag|vert|vs|fs|shader)$/i.test(path) ? 0 : 1;
      if (!best || rank < best.rank) best = { rank, path, base: shlNl(content.slice(0, at)) - lead };
    }
    if (best) return { path: best.path, line: best.base + srcLine };
  }
  const want = (shlLines(src)[srcLine - 1] || "").trim();
  if (want.length < 4) return null;
  const sl = shlLines(src).map((l) => l.trim());
  let best = null;
  for (const [path, content] of list) {
    const fl = shlLines(content);
    for (let i = 0; i < fl.length; i++) {
      if (fl[i].trim() !== want) continue;
      let score = 1;
      for (const d of [-2, -1, 1, 2]) if (sl[srcLine - 1 + d] && fl[i + d] !== undefined && fl[i + d].trim() === sl[srcLine - 1 + d]) score++;
      if (!best || score > best.score) best = { score, path, line: i + 1 };
      else if (score === best.score && best.path !== path) best.amb = true;
    }
  }
  return best && best.score >= 2 && !best.amb ? { path: best.path, line: best.line }
    : best && !best.amb && want.length >= 12 ? { path: best.path, line: best.line } : null;
}

// Three lines ending on the reported one (121, 122, 123 for line 123): the
// cause of "missing ;" / "undeclared" is usually above the line the driver
// names. Near the top of the file the window slides down instead.
function shlContext(lines, line, count = 3) {
  if (!line || line < 1 || line > lines.length) return [];
  let from = Math.max(1, line - (count - 1)), to = Math.min(lines.length, from + count - 1);
  from = Math.max(1, Math.min(from, to - count + 1));
  const w = String(to).length, out = [];
  for (let n = from; n <= to; n++) {
    const text = String(lines[n - 1] ?? "").replace(/\t/g, "  ").replace(/\s+$/, "");
    out.push(`${n === line ? ">" : " "} ${String(n).padStart(w)} | ${text.length > 160 ? text.slice(0, 157) + "..." : text}`);
  }
  return out;
}

// Plain-language fixes for the messages that cost the most debugging time.
function shlHint(message, source, stage) {
  const m = String(message || ""), src = String(source || "");
  const es3 = /^\s*#version\s+300\s+es\b/m.test(src);
  if (/#version/.test(m) && /(?:must occur|first|before anything)/i.test(m)) return "#version must be the very first characters of the source: no leading newline or indent (a template literal that starts on the next line needs .trim()).";
  if (es3 && /gl_FragColor|gl_FragData/.test(m)) return "GLSL ES 3.00 has no gl_FragColor: declare `out vec4 fragColor;` in the fragment shader and write to it.";
  if (es3 && /texture2D|textureCube|texture3D/.test(m)) return "GLSL ES 3.00 renamed texture2D/textureCube to texture().";
  if (es3 && /\b(?:attribute|varying)\b/.test(m)) return "GLSL ES 3.00 replaced attribute/varying with in (vertex inputs, fragment inputs) and out (vertex outputs).";
  if (!es3 && /\b(?:in|out|layout)\b/.test(m) && /syntax error|unexpected|not supported/i.test(m)) return "in/out/layout need `#version 300 es` as the first line (and a WebGL2 context); WebGL1 shaders use attribute/varying.";
  if (/precision/i.test(m) && /(?:no default|float)/i.test(m)) return "Fragment shaders need `precision highp float;` (or mediump) before the first float declaration.";
  if (/wrong operand types|no operation .* exists|cannot convert|implicit conversion/i.test(m)) return "GLSL converts almost nothing implicitly: write 1.0 not 1, use float(i), and match vec/mat sizes (a float is never silently a vec3 in an assignment).";
  if (/undeclared identifier/.test(m) && /\bgl_(?:Vertex|ModelView|Normal|MultiTexCoord)/.test(m)) return "Fixed-function built-ins do not exist in WebGL: pass matrices and attributes as uniforms/in variables.";
  if (/Linking|varying|not written|not declared.*vertex|does not match/i.test(m) && !m.match(/:\s*\d+/)) return "Link errors: every fragment `in` needs a vertex `out` with the same name, type and interpolation; uniforms declared in both stages need the same precision.";
  if (/loop index|constant-index-expression|not constant/i.test(m)) return "Loop bounds and array indices must be constant expressions in ES 1.00; ES 3.00 allows dynamic loops but not dynamic sampler/uniform-block indexing.";
  return "";
}

// Raw payload from the preview frame -> console entries (one per log line).
//   p: { stage, api, source, log, linked?, label? }
//   files: workspace cache (Map path -> {content}) for resolving the file
function shlEntries(p, files) {
  const source = String(p.source || "");
  const srcLines = shlLines(source);
  const stage = String(p.stage || "shader").toLowerCase();
  const groups = new Map();
  for (const it of shlParseLog(p.log)) {
    // The driver often reports several messages for one line (undeclared
    // identifier, then the type errors it causes): one block, one context.
    const k = it.line ? "L" + it.line : "M" + groups.size;
    if (!groups.has(k)) groups.set(k, { line: it.line, items: [] });
    groups.get(k).items.push(it);
  }
  const out = [];
  for (const g of groups.values()) {
    const loc = g.line ? shlLocate(source, g.line, files) : null;
    let ctx, where, line = g.line;
    if (loc) {
      const content = files instanceof Map ? files.get(loc.path) : (files || []).find((e) => e[0] === loc.path)?.[1];
      ctx = shlContext(shlLines(typeof content === "string" ? content : content?.content), loc.line);
      where = loc.path; line = loc.line;
    } else {
      ctx = shlContext(srcLines, g.line);
      where = p.label || `<${stage} shader>`;
    }
    const heads = g.items.map((it) => (line ? `${where}(${line}): ${it.level}: ${it.message}` : `${where}: ${it.level}: ${it.message}`));
    const hints = [...new Set(g.items.filter((it) => it.level === "error").map((it) => shlHint(it.message, source, stage)).filter(Boolean))];
    out.push({
      level: g.items.some((it) => it.level === "error") ? "error" : "warn",
      kind: "shader",
      shaderLine: g.line || undefined,
      shaderFmt: true,
      loc: loc ? { path: loc.path, line: loc.line, col: 1 } : undefined,
      text: [...heads, ...ctx, ...hints.map((h) => "  hint: " + h)].join("\n"),
    });
  }
  return out;
}
