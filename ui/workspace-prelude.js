// Hooks an opaque-origin sandbox lacks. fetch() of a workspace path is served
// from the snapshot; storage falls back to an in-memory Storage persisted to
// the parent; pushState keeps its state when the URL part is refused; links
// to workspace pages navigate the live view instead of a dead frame URL.
const WSP_PRELUDE = `(function(FS, DIR, HOST, LS){
  ${KONO_INSPECT_SRC}
  function localPath(u){ try { var s = typeof u === "string" ? u : (u && u.url) || String(u); if (/^[a-z][\\w+.-]*:/i.test(s) && s.indexOf(HOST) !== 0) return null; var p = decodeURIComponent(new URL(s, HOST + DIR).pathname.slice(1)); return p || (DIR + "index.html"); } catch (e) { return null; } }
  function rel(u){ var p = localPath(u); return p && FS[p] ? p : null; }
  function bytes(b64){ var s = atob(b64), a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
  var of = window.fetch && window.fetch.bind(window);
  window.fetch = function(input, init){
    var p = localPath(input);
    if (p === null) return of(input, init);
    var e = FS[p];
    if (e) return Promise.resolve(new Response(e[2] ? bytes(e[1]) : e[1], { status: 200, headers: { "content-type": e[0] } }));
    // Missing workspace path: answer 404 like a static server. Falling through to
    // real fetch from an opaque about:srcdoc frame threw a bogus URL-scheme TypeError.
    try { parent.postMessage({ __sbx: 1, level: "warn", kind: "fetch", text: "fetch 404: " + p + " is not in the workspace" }, "*"); } catch (err) {}
    return Promise.resolve(new Response("Not found in workspace: " + p, { status: 404, statusText: "Not Found", headers: { "content-type": "text/plain" } }));
  };
  function store(name, seed){
    var d = Object.assign({}, seed || {});
    function sync(){ if (name === "localStorage") try { parent.postMessage({ __wsp: "ls", data: d }, "*"); } catch (e) {} }
    var api = { getItem: function(k){ k = String(k); return Object.prototype.hasOwnProperty.call(d, k) ? d[k] : null; }, setItem: function(k, v){ d[String(k)] = String(v); sync(); }, removeItem: function(k){ delete d[String(k)]; sync(); }, clear: function(){ d = {}; sync(); }, key: function(i){ var k = Object.keys(d)[i]; return k === undefined ? null : k; } };
    Object.defineProperty(api, "length", { get: function(){ return Object.keys(d).length; } });
    return new Proxy(api, { get: function(t, k){ return k in t ? t[k] : (typeof k === "string" && Object.prototype.hasOwnProperty.call(d, k) ? d[k] : undefined); }, set: function(t, k, v){ t.setItem(k, v); return true; }, deleteProperty: function(t, k){ t.removeItem(k); return true; }, ownKeys: function(){ return Object.keys(d); }, getOwnPropertyDescriptor: function(t, k){ return Object.prototype.hasOwnProperty.call(d, k) ? { value: d[k], enumerable: true, configurable: true, writable: true } : undefined; } });
  }
  ["localStorage", "sessionStorage"].forEach(function(n){ var ok = true; try { window[n].length; } catch (e) { ok = false; } if (!ok) Object.defineProperty(window, n, { value: store(n, n === "localStorage" ? LS : null), configurable: true }); });
  ["pushState", "replaceState"].forEach(function(k){ var o = history[k].bind(history); history[k] = function(s, t, u){ try { return o(s, t, u); } catch (e) { return o(s, t); } }; });
  addEventListener("click", function(e){ if (inspect) return; var a = e.target && e.target.closest && e.target.closest("a[href]"); if (!a || e.defaultPrevented || a.target === "_blank") return; var h = a.getAttribute("href"); if (!h || h.charAt(0) === "#") return; var p = rel(h.split("#")[0]); if (p && /\\.html?$/i.test(p)) { e.preventDefault(); parent.postMessage({ __wsp: "nav", path: p }, "*"); } });
  // Parent-driven helpers: JS console evaluation and tap-to-inspect element.
  function val(v, depth){
    if (v === undefined) return "undefined";
    if (v === null || typeof v === "number" || typeof v === "boolean" || typeof v === "string") { var s = typeof v === "string" ? v : String(v); return s.length > 2000 ? s.slice(0, 2000) + "…" : s; }
    if (typeof v === "function") return String(v).slice(0, 300);
    if (v instanceof Error) return (v.name || "Error") + ": " + v.message;
    if (v && v.nodeType === 1) return "<" + v.tagName.toLowerCase() + (v.id ? "#" + v.id : "") + (v.classList && v.classList.length ? "." + Array.from(v.classList).join(".") : "") + ">";
    if ((depth || 0) > 2) return Array.isArray(v) ? "[Array(" + v.length + ")]" : "[Object]";
    try { return JSON.stringify(v, function(k, x){ return x && x.nodeType === 1 ? val(x) : x; }, 2).slice(0, 3000); } catch (e) { try { return String(v); } catch (_) { return "[unserializable]"; } }
  }
  function selector(el){
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + el.id;
    var parts = [];
    while (el && el.nodeType === 1 && parts.length < 4) {
      var p = el.tagName.toLowerCase();
      if (el.id) { parts.unshift("#" + el.id); break; }
      if (el.classList && el.classList.length) p += "." + Array.from(el.classList).slice(0, 2).join(".");
      if (el.parentElement) { var same = Array.from(el.parentElement.children).filter(function(c){ return c.tagName === el.tagName; }); if (same.length > 1) p += ":nth-of-type(" + (same.indexOf(el) + 1) + ")"; }
      parts.unshift(p); el = el.parentElement;
    }
    return parts.join(" > ");
  }
  var inspect = false, hi = null, box = null;
  function clearInspect(){
    inspect = false;
    if (hi && hi.style) hi.style.outline = hi.__oldOutline || "";
    hi = null; if (box) { box.remove(); box = null; }
    document.documentElement.style.cursor = "";
  }
  addEventListener("pointermove", function(e){
    if (!inspect) return;
    var el = e.target; if (!el || !el.style || el === box) return;
    if (hi && hi !== el) hi.style.outline = hi.__oldOutline || "";
    if (hi !== el) { hi = el; el.__oldOutline = el.style.outline; }
    el.style.outline = "2px solid #c9ff4a";
  }, true);
  addEventListener("click", function(e){
    if (!inspect) return;
    e.preventDefault(); e.stopPropagation();
    var el = e.target, cs = getComputedStyle(el), r = el.getBoundingClientRect();
    var src = el.getAttribute("data-sbx") || "";
    parent.postMessage({ __wsp: "inspect_hit", selector: selector(el), tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || "").trim().slice(0, 240), src: src,
      rect: { w: Math.round(r.width), h: Math.round(r.height) },
      styles: { color: cs.color, background: cs.backgroundColor, font: cs.fontSize + " / " + cs.fontFamily.split(",")[0], padding: cs.padding, margin: cs.margin, radius: cs.borderRadius, display: cs.display } }, "*");
    clearInspect();
  }, true);
  addEventListener("message", function(e){
    if (e.source !== parent) return;
    var d = e.data; if (!d) return;
    if (d.__wsp === "eval") {
      var res;
      try { var out = (0, eval)(d.expr); res = { __wsp: "eval_result", id: d.id, ok: true, text: val(out), node: konoInspect(out) }; }
      catch (err) { res = { __wsp: "eval_result", id: d.id, ok: false, text: val(err), node: konoInspect(err) }; }
      parent.postMessage(res, "*");
    } else if (d.__wsp === "inspect") {
      clearInspect();
      inspect = Boolean(d.on);
      if (inspect) {
        document.documentElement.style.cursor = "crosshair";
        box = document.createElement("div");
        box.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:10px 14px;text-align:center;font:600 12px system-ui,sans-serif;background:rgba(10,14,8,.92);color:#c9ff4a;border-top:1px solid #c9ff4a";
        box.textContent = "Tap any element to inspect it";
        document.body.appendChild(box);
      }
    }
  });
})(__ARGS__);`;

