// ---- workspace split pane ---------------------------------------------------
// chat | workspace, where the workspace is (tree / inspector) | live view.
// The live view assembles the project from its entry point in the browser:
// every file is read whole (paged past fs_read's line cap, batched 16 per
// request, cached by bytes+mtime), CSS and classic scripts inline, ES
// modules resolve through one import map of data: URLs, and a prelude
// supplies the hooks an opaque sandbox lacks (fetch of workspace files,
// storage, history, page links).
const WSP_HOST = "https://ws.local/";
const WSP_RUN = /\.(html?|m?js|cjs|jsx|tsx?|mts|cts)$/i;
const WSP_JS = /\.(m?js|cjs|jsx|tsx?|mts|cts)$/i;
const WSP_SPEC = /(\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?|\bexport\s*(?:[\w$*{}\s,]+?\s*)?from\s*|\bimport\s*\(\s*)(["'])([^"'\n]+)\2/g;
const wspDir = (p) => p.slice(0, p.lastIndexOf("/") + 1);
const wspSig = (f) => f.sha256 ? `sha:${f.sha256}` : `${f.bytes}:${f.mtime || ""}`; // hash first: same-size edits in the same ms still refresh
function b64utf8(text) {
  const b = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(out);
}
function wspDataUrl(f, mime) { return `data:${mime || f.mime || "text/plain"};base64,${f.binary ? f.content : b64utf8(f.content)}`; }

// Stale files only; keep first-page batching and share reads with other consumers.
async function wspFetch(files) {
  const scope = wsReadScope();
  if (wsReadFailureScope !== scope) { wsReadFailures.clear(); wsReadFailureScope = scope; }
  const unique = [...new Map(files.map((f) => [f.path, f])).values()];
  for (let i = 0; i < unique.length; i += 16) {
    const batch = unique.slice(i, i + 16).filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f));
    for (const f of batch) {
      const failure = wsReadFailures.get(wsReadKey(f.path));
      if (failure?.sig === wspSig(f)) throw failure.error;
    }
    const fresh = batch.filter((f) => !wsReadFlights.has(wsReadKey(f.path)));
    // fs_read is idempotent: ride out a host-restart 502/503/edge 429
    // instead of failing the preview build (wsExec batches already do).
    const firstPages = fresh.length ? (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await req("/v1/tools/execute", { method: "POST", admin: true,
            body: { calls: fresh.map((f) => ({ name: "fs_read", arguments: wsReadArgs(f.path) })) } });
        } catch (e) {
          const transient = [408, 425, 429, 502, 503, 504].includes(e?.status) ||
            ["host-restart", "rate-limit", "network", "html"].includes(e?.kind) || e?.breakerOpen;
          if (!transient || attempt >= 4) throw e;
          const floor = e?.retryAfterSec ? Math.min(60000, e.retryAfterSec * 1000) : 0;
          await new Promise((r) => setTimeout(r, Math.max(floor, [500, 1500, 4000, 10000][attempt])));
        }
      }
    })() : null;
    await Promise.all(batch.map(async (f) => {
      const index = fresh.indexOf(f);
      const initial = index < 0 ? undefined : firstPages.then((d) => {
        const entry = d.results?.[index];
        if (!entry?.ok || entry.truncated) throw new Error(entry?.error || `Incomplete first page for ${f.path}`);
        return entry.result;
      });
      let r;
      try { r = await wsReadFull(f.path, initial); }
      catch (error) {
        if (scope === wsReadScope()) wsReadFailures.set(wsReadKey(f.path), { sig: wspSig(f), error });
        throw error;
      }
      if (scope !== wsReadScope()) return;
      wsp.cache.set(f.path, { sig: r.mtime ? wspSig(r) : wspSig(f), sha: r.sha256,
        content: r.content, binary: Boolean(r.binary), mime: r.mime || f.mime || "" });
    }));
    if (scope !== wsReadScope()) return;
  }
}

