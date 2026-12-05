/** Resolves imports (incl. barrels), classic-script globals, call graphs, load-order deps, and SCC cycles. */
import { dirname, posix } from "node:path";
import type { AstFileResult } from "./ast.ts";
import type { FileRecord, SymbolRecord } from "./types.ts";

const BUILTINS = new Set([
  "document", "window", "globalThis", "console", "localStorage", "sessionStorage", "location", "history", "navigator",
  "fetch", "Request", "Response", "Headers", "AbortController", "AbortSignal", "URL", "URLSearchParams", "Blob", "File", "FileList",
  "FileReader", "FormData", "TextEncoder", "TextDecoder", "ReadableStream", "WritableStream", "TransformStream", "TextEncoderStream",
  "TextDecoderStream", "CompressionStream", "DecompressionStream", "crypto", "performance", "requestAnimationFrame", "cancelAnimationFrame",
  "requestIdleCallback", "cancelIdleCallback", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "queueMicrotask",
  "Promise", "JSON", "Math", "Number", "String", "Boolean", "Object", "Array", "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "Date",
  "RegExp", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError", "Uint8Array",
  "Uint8ClampedArray", "Int8Array", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array",
  "BigUint64Array", "ArrayBuffer", "SharedArrayBuffer", "DataView", "BigInt", "Symbol", "Reflect", "Proxy", "Intl", "Atomics", "WebAssembly",
  "atob", "btoa", "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI", "escape", "unescape", "parseInt", "parseFloat",
  "isNaN", "isFinite", "structuredClone", "alert", "confirm", "prompt", "getComputedStyle", "matchMedia", "customElements", "HTMLElement",
  "HTMLDialogElement", "HTMLCanvasElement", "HTMLIFrameElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement",
  "HTMLButtonElement", "HTMLAnchorElement", "HTMLImageElement", "HTMLScriptElement", "HTMLLinkElement", "HTMLStyleElement", "HTMLFormElement",
  "SVGElement", "Node", "Element", "Document", "DocumentFragment", "ShadowRoot", "Event", "EventTarget", "CustomEvent", "KeyboardEvent",
  "MouseEvent", "PointerEvent", "TouchEvent", "WheelEvent", "FocusEvent", "InputEvent", "ClipboardEvent", "DragEvent", "SubmitEvent",
  "MessageEvent", "CloseEvent", "ErrorEvent", "StorageEvent", "PopStateEvent", "HashChangeEvent", "IntersectionObserver", "ResizeObserver",
  "MutationObserver", "PerformanceObserver", "ReportingObserver", "innerWidth", "innerHeight", "outerWidth", "outerHeight", "devicePixelRatio",
  "visualViewport", "screen", "addEventListener", "removeEventListener", "dispatchEvent", "scrollTo", "scrollBy", "open", "close", "focus",
  "blur", "print", "stop", "postMessage", "onmessage", "self", "top", "parent", "frames", "opener", "Deno", "CSS", "Image", "Audio",
  "Notification", "indexedDB", "caches", "WebSocket", "EventSource", "Worker", "SharedWorker", "BroadcastChannel", "DOMParser", "XMLSerializer",
  "Range", "NodeFilter", "Selection", "ClipboardItem", "MediaRecorder", "MediaStream", "AudioContext", "webkitAudioContext", "OfflineAudioContext",
  "SpeechRecognition", "webkitSpeechRecognition", "speechSynthesis", "SpeechSynthesisUtterance", "Infinity", "NaN", "undefined", "arguments",
  "this", "super", "require", "module", "exports", "process", "Buffer", "FinalizationRegistry", "Iterator", "AsyncIterator", "GeneratorFunction",
  "AsyncFunction", "Function", "eval", "XMLHttpRequest", "FileSystemHandle", "MutationRecord", "Path2D", "CanvasRenderingContext2D",
  "OffscreenCanvas", "ImageData", "ImageBitmap", "createImageBitmap", "VideoFrame", "WebGLRenderingContext", "WebGL2RenderingContext",
  "highlight.js", "marked", "DOMPurify",
]);

export function isBuiltin(name: string): boolean {
  return BUILTINS.has(name) || /^[A-Z][A-Za-z0-9]*$/.test(name) && /^(?:TS|Json|JSX)$/.test(name);
}

export function resolveLocal(fromFile: string, spec: string, allFiles: Set<string>): string | null {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const base = spec.startsWith("/") ? spec.slice(1) : posix.normalize(posix.join(dirname(fromFile), spec));
  const candidates = [base, `${base}.ts`, `${base}.js`, `${base}.mjs`, posix.join(base, "index.ts"), posix.join(base, "index.js")];
  for (const c of candidates) if (allFiles.has(c)) return c;
  return null;
}

