// Console error dedupe + shader/undefined diagnosis helpers.
// A broken shader or animation loop can emit the same error every frame;
// identity is canonical (volatile tokens stripped, identifiers/shader
// lines/operand types kept) so repeats collapse to one counted row.
// ---- console dedupe ---------------------------------------------------------
// A broken shader / animation loop can emit the same error every frame.
// Identity is canonical: volatile tokens (addresses, context ids, data
// URLs, timestamps, repeat counts) are stripped, but identifiers, shader
// lines and operand types are kept — 'float' * 'int' at line 92 is a
// different error from line 93, and shaderLoadFailed undefined is the
// same error whether static check (TS2304) or runtime reported it.
function wspConsoleNorm(text) {
  return String(text || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/^\s*\[(?:check|test)\]\s*/i, "")
    .replace(/^\s*uncaught\s+/i, "")
    .replace(/data:[^\s)]+/g, "data:…")
    .replace(/\b(?:blob|https?):\/\/[^\s)]+/g, (u) => u.replace(/\/[0-9a-f-]{16,}/gi, "/…"))
    .replace(/0x[0-9a-f]+/gi, "0x…")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "uuid")
    .replace(/\[.WebGL[^\]]*\]/g, "[WebGL]")
    .replace(/\s*\(×\d+\)\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}