function wspEntry() {
  const run = wsFiles.map((f) => f.path).filter((p) => WSP_RUN.test(p));
  if (wsp.entry && run.includes(wsp.entry)) return wsp.entry;
  const by = (re) => run.filter((p) => re.test(p)).sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length)[0];
  return by(/(^|\/)index\.html?$/i) ?? by(/\.html?$/i) ?? by(/(^|\/)(main|index|app|vue-main)\.(m?js|cjs|jsx|tsx?|mts)$/i) ?? "";
}
function wspRenderEntry() {
  const sel = $("#wsp-entry");
  const auto = wsp.entry && wsFiles.some((f) => f.path === wsp.entry) ? "" : wspEntry();
  const run = wsFiles.map((f) => f.path).filter((p) => WSP_RUN.test(p)).sort();
  const html = `<option value="">auto${auto ? " · " + esc(auto) : ""}</option>` + run.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
  const value = wsp.entry && run.includes(wsp.entry) ? wsp.entry : "";
  if (sel._html === html && sel.value === value) return; // unchanged: don't rebuild under the user
  sel.innerHTML = html;
  sel._html = html;
  sel.value = value;
}

// Pure transpile (cached by file sig): never logs on its own, so hidden test
// assemblies collect diagnostics locally instead of polluting the live console.
// On failure it returns inert valid JS — raw TS/JSX in a module would only
// raise a secondary browser SyntaxError that masks the real sucrase message.
async function wspCompiled(path, f) {
  if (!/\.(tsx?|jsx|mts|cts)$/i.test(path)) return { code: f.content, error: null };
  if (!f.compiled || f.compiled.sig !== f.sig) {
    // Module JSX that never brings React into scope gets the automatic runtime
    // (react/jsx-runtime), so `return <div/>` works without `import React`.
    const automatic = !/\bimport\s+(?:\*\s+as\s+)?React\b|\bimport\s+React\s*,|@jsx(?:ImportSource)?\s|\bReact\s*=/.test(f.content);
    const r = await sbxTranspile(f.content, path, automatic);
    f.compiled = { sig: f.sig, code: r.error ? "" : r.code, error: r.error };
  }
  return f.compiled;
}

// Non-JS imports as modules (bundler parity): JSON -> default export
// (+ named keys), CSS -> inject <style> + default export of the text,
// SVG/MD/TXT -> default export of the text, binary assets -> default
// export of a data URL, .cjs -> CommonJS shim. Pure: (path, content,
// resolved css/dataUrl) -> module source, unit-tested headlessly.
function wspModuleCode(path, content, extra = {}) {
  const lower = path.toLowerCase();
  if (lower.endsWith(".json")) {
    let data;
    try { data = JSON.parse(content); } catch (e) { return { code: "", error: `${path}: invalid JSON (${e.message})` }; }
    const named = data && typeof data === "object" && !Array.isArray(data)
      ? Object.keys(data).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k))
          .map((k) => `export const ${k} = __data[${JSON.stringify(k)}];`).join("\n")
      : "";
    return { code: `const __data = ${JSON.stringify(data)};\nexport default __data;\n${named}`, error: null };
  }
  if (lower.endsWith(".css")) {
    const text = extra.cssText ?? content;
    return { code: `const __css = ${JSON.stringify(text)};\nconst __el = document.createElement("style");\n__el.setAttribute("data-sbx", ${JSON.stringify(path)});\n__el.textContent = __css;\ndocument.head.appendChild(__el);\nexport default __css;`, error: null };
  }
  if (/\.(svg|md|markdown|txt|xml|csv|glsl|frag|vert|geom|comp|tesc|tese|hlsl|hlsli|fx|cg|cginc|wgsl|shader)$/.test(lower))
    return { code: `export default ${JSON.stringify(content)};`, error: null };
  if (/\.(png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|otf|mp3|wav|ogg|mp4|webm)$/.test(lower))
    return { code: `export default ${JSON.stringify(extra.dataUrl ?? "")};`, error: null };
  if (lower.endsWith(".cjs"))
    return { code: `const module = { exports: {} };\nconst exports = module.exports;\n${content}\nexport default module.exports;`, error: null };
  return null; // plain JS/TS: caller transpiles/rewrites as before
}
const WSP_MODULE_ASSET = /\.(json|css|svg|md|markdown|txt|xml|csv|glsl|frag|vert|geom|comp|tesc|tese|hlsl|hlsli|fx|cg|cginc|wgsl|shader|png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|otf|mp3|wav|ogg|mp4|webm)$/i;

