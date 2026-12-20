// Code-generation repair + complex-app scaffolding (pure, DOM-free).
// cgFix repairs one named defect class in model-written code;
// cgFixAll runs the safe pipeline and reports what it changed.
// cg* generators turn a small spec (selection text) into working
// scaffolds for complex applications. Wired in editor-ide-commands.js.
function cgMask(src) {
  const out = [...src]; let i = 0;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") out[i++] = " "; }
    else if (c === "/" && n === "*") { out[i] = out[i + 1] = " "; i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] !== "\n") out[i] = " "; i++; } if (i < src.length) { out[i] = out[i + 1] = " "; i += 2; } }
    else if (c === '"' || c === "'" || c === "`") { const q = c; out[i++] = " "; while (i < src.length && src[i] !== q) { if (src[i] === "\\") { out[i] = " "; if (src[i + 1] && src[i + 1] !== "\n") out[i + 1] = " "; i += 2; continue; } if (src[i] !== "\n") out[i] = " "; i++; } if (i < src.length) out[i++] = " "; }
    else i++;
  }
  return out.join("");
}
// Apply regex replacements only where the mask shows real code.
function cgCodeReplace(src, re, fn) {
  const masked = cgMask(src);
  let out = "", last = 0, m;
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  while ((m = g.exec(masked))) {
    out += src.slice(last, m.index) + fn(src.slice(m.index, m.index + m[0].length), m);
    last = m.index + m[0].length;
    if (!m[0].length) g.lastIndex++;
  }
  return out + src.slice(last);
}
const CG_FIXES = {
  "strip-fences": (s) => s.replace(/^\s*```[\w-]*\s*\n/, "").replace(/\n```\s*$/, "\n").replace(/```[a-z]*\n/g, "").replace(/```/g, ""),
  "strip-prose": (s) => s.split("\n").filter((l) => !/^\s*(here(?:'s| is)|sure[,!]|certainly[,!]|hope this helps|let me know|this code|the above code|note: this|explanation:)/i.test(l)).join("\n"),
  "smart-quotes": (s) => s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[–—]/g, "-").replace(/…/g, "..."),
  "invisible-chars": (s) => s.replace(/[\uFEFF\u200B-\u200D\u2060\u00AD]/g, "").replace(/\u00A0/g, " "),
  "line-endings": (s) => { let t = s.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n"); if (t && !t.endsWith("\n")) t += "\n"; return t; },
  "json-repair": (s) => {
    let t = s.trim().replace(/,\s*([}\]])/g, "$1");
    t = t.replace(/'([^'\\]*)'\s*:/g, '"$1":').replace(/:\s*'([^'\\]*)'/g, ': "$1"');
    t = t.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
    try { return JSON.stringify(JSON.parse(t), null, 2) + "\n"; } catch { return t; }
  },
  "python-literals": (s) => cgCodeReplace(s, /\b(True|False|None)\b/, (m) => ({ True: "true", False: "false", None: "null" }[m])),
  "remove-console": (s) => s.split("\n").filter((l) => !/^\s*console\.(log|debug|trace)\(/.test(l) && !/^\s*debugger;?\s*$/.test(l)).join("\n"),
  "var-to-const": (s) => s.split("\n").map((l) => {
    const m = /^(\s*)var\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=/u.exec(l);
    if (!m) return l;
    const rest = s.slice(s.indexOf(l) + l.length);
    const reassigned = new RegExp(`\\b${m[2]}\\s*(?:[-+*/%]?=(?!=)|\\+\\+|--)`).test(cgMask(rest));
    return l.replace(/^(\s*)var\s/, `$1${reassigned ? "let" : "const"} `);
  }).join("\n"),
  "strict-equality": (s) => cgCodeReplace(s, /(?<![=!<>])==(?!=)|!=(?!=)/, (m) => m === "==" ? "===" : "!=="),
  "require-to-import": (s) => s
    .replace(/^(\s*)const\s+(\{[^}]*\}|[\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*require\(["']([^"']+)["']\);?/gmu, '$1import $2 from "$3";')
    .replace(/^(\s*)const\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*require\(["']([^"']+)["']\)\.([\p{L}_$][\p{L}\p{N}_$]*);?/gmu, '$1import { $4 as $2 } from "$3";'),
  "exports-to-esm": (s) => s
    .replace(/^(\s*)module\.exports\s*=\s*/m, "$1export default ")
    .replace(/^(\s*)exports\.([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*/gmu, "$1export const $2 = "),
  "close-brackets": (s) => {
    const masked = cgMask(s), stack = [], pairs = { ")": "(", "]": "[", "}": "{" };
    for (const c of masked) {
      if ("([{".includes(c)) stack.push(c);
      else if (")]}".includes(c)) { if (stack[stack.length - 1] === pairs[c]) stack.pop(); }
    }
    if (!stack.length) return s;
    const closers = stack.reverse().map((c) => ({ "(": ")", "[": "]", "{": "}" }[c])).join("");
    return s.replace(/\n?$/, "\n") + closers + "\n";
  },
  "close-html": (s) => {
    const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "source", "wbr"]);
    const stack = [];
    for (const m of s.matchAll(/<\/?([a-zA-Z][\w-]*)(?:\s[^>]*)?(\/?)>/g)) {
      const tag = m[1].toLowerCase();
      if (VOID.has(tag) || m[2] === "/") continue;
      if (m[0].startsWith("</")) { const at = stack.lastIndexOf(tag); if (at >= 0) stack.length = at; }
      else stack.push(tag);
    }
    return stack.length ? s.replace(/\n?$/, "\n") + stack.reverse().map((t) => `</${t}>`).join("\n") + "\n" : s;
  },
  "decode-entities": (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&"),
  "literal-newlines": (s) => !s.includes("\n") && s.includes("\\n") ? s.replace(/\\n/g, "\n").replace(/\\t/g, "\t") : s,
  "dedupe-imports": (s) => {
    const byModule = new Map(), drop = new Set(), lines = s.split("\n");
    lines.forEach((l, i) => {
      const m = /^\s*import\s+(?:type\s+)?\{([^}]*)\}\s*from\s+["']([^"']+)["'];?\s*$/.exec(l);
      if (!m) return;
      const names = m[1].split(",").map((x) => x.trim()).filter(Boolean);
      if (byModule.has(m[2])) { const first = byModule.get(m[2]); first.names = [...new Set([...first.names, ...names])]; drop.add(i); }
      else byModule.set(m[2], { line: i, names: [...new Set(names)] });
    });
    return lines.filter((_, i) => !drop.has(i)).map((l, i) => {
      for (const [mod, rec] of byModule) if (rec.line === i) return `import { ${rec.names.sort().join(", ")} } from "${mod}";`;
      return l;
    }).join("\n");
  },
  "remove-unused-imports": (s) => {
    const core = globalThis.editorIde2Core;
    if (!core) return s;
    const unused = core.ide2UnusedImports(s);
    if (!unused.length) return s;
    const byLine = new Map();
    for (const u of unused) byLine.set(u.line, [...(byLine.get(u.line) || []), u.name]);
    return s.split("\n").map((l, i) => {
      const names = byLine.get(i);
      if (!names) return l;
      let next = l;
      for (const name of names) next = next.replace(new RegExp(`\\b${name.replace(/\$/g, "\\$")}\\s*(?:as\\s+\\w+)?\\s*,?\\s*`), "");
      next = next.replace(/,\s*\}/, " }").replace(/\{\s*\}\s*,?\s*/, "").replace(/import\s+from/, "import from");
      return /^\s*import\s+(?:from\s+)?["']/.test(next) && !/^\s*import\s+["']/.test(l) ? null : next;
    }).filter((l) => l !== null).join("\n");
  },
  "template-concat": (s) => s.split("\n").map((l) => {
    if (!/["'][^"']*["']\s*\+/.test(l) || l.includes("`")) return l;
    const m = /^(\s*(?:return|const|let|var)?[^=]*=?\s*)(.+?);?\s*$/.exec(l);
    if (!m || !m[2].includes("+")) return l;
    const parts = m[2].split(/\s*\+\s*/);
    if (parts.length < 2 || !parts.some((p) => /^["']/.test(p))) return l;
    const body = parts.map((p) => /^["'](.*)["']$/.exec(p)?.[1] ?? `\${${p}}`).join("");
    return `${m[1]}\`${body}\`;`;
  }).join("\n"),
  "duplicate-functions": (s) => {
    const core = globalThis.editorIde2Core;
    if (!core) return s;
    const spans = core.ide2FunctionSpans(s);
    const lastByName = new Map(spans.map((f) => [f.name, f]));
    const drop = spans.filter((f) => lastByName.get(f.name) !== f).sort((a, b) => b.start - a.start);
    let out = s;
    for (const f of drop) out = out.slice(0, f.start) + out.slice(f.end).replace(/^\n/, "");
    return out;
  },
  "any-to-unknown": (s) => cgCodeReplace(s, /(?<=[:<,(]\s*)any(?=\s*[,)>;\]])/, () => "unknown"),
  // A placeholder comment is refused, never rewritten into a stub: output
  // files never contain placeholder code (TODO bodies, not-implemented
  // throws, or comments standing in for code). The real implementation is
  // the only acceptable replacement, and only the author/agent can write it.
  "placeholder-stubs": (s) => {
    const m = /\/\/\s*TODO[:\s]*(?:implement|add logic|fill in)[^\n]*/i.exec(s);
    if (m) throw new Error(`placeholder comment (${m[0].trim()}) — write the real implementation instead. Stub code and comments standing in for code are never written to output files.`);
    return s;
  },
};
function cgFix(src, id) {
  const fn = CG_FIXES[id];
  if (!fn) return null;
  const text = fn(src);
  return { text, selStart: 0, selEnd: 0, changed: text !== src, id };
}
function cgFixAll(src) {
  const order = ["literal-newlines", "strip-fences", "strip-prose", "smart-quotes", "invisible-chars",
    "decode-entities", "line-endings", "python-literals", "strict-equality", "var-to-const",
    "require-to-import", "exports-to-esm", "dedupe-imports", "remove-unused-imports",
    "remove-console", "duplicate-functions", "close-brackets"];
  let text = src;
  const applied = [];
  for (const id of order) {
    const next = CG_FIXES[id](text);
    if (next !== text) applied.push(id);
    text = next;
  }
  return { text, selStart: 0, selEnd: 0, applied };
}
globalThis.editorCodegenCore = { cgFix, cgFixAll, CG_FIXES };