function wspUndefName(text) {
  const t = String(text || "");
  return t.match(/Cannot find name '([A-Za-z_$][\w$]*)'/)?.[1]
    || t.match(/(?:ReferenceError:\s*)?([A-Za-z_$][\w$]*) is not defined/)?.[1]
    || null;
}
function wspShaderLineOf(text) {
  const m = String(text || "").match(/\b(?:ERROR|WARNING):\s*\d+:(\d+):/i)
    || String(text || "").match(/shader (?:error|warning) \(line (\d+)\)/i);
  return m ? Number(m[1]) : 0;
}
function wspIsShaderText(text, kind) {
  return kind === "shader" || /\b(?:ERROR|WARNING):\s*\d+:\d+:/.test(String(text || ""))
    || /shader (?:compile|link|error)|getShaderInfoLog|glsl|hlsl|webgl|\b[EX]\d{4}\b/i.test(String(text || ""));
}
function wspConsoleKey(d, loc) {
  const level = d.level || "log";
  const text = wspConsoleNorm(d.text ?? d.message ?? "");
  if (d.shaderFmt) return `${level}|shader-log|${text}`; // already `file(line): msg` + context: identity is the text
  const shaderLine = d.shaderLine || wspShaderLineOf(text);
  // Static GLSL check + runtime compile log for the same float*int line
  // are one error (static loc line == runtime mapped source line).
  if (/wrong operand|operand type mismatch|no operation/.test(text) && loc?.path && loc?.line) {
    return `${level}|shader-operand|${loc.path}:${loc.line}`;
  }
  if (shaderLine && wspIsShaderText(text, d.kind)) {
    const core = text.replace(/^shader (?:error|warning) \(line \d+\):\s*/i, "")
      .replace(/^(?:shader (?:compile|link) (?:failed|error)[:\s]*)?(?:ERROR|WARNING):\s*\d+:\d+:\s*/i, "");
    return `${level}|shader|${loc?.path || ""}|${shaderLine}|${core}`;
  }
  const undef = wspUndefName(text);
  if (undef && level === "error") return `error|undef|${undef}`;
  return `${level}|${d.kind || ""}|${text}|${loc?.path || ""}:${loc?.line || 0}`;
}
// A shader compile log is one console.error carrying many ERROR lines:
// split it so each distinct shader error dedupes (and counts) on its own.
function wspExpandConsole(d) {
  // Raw compile/link log + GLSL source from the frame (sbx-diag.js): format as
  // `file(line): error: msg` with source context, one entry per log line.
  if (d.shader && typeof shlEntries === "function") {
    const made = shlEntries(d.shader, typeof wsp !== "undefined" ? wsp.cache : null);
    if (made.length) return made.map((e) => ({ ...d, ...e, shader: undefined, values: undefined, stack: undefined, count: d.count }));
  }
  const text = String(d.text || "");
  const dxc = [...text.matchAll(/^([\w./-]+\.(?:hlsl|hlsli|fx|cg|cginc))\((\d+)(?:,(\d+))?\):\s*(error|warning)\s+([A-Z]\d+):\s*(.+)$/gim)];
  if (dxc.length) return dxc.map((m) => ({ ...d, level: m[4].toLowerCase() === "warning" ? "warn" : "error", kind: "shader", shaderLine: Number(m[2]), loc: { path: m[1], line: Number(m[2]), col: Number(m[3]) || 1 }, text: `Shader ${m[4].toLowerCase()} (line ${m[2]}): ${m[5]}: ${m[6].trim()}`, values: undefined, stack: undefined }));
  const hits = [...text.matchAll(/^(?:\s*)(ERROR|WARNING):\s*\d+:(\d+):\s*(.+)$/gim)];
  if (!hits.length || (hits.length === 1 && text.trim().length < 200 && !/shader/i.test(text))) {
    return [wspIsShaderText(text, d.kind) && wspShaderLineOf(text)
      ? { ...d, kind: "shader", shaderLine: wspShaderLineOf(text) } : d];
  }
  return hits.map((m) => ({
    ...d,
    level: m[1].toUpperCase() === "WARNING" && d.level !== "error" ? "warn" : d.level,
    kind: "shader",
    shaderLine: Number(m[2]),
    text: `Shader ${m[1].toLowerCase()} (line ${m[2]}): ${m[3].trim()}`,
    values: undefined,
    stack: undefined,
  }));
}
// Map a GLSL line back to the workspace source line holding that shader
// text (template literal in JS/HTML, or a .glsl/.frag/.vert file), so the
// console location and fix excerpt point at the offending float* line,
// not at the JS compileShader call.
function wspShaderLocate(d, loc) {
  if (d.shaderFmt) return loc; // shader-log.js already resolved the file and line
  const shaderLine = d.shaderLine || wspShaderLineOf(d.text);
  if (!shaderLine || !(wsp.cache instanceof Map)) return loc;
  const quoted = [...String(d.text || "").matchAll(/'([A-Za-z_$][\w$]*)'/g)].map((m) => m[1]);
  const named = [...String(d.text || "").matchAll(/([\w./-]+\.(?:glsl|frag|vert|geom|comp|hlsl|hlsli|fx|wgsl|js|ts|html?))\b/g)].map((m) => m[1]);
  const paths = [...new Set([loc?.path, ...named.filter((p) => wsp.cache.has(p)), ...wsp.cache.keys()].filter(Boolean))];
  let best = null;
  for (const path of paths) {
    const content = wsp.cache.get(path)?.content;
    if (typeof content !== "string" || content.length > 512000) continue;
    const lines = content.split("\n");
    const blocks = [];
    if (/\.(?:glsl|frag|vert|geom|comp|hlsl|hlsli|fx|wgsl|shader)$/i.test(path)) blocks.push({ start: 1, count: lines.length });
    for (const m of content.matchAll(/<script[^>]*type=["']x-shader[^>]*>([\s\S]*?)<\/script>/gi)) {
      blocks.push({ start: content.slice(0, m.index + m[0].indexOf(m[1])).split("\n").length, count: m[1].split("\n").length });
    }
    for (const m of content.matchAll(/`([^`]*)`/g)) {
      if (!/\b(?:void\s+main|gl_FragColor|gl_Position|precision\s+\w+\s+float|uniform\s+\w+|#version)\b/.test(m[1])) continue;
      blocks.push({ start: content.slice(0, m.index).split("\n").length, count: m[1].split("\n").length });
    }
    for (const b of blocks) {
      if (shaderLine > b.count + 1) continue;
      const line = b.start + shaderLine - 1;
      if (line < 1 || line > lines.length) continue;
      const src = lines[line - 1] || "";
      let score = path === loc?.path ? 2 : named.includes(path) ? 4 : 0;
      if (/[*\/+\-]/.test(src) && /\bfloat\b|wrong operand/.test(String(d.text))) score += 3;
      if (quoted.some((q) => src.includes(q))) score += 3;
      if (/;|\b(?:float|vec[234]|mat[234]|int|uniform|varying|attribute)\b/.test(src)) score += 1;
      if (!best || score > best.score) best = { score, path, line, col: 1, shaderLine };
    }
  }
  return best ? { path: best.path, line: best.line, col: 1, shaderLine } : loc;
}
function wspDedupePush(list, item, cap = 20) {
  const key = wspConsoleKey({ level: item.level || "error", kind: item.kind, text: item.message, shaderLine: item.shaderLine },
    item.path ? { path: item.path, line: item.line } : null);
  const prev = list.find((x) => x._key === key);
  if (prev) { prev.count = (prev.count || 1) + (item.count || 1); return prev; }
  if (list.length >= cap) return null;
  const entry = { ...item, count: item.count || 1, _key: key };
  list.push(entry);
  return entry;
}
function wspConsoleHint(e) {
  const msg = String(e.message || "");
  if (/Transition was aborted|ViewTransition|startViewTransition/i.test(msg)) {
    return "document.startViewTransition() rejects (ready / finished / updateCallbackDone) when the document is hidden or a newer transition starts: call it only when `!document.hidden && document.startViewTransition`, otherwise run the update directly, and add `.catch(() => {})` to every transition promise you do not await.";
  }
  if (/\bthree(?:@[\w.-]+)?(?:\/|\.module|\.min|\.js)|esm\.sh\/three\b/i.test(msg)) {
    return "Do not use three.js (its CDN modules fail to load in the sandbox and add no value here). Use raw WebGL2: canvas.getContext('webgl2'), GLSL ES 3.00 shaders (#version 300 es), your own mat4 helpers, and an explicit depth convention.";
  }
  if (/Failed to fetch dynamically imported module|Failed to load resource|Failed to load <script>/i.test(msg) && /https?:\/\/(?:esm\.sh|cdn\.|unpkg|cdnjs|cdn\.jsdelivr)/i.test(msg)) {
    return "A CDN module failed to load (404, offline or blocked). Prefer self-contained workspace files with no runtime CDN imports; vendor the code or write the small helper yourself.";
  }
  if (/willReadFrequently/.test(msg)) {
    return "Pass { willReadFrequently: true } to the FIRST canvas.getContext('2d', ...) call for any canvas you read back with getImageData; or avoid readbacks (keep pixel data in a typed array).";
  }
  if (/ERR_NAME_NOT_RESOLVED|ERR_QUIC|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION|Failed to fetch|NetworkError/i.test(msg) && (e.kind === "network" || /^Failed to load resource/i.test(msg))) {
    return "The request never reached a server (DNS, offline, reset or CORS/CSP block). The app must handle a failed fetch (catch + visible error state + retry) and must not depend on external hosts to render.";
  }
  if ((e.kind === "shader" || wspIsShaderText(msg, e.kind)) && /wrong operand|no operation|cannot convert/.test(msg)) {
    return `GLSL (ES 1.00 and 3.00) has no implicit int->float conversion and operand types must match${e.shaderLine ? ` at shader line ${e.shaderLine}` : ""}: use float literals (1.0, not 1), float() casts, and matching vec dimensions for '*'/'/'/'+'/'-'.`;
  }
  const name = wspUndefName(msg);
  if (name && wsp.cache instanceof Map) {
    const hits = [], similar = new Set();
    const dist = (a, b) => { const d = Array.from({ length: b.length + 1 }, (_, i) => i); for (let i = 1; i <= a.length; i++) { let prev = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; } } return d[b.length]; };
    for (const [path, f] of wsp.cache) {
      if (typeof f?.content !== "string") continue;
      f.content.split("\n").forEach((text, i) => {
        if (new RegExp(`\\b${name}\\b`).test(text) && !(path === e.path && i + 1 === e.line)) hits.push(`${path}:${i + 1}`);
        for (const m of text.matchAll(/\b(?:let|const|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) {
          if (m[1] !== name && (dist(name.toLowerCase(), m[1].toLowerCase()) <= 3 || m[1].toLowerCase().includes(name.toLowerCase().slice(0, 6)))) similar.add(m[1]);
        }
      });
    }
    return `'${name}' is never declared in scope — declare/initialize it before use (or fix the reference)${similar.size ? `; similar declared names: ${[...similar].slice(0, 5).join(", ")}` : ""}${hits.length ? `; other uses: ${hits.slice(0, 5).join(", ")}` : ""}.`;
  }
  return "";
}