async function wspAssemble(page, opts = {}) {
  const F = opts.cache || wsp.cache;
  const diags = opts.diags || null;
  const emit = (d) => { if (diags) diags.push(d); else wspLog(d); };
  const seenTs = new Set();
  const transpiled = async (p, f) => {
    const t = await wspCompiled(p, f);
    if (t.error && !seenTs.has(p)) {
      seenTs.add(p);
      const m = /\((\d+):(\d+)\)\s*$/.exec(t.error);
      emit({ level: "error", kind: "transpile", text: `transpile failed: ${t.error.replace(/^Error transforming [^:]*:\s*/, "")}`, loc: { path: p, line: m ? Number(m[1]) : 0, col: m ? Number(m[2]) + 1 : 0 } });
    }
    return t;
  };
  const resolve = (spec, from) => {
    if (!spec || /^[a-z][\w+.-]*:|^\/\/|^#/i.test(spec)) return null;
    try { return decodeURIComponent(new URL(spec, WSP_HOST + wspDir(from)).pathname.slice(1)); } catch { return null; }
  };
  const find = (p) => {
    if (p == null) return null;
    const base = p.replace(/\/$/, "");
    for (const c of [p, ...[".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".mts", ".json", ".css"].map((x) => base + x), ...["js", "ts", "tsx", "jsx", "mjs", "cjs"].map((x) => `${base}/index.${x}`)]) if (F.has(c)) return c;
    return null;
  };
  const bare = new Set();
  const rewrite = (code, from) => code.replace(WSP_SPEC, (all, pre, q, spec) => {
    if (/^\.{0,2}\//.test(spec)) { const hit = find(resolve(spec, from)); return hit ? pre + q + WSP_HOST + hit + q : all; }
    if (!/^[a-z][\w+.-]*:/i.test(spec)) bare.add(spec);
    return all;
  });
  const asset = (ref, from) => { const hit = find(resolve(ref, from)); const f = hit && F.get(hit); return f ? wspDataUrl(f) : null; };
  // A local reference with no workspace file behind it (e.g. a page in
  // feedback/ loading main.js that was never written) must not reach
  // the browser as a host request — that is the feedback/main.js 404.
  // It becomes inert here and surfaces as a named diagnostic instead.
  const missing = new Set();
  const missingLocal = (ref, from) => {
    const r = resolve(ref, from);
    if (r == null || find(r)) return false;
    if (!missing.has(r)) { missing.add(r); emit({ level: "warn", kind: "missing-file", text: `missing workspace file: ${r} (referenced from ${from}) — reference removed from preview`, loc: { path: from, line: 0, col: 0 } }); }
    return true;
  };
  const css = (path, seen = new Set()) => {
    if (seen.has(path)) return "";
    seen.add(path);
    const f = F.get(path);
    if (!f || f.binary) return "";
    return f.content
      .replace(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)["']?\s*\)?\s*;/gi, (all, ref) => { const hit = find(resolve(ref, path)); if (hit) return css(hit, seen); return missingLocal(ref, path) ? "" : all; })
      .replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (all, q, ref) => { const u = asset(ref, path); if (u) return `url("${u}")`; return missingLocal(ref, path) ? "url(data:,)" : all; });
  };

  const imports = {};
  for (const [p, f] of F) {
    if (WSP_JS.test(p) && !f.binary) {
      const raw = (await transpiled(p, f)).code;
      // CJS: relative require() cannot run in a module — rewrite to
      // a static import of the resolved workspace module (default).
      let wrapped = raw;
      if (p.toLowerCase().endsWith(".cjs")) {
        const reqs = [];
        wrapped = raw.replace(/\brequire\(\s*(["'])([^"']+)\1\s*\)/g, (all, q, spec) => {
          const hit = /^\.{0,2}\//.test(spec) ? find(resolve(spec, p)) : null;
          if (!hit) return all;
          const name = `__req${reqs.length}`;
          reqs.push(`import ${name} from ${JSON.stringify(WSP_HOST + hit)};`);
          return name;
        });
        wrapped = reqs.join("\n") + "\n" + wspModuleCode(p, wrapped).code;
      }
      const code = rewrite(wrapped, p);
      imports[WSP_HOST + p] = `data:text/javascript;base64,${b64utf8(code + `\n//# sourceURL=${WSP_HOST}${p}`)}`;
    } else if (WSP_MODULE_ASSET.test(p)) {
      const m = wspModuleCode(p, f.binary ? "" : f.content,
        { cssText: p.toLowerCase().endsWith(".css") ? css(p) : undefined, dataUrl: wspDataUrl(f) });
      if (m?.error) emit({ level: "error", kind: "module", text: m.error, loc: { path: p, line: 1, col: 1 } });
      if (m) imports[WSP_HOST + p] = `data:text/javascript;base64,${b64utf8(m.code + `\n//# sourceURL=${WSP_HOST}${p}`)}`;
    }
  }

  let html;
  if (/\.html?$/i.test(page)) html = F.get(page)?.content ?? "";
  else html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(page)}</title></head><body><div id="root"></div><div id="app"></div><script type="module" data-sbx="${esc(page)}">import "${WSP_HOST}${page}";<\/script></body></html>`;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const userMap = { imports: {}, scopes: {} };
  for (const s of [...doc.querySelectorAll('script[type="importmap"]')]) {
    try { const j = JSON.parse(s.textContent || "{}"); Object.assign(userMap.imports, j.imports); Object.assign(userMap.scopes, j.scopes); } catch { emit({ level: "warn", text: "ignored an invalid importmap in " + page }); }
    s.remove();
  }
  for (const l of [...doc.querySelectorAll("link[href]")]) {
    const rel = (l.getAttribute("rel") || "").toLowerCase();
    const href = l.getAttribute("href");
    if (rel.includes("stylesheet")) {
      const hit = find(resolve(href, page));
      if (!hit) { if (missingLocal(href, page)) l.remove(); continue; }
      const st = doc.createElement("style");
      st.setAttribute("data-sbx", hit);
      st.textContent = css(hit);
      l.replaceWith(st);
    } else if (rel.includes("modulepreload")) l.remove();
    else { const u = asset(href, page); if (u) l.setAttribute("href", u); else if (missingLocal(href, page)) l.remove(); }
  }
  // Inline scripts are named after the page and the line they start on, so a
  // stack frame maps back to page:line (see wspLocate).
  let scan = 0;
  const startLine = (body) => {
    const at = body.trim() ? html.indexOf(body, scan) : -1;
    if (at < 0) return 0;
    scan = at + body.length;
    let n = 1;
    for (let i = html.indexOf("\n"); i !== -1 && i < at; i = html.indexOf("\n", i + 1)) n++;
    return n;
  };
  // A classic script containing top-level import/export dies with
  // "Unexpected identifier 'm'" (import m from …): generated pages
  // regularly omit type="module" or smart-quote it (type=”module”).
  // Normalize the type and promote such scripts to modules.
  const hasModuleSyntax = (code) => /^\s*(?:import\s*[\w$*{("']|export\s*[\w$*{])/m.test(code);
  for (const sc of [...doc.querySelectorAll("script")]) {
    let type = (sc.getAttribute("type") || "").replace(/[“”‘’]/g, "").trim().toLowerCase();
    const src = sc.getAttribute("src");
    const named = !src && (!type || type === "module" || /javascript|ecmascript/.test(type));
    const line = src ? 0 : startLine(sc.textContent);
    if (src) {
      const hit = find(resolve(src, page));
      if (!hit) { if (missingLocal(src, page)) sc.remove(); continue; }
      const n = doc.createElement("script");
      for (const a of sc.attributes) if (a.name !== "src" && a.name !== "type") n.setAttribute(a.name, a.value);
      n.setAttribute("data-sbx", hit);
      const f = F.get(hit);
      const code = type === "text/babel" || !WSP_JS.test(hit) ? f.content : (await transpiled(hit, f)).code;
      if (type === "module" || ((!type || /javascript|ecmascript/.test(type)) && hasModuleSyntax(code))) {
        n.setAttribute("type", "module");
        n.textContent = `import "${WSP_HOST}${hit}";`;
      } else {
        if (type) n.setAttribute("type", type);
        n.textContent = code.replace(/<\/script/gi, "<\\/script") + (type === "text/babel" ? "" : `\n//# sourceURL=${WSP_HOST}${hit}`);
      }
      sc.replaceWith(n);
    } else {
      if ((!type || /javascript|ecmascript/.test(type)) && hasModuleSyntax(sc.textContent)) type = "module";
      if (type) sc.setAttribute("type", type);
      if (type === "module") sc.textContent = rewrite(sc.textContent, page);
      if (named && line) sc.textContent += `\n//# sourceURL=${WSP_HOST}__inline/${line}/${page}`;
    }
  }
  for (const el of doc.querySelectorAll("img[src],source[src],video[src],audio[src],track[src],embed[src],input[src]")) { const u = asset(el.getAttribute("src"), page); if (u) el.setAttribute("src", u); else if (missingLocal(el.getAttribute("src"), page)) el.removeAttribute("src"); }
  for (const el of doc.querySelectorAll("video[poster]")) { const u = asset(el.getAttribute("poster"), page); if (u) el.setAttribute("poster", u); else if (missingLocal(el.getAttribute("poster"), page)) el.removeAttribute("poster"); }
  const cssUrls = (text, from) => text.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (all, q, ref) => { const u = asset(ref, from); if (u) return `url("${u}")`; return missingLocal(ref, from) ? "url(data:,)" : all; });
  for (const el of doc.querySelectorAll("[style*='url(']")) el.setAttribute("style", cssUrls(el.getAttribute("style"), page));
  for (const st of doc.querySelectorAll("style:not([data-sbx])")) st.textContent = cssUrls(st.textContent, page);

  // Bare package imports resolve on esm.sh with shared packages externalized,
  // so react and react-dom (say) load one instance between them.
  const rootOf = (spec) => spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  const roots = new Set([...bare].map(rootOf));
  for (const r of roots) bare.add(r);
  for (const spec of bare) {
    const ext = [...roots].filter((r) => r !== rootOf(spec));
    imports[spec] = `https://esm.sh/${spec}${ext.length ? "?external=" + ext.join(",") : ""}`;
  }
  Object.assign(imports, userMap.imports);
  const fs = {};
  for (const [p, f] of F) fs[p] = [f.mime || "text/plain", f.content, f.binary ? 1 : 0];
  const json = (v) => JSON.stringify(v).replace(/</g, "\\u003c");
  const head = doc.head;
  const map = doc.createElement("script");
  map.type = "importmap";
  map.textContent = json({ imports, ...(Object.keys(userMap.scopes).length ? { scopes: userMap.scopes } : {}) });
  head.prepend(map);
  const pre = doc.createElement("script");
  pre.textContent = WSP_PRELUDE.replace("__ARGS__", () => [json(fs), json(wspDir(page)), json(WSP_HOST), json(store.get("wsp.ls", {}))].join(","));
  head.prepend(pre);
  return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
}