// Live rebuilds run only while the preview pane is actually visible; explicit
// probes (app_debug / buildGate / turn end) always build, even when hidden.
function wspPreviewVisible() {
  if (!wsp.open || (typeof current !== "undefined" && current && current !== "chat")) return false;
  if ($("#wsp")?.classList.contains("folded")) return false;
  if (wspIsMobile()) return wsp.mtab === "preview";
  if (typeof wspPaneMode === "function" && wspPaneMode() !== "tab") return !$("#wsp-view")?.hidden;
  return wsp.tab === "preview";
}
function wspBuild(force = false, pageOverride = "") {
  if (!force && !wsp.probe && !wspPreviewVisible()) { wsp.pendingBuild = true; return Promise.resolve(null); }
  wsp.pendingBuild = false;
  // Join the in-flight build (and its trailing rebuild) instead of resolving early.
  if (wsp.building) { wsp.queued = true; return wsp.settle; }
  wsp.building = true;
  // A build that never finishes (a hung file fetch, transpile or frame) must not
  // freeze the preview and every probe joined to it: after the cap the build is
  // released, an error row says so, and the next build starts fresh.
  let released = false, timer = 0;
  const release = () => {
    if (released) return;
    released = true; clearTimeout(timer);
    wsp.building = false; wsp.settle = null; wsp.queued = false;
    wspConBadge(); globalThis.wspKit?.sync?.();
  };
  const capMs = wsp.buildCapMs ?? 120000;
  const stuck = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (released) return resolve(wsp.run);
      const run = wsp.run;
      release();
      if (run && !run.settled) run.settled = true; // wspAutoFix / probes must not wait on it forever
      wspLog({ level: "error", kind: "build", noFix: true, text: `build did not finish within ${Math.round(capMs / 1000)}s (file reads, transpile or page load stalled); the preview was released — change a file or reload the preview to retry` });
      resolve(wsp.run);
    }, capMs);
  });
  const work = (async () => {
    try {
      do { wsp.queued = false; await wspBuildOnce(pageOverride); pageOverride = ""; } while (wsp.queued);
      const run = wsp.run;
      if (run) await wspRunSettled(run);
      return wsp.run;
    } finally { release(); }
  })();
  wsp.settle = Promise.race([work, stuck]);
  return wsp.settle;
}
async function wspBuildOnce(pageOverride = "") {
  const session = sessionId();
  const stat = $("#wsp-stat"), empty = $("#wsp-empty"), frame = $("#wsp-frame");
  wspRenderEntry();
  const entry = wspEntry();
  if (wsp.page && !wsFiles.some((f) => f.path === wsp.page)) wsp.page = "";
  const page = (pageOverride && wsFiles.some((f) => f.path === pageOverride)) ? pageOverride : (wsp.page || entry);
  if (!page) {
    wsp.builtSig = "";
    wsp.run = null;
    wspConClear();
    frame.srcdoc = "";
    empty.hidden = false;
    empty.innerHTML = globalThis.wspKit?.emptyPreviewHTML?.() ?? `<b>NO ENTRY POINT</b><span>Add an index.html (or main.js / main.tsx), or ask the chat to build an app — it writes here.</span>`;
    stat.textContent = `${wsFiles.length} files`; stat.classList.remove("err");
    return;
  }
  const t0 = performance.now();
  stat.textContent = "building…"; stat.classList.remove("err");
  // Snapshot files + sig together before the first await: a refresh completing
  // mid-build must never stamp old file contents with a newer workspace sig.
  const snapFiles = wsFiles;
  const snapSig = wsp.ssig;
  const run = { id: (wsp.run?.id ?? 0) + 1, sig: snapSig, page, entry, t0, errors: new Map(), warnings: new Map(), logs: 0, console: [], static: [], tests: [], built: false, settled: false, loaded: null };
  try {
    const live = snapFiles.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path));
    const keep = new Set(live.map((f) => f.path));
    for (const p of [...wsp.cache.keys()]) if (!keep.has(p)) wsp.cache.delete(p);
    await wspFetch(live.filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f)));
    if (session !== sessionId()) return;
    if (wsp.ssig !== snapSig) wsp.queued = true; // newer files landed while reading: rebuild right after
    wspConClear();
    wsp.run = run;
    wsp.repKey = "";
    wspReportSoon();
    wspCheckSoon();
    // Modified (unsaved) editor buffer previews immediately: overlay it
    // on a cache clone for assembly; server cache/builtSig untouched.
    const bufferOverlay = wsp.dirty && wsp.buffer != null && wsp.editing && keep.has(wsp.editing);
    let assembleCache = wsp.cache;
    if (bufferOverlay) {
      assembleCache = new Map(wsp.cache);
      const prev = assembleCache.get(wsp.editing) || {};
      assembleCache.set(wsp.editing, { ...prev, content: wsp.buffer, binary: false, sig: "buffer" });
    }
    const doc = await wspAssemble(page, { cache: assembleCache });
    if (session !== sessionId() || wsp.run !== run) return;
    wsp.doc = doc;
    let out = sbxWrap(doc);
    try {
      const t = await sbxTranspileDoc(out);
      out = t.doc;
      for (const e of t.errors) wspLog({ level: "error", kind: "transpile", text: `transpile failed in ${e.name}: ${e.error}` });
    } catch (e) { wspLog({ level: "error", kind: "transpile", text: `transpile failed: ${e.message || e}` }); }
    if (session !== sessionId() || wsp.run !== run) return;
    empty.hidden = true;
    run.built = true;
    if (bufferOverlay) wsp.pendingBuild = true; else wsp.builtSig = snapSig;
    run.loaded = new Promise((r) => {
      let done = false;
      const fin = () => { if (!done) { done = true; clearTimeout(cap); r(); } };
      const cap = setTimeout(fin, wsp.loadCapMs ?? (globalThis.konoTiming?.('timing_preview_load') ?? 2500));
      frame.addEventListener("load", fin, { once: true });
    });
    frame.srcdoc = out;
    stat.textContent = `${page}${wsp.page && wsp.page !== entry ? " (page)" : ""} · ${live.length} files · ${Math.round(performance.now() - t0)} ms`;
  } catch (e) {
    if (session !== sessionId()) return;
    wsp.builtSig = ""; // never mark a crashed build as built: probes must retry it
    if (!wsp.run || wsp.run.id <= run.id) {
      if (wsp.run !== run) wspConClear();
      wsp.run = run;
      wspLog({ level: "error", kind: "build", text: `build failed: ${e.message || e}` });
      wspReport();
    }
    stat.textContent = "build failed: " + (e.message || e);
    stat.classList.add("err");
  }
}
const wspSchedule = (ms) => { clearTimeout(wsp.timer); wsp.timer = setTimeout(wspBuild, ms ?? (globalThis.konoTiming?.('timing_workspace_prelude_1') ?? 60)); }; // modified files preview immediately (60ms burst coalesce)
const wspScheduleNow = () => wspSchedule(0);
// File changes that landed while the preview was hidden build as soon as
// it is shown again (tab/pane/layout/show all funnel through wspPanes).
function wspBuildIfStale() {
  if (wsp.live === false) return;
  if (wspPreviewVisible() && (wsp.pendingBuild || (wsp.ssig && wsp.ssig !== wsp.builtSig) || !$("#wsp-frame")?.srcdoc)) wspBuild();
}
// The current page assembled without rendering it (pop-out while the preview is hidden).
async function wspDocNow() {
  const page = wsp.page || wspEntry();
  if (!page) return null;
  const live = wsFiles.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path));
  await wspFetch(live.filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f)));
  return { doc: await wspAssemble(page), page };
}

