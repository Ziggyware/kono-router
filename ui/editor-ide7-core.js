// IDE layer 7: pure transforms/reports/generators (no DOM), unit-tested in
// tests/editor_ide7_test.ts. Commands wiring lives in editor-ide-commands.js.
const i7Lines = (t) => String(t ?? "").split("\n");
const i7Pascal = (s) => String(s).replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
  .replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, "") || "Item";
const i7Camel = (s) => { const p = i7Pascal(s); return p[0].toLowerCase() + p.slice(1); };

// ---- IDE features (24) ----------------------------------------------------
function ide7JsonSortKeys(text) {
  const sort = (v) => Array.isArray(v) ? v.map(sort)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
      : v;
  return JSON.stringify(sort(JSON.parse(text)), null, 2);
}
function ide7JsonFlatten(text) {
  const out = {};
  const walk = (v, path) => {
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length) {
      for (const [k, child] of Object.entries(v)) walk(child, path ? `${path}.${k}` : k);
    } else if (Array.isArray(v) && v.length) {
      v.forEach((child, i) => walk(child, `${path}[${i}]`));
    } else out[path || "$"] = v;
  };
  walk(JSON.parse(text), "");
  return JSON.stringify(out, null, 2);
}
function ide7JsonUnflatten(text) {
  const flat = JSON.parse(text);
  let root = null;
  for (const [path, value] of Object.entries(flat)) {
    const parts = path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean);
    if (root === null) root = /^\d+$/.test(parts[0]) ? [] : {};
    let cur = root;
    parts.forEach((part, i) => {
      const key = Array.isArray(cur) ? Number(part) : part;
      if (i === parts.length - 1) cur[key] = value;
      else {
        if (cur[key] === undefined) cur[key] = /^\d+$/.test(parts[i + 1]) ? [] : {};
        cur = cur[key];
      }
    });
  }
  return JSON.stringify(root ?? {}, null, 2);
}
function ide7YamlToJson(text) {
  // Flat mapping + "- item" lists under a key; scalars typed (bool/null/number).
  const scalar = (s) => {
    s = s.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    if (s === "true") return true;
    if (s === "false") return false;
    if (s === "null" || s === "~") return null;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
    return s;
  };
  const obj = {};
  let listKey = null;
  for (const raw of i7Lines(text)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim() === "---") continue;
    const item = line.match(/^\s*-\s+(.*)$/);
    if (item && listKey) { obj[listKey].push(scalar(item[1])); continue; }
    const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!m) throw new Error(`unsupported YAML line: ${raw}`);
    if (m[2] === "") { obj[m[1]] = []; listKey = m[1]; }
    else { obj[m[1]] = scalar(m[2]); listKey = null; }
  }
  return JSON.stringify(obj, null, 2);
}
function ide7JsonToYaml(text) {
  const obj = JSON.parse(text);
  const scalar = (v) => v === null ? "null"
    : typeof v === "string" && /[:#\n]|^\s|\s$/.test(v) ? JSON.stringify(v) : String(v);
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) {
      out.push(`${k}:`);
      for (const item of v) out.push(`  - ${scalar(item)}`);
    } else if (v && typeof v === "object") {
      out.push(`${k}:`);
      for (const [k2, v2] of Object.entries(v)) out.push(`  ${k2}: ${scalar(v2)}`);
    } else out.push(`${k}: ${scalar(v)}`);
  }
  return out.join("\n");
}
function ide7MarkdownTableToCsv(text) {
  const rows = i7Lines(text).map((l) => l.trim()).filter((l) => l.startsWith("|"))
    .map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()))
    .filter((cells) => !cells.every((c) => /^:?-{2,}:?$/.test(c)));
  const cell = (v) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  return rows.map((r) => r.map(cell).join(",")).join("\n");
}
function ide7CsvToMarkdownTable(text) {
  const parseRow = (line) => {
    const cells = []; let cur = "", quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') quoted = false;
        else cur += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") { cells.push(cur); cur = ""; }
      else cur += c;
    }
    cells.push(cur);
    return cells.map((c) => c.trim().replace(/\|/g, "\\|"));
  };
  const rows = i7Lines(text).filter((l) => l.trim()).map(parseRow);
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(width - r.length).fill("")];
  const [head, ...body] = rows.map(pad);
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}
function ide7HtmlEntitiesEncode(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function ide7HtmlEntitiesDecode(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name) => named[name.toLowerCase()] ?? m);
}
function ide7UrlEncodeLines(text) {
  return i7Lines(text).map((l) => encodeURIComponent(l)).join("\n");
}
function ide7SlugifyLines(text) {
  return i7Lines(text).map((l) => l.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")).join("\n");
}
function ide7CaesarShift(text, shift = 3) {
  const n = ((shift % 26) + 26) % 26;
  return String(text).replace(/[a-zA-Z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(base + (c.charCodeAt(0) - base + n) % 26);
  });
}
const I7_MORSE = { A: ".-", B: "-...", C: "-.-.", D: "-..", E: ".", F: "..-.", G: "--.",
  H: "....", I: "..", J: ".---", K: "-.-", L: ".-..", M: "--", N: "-.", O: "---",
  P: ".--.", Q: "--.-", R: ".-.", S: "...", T: "-", U: "..-", V: "...-", W: ".--",
  X: "-..-", Y: "-.--", Z: "--..", 0: "-----", 1: ".----", 2: "..---", 3: "...--",
  4: "....-", 5: ".....", 6: "-....", 7: "--...", 8: "---..", 9: "----." };
function ide7MorseEncode(text) {
  return i7Lines(text).map((line) => line.toUpperCase().split(/\s+/).filter(Boolean)
    .map((word) => [...word].map((c) => I7_MORSE[c] || "?").join(" ")).join(" / ")).join("\n");
}
function ide7MorseDecode(text) {
  const rev = Object.fromEntries(Object.entries(I7_MORSE).map(([k, v]) => [v, k]));
  return i7Lines(text).map((line) => line.split(/\s*\/\s*/).map((word) =>
    word.split(/\s+/).filter(Boolean).map((code) => rev[code] || "?").join("")).join(" ")).join("\n");
}
function ide7RomanNumerals(text) {
  const table = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"],
    [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
  const toRoman = (n) => {
    let out = "";
    for (const [v, s] of table) while (n >= v) { out += s; n -= v; }
    return out;
  };
  const fromRoman = (s) => {
    let total = 0, prev = 0;
    const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
    for (const c of [...s].reverse()) {
      const v = values[c];
      total += v < prev ? -v : v;
      prev = Math.max(prev, v);
    }
    return total;
  };
  return i7Lines(text).map((l) => {
    const t = l.trim();
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      return n >= 1 && n <= 3999 ? toRoman(n) : `${t} (out of range 1-3999)`;
    }
    if (/^[IVXLCDM]+$/i.test(t)) return String(fromRoman(t.toUpperCase()));
    return l;
  }).join("\n");
}
function ide7CronExplain(text) {
  const fields = String(text).trim().split(/\s+/);
  if (fields.length !== 5) return ["(expected 5 cron fields: minute hour day-of-month month day-of-week)"];
  const names = ["minute", "hour", "day of month", "month", "day of week"];
  const explain = (f, name) => {
    if (f === "*") return `${name}: every`;
    if (f.startsWith("*/")) return `${name}: every ${f.slice(2)}`;
    if (f.includes("-")) return `${name}: ${f.replace("-", " through ")}`;
    if (f.includes(",")) return `${name}: at ${f.split(",").join(", ")}`;
    return `${name}: at ${f}`;
  };
  return fields.map((f, i) => explain(f, names[i]));
}
function ide7SemverCompare(text) {
  const versions = String(text).match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g) || [];
  if (versions.length < 2) return ["(need two versions like 1.2.3 and 1.10.0)"];
  const parse = (v) => {
    const [core, pre = ""] = v.split("-");
    return { nums: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
  };
  const cmp = (a, b) => {
    const pa = parse(a), pb = parse(b);
    for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
    if (!pa.pre.length && !pb.pre.length) return 0;
    if (!pa.pre.length) return 1;
    if (!pb.pre.length) return -1;
    for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
      if (pa.pre[i] === undefined) return -1;
      if (pb.pre[i] === undefined) return 1;
      const na = /^\d+$/.test(pa.pre[i]), nb = /^\d+$/.test(pb.pre[i]);
      if (na && nb && Number(pa.pre[i]) !== Number(pb.pre[i])) return Number(pa.pre[i]) - Number(pb.pre[i]);
      if (na !== nb) return na ? -1 : 1;
      if (pa.pre[i] !== pb.pre[i]) return pa.pre[i] < pb.pre[i] ? -1 : 1;
    }
    return 0;
  };
  const [a, b] = versions;
  const c = cmp(a, b);
  return [`${a} ${c < 0 ? "<" : c > 0 ? ">" : "="} ${b}`,
    `newer: ${c >= 0 ? a : b}`];
}
function ide7GlobToRegex(text) {
  return i7Lines(text).map((pattern) => {
    let out = "^";
    for (let i = 0; i < pattern.length; i++) {
      const c = pattern[i];
      if (c === "*") {
        if (pattern[i + 1] === "*") {
          if (pattern[i + 2] === "/") { out += "(?:.*/)?"; i += 2; }
          else { out += ".*"; i++; }
        } else out += "[^/]*";
      } else if (c === "?") out += "[^/]";
      else if (c === "[") {
        const end = pattern.indexOf("]", i);
        if (end === -1) out += "\\[";
        else { out += pattern.slice(i, end + 1).replace("[!", "[^"); i = end; }
      } else out += c.replace(/[.+^${}()|\\]/g, "\\$&");
    }
    return out + "$";
  }).join("\n");
}
function ide7RegexEscapeLines(text) {
  return i7Lines(text).map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\n");
}
function ide7TodoAudit(text) {
  const out = [];
  i7Lines(text).forEach((l, i) => {
    const m = l.match(/\b(TODO|FIXME|HACK|XXX)\b[:\s-]*(.*)/);
    if (m) out.push(`${i + 1}: ${m[1]} ${m[2].trim()}`.trim());
  });
  return out.length ? out : ["(no TODO/FIXME/HACK/XXX markers)"];
}
function ide7ConsoleAudit(text) {
  const counts = new Map(), lines = [];
  i7Lines(text).forEach((l, i) => {
    for (const m of l.matchAll(/\bconsole\.(log|warn|error|debug|info|trace)\b/g)) {
      counts.set(m[1], (counts.get(m[1]) || 0) + 1);
      lines.push(`${i + 1}: console.${m[1]}`);
    }
  });
  if (!lines.length) return ["(no console calls)"];
  const summary = [...counts.entries()].sort().map(([k, v]) => `${k} x${v}`).join(", ");
  return [`total ${lines.length} (${summary})`, ...lines];
}
function ide7ImgAltAudit(text) {
  const out = [];
  i7Lines(text).forEach((l, i) => {
    for (const m of l.matchAll(/<img\b[^>]*>/gi)) {
      const tag = m[0];
      const alt = tag.match(/\balt\s*=\s*"([^"]*)"/i) || tag.match(/\balt\s*=\s*'([^']*)'/i);
      if (!alt) out.push(`${i + 1}: img missing alt`);
      else if (alt[1] === "" && !/aria-hidden\s*=\s*"true"/i.test(tag)) {
        out.push(`${i + 1}: img empty alt (mark decorative with aria-hidden if intended)`);
      }
    }
  });
  return out.length ? out : ["(all images have alt text)"];
}
function ide7HeadingAudit(text) {
  const out = [];
  let prev = 0, h1 = 0;
  i7Lines(text).forEach((l, i) => {
    const m = l.match(/^(#{1,6})\s+(.*)/);
    if (!m) return;
    const level = m[1].length;
    if (level === 1) h1++;
    if (prev && level > prev + 1) out.push(`${i + 1}: heading jumps h${prev} to h${level} "${m[2].trim()}"`);
    prev = level;
  });
  if (h1 === 0) out.push("no h1 heading");
  if (h1 > 1) out.push(`${h1} h1 headings (expected one)`);
  return out.length ? out : ["(heading hierarchy ok)"];
}
function ide7CollapseBlankLines(text) {
  return String(text).replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "").replace(/\n*$/, "\n");
}
function ide7TabsToSpaces(text, width = 4) {
  return i7Lines(text).map((l) => {
    let out = "", col = 0;
    for (const c of l) {
      if (c === "\t") { const n = width - (col % width); out += " ".repeat(n); col += n; }
      else { out += c; col++; }
    }
    return out;
  }).join("\n");
}
function ide7AlignEquals(text) {
  const lines = i7Lines(text);
  const parts = lines.map((l) => {
    const m = l.match(/^(\s*[^=\n]+?)\s*=\s*(.*)$/);
    return m && !/[=!<>]=/.test(l.slice(m[1].length)) ? [m[1], m[2]] : null;
  });
  const width = Math.max(0, ...parts.filter(Boolean).map(([lhs]) => lhs.length));
  return lines.map((l, i) => parts[i]
    ? `${parts[i][0].padEnd(width)} = ${parts[i][1]}` : l).join("\n");
}
function ide7ExtractUuids(text) {
  const seen = [...new Set((String(text)
    .match(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g) || [])
    .map((u) => u.toLowerCase()))];
  return seen.length ? seen : ["(no uuids)"];
}

// ---- Code-generation fixes (24) -------------------------------------------
const IDE7_FIXES = {
  "find-index-to-some": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.findIndex\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s*!==\s*-1/g,
    "$1.some($2)"),
  "filter-length-to-some": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.filter\(([^()]*(?:\([^()]*\)[^()]*)*)\)\.length\s*>\s*0/g,
    "$1.some($2)"),
  "async-return-await": (t) => t.replace(/\breturn\s+await\s+/g, "return "),
  "promise-executor-resolve": (t) => t.replace(
    /\bnew Promise\(\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*\1\(([^()]*)\)\)/g, "Promise.resolve($2)"),
  "foreach-push-spread": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.forEach\(\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*([A-Za-z_$][\w$.]*)\.push\(\2\)\)/g,
    "$3.push(...$1)"),
  "date-iso-slice": (t) => t.replace(
    /\.toISOString\(\)\.split\(["']T["']\)\[0\]/g, ".toISOString().slice(0, 10)"),
  "fetch-then-json-await": (t) => t.replace(
    /\bfetch\(([^()]*)\)\.then\(\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*\2\.json\(\)\)/g,
    "(await (await fetch($1)).json())"),
  "onclick-add-event-listener": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.onclick\s*=\s*([A-Za-z_$][\w$.]*)\s*;/g,
    "$1.addEventListener(\"click\", $2);"),
  "qsa-array-from-spread": (t) => t.replace(
    /\bArray\.from\((document\.querySelectorAll\([^()]*\))\)/g, "[...$1]"),
  "regex-match-test": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.match\((\/[^/\n]+\/[a-z]*)\)\s*!==\s*null/g, "$2.test($1)"),
  "copy-sort": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.sort\(\)/g, "[...$1].sort()"),
  "to-reversed": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.slice\(\)\.reverse\(\)/g, "$1.toReversed()"),
  "rethrow-catch-remove": (t) => t.replace(
    /\.catch\(\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*\{\s*throw\s+\1;\s*\}\)/g, ""),
  "if-return-boolean": (t) => t.replace(
    /\bif\s*\(([^()]+)\)\s*return\s+true;\s*else\s+return\s+false;/g, "return Boolean($1);"),
  "var-to-let": (t) => t.replace(/(^|[\s;{(])var\s+(?=[A-Za-z_$])/gm, "$1let "),
  "function-expression-arrow": (t) => t.replace(
    /\b(const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*function\s*\(([^()]*)\)\s*\{\s*return\s+([^;]+);\s*\};/g,
    "$1 $2 = ($3) => $4;"),
  "string-concat-template": (t) => t.replace(
    /(["'])([^"']*)\1\s*\+\s*([A-Za-z_$][\w$.]*)\s*\+\s*(["'])([^"']*)\4/g,
    (_, _q, before, expr, _q2, after) => "`" + before + "${" + expr + "}" + after + "`"),
  "self-assign-compound": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\s*=\s*\1\s*([+\-*/%])\s*/g, "$1 $2= "),
  "splice-clear-length": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.splice\(0,\s*\1\.length\)/g, "$1.length = 0"),
  "optional-element-access": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\s*&&\s*\1\[([^\]]+)\]/g, "$1?.[$2]"),
  "logical-assign": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\s*=\s*\1\s*(\?\?|\|\||&&)\s*/g, "$1 $2= "),
  "temp-swap-destructure": (t) => t.replace(
    /\b(?:let|const|var)\s+temp\s*=\s*([A-Za-z_$][\w$.]*);\s*\1\s*=\s*([A-Za-z_$][\w$.]*);\s*\2\s*=\s*temp;/g,
    "[$1, $2] = [$2, $1];"),
  "destructure-first-element": (t) => t.replace(
    /\b(const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$.]*)\[0\];/g,
    "$1 [$2] = $3;"),
  "destructure-property": (t) => t.replace(
    /\b(const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$.]*)\.\2;/g,
    "$1 { $2 } = $3;"),
  "default-undefined-nullish-assign": (t) => t.replace(
    /\bif\s*\(\s*([A-Za-z_$][\w$.]*)\s*===\s*undefined\s*\)\s*\1\s*=\s*/g, "$1 ??= "),
  "includes-or-chain": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\s*===\s*(["'][^"']*["'])\s*\|\|\s*\1\s*===\s*(["'][^"']*["'])/g,
    "[$2, $3].includes($1)"),
  "array-is-array-tostring": (t) => t.replace(
    /\bObject\.prototype\.toString\.call\(([^()]+)\)\s*===\s*["']\[object Array\]["']/g,
    "Array.isArray($1)"),
  "localstorage-set-json": (t) => t.replace(
    /\blocalStorage\.setItem\(([^,()]+),\s*([A-Za-z_$][\w$.]*)\)/g,
    "localStorage.setItem($1, JSON.stringify($2))"),
  "localstorage-get-parse-null": (t) => t.replace(
    /\bJSON\.parse\(localStorage\.getItem\(([^()]+)\)\)/g,
    "JSON.parse(localStorage.getItem($1) ?? \"null\")"),
  "button-type-button": (t) => t.replace(/<button(?![^>]*\btype=)([\s>])/g, "<button type=\"button\"$1"),
  "anchor-rel-noopener": (t) => t.replace(
    /<a\b([^>]*\btarget="_blank")(?![^>]*\brel=)([^>]*)>/g,
    "<a$1 rel=\"noopener noreferrer\"$2>"),
  "img-lazy-loading": (t) => t.replace(
    /<img(?![^>]*\bloading=)([\s>])/g, "<img loading=\"lazy\" decoding=\"async\"$1"),
  "node-builtin-prefix": (t) => t.replace(
    /\bfrom\s+(["'])(fs|path|os|crypto|http|https|url|util|events|stream|child_process)\1/g,
    "from $1node:$2$1"),
  "commonjs-default-export": (t) => t.replace(
    /^\s*module\.exports\s*=\s*([A-Za-z_$][\w$.]*)\s*;/gm, "export default $1;"),
  "dirname-import-meta": (t) => t.replace(/\b__dirname\b/g, "import.meta.dirname"),
  "buffer-constructor": (t) => t.replace(/\bnew Buffer\(/g, "Buffer.from("),
  "alert-to-console-warn": (t) => t.replace(/(?<![\w$.])alert\(/g, "console.warn("),
  "document-write-append": (t) => t.replace(
    /\bdocument\.write\(([^()]+)\)\s*;/g, "document.body.append($1);"),
  "split-empty-spread": (t) => t.replace(
    /\b([A-Za-z_$][\w$.]*)\.split\(["']["']\)/g, "[...$1]"),
  "error-cause": (t) => t.replace(
    /\bnew Error\((["'][^"']*["'])\s*\+\s*([A-Za-z_$][\w$]*)\.message\)/g,
    "new Error($1, { cause: $2 })"),
};
function ide7Fix(text, id) {
  const fn = IDE7_FIXES[id];
  if (!fn) throw new Error(`unknown fix ${id}`);
  const out = fn(String(text));
  return { text: out, changed: out !== String(text) };
}

// ---- Complex-app generators (20, parseable JS) ----------------------------
function ide7Gen(id, spec = "") {
  const name = i7Pascal((i7Lines(spec).find((l) => l.trim()) || "Item").trim());
  const camel = i7Camel(name);
  switch (id) {
    case "a-star-pathfinding": return `export function ${camel}Path(grid, start, goal) {
  const rows = grid.length, cols = grid[0]?.length || 0;
  const key = (x, y) => x + "," + y;
  const heuristic = (x, y) => Math.abs(x - goal.x) + Math.abs(y - goal.y);
  const open = [{ ...start, g: 0, f: heuristic(start.x, start.y), parent: null }];
  const best = new Map([[key(start.x, start.y), 0]]);
  while (open.length) {
    open.sort((a, b) => a.f - b.f);
    const cur = open.shift();
    if (cur.x === goal.x && cur.y === goal.y) {
      const path = [];
      for (let node = cur; node; node = node.parent) path.push({ x: node.x, y: node.y });
      return path.reverse();
    }
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = cur.x + dx, y = cur.y + dy;
      if (x < 0 || y < 0 || x >= cols || y >= rows || grid[y][x]) continue;
      const g = cur.g + 1;
      if (g >= (best.get(key(x, y)) ?? Infinity)) continue;
      best.set(key(x, y), g);
      open.push({ x, y, g, f: g + heuristic(x, y), parent: cur });
    }
  }
  return null;
}`;
    case "knapsack-solver": return `export function ${camel}Knapsack(items, capacity) {
  if (!Number.isInteger(capacity) || capacity < 0) throw new Error("capacity must be a non-negative integer");
  const dp = Array.from({ length: items.length + 1 }, () => new Array(capacity + 1).fill(0));
  for (let i = 1; i <= items.length; i++) {
    const { weight, value } = items[i - 1];
    for (let c = 0; c <= capacity; c++) {
      dp[i][c] = weight <= c
        ? Math.max(dp[i - 1][c], dp[i - 1][c - weight] + value)
        : dp[i - 1][c];
    }
  }
  const chosen = [];
  let c = capacity;
  for (let i = items.length; i > 0; i--) {
    if (dp[i][c] !== dp[i - 1][c]) { chosen.push(items[i - 1]); c -= items[i - 1].weight; }
  }
  return { value: dp[items.length][capacity], items: chosen.reverse() };
}`;
    case "expression-parser": return `export function ${camel}Evaluate(source) {
  const tokens = String(source).match(/\\d+(?:\\.\\d+)?|[+\\-*/()%^]/g) || [];
  if (tokens.join("") !== String(source).replace(/\\s+/g, "")) throw new Error("invalid expression");
  let pos = 0;
  const peek = () => tokens[pos];
  function primary() {
    const token = tokens[pos++];
    if (token === "(") { const value = expr(); if (tokens[pos++] !== ")") throw new Error("missing )"); return value; }
    if (token === "-") return -primary();
    if (token === "+") return primary();
    const value = Number(token);
    if (Number.isNaN(value)) throw new Error("expected number, got " + token);
    return value;
  }
  function power() {
    let value = primary();
    while (peek() === "^") { pos++; value = value ** power(); }
    return value;
  }
  function term() {
    let value = power();
    while (peek() === "*" || peek() === "/" || peek() === "%") {
      const op = tokens[pos++], rhs = power();
      value = op === "*" ? value * rhs : op === "/" ? value / rhs : value % rhs;
    }
    return value;
  }
  function expr() {
    let value = term();
    while (peek() === "+" || peek() === "-") {
      const op = tokens[pos++], rhs = term();
      value = op === "+" ? value + rhs : value - rhs;
    }
    return value;
  }
  const result = expr();
  if (pos !== tokens.length) throw new Error("trailing tokens");
  return result;
}`;
    case "json-patch": return `export function ${camel}Diff(before, after, path = "") {
  const escape = (s) => String(s).replace(/~/g, "~0").replace(/\\//g, "~1");
  if (Object.is(before, after)) return [];
  const bothObjects = before && after && typeof before === "object" && typeof after === "object";
  if (!bothObjects) return [{ op: "replace", path, value: after }];
  const ops = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const child = path + "/" + escape(key);
    if (!(key in after)) ops.push({ op: "remove", path: child });
    else if (!(key in before)) ops.push({ op: "add", path: child, value: after[key] });
    else ops.push(...${camel}Diff(before[key], after[key], child));
  }
  return ops;
}
export function ${camel}ApplyPatch(doc, ops) {
  const root = structuredClone(doc);
  const unescape = (s) => s.replace(/~1/g, "/").replace(/~0/g, "~");
  for (const op of ops) {
    if (op.path === "") { if (op.op !== "remove") return structuredClone(op.value); continue; }
    const parts = op.path.split("/").slice(1).map(unescape);
    let cur = root;
    for (const part of parts.slice(0, -1)) cur = cur[Array.isArray(cur) ? Number(part) : part];
    const last = parts[parts.length - 1];
    if (Array.isArray(cur)) {
      const index = last === "-" ? cur.length : Number(last);
      if (op.op === "add") cur.splice(index, 0, op.value);
      else if (op.op === "remove") cur.splice(index, 1);
      else cur[index] = op.value;
    } else if (op.op === "remove") delete cur[last];
    else cur[last] = op.value;
  }
  return root;
}`;
    case "json-schema": return `export function validate${name}Schema(value, schema, path = "$") {
  const errors = [];
  const typeOf = (v) => Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  if (schema.type && typeOf(value) !== schema.type) {
    return [path + ": expected " + schema.type + ", got " + typeOf(value)];
  }
  if (schema.enum && !schema.enum.some((option) => Object.is(option, value))) {
    errors.push(path + ": not one of " + JSON.stringify(schema.enum));
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(path + ": below minimum " + schema.minimum);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(path + ": above maximum " + schema.maximum);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(path + ": shorter than " + schema.minLength);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(path + ": does not match " + schema.pattern);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => errors.push(...validate${name}Schema(item, schema.items, path + "[" + i + "]")));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(path + "." + key + ": required");
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (key in value) errors.push(...validate${name}Schema(value[key], sub, path + "." + key));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in (schema.properties || {}))) errors.push(path + "." + key + ": unexpected property");
      }
    }
  }
  return errors;
}`;
    case "safe-markdown": return `export function render${name}Markdown(source) {
  const escape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const inline = (s) => escape(s)
    .replace(/\`([^\`]+)\`/g, "<code>$1</code>")
    .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>")
    .replace(/\\*([^*]+)\\*/g, "<em>$1</em>")
    .replace(/\\[([^\\]]+)\\]\\((https?:[^)\\s]+)\\)/g,
      '<a href="$2" rel="noopener noreferrer">$1</a>');
  const out = [];
  let inList = false;
  for (const line of String(source).split("\\n")) {
    const heading = line.match(/^(#{1,6})\\s+(.*)$/);
    const item = line.match(/^[-*]\\s+(.*)$/);
    if (item) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push("<li>" + inline(item[1]) + "</li>");
      continue;
    }
    if (inList) { out.push("</ul>"); inList = false; }
    if (heading) {
      const level = heading[1].length;
      out.push("<h" + level + ">" + inline(heading[2]) + "</h" + level + ">");
    } else if (line.trim()) out.push("<p>" + inline(line) + "</p>");
  }
  if (inList) out.push("</ul>");
  return out.join("\\n");
}`;
    case "color-palette": return `export function ${camel}Palette(hue, saturation = 70, lightness = 50) {
  const hsl = (h, s, l) => "hsl(" + ((h % 360) + 360) % 360 + " " + s + "% " + l + "%)";
  return {
    base: hsl(hue, saturation, lightness),
    complementary: hsl(hue + 180, saturation, lightness),
    analogous: [hsl(hue - 30, saturation, lightness), hsl(hue + 30, saturation, lightness)],
    triadic: [hsl(hue + 120, saturation, lightness), hsl(hue + 240, saturation, lightness)],
    shades: [20, 35, 50, 65, 80].map((l) => hsl(hue, saturation, l)),
  };
}
export function ${camel}ContrastRatio(hexA, hexB) {
  const luminance = (hex) => {
    const n = parseInt(hex.replace("#", ""), 16);
    const channel = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  };
  const [hi, lo] = [luminance(hexA), luminance(hexB)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}`;
    case "cursor-pagination": return `export function ${camel}Page(items, { cursor = null, limit = 20, key = (item) => item.id } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
  const sorted = [...items].sort((a, b) => String(key(a)).localeCompare(String(key(b)), undefined, { numeric: true }));
  const after = cursor === null ? sorted
    : sorted.filter((item) => String(key(item)).localeCompare(String(cursor), undefined, { numeric: true }) > 0);
  const page = after.slice(0, limit);
  return {
    items: page,
    nextCursor: after.length > limit ? key(page[page.length - 1]) : null,
    hasMore: after.length > limit,
  };
}`;
    case "semver-range": return `export function ${camel}Satisfies(version, range) {
  const parse = (v) => v.replace(/^v/, "").split(".").map((n) => Number(n) || 0);
  const cmp = (a, b) => {
    const pa = parse(a), pb = parse(b);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  };
  return range.split("||").some((clause) => clause.trim().split(/\\s+/).filter(Boolean).every((part) => {
    if (part === "*" || part === "x") return true;
    const m = part.match(/^(>=|<=|>|<|=|\\^|~)?(.+)$/);
    const op = m[1] || "=", target = m[2], c = cmp(version, target);
    if (op === "^") {
      const [major] = parse(target);
      return c >= 0 && parse(version)[0] === major;
    }
    if (op === "~") {
      const [major, minor] = parse(target);
      return c >= 0 && parse(version)[0] === major && parse(version)[1] === minor;
    }
    return { ">": c > 0, ">=": c >= 0, "<": c < 0, "<=": c <= 0, "=": c === 0 }[op];
  }));
}`;
    case "geo-tools": return `export function ${camel}DistanceKm(a, b) {
  const rad = (deg) => deg * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
export function ${camel}BearingDeg(a, b) {
  const rad = (deg) => deg * Math.PI / 180;
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat))
    - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}`;
    case "password-strength": return `export function ${camel}PasswordStrength(password) {
  const value = String(password ?? "");
  let pool = 0;
  if (/[a-z]/.test(value)) pool += 26;
  if (/[A-Z]/.test(value)) pool += 26;
  if (/[0-9]/.test(value)) pool += 10;
  if (/[^A-Za-z0-9]/.test(value)) pool += 33;
  let entropy = pool ? value.length * Math.log2(pool) : 0;
  if (/(.)\\1{2,}/.test(value)) entropy *= 0.7;
  if (/^(password|qwerty|letmein|admin|123456)/i.test(value)) entropy *= 0.3;
  const score = entropy < 28 ? 0 : entropy < 36 ? 1 : entropy < 60 ? 2 : entropy < 90 ? 3 : 4;
  const feedback = [];
  if (value.length < 12) feedback.push("use at least 12 characters");
  if (pool < 62) feedback.push("mix cases, digits, and symbols");
  if (/(.)\\1{2,}/.test(value)) feedback.push("avoid repeated characters");
  return { entropy: Math.round(entropy), score, feedback };
}
export function ${camel}GeneratePassword(length = 20) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%^&*";
  const bytes = new Uint32Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((n) => alphabet[n % alphabet.length]).join("");
}`;
    case "jwt-inspector": return `export function inspect${name}Jwt(token, nowSeconds = Math.floor(Date.now() / 1000)) {
  const parts = String(token).split(".");
  if (parts.length !== 3) throw new Error("not a JWT (expected 3 segments)");
  const decode = (segment) => {
    const base64 = segment.replace(/-/g, "+").replace(/_/g, "/")
      .padEnd(Math.ceil(segment.length / 4) * 4, "=");
    return JSON.parse(atob(base64));
  };
  const header = decode(parts[0]);
  const payload = decode(parts[1]);
  return {
    header, payload,
    algorithm: header.alg,
    expired: payload.exp !== undefined && payload.exp <= nowSeconds,
    notYetValid: payload.nbf !== undefined && payload.nbf > nowSeconds,
    expiresInSeconds: payload.exp !== undefined ? payload.exp - nowSeconds : null,
  };
}`;
    case "sse-parser": return `export class ${name}SseParser {
  #buffer = "";
  push(chunk) {
    this.#buffer += chunk;
    const events = [];
    let index;
    while ((index = this.#buffer.indexOf("\\n\\n")) !== -1) {
      const block = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 2);
      const event = { event: "message", data: "", id: undefined };
      for (const line of block.split("\\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "data") event.data += (event.data ? "\\n" : "") + value;
        else if (field === "event") event.event = value;
        else if (field === "id") event.id = value;
      }
      if (event.data || event.event !== "message") events.push(event);
    }
    return events;
  }
}`;
    case "accessibility-audit": return `export function audit${name}Accessibility(html) {
  const issues = [];
  const source = String(html);
  for (const m of source.matchAll(/<img\\b[^>]*>/gi)) {
    if (!/\\balt\\s*=/.test(m[0])) issues.push("img missing alt attribute");
  }
  for (const m of source.matchAll(/<button\\b[^>]*>([\\s\\S]*?)<\\/button>/gi)) {
    const text = m[1].replace(/<[^>]+>/g, "").trim();
    if (!text && !/aria-label\\s*=/.test(m[0])) issues.push("button has no accessible name");
  }
  for (const m of source.matchAll(/<a\\b[^>]*>([\\s\\S]*?)<\\/a>/gi)) {
    const text = m[1].replace(/<[^>]+>/g, "").trim().toLowerCase();
    if (!text) issues.push("link has no accessible name");
    else if (["click here", "here", "link"].includes(text)) issues.push("link text is not descriptive: " + text);
  }
  const ids = new Set([...source.matchAll(/\\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const m of source.matchAll(/<label\\b[^>]*\\bfor="([^"]+)"/gi)) {
    if (!ids.has(m[1])) issues.push("label for missing id: " + m[1]);
  }
  for (const m of source.matchAll(/<input\\b[^>]*>/gi)) {
    if (/type="(hidden|submit|button)"/i.test(m[0])) continue;
    const id = m[0].match(/\\bid="([^"]+)"/)?.[1];
    const labelled = /aria-label\\s*=/.test(m[0])
      || (id && new RegExp('for="' + id + '"').test(source));
    if (!labelled) issues.push("input has no associated label");
  }
  let prev = 0;
  for (const m of source.matchAll(/<h([1-6])\\b/gi)) {
    const level = Number(m[1]);
    if (prev && level > prev + 1) issues.push("heading level skips h" + prev + " to h" + level);
    prev = level;
  }
  return issues;
}`;
    case "flashcard-srs": return `export function review${name}Card(card, grade, now = Date.now()) {
  if (!Number.isInteger(grade) || grade < 0 || grade > 5) throw new Error("grade must be 0-5");
  const state = { repetitions: 0, intervalDays: 0, ease: 2.5, ...card };
  if (grade < 3) {
    state.repetitions = 0;
    state.intervalDays = 1;
  } else {
    state.intervalDays = state.repetitions === 0 ? 1
      : state.repetitions === 1 ? 6
      : Math.round(state.intervalDays * state.ease);
    state.repetitions++;
  }
  state.ease = Math.max(1.3, state.ease + (0.1 - (5 - grade) * (0.08 + (5 - grade) * 0.02)));
  state.dueAt = now + state.intervalDays * 86400000;
  return state;
}`;
    case "sql-query-builder": return `export class ${name}Query {
  #table; #columns = ["*"]; #where = []; #params = []; #order = ""; #limit = null;
  constructor(table) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error("invalid table name");
    this.#table = table;
  }
  select(...columns) {
    for (const column of columns) {
      if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(column)) throw new Error("invalid column: " + column);
    }
    this.#columns = columns;
    return this;
  }
  where(column, operator, value) {
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(column)) throw new Error("invalid column: " + column);
    if (!["=", "!=", "<", "<=", ">", ">=", "LIKE", "IN"].includes(operator)) {
      throw new Error("invalid operator: " + operator);
    }
    if (operator === "IN") {
      if (!Array.isArray(value) || !value.length) throw new Error("IN needs a non-empty array");
      this.#where.push(column + " IN (" + value.map(() => "?").join(", ") + ")");
      this.#params.push(...value);
    } else {
      this.#where.push(column + " " + operator + " ?");
      this.#params.push(value);
    }
    return this;
  }
  orderBy(column, direction = "ASC") {
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(column)) throw new Error("invalid column: " + column);
    if (!["ASC", "DESC"].includes(direction)) throw new Error("invalid direction");
    this.#order = " ORDER BY " + column + " " + direction;
    return this;
  }
  limit(n) {
    if (!Number.isInteger(n) || n < 0) throw new Error("limit must be a non-negative integer");
    this.#limit = n;
    return this;
  }
  build() {
    let sql = "SELECT " + this.#columns.join(", ") + " FROM " + this.#table;
    if (this.#where.length) sql += " WHERE " + this.#where.join(" AND ");
    sql += this.#order;
    const params = [...this.#params];
    if (this.#limit !== null) { sql += " LIMIT ?"; params.push(this.#limit); }
    return { sql, params };
  }
}`;
    case "consistent-hashing": return `export class ${name}HashRing {
  #ring = [];
  constructor(nodes = [], replicas = 64) {
    this.replicas = replicas;
    for (const node of nodes) this.add(node);
  }
  #hash(value) {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  add(node) {
    for (let i = 0; i < this.replicas; i++) {
      this.#ring.push({ hash: this.#hash(node + "#" + i), node });
    }
    this.#ring.sort((a, b) => a.hash - b.hash);
    return this;
  }
  remove(node) {
    this.#ring = this.#ring.filter((entry) => entry.node !== node);
    return this;
  }
  get(key) {
    if (!this.#ring.length) return null;
    const hash = this.#hash(String(key));
    const found = this.#ring.find((entry) => entry.hash >= hash) || this.#ring[0];
    return found.node;
  }
  get nodes() { return [...new Set(this.#ring.map((entry) => entry.node))]; }
}`;
    case "merkle-tree": return `export class ${name}MerkleTree {
  #levels = [];
  constructor(leaves) {
    if (!leaves.length) throw new Error("need at least one leaf");
    let level = leaves.map((leaf) => ${name}MerkleTree.hash(String(leaf)));
    this.#levels.push(level);
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        next.push(${name}MerkleTree.hash(level[i] + (level[i + 1] ?? level[i])));
      }
      this.#levels.push(next);
      level = next;
    }
  }
  static hash(value) {
    let h1 = 2166136261, h2 = 424242;
    for (let i = 0; i < value.length; i++) {
      h1 = Math.imul(h1 ^ value.charCodeAt(i), 16777619);
      h2 = Math.imul(h2 ^ value.charCodeAt(i), 2654435761);
    }
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  }
  get root() { return this.#levels[this.#levels.length - 1][0]; }
  proof(index) {
    const steps = [];
    let at = index;
    for (let level = 0; level < this.#levels.length - 1; level++) {
      const nodes = this.#levels[level];
      const sibling = at % 2 === 0 ? Math.min(at + 1, nodes.length - 1) : at - 1;
      steps.push({ hash: nodes[sibling], left: sibling < at });
      at = Math.floor(at / 2);
    }
    return steps;
  }
  static verify(leaf, proof, root) {
    let hash = ${name}MerkleTree.hash(String(leaf));
    for (const step of proof) {
      hash = ${name}MerkleTree.hash(step.left ? step.hash + hash : hash + step.hash);
    }
    return hash === root;
  }
}`;
    case "k-means": return `export function ${camel}KMeans(points, k, { iterations = 100 } = {}) {
  if (!points.length || k < 1 || k > points.length) throw new Error("k must be between 1 and point count");
  const dims = points[0].length;
  let centroids = Array.from({ length: k }, (_, i) => [...points[Math.floor(i * points.length / k)]]);
  const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
  let assignments = new Array(points.length).fill(0);
  for (let iter = 0; iter < iterations; iter++) {
    const next = points.map((point) => {
      let best = 0, bestDistance = Infinity;
      centroids.forEach((centroid, i) => {
        const d = distance(point, centroid);
        if (d < bestDistance) { bestDistance = d; best = i; }
      });
      return best;
    });
    if (next.every((v, i) => v === assignments[i]) && iter > 0) break;
    assignments = next;
    centroids = centroids.map((centroid, i) => {
      const members = points.filter((_, j) => assignments[j] === i);
      if (!members.length) return centroid;
      return Array.from({ length: dims }, (_, d) =>
        members.reduce((sum, point) => sum + point[d], 0) / members.length);
    });
  }
  return { centroids, assignments };
}`;
    case "tsp-optimizer": return `export function ${camel}Tour(points) {
  if (points.length < 2) return { order: points.map((_, i) => i), length: 0 };
  const distance = (a, b) => Math.hypot(points[a].x - points[b].x, points[a].y - points[b].y);
  const unvisited = new Set(points.map((_, i) => i).slice(1));
  const order = [0];
  while (unvisited.size) {
    const last = order[order.length - 1];
    let best = null, bestDistance = Infinity;
    for (const candidate of unvisited) {
      const d = distance(last, candidate);
      if (d < bestDistance) { bestDistance = d; best = candidate; }
    }
    order.push(best);
    unvisited.delete(best);
  }
  const tourLength = (route) => route.reduce((sum, node, i) =>
    sum + distance(node, route[(i + 1) % route.length]), 0);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < order.length - 1 && !improved; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const candidate = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
        if (tourLength(candidate) < tourLength(order) - 1e-9) {
          order.splice(0, order.length, ...candidate);
          improved = true;
          break;
        }
      }
    }
  }
  return { order, length: tourLength(order) };
}`;
    default: throw new Error(`unknown generator ${id}`);
  }
}

const IDE7_CATALOG = {
  ide: [
    ["IDE: JSON sort keys recursively", "ide7JsonSortKeys", "transform"],
    ["IDE: Flatten JSON to dotted keys", "ide7JsonFlatten", "transform"],
    ["IDE: Unflatten dotted JSON keys", "ide7JsonUnflatten", "transform"],
    ["IDE: YAML (flat) to JSON", "ide7YamlToJson", "transform"],
    ["IDE: JSON to YAML", "ide7JsonToYaml", "transform"],
    ["IDE: Markdown table to CSV", "ide7MarkdownTableToCsv", "transform"],
    ["IDE: CSV to markdown table", "ide7CsvToMarkdownTable", "transform"],
    ["IDE: HTML entities encode", "ide7HtmlEntitiesEncode", "transform"],
    ["IDE: HTML entities decode", "ide7HtmlEntitiesDecode", "transform"],
    ["IDE: URL-encode lines", "ide7UrlEncodeLines", "transform"],
    ["IDE: Slugify lines", "ide7SlugifyLines", "transform"],
    ["IDE: Caesar shift (+3)", "ide7CaesarShift", "transform"],
    ["IDE: Morse encode", "ide7MorseEncode", "transform"],
    ["IDE: Morse decode", "ide7MorseDecode", "transform"],
    ["IDE: Roman numerals convert", "ide7RomanNumerals", "transform"],
    ["IDE: Cron expression explain", "ide7CronExplain", "report"],
    ["IDE: Semver compare", "ide7SemverCompare", "report"],
    ["IDE: Glob pattern to regex", "ide7GlobToRegex", "transform"],
    ["IDE: Regex-escape lines", "ide7RegexEscapeLines", "transform"],
    ["IDE: TODO/FIXME audit", "ide7TodoAudit", "report"],
    ["IDE: Console calls audit", "ide7ConsoleAudit", "report"],
    ["IDE: Image alt-text audit", "ide7ImgAltAudit", "report"],
    ["IDE: Markdown heading audit", "ide7HeadingAudit", "report"],
    ["IDE: Collapse blank lines", "ide7CollapseBlankLines", "transform"],
    ["IDE: Tabs to spaces (tab stops)", "ide7TabsToSpaces", "transform"],
    ["IDE: Align equals signs", "ide7AlignEquals", "transform"],
    ["IDE: Extract UUIDs", "ide7ExtractUuids", "report"],
  ],
  fix: Object.keys(IDE7_FIXES).map((id) => [`Fix generated: ${id.replace(/-/g, " ")}`, id]),
  gen: ["a-star-pathfinding", "knapsack-solver", "expression-parser", "json-patch",
    "json-schema", "safe-markdown", "color-palette", "cursor-pagination",
    "semver-range", "geo-tools", "password-strength", "jwt-inspector",
    "sse-parser", "accessibility-audit", "flashcard-srs", "sql-query-builder",
    "consistent-hashing", "merkle-tree", "k-means", "tsp-optimizer"]
    .map((id) => [`Complex app: ${id.replace(/-/g, " ")}`, id]),
};

globalThis.editorIde7Core = {
  ide7JsonSortKeys, ide7JsonFlatten, ide7JsonUnflatten, ide7YamlToJson,
  ide7JsonToYaml, ide7MarkdownTableToCsv, ide7CsvToMarkdownTable,
  ide7HtmlEntitiesEncode, ide7HtmlEntitiesDecode, ide7UrlEncodeLines,
  ide7SlugifyLines, ide7CaesarShift, ide7MorseEncode, ide7MorseDecode,
  ide7RomanNumerals, ide7CronExplain, ide7SemverCompare, ide7GlobToRegex,
  ide7RegexEscapeLines, ide7TodoAudit, ide7ConsoleAudit, ide7ImgAltAudit,
  ide7HeadingAudit, ide7CollapseBlankLines, ide7TabsToSpaces, ide7AlignEquals,
  ide7ExtractUuids, ide7Fix, ide7Gen, IDE7_CATALOG,
};
