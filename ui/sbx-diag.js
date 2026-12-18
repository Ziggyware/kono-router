// Frame-side diagnostics for the preview sandbox. Injected into every preview
// document by SBX_BRIDGE (studio-generate.js) through SBX_DIAG_SRC, so it runs
// BEFORE the app's own scripts and can see what the page itself never reports:
//
//  * WebGL shader compile/link logs, with errors AND warnings, even when the
//    app never calls getShaderInfoLog (parent formats them: shader-log.js)
//  * context creation failures / context loss
//  * fetch / XHR failures and HTTP >= 400 (esm.sh 404s, /v1/* resets, DNS)
//  * module-import failures that only fire a bare `error` event on <script>
//  * Canvas2D getImageData readbacks without willReadFrequently (a browser-only
//    console message that no page script can observe)
//
// sbxDiag is written as a normal function so it is syntax-checked and tested,
// then stringified into the frame: it must stay self-contained (ES2015, no
// closures over this file, no closing script tag text).
function sbxDiag(send, post, api) {
  var seen = Object.create(null);
  function once(key) { if (seen[key]) return false; seen[key] = 1; return true; }
  function hash(s) { var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; }
  function stack() { try { return String(new Error().stack || ""); } catch (e) { return ""; } }

  // ---- shader logs ---------------------------------------------------------
  var srcOf = new WeakMap(), failed = new WeakSet(), shaders = new WeakMap(), echoed = Object.create(null);
  var TYPES = { 35633: "vertex", 35632: "fragment" };
  function logLines(log) {
    var out = [];
    String(log || "").split(/\r?\n/).forEach(function (l) {
      var m = /(?:ERROR|WARNING):\s*\d+:\d+:.*$/i.exec(l) || /^\s*\d+\(\d+\)\s*:.*$/.exec(l);
      if (m) out.push(m[0].trim());
    });
    return out;
  }
  function reportShader(stage, source, log, bad, apiName, label) {
    if (!log && !bad) return;
    var key = "sh|" + stage + "|" + hash(source) + "|" + hash(log);
    if (!once(key)) return;
    logLines(log).forEach(function (l) {
      echoed[l] = 1;
      var m = /^(?:ERROR|WARNING):\s*\d+:\d+:\s*(.*)$/i.exec(l);
      if (m) echoed["msg|" + m[1].trim()] = 1; // an app that prints `name(line): error: msg` itself is the same finding
    });
    post(bad ? "error" : "warn", String(log || stage + " shader failed to compile (no info log: context lost or out of memory)").slice(0, 8000), [], {
      kind: "shader", count: 1,
      shader: { stage: stage, api: apiName, label: label || "", source: String(source || "").slice(0, 60000), log: String(log || "").slice(0, 8000), failed: !!bad }
    });
  }
  function checkShader(gl, sh, apiName) {
    var type = gl.getShaderParameter(sh, gl.SHADER_TYPE), stage = TYPES[type] || "shader";
    var ok = gl.getShaderParameter(sh, gl.COMPILE_STATUS), log = gl.getShaderInfoLog(sh) || "";
    if (!ok) failed.add(sh);
    reportShader(stage, srcOf.get(sh) || (gl.getShaderSource ? gl.getShaderSource(sh) : ""), log, !ok, apiName);
  }
  function checkProgram(gl, p, apiName) {
    var ok = gl.getProgramParameter(p, gl.LINK_STATUS), log = gl.getProgramInfoLog(p) || "";
    if (!ok && (shaders.get(p) || []).some(function (s) { return failed.has(s); })) return; // root cause is already reported
    reportShader("program", "", log, !ok, apiName, "<shader program link>");
  }
  function hookGL(proto, apiName) {
    if (!proto || proto.__sbxDiag) return;
    try { Object.defineProperty(proto, "__sbxDiag", { value: 1 }); } catch (e) { return; }
    var oSS = proto.shaderSource, oCS = proto.compileShader, oLP = proto.linkProgram, oAS = proto.attachShader, oGE = proto.getExtension;
    proto.shaderSource = function (sh, src) { try { srcOf.set(sh, String(src)); } catch (e) {} return oSS.apply(this, arguments); };
    proto.attachShader = function (p, sh) { try { var l = shaders.get(p) || []; l.push(sh); shaders.set(p, l); } catch (e) {} return oAS.apply(this, arguments); };
    proto.getExtension = function (name) {
      var ext = oGE.apply(this, arguments);
      try { if (name === "KHR_parallel_shader_compile" && ext) this.__sbxPar = true; } catch (e) {} // only when the driver really has it
      return ext;
    };
    // With KHR_parallel_shader_compile the app polls COMPLETION_STATUS_KHR; reading
    // the log early would force a synchronous compile, so wait for completion.
    function whenDone(gl, obj, isProgram, fn) {
      if (!gl.__sbxPar) { fn(); return; }
      var tries = 0;
      (function poll() {
        var done = true;
        try { var v = isProgram ? gl.getProgramParameter(obj, 37297) : gl.getShaderParameter(obj, 37297);
        done = gl.isContextLost() || v === null || v === true; } catch (e) {} // null: not supported after all
        if (done || ++tries > 200) fn(); else setTimeout(poll, 25);
      })();
    }
    proto.compileShader = function (sh) {
      var r = oCS.apply(this, arguments), gl = this;
      try { whenDone(gl, sh, false, function () { try { checkShader(gl, sh, apiName); } catch (e) {} }); } catch (e) {}
      return r;
    };
    proto.linkProgram = function (p) {
      var r = oLP.apply(this, arguments), gl = this;
      try { whenDone(gl, p, true, function () { try { checkProgram(gl, p, apiName); } catch (e) {} }); } catch (e) {}
      return r;
    };
  }
  hookGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype, "webgl");
  hookGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, "webgl2");

  // ---- canvas contexts: creation failures, context loss, 2D readbacks ------
  var kinds = new WeakMap(), sites = new WeakMap();
  api.canvasKind = function (el) { return kinds.get(el) || ""; };
  var oGC = window.HTMLCanvasElement && HTMLCanvasElement.prototype.getContext;
  if (oGC) {
    HTMLCanvasElement.prototype.getContext = function (type) {
      var ctx = oGC.apply(this, arguments);
      try {
        var t = String(type);
        if (ctx) {
          if (!kinds.has(this)) kinds.set(this, t === "2d" ? "2d" : /webgl/.test(t) ? "webgl" : t);
          if (t === "2d" && !sites.has(ctx)) sites.set(ctx, stack());
        } else if (/webgl/.test(t) && once("ctx|" + t)) {
          send("error", ["canvas.getContext('" + t + "') returned null: " + (t === "webgl2" ? "WebGL2 is unavailable (blocked, disabled, or out of GPU contexts); fall back to a message, do not assume it exists." : "WebGL is unavailable.")], { kind: "webgl", stack: stack() });
        }
      } catch (e) {}
      return ctx;
    };
  }
  addEventListener("webglcontextcreationerror", function (e) { send("error", ["WebGL context creation failed: " + (e.statusMessage || "unknown reason")], { kind: "webgl" }); }, true);
  addEventListener("webglcontextlost", function () { send("error", ["WebGL context lost: all buffers, textures and programs are gone; handle 'webglcontextlost' (preventDefault) and recreate resources on 'webglcontextrestored'."], { kind: "webgl" }); }, true);

  var CP = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  if (CP && CP.getImageData) {
    var oGI = CP.getImageData, reads = new WeakMap();
    CP.getImageData = function () {
      try {
        var n = (reads.get(this) || 0) + 1;
        reads.set(this, n);
        if (n === 2) {
          var attrs = this.getContextAttributes ? this.getContextAttributes() : null;
          if (!attrs || !attrs.willReadFrequently) {
            send("warn", ["Canvas2D: Multiple readback operations using getImageData are faster with the willReadFrequently attribute set to true. Create the context with canvas.getContext('2d', { willReadFrequently: true }) (the attribute only applies to the first getContext call)."], { kind: "canvas2d", stack: sites.get(this) || stack() });
          }
        }
      } catch (e) {}
      return oGI.apply(this, arguments);
    };
  }

  // ---- network ---------------------------------------------------------------
  function absUrl(u) { try { return new URL(typeof u === "string" ? u : (u && u.url) || String(u), document.baseURI).href; } catch (e) { return String(u); } }
  function short(u) { u = String(u); return u.length > 200 ? u.slice(0, 197) + "..." : u; }
  function httpFail(url, status, text, how) {
    // Same URL+status from fetch, the resource timeline and the import probe: one row.
    send("error", ["Failed to load resource: the server responded with a status of " + status + " " + short(url)], { kind: "network", ref: short(url), how: how });
  }
  function netFail(url, err, how) {
    var m = String((err && err.message) || err || "");
    send("error", ["Failed to load resource: " + how + " " + short(url) + " failed: " + (m || "network error") + " (offline, DNS failure, connection reset/timeout, or blocked by CORS/CSP)"], { kind: "network", ref: short(url) });
  }
  var oFetch = window.fetch;
  if (oFetch) {
    window.fetch = function (input) {
      var p = oFetch.apply(this, arguments), url = absUrl(input);
      try {
        p.then(function (res) {
          if (res && !res.ok && res.type !== "opaque" && /^https?:/i.test(url)) httpFail(url, res.status, res.statusText, "fetch");
        }, function (err) {
          if (err && err.name === "AbortError") return;
          if (/^https?:/i.test(url)) netFail(url, err, "fetch");
        });
      } catch (e) {}
      return p;
    };
  }
  var X = window.XMLHttpRequest && XMLHttpRequest.prototype;
  if (X) {
    var oOpen = X.open, oSend = X.send;
    X.open = function (method, url) { try { this.__sbxUrl = absUrl(url); } catch (e) {} return oOpen.apply(this, arguments); };
    X.send = function () {
      var xhr = this;
      try {
        xhr.addEventListener("loadend", function () {
          var url = xhr.__sbxUrl || "";
          if (!/^https?:/i.test(url) || xhr.__sbxAborted) return;
          if (xhr.status >= 400) httpFail(url, xhr.status, xhr.statusText, "xhr");
          else if (xhr.status === 0) netFail(url, "", "xhr");
        });
        xhr.addEventListener("abort", function () { xhr.__sbxAborted = true; });
      } catch (e) {}
      return oSend.apply(this, arguments);
    };
  }
  // Failed <script>/<link>/<img> loads that report a status (same-origin or Timing-Allow-Origin).
  try {
    new PerformanceObserver(function (list) {
      list.getEntries().forEach(function (en) {
        if (en.initiatorType === "fetch" || en.initiatorType === "xmlhttprequest" || !(en.responseStatus >= 400)) return;
        if (once("res|" + en.name)) httpFail(en.name, en.responseStatus, "", en.initiatorType || "resource");
      });
    }).observe({ type: "resource", buffered: true });
  } catch (e) {}

  // A failed module graph fires one bare `error` on the <script>. Re-request the
  // absolute URLs it imports (inline source, or the file when its URL is readable)
  // so the console names the specifier and status instead of "one of its imports failed".
  function importSpecs(text, out) {
    var re = /(?:\bfrom\s*|\bimport\s*\(?\s*|\bimport\s+)["'](https?:\/\/[^"']+)["']/g, m;
    while ((m = re.exec(text)) && out.length < 12) if (out.indexOf(m[1]) < 0) out.push(m[1]);
  }
  api.probeModule = function (el) {
    try {
      var specs = [];
      Array.prototype.forEach.call(document.querySelectorAll('script[type="importmap"]'), function (s) { importSpecs('from "' + (String(s.textContent).match(/https?:\/\/[^"']+/g) || []).join('" from "') + '"', specs); });
      var go = function (text) {
        importSpecs(text || "", specs);
        specs.forEach(function (u) {
          if (!once("probe|" + u)) return;
          oFetch.call(window, u, { method: "GET", mode: "cors" }).then(function (res) {
            if (!res.ok) httpFail(u, res.status, res.statusText, "module import");
          }, function (err) { netFail(u, err, "module import"); });
        });
      };
      var src = el.getAttribute("src");
      if (src && /^https?:/i.test(absUrl(src))) oFetch.call(window, absUrl(src)).then(function (r) { return r.text(); }).then(go, function () { go(""); });
      else go(el.textContent);
    } catch (e) {}
  };

  // ---- rejections ----------------------------------------------------------------
  api.describe = function (reason) {
    if (reason instanceof Error) return (reason.name && reason.name !== "Error" ? reason.name + ": " : "") + reason.message;
    if (reason && typeof reason === "object" && reason.message) return (reason.name ? reason.name + ": " : "") + reason.message;
    if (typeof reason === "string") return reason;
    try { return JSON.stringify(reason); } catch (e) { return String(reason); }
  };
  // The app logs a shader log we already reported (console.error(gl.getShaderInfoLog(s))):
  // drop the raw copy so one problem is one console row.
  api.echo = function (level, text) {
    var lines = logLines(text);
    if (lines.length > 0 && lines.every(function (l) { return echoed[l]; })) return true;
    var own = String(text).split("\n")[0], m = /\(\d+\):\s*(?:error|warning):\s*(.+)$/i.exec(own);
    return !!(m && echoed["msg|" + m[1].trim()]);
  };
}
const SBX_DIAG_SRC = "var __sbxApi = {};\n(" + sbxDiag.toString() + ")(send, post, __sbxApi);";