/** Tarjan strongly connected components over runtime (non-type-only) local imports. */
export function runtimeCycles(files: Record<string, FileRecord>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];
  const edges = (p: string) => files[p].imports.filter((i) => !i.typeOnly && files[i.from]).map((i) => i.from);
  const strong = (v: string) => {
    idx.set(v, index); low.set(v, index); index++;
    stack.push(v); onStack.add(v);
    for (const w of edges(v)) {
      if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do { w = stack.pop()!; onStack.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1 || edges(v).includes(v)) sccs.push(comp.sort());
    }
  };
  for (const p of Object.keys(files)) if (files[p].scope === "esm" && !idx.has(p)) strong(p);
  return sccs.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

export interface GraphResult {
  files: Record<string, FileRecord>;
  symbols: Record<string, SymbolRecord>;
  cycles: string[][];
}

export function buildGraph(results: AstFileResult[], uiLoadOrder: string[]): GraphResult {
  const files: Record<string, FileRecord> = {};
  const symbols: Record<string, SymbolRecord> = {};
  const allPaths = new Set(results.map((r) => r.file.path));
  for (const r of results) {
    files[r.file.path] = r.file;
    for (const s of r.symbols) symbols[s.id] = s;
  }

  // Resolve local import specifiers and re-export specifiers in place.
  for (const f of Object.values(files)) {
    for (const imp of f.imports) {
      const resolved = resolveLocal(f.path, imp.from, allPaths);
      if (resolved) { imp.from = resolved; files[resolved].importedBy.push(f.path); }
    }
    for (const re of f.reExports) {
      const resolved = resolveLocal(f.path, re.from, allPaths);
      if (resolved) re.from = resolved;
    }
    f.importedBy = [...new Set(f.importedBy)].sort();
  }

  const localByName = new Map<string, Map<string, string>>();
  const aliasesByFile = new Map<string, Record<string, string>>();
  const symbolsByFile = new Map<string, SymbolRecord[]>();
  for (const r of results) {
    const m = new Map<string, string>();
    const ordered = [...r.symbols].sort((a, b) => Number(a.scope === "nested") - Number(b.scope === "nested"));
    for (const s of ordered) {
      if (s.scope === "member") continue;
      if (!m.has(s.name)) m.set(s.name, s.id);
      const bare = s.scope === "nested" ? s.name.slice(s.name.indexOf(".") + 1) : "";
      if (bare && !m.has(bare)) m.set(bare, s.id);
    }
    localByName.set(r.file.path, m);
    aliasesByFile.set(r.file.path, r.aliases);
    symbolsByFile.set(r.file.path, r.symbols);
  }

  const exportCache = new Map<string, Map<string, string>>();
  const exportMap = (path: string, seen = new Set<string>()): Map<string, string> => {
    if (exportCache.has(path)) return exportCache.get(path)!;
    const out = new Map<string, string>();
    if (seen.has(path) || !files[path]) return out;
    seen.add(path);
    exportCache.set(path, out);
    const declaredExports = new Set(files[path].exports);
    for (const s of symbolsByFile.get(path) ?? []) {
      if ((s.exported || declaredExports.has(s.name)) && s.scope !== "member" && !out.has(s.name)) out.set(s.name, s.id);
    }
    for (const re of files[path].reExports) {
      const target = exportMap(re.from, new Set(seen));
      if (re.names.includes("*")) { for (const [k, v] of target) if (!out.has(k)) out.set(k, v); }
      else for (const nm of re.names) if (target.has(nm) && !out.has(nm)) out.set(nm, target.get(nm)!);
    }
    return out;
  };
  for (const p of Object.keys(files)) exportMap(p);

  // Classic script global table in index.html load order.
  const classicOwner = new Map<string, { file: string; symbolId: string; order: number }>();
  const orderedUi = uiLoadOrder.filter((p) => files[p]);
  for (const p of Object.keys(files)) if (files[p].scope === "classic-script" && !orderedUi.includes(p)) orderedUi.push(p);
  orderedUi.forEach((p, order) => {
    for (const s of symbolsByFile.get(p) ?? []) {
      if ((s.scope === "classic-global" || s.kind === "method") && !classicOwner.has(s.name)) {
        classicOwner.set(s.name, { file: p, symbolId: s.id, order });
      }
    }
  });

  const methodByShort = new Map<string, string[]>();
  for (const s of Object.values(symbols)) {
    if (s.kind === "method") {
      const short = s.name.split(".").pop()!;
      const list = methodByShort.get(short) ?? [];
      list.push(s.id); methodByShort.set(short, list);
    }
  }

  const resolveName = (name: string, filePath: string): string | null => {
    const f = files[filePath];
    const local = localByName.get(filePath);
    const aliases = aliasesByFile.get(filePath) ?? {};
    const order = f.loadOrder ?? 0;
    const tryOne = (nm: string): string | null => {
      if (local?.has(nm)) return local.get(nm)!;
      for (const imp of f.imports) {
        if (imp.names.includes(nm) && files[imp.from]) {
          const hit = exportMap(imp.from).get(nm) ?? localByName.get(imp.from)?.get(nm);
          if (hit) return hit;
        }
        if (imp.names.includes(`${nm}.*`) && files[imp.from]) return `${imp.from}#<namespace>`;
      }
      if (aliases[nm]) {
        const aliased = local?.get(aliases[nm]) ?? classicOwner.get(aliases[nm])?.symbolId;
        if (aliased) return aliased;
      }
      if (nm.includes(".")) {
        const owner = classicOwner.get(nm);
        if (owner) return owner.symbolId;
        const head = nm.split(".")[0];
        const headHit = local?.get(head) ?? classicOwner.get(head)?.symbolId;
        if (headHit) {
          // obj.method on a known object: match `<Head>.<method>` if indexed.
          const headName = symbols[headHit]?.name ?? head;
          const member = `${filePathOf(headHit)}#${headName}.${nm.slice(head.length + 1)}`;
          if (symbols[member]) return member;
        }
      }
      const g = classicOwner.get(nm);
      if (g && (f.scope !== "classic-script" || g.order <= order)) return g.symbolId;
      return null;
    };
    const direct = tryOne(name);
    if (direct) return direct;
    const short = name.split(".").pop()!;
    if (short !== name) {
      const viaShort = tryOne(short);
      if (viaShort) return viaShort;
    }
    const methods = methodByShort.get(name) ?? [];
    if (methods.length === 1) return methods[0];
    return null;
  };
  const filePathOf = (id: string) => id.slice(0, id.indexOf("#"));

  for (const s of Object.values(symbols)) {
    const f = files[s.file];
    const calls = new Set<string>();
    for (const c of s.callees) {
      const hit = resolveName(c, s.file);
      if (hit && symbols[hit] && hit !== s.id) calls.add(hit);
    }
    s.calls = [...calls].sort();
    const refs: SymbolRecord["captureRefs"] = [];
    for (const cap of s.captures) {
      if (isBuiltin(cap)) continue;
      const hit = resolveName(cap, s.file);
      if (hit && symbols[hit]) refs.push({ name: cap, target: hit });
      else if (!hit && files[s.file].imports.some((i) => !files[i.from] && i.names.includes(cap))) {
        refs.push({ name: cap, target: `npm:${cap}` });
      } else if (!hit && !/^(?:Context|MiddlewareHandler|Next|Hono|Span|Attrs|Json|Node|Request|Response|Deno\.)/.test(cap)) {
        // Types are erased at runtime; only keep value-like unresolved identifiers.
        if (/^[a-z_$]/.test(cap) && !/^(?:string|number|boolean|unknown|void|null|true|false|async|await|return|typeof|instanceof|new|delete|in|of)$/.test(cap)) {
          refs.push({ name: cap, target: `unresolved:${cap}` });
        }
      }
    }
    s.captureRefs = refs;
    if (f.scope === "classic-script") {
      for (const r of refs) {
        if (symbols[r.target] && symbols[r.target].file !== s.file && files[symbols[r.target].file]?.scope === "classic-script") {
          f.consumesGlobals.push({ name: r.name, from: symbols[r.target].file });
        }
      }
    }
  }

  for (const s of Object.values(symbols)) {
    for (const callee of s.calls) {
      const target = symbols[callee];
      if (!target) continue;
      target.callers.push(s.id);
      // Only registration stubs (`app.post("/mcp", handleMcp)`) delegate their route to a named
      // handler; inline route handlers keep their route on themselves, not on downstream helpers.
      if (s.kind === "route" && s.bytes < 200 && !s.signature.includes("=>") && !s.signature.includes("function")) {
        for (const r of s.routes) if (!target.routes.includes(r)) target.routes.push(r);
      }
    }
  }
  for (const s of Object.values(symbols)) {
    s.callers = [...new Set(s.callers)].sort();
    s.routes = [...new Set(s.routes)].sort();
  }

  // Classic script top-level evaluation order dependencies & hazards.
  for (const r of results) {
    const f = r.file;
    if (f.scope !== "classic-script") continue;
    f.consumesGlobals = dedupePairs(f.consumesGlobals);
    for (const nm of r.topLevelReads) {
      if (f.providesGlobals.includes(nm) || isBuiltin(nm)) continue;
      const owner = classicOwner.get(nm);
      if (!owner || owner.file === f.path) continue;
      if (owner.order < (f.loadOrder ?? 0)) f.evalOrderDeps.push(owner.file);
      else f.evalOrderHazards.push(`${nm} (declared in later script ${owner.file})`);
    }
    f.evalOrderDeps = [...new Set(f.evalOrderDeps)].sort();
    f.evalOrderHazards = [...new Set(f.evalOrderHazards)].sort();
  }

  return { files, symbols, cycles: runtimeCycles(files) };
}

function dedupePairs(list: Array<{ name: string; from: string }>): Array<{ name: string; from: string }> {
  const seen = new Set<string>();
  return list.filter((x) => { const k = `${x.from}#${x.name}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.from.localeCompare(b.from) || a.name.localeCompare(b.name));
}
