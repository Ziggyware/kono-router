// Hooks an opaque-origin sandbox lacks. fetch() of a workspace path is served
// from the snapshot; storage falls back to an in-memory Storage persisted to
// the parent; pushState keeps its state when the URL part is refused; links
// to workspace pages navigate the live view instead of a dead frame URL.
const WSP_PRELUDE = `(function(FS, DIR, HOST, LS){
  function rel(u){ try { var s = typeof u === "string" ? u : (u && u.url) || String(u); if (/^[a-z][\\w+.-]*:/i.test(s) && s.indexOf(HOST) !== 0) return null; var p = decodeURIComponent(new URL(s, HOST + DIR).pathname.slice(1)); return FS[p] ? p : null; } catch (e) { return null; } }
  function bytes(b64){ var s = atob(b64), a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; }
  var of = window.fetch && window.fetch.bind(window);
  window.fetch = function(input, init){ var p = rel(input); if (p === null) return of(input, init); var e = FS[p]; return Promise.resolve(new Response(e[2] ? bytes(e[1]) : e[1], { status: 200, headers: { "content-type": e[0] } })); };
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
      try { res = { __wsp: "eval_result", id: d.id, ok: true, text: val((0, eval)(d.expr)) }; }
      catch (err) { res = { __wsp: "eval_result", id: d.id, ok: false, text: val(err) }; }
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

async function wspBuild() {
  // A probe runs the app even while the live view is hidden, so the agent can
  // see runtime errors of the files it just wrote.
  if (!wsp.probe && (!wsp.open || wsp.tab !== "preview" || $("#wsp").classList.contains("folded"))) return;
  if (wsp.building) { wsp.queued = true; return; }
  wsp.building = true;
  try { do { wsp.queued = false; await wspBuildOnce(); } while (wsp.queued); }
  finally { wsp.building = false; }
}
async function wspBuildOnce() {
  const session = sessionId();
  const stat = $("#wsp-stat"), empty = $("#wsp-empty"), frame = $("#wsp-frame");
  wspRenderEntry();
  const entry = wspEntry();
  if (wsp.page && !wsFiles.some((f) => f.path === wsp.page)) wsp.page = "";
  const page = wsp.page || entry;
  if (!page) {
    frame.srcdoc = "";
    empty.hidden = false;
    empty.innerHTML = globalThis.wspKit?.emptyPreviewHTML?.() ?? `<b>NO ENTRY POINT</b><span>Add an index.html (or main.js / main.tsx), or ask the chat to build an app — it writes here.</span>`;
    stat.textContent = `${wsFiles.length} files`; stat.classList.remove("err");
    return;
  }
  const t0 = performance.now();
  stat.textContent = "building…"; stat.classList.remove("err");
  try {
    const live = wsFiles.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path));
    const keep = new Set(live.map((f) => f.path));
    for (const p of [...wsp.cache.keys()]) if (!keep.has(p)) wsp.cache.delete(p);
    await wspFetch(live.filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f)));
    if (session !== sessionId()) return;
    wspConClear();
    wsp.run = { id: (wsp.run?.id ?? 0) + 1, sig: wsp.ssig, page, entry, t0: performance.now(), errors: new Map(), warnings: new Map(), logs: 0, static: [] };
    wsp.builtSig = wsp.ssig;
    wspReportSoon();
    wspCheckSoon();
    const doc = await wspAssemble(page);
    if (session !== sessionId()) return;
    wsp.doc = doc;
    let out = sbxWrap(doc);
    try { const t = await sbxTranspileDoc(out); out = t.doc; for (const e of t.errors) wspLog({ level: "error", text: `transpile failed in ${e.name}: ${e.error}` }); } catch { /* keep the untranspiled doc */ }
    if (session !== sessionId()) return;
    empty.hidden = true;
    frame.srcdoc = out;
    stat.textContent = `${page}${wsp.page && wsp.page !== entry ? " (page)" : ""} · ${live.length} files · ${Math.round(performance.now() - t0)} ms`;
  } catch (e) {
    if (session !== sessionId()) return;
    stat.textContent = "build failed: " + e.message;
    stat.classList.add("err");
  }
}
const wspSchedule = () => { clearTimeout(wsp.timer); wsp.timer = setTimeout(wspBuild, 350); };
// The current page assembled without rendering it (pop-out while the preview is hidden).
async function wspDocNow() {
  const page = wsp.page || wspEntry();
  if (!page) return null;
  const live = wsFiles.filter((f) => !/(^|\/)\.gitkeep$/.test(f.path));
  await wspFetch(live.filter((f) => wsp.cache.get(f.path)?.sig !== wspSig(f)));
  return { doc: await wspAssemble(page), page };
}

