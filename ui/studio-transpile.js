// ---- transpiling -------------------------------------------------------------
// Generated apps increasingly arrive as TypeScript / JSX. Sucrase (loaded
// on demand from esm.sh) transpiles them in the browser — syntax-level
// only (types stripped, JSX compiled); it does not type-check. If the
// CDN is unreachable the block is left untouched and the failure is
// reported in the debug panel, never hidden.
let sbxTranspilerPromise = null;
function loadTranspiler() {
  if (typeof globalThis.__SBX_TRANSPILER__ === "function") return Promise.resolve(globalThis.__SBX_TRANSPILER__);
  if (!sbxTranspilerPromise) {
    sbxTranspilerPromise = import("https://esm.sh/sucrase@3.35.0").then((mod) => (code, opts) => {
      const transforms = [];
      if (opts.ts) transforms.push("typescript");
      if (opts.jsx) transforms.push("jsx");
      return mod.transform(code, { transforms, production: true, filePath: opts.name || "block", ...(opts.automatic ? { jsxRuntime: "automatic" } : {}) }).code;
    }).catch(() => { sbxTranspilerPromise = null; return null; }); // retry on the next build after a transient CDN failure
  }
  return sbxTranspilerPromise;
}
async function sbxTranspile(code, name, automatic = false) {
  const lower = (name || "").toLowerCase();
  const ts = /\.(ts|mts|tsx)$/.test(lower) || ["typescript", "ts", "tsx"].includes(lower);
  const jsx = /\.(tsx|jsx)$/.test(lower) || ["tsx", "jsx"].includes(lower);
  if (!ts && !jsx) return { code, error: null, skipped: true };
  const t = await loadTranspiler();
  if (!t) return { code, error: "transpiler unavailable (esm.sh unreachable)", skipped: false };
  try { return { code: t(code, { ts, jsx, name, automatic: jsx && automatic }), error: null, skipped: false }; }
  catch (e) { return { code, error: String((e && e.message) || e), skipped: false }; }
}
const SBX_TS_TYPE = /\btype\s*=\s*(?:"(?:text|application)\/(?:babel|tsx?|typescript|jsx)(?:\s*;[^"]*)?"|'(?:text|application)\/(?:babel|tsx?|typescript|jsx)(?:\s*;[^']*)?'|(?:text|application)\/(?:babel|tsx?|typescript|jsx)(?=\s|>|$))/i;
async function sbxTranspileDoc(doc) {
  const errors = [];
  const tags = [];
  const re = /<[s]cript([^>]*)>([\s\S]*?)<\/[s]cript>/gi;
  let m;
  while ((m = re.exec(doc))) tags.push({ full: m[0], attrs: m[1], body: m[2], at: m.index });
  for (let i = tags.length - 1; i >= 0; i--) {
    const t = tags[i];
    const nameM = t.attrs.match(/data-sbx="([^"]+)"/);
    const tsType = t.attrs.match(SBX_TS_TYPE);
    const marked = /data-sbx-ts/.test(t.attrs) || Boolean(tsType);
    if (!marked) {
      // Classic script with top-level import/export (or smart-quoted
      // type=”module”) dies as "Unexpected identifier 'm'": promote.
      const typeM = t.attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const type = (typeM?.[1] ?? typeM?.[2] ?? typeM?.[3] ?? "").replace(/[“”‘’]/g, "").trim().toLowerCase();
      if (type !== "module" && (!type || /javascript|ecmascript/.test(type)) &&
          /^\s*(?:import\s*[\w$*{("']|export\s*[\w$*{])/m.test(t.body)) {
        const attrs = typeM ? t.attrs.replace(typeM[0], 'type="module"') : t.attrs + ' type="module"';
        doc = doc.slice(0, t.at) + "<" + "script" + attrs + ">" + t.body + "<" + "/script>" + doc.slice(t.at + t.full.length);
      }
      continue;
    }
    const file = nameM ? nameM[1] : "";
    const babelJsx = tsType && /babel|jsx|tsx/i.test(tsType[0]);
    const name = /\.(tsx?|jsx|mts)$/i.test(file) ? file : babelJsx ? "inline.tsx" : "inline.ts";
    const automatic = !/\bimport\s+(?:\*\s+as\s+)?React\b|\bimport\s+React\s*,|@jsx(?:ImportSource)?\s|\bReact\s*=/.test(t.body);
    const r = await sbxTranspile(t.body, name, automatic);
    const cleanAttrs = t.attrs.replace(SBX_TS_TYPE, "").replace(/\s*data-sbx-ts(?:="1")?/, "");
    if (r.error) {
      errors.push({ name: file || "inline block", error: r.error });
      // Never leave raw TS/JSX in an executable <script>: a secondary browser
      // SyntaxError at line 1 masks the real transpile diagnostic.
      const inert = `<script${cleanAttrs} type="text/x-sbx-error" data-sbx-error="1"></script>`;
      doc = doc.slice(0, t.at) + inert + doc.slice(t.at + t.full.length);
      continue;
    }
    if (r.skipped) continue;
    // Babel blocks with top-level import/export are modules even without data-type="module".
    const needsModule = !/\btype\s*=\s*["']?module/i.test(cleanAttrs) && /^\s*(?:import|export)\b/m.test(r.code);
    const attrs = needsModule ? cleanAttrs + ' type="module"' : cleanAttrs;
    const body = r.code.replace(/<\/script/gi, "<\\/script");
    doc = doc.slice(0, t.at) + "<" + "script" + attrs + ">" + body + "<" + "/script>" + doc.slice(t.at + t.full.length);
  }
  return { doc, errors };
}

// The preview is an opaque-origin sandboxed srcdoc: the app's production CSP
// (e.g. default-src 'self') would block its own inline on-load scripts, the
// injected bridge/prelude, data: module imports and data: images, leaving a
// blank black/white frame and CSP console exceptions. Relax ONLY the preview
// copy so on-load scripts run with no security exceptions; the file on disk
// keeps its production policy (the modern gate checks that policy is
// compatible with the app's own inline scripts / data: images).
function sbxRelaxCspForPreview(doc) {
  const need = {
    "script-src": ["'unsafe-inline'", "'unsafe-eval'", "data:", "blob:", "https:"],
    "style-src": ["'unsafe-inline'", "data:", "https:"],
    "img-src": ["data:", "blob:", "https:"],
    "font-src": ["data:", "https:"],
    "connect-src": ["data:", "blob:", "https:", "wss:"],
    "media-src": ["data:", "blob:", "https:"],
    "worker-src": ["data:", "blob:"],
    "frame-src": ["data:", "blob:", "https:"],
    "child-src": ["data:", "blob:", "https:"],
  };
  return doc.replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi, (tag) => {
    const m = tag.match(/\bcontent\s*=\s*("([^"]*)"|'([^']*)')/i);
    if (!m) return tag;
    const dirs = new Map();
    for (const part of (m[2] ?? m[3] ?? "").split(";")) {
      const t = part.trim().split(/\s+/).filter(Boolean);
      if (t.length) dirs.set(t[0].toLowerCase(), t.slice(1));
    }
    for (const [name, add] of Object.entries(need)) {
      // Start from the effective sources (directive, else default-src) so
      // 'self'/hosts the app declared are kept, then add what srcdoc needs.
      // Hashes/nonces would make 'unsafe-inline' be ignored, and 'none'
      // would veto everything: drop both in the preview copy.
      const base = (dirs.get(name) ?? dirs.get("default-src") ?? ["'self'"])
        .filter((s) => s !== "'none'" && !/^'(?:sha\d+|nonce)-/i.test(s));
      dirs.set(name, [...new Set([...base, ...add])]);
    }
    const policy = [...dirs].map(([k, v]) => k + (v.length ? " " + v.join(" ") : "")).join("; ");
    return tag.replace(m[0], `content="${policy.replace(/"/g, "&quot;")}"`);
  });
}
function sbxWrap(code) {
  let doc = (code.includes("<!DOCTYPE") || /<html[\s>]/i.test(code))
    ? code
    : `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:system-ui,sans-serif}</style></head><body>${code}</body></html>`;
  doc = sbxRelaxCspForPreview(doc);
  if (/<head[^>]*>/i.test(doc)) doc = doc.replace(/<head[^>]*>/i, (h) => h + SBX_BRIDGE);
  else if (/<html[^>]*>/i.test(doc)) doc = doc.replace(/<html[^>]*>/i, (h) => h + "<head>" + SBX_BRIDGE + "</head>");
  else doc = SBX_BRIDGE + doc;
  return doc;
}

// ---- multi-file assembly: a generated app often arrives as several code
// blocks in one chat message (index.html + style.css + app.js). Running
// only the clicked block leaves its <link>/<script src> pointing nowhere,
// so the other files never load. Assemble all of the message's blocks
// into a single document, inlining the CSS/JS.
function sbxBlockInfo(block) {
  if (!block) return null;
  const btn = block.querySelector(".btn-run-app");
  const pre = block.querySelector("pre");
  const code = block._sbxRaw ?? btn?.dataset.appCode ?? pre?.innerText ?? "";
  const lang = (block._sbxLang ?? block.querySelector(".lang")?.textContent ?? "").toLowerCase();
  if (!code.trim()) return null;
  let kind = "other";
  if (lang === "css") kind = "css";
  else if (lang === "js" || lang === "javascript" || lang === "mjs" || lang === "ts" || lang === "tsx" || lang === "typescript" || lang === "jsx") kind = "js";
  else if (lang === "html" || /<!doctype html|<html[\s>]/i.test(code) || (/<(div|section|main|canvas|button|input|form|svg)[\s>]/i.test(code) && lang !== "css")) kind = "html";
  const fm = code.split("\n", 3).join("\n").match(/(?:\/\/|<!-{2}|\/\*)\s*([A-Za-z0-9._-]+\.(?:html?|css|m?js))\b/i);
  return { code, lang, kind, name: fm ? fm[1].toLowerCase() : null, el: block, ts: ["ts", "tsx", "typescript", "jsx"].includes(lang) };
}

function sbxAssemble(clicked) {
  const clickedInfo = sbxBlockInfo(clicked);
  if (!clickedInfo) return "";
  const root = clicked?.closest(".md") || clicked?.parentElement;
  const infos = root ? $$(".code-block", root).map(sbxBlockInfo).filter(Boolean) : [];
  if (infos.length <= 1) return clickedInfo.code;
  const base = clickedInfo.kind === "html" ? clickedInfo : infos.find((i) => i.kind === "html");
  if (!base) return clickedInfo.code;
  const css = infos.filter((i) => i.kind === "css");
  const js = infos.filter((i) => i.kind === "js");
  if (!css.length && !js.length) return base.code;
  const styleTag = (c) => `<style data-sbx="${c.name || "style.css"}">\n${c.code}\n</style>`;
  const scriptTag = (j) => `<scr${"ipt"} data-sbx="${j.name || "app.js"}"${j.ts ? ' data-sbx-ts="1"' : ""}>\n${j.code.replace(/<\/script/gi, "<\\/script")}\n<\/script>`;
  let doc = base.code;
  if (!/<!doctype html|<html[\s>]/i.test(doc)) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8">${css.map(styleTag).join("\n")}</head><body>${doc}\n${js.map(scriptTag).join("\n")}</body></html>`;
  }
  const usedCss = new Set(), usedJs = new Set();
  doc = doc.replace(/<link[^>]*href=["']([^"']+)["'][^>]*>/gi, (tag, href) => {
    const f = css.find((c) => c.name && href.toLowerCase().endsWith(c.name));
    if (!f) return tag;
    usedCss.add(f);
    return styleTag(f);
  });
  doc = doc.replace(/<[s]cript[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (tag, srcAttr) => {
    const f = js.find((j) => j.name && srcAttr.toLowerCase().endsWith(j.name));
    if (!f) return tag;
    usedJs.add(f);
    return scriptTag(f);
  });
  const extraCss = css.filter((c) => !usedCss.has(c)).map(styleTag).join("\n");
  if (extraCss) doc = /<\/head>/i.test(doc) ? doc.replace(/<\/head>/i, extraCss + "\n</head>") : extraCss + doc;
  const extraJs = js.filter((j) => !usedJs.has(j)).map(scriptTag).join("\n");
  if (extraJs) doc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>/i, extraJs + "\n</body>") : doc + extraJs;
  return doc;
}

function sbxResetPlacement(modal) {
  modal.classList.remove("fullscreen");
  for (const p of ["left", "top", "right", "bottom", "width", "height"]) modal.style.removeProperty(p);
  delete modal.dataset.pinned;
}

async function launchAppSandbox(code, title = "Application Preview") {
  currentSandboxCode = code;
  const modal = $("#app-sandbox-modal");
  $("#sandbox-app-title").textContent = title;
  let doc = sbxWrap(code);
  let errors = [];
  try { const t = await sbxTranspileDoc(doc); doc = t.doc; errors = t.errors; } catch { /* keep the untranspiled doc */ }
  currentSandboxDoc = doc;
  $("#sandbox-iframe").srcdoc = currentSandboxDoc;
  $("#sandbox-logs").innerHTML = `<div class="dim">App mounted in sandbox. Console + debug output stream here — errors show the call stack, the source line with its surroundings, and the containing function.</div>`;
  sbxResetPlacement(modal);
  if (!modal.open) modal.showModal();
  for (const e of errors) sbxRenderLog({ level: "error", text: `Transpile failed in ${e.name}: ${e.error} (syntax-level transpile only — types are not checked)` });
}

