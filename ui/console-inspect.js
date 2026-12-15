// Chrome DevTools-style console inspection.
// konoInspect(value) serializes any value into a cloneable node tree
// { t:type, p:preview, c:className, e:[[key,node,flags,keyNode?]], n:count, s:stack }
// that survives postMessage from the sandboxed preview. The same function
// source is interpolated into the preview bridge and the workspace
// prelude, so console.log and Run-JS evaluation inspect identically.
// Bounds: depth 6, 200 entries per level, 2000 nodes total, 2000-char
// strings. All own keys (enumerable or not, string or symbol), getters
// evaluated under try/catch, [[Prototype]] shown for non-plain objects.
function konoInspect(root) {
  var budget = { n: 2000 };
  function clip(s, max) { s = String(s); return s.length > max ? s.slice(0, max) + "…" : s; }
  function classOf(v) {
    try {
      var p = Object.getPrototypeOf(v);
      if (!p) return "Object";
      var c = p.constructor;
      return (c && c.name) || "Object";
    } catch (e) { return "Object"; }
  }
  function preview(v, depth) {
    var t = typeof v;
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (t === "number" || t === "boolean") return String(v);
    if (t === "bigint") return String(v) + "n";
    if (t === "string") return JSON.stringify(clip(v, 120));
    if (t === "symbol") return String(v);
    if (t === "function") return "ƒ " + (v.name || "anonymous") + "()";
    if (v instanceof Error) return (v.name || "Error") + ": " + clip(v.message || "", 160);
    if (v && v.nodeType === 1) {
      var s = "<" + String(v.tagName || "node").toLowerCase();
      if (v.id) s += "#" + v.id;
      try { if (v.classList && v.classList.length) s += "." + Array.prototype.join.call(v.classList, "."); } catch (e) {}
      return s + ">";
    }
    if (v && v.nodeType) return "#node(" + v.nodeType + ")";
    if (Array.isArray(v)) {
      if (depth > 0) return "Array(" + v.length + ")";
      var items = [];
      for (var i = 0; i < Math.min(v.length, 6); i++) { try { items.push(preview(v[i], 1)); } catch (e) { items.push("…"); } }
      return "[" + items.join(", ") + (v.length > 6 ? ", …" : "") + "]";
    }
    if (typeof Map !== "undefined" && v instanceof Map) return "Map(" + v.size + ")";
    if (typeof Set !== "undefined" && v instanceof Set) return "Set(" + v.size + ")";
    if (v instanceof Date) { try { return v.toISOString(); } catch (e) { return "Invalid Date"; } }
    if (v instanceof RegExp) return String(v);
    if (typeof Promise !== "undefined" && v instanceof Promise) return "Promise";
    if (ArrayBuffer.isView(v)) return classOf(v) + "(" + (v.length != null ? v.length : v.byteLength) + ")";
    if (depth > 0) return classOf(v) === "Object" ? "{…}" : classOf(v) + " {…}";
    var keys = [];
    try { keys = Object.keys(v); } catch (e) {}
    var parts = [];
    for (var j = 0; j < Math.min(keys.length, 5); j++) {
      var k = keys[j];
      try { parts.push(k + ": " + preview(v[k], 1)); } catch (e) { parts.push(k + ": …"); }
    }
    var head = classOf(v) === "Object" ? "" : classOf(v) + " ";
    return head + "{" + parts.join(", ") + (keys.length > 5 ? ", …" : "") + "}";
  }
  function entries(v, depth, seen) {
    var out = [];
    var keys = [];
    try { keys = Reflect.ownKeys(v); } catch (e) { return out; }
    // Arrays: length last, like DevTools.
    if (Array.isArray(v)) keys = keys.filter(function (k) { return k !== "length"; }).concat(["length"]);
    var shown = 0;
    for (var i = 0; i < keys.length; i++) {
      if (shown >= 200 || budget.n <= 0) {
        out.push(["…", { t: "more", p: (keys.length - i) + " more" }, ""]);
        break;
      }
      var k = keys[i];
      var flags = "";
      var desc = null;
      try { desc = Object.getOwnPropertyDescriptor(v, k); } catch (e) {}
      if (desc && !desc.enumerable) flags += "n";
      if (typeof k === "symbol") flags += "s";
      var keyName = typeof k === "symbol" ? String(k) : String(k);
      var child;
      if (desc && (desc.get || desc.set) && !("value" in desc)) {
        flags += "g";
        if (!desc.get) child = { t: "undefined", p: "undefined" };
        else {
          try { child = node(desc.get.call(v), depth + 1, seen); }
          catch (e) { child = { t: "error", p: "getter threw: " + clip((e && e.message) || e, 160), c: "Error" }; }
        }
      } else {
        try { child = node(v[k], depth + 1, seen); }
        catch (e) { child = { t: "error", p: clip((e && e.message) || e, 160), c: "Error" }; }
      }
      out.push([keyName, child, flags]);
      shown++;
    }
    // [[Prototype]] for anything that is not a plain object / array.
    try {
      var proto = Object.getPrototypeOf(v);
      if (proto && proto !== Object.prototype && proto !== Array.prototype && depth < 6) {
        out.push(["[[Prototype]]", node(proto, depth + 1, seen), "p"]);
      }
    } catch (e) {}
    return out;
  }
  function node(v, depth, seen) {
    if (budget.n-- <= 0) return { t: "more", p: "…" };
    var t = typeof v;
    if (v === undefined) return { t: "undefined", p: "undefined" };
    if (v === null) return { t: "null", p: "null" };
    if (t === "number" || t === "boolean") return { t: t, p: String(v) };
    if (t === "bigint") return { t: "bigint", p: String(v) + "n" };
    if (t === "string") return { t: "string", p: JSON.stringify(clip(v, 2000)), n: v.length };
    if (t === "symbol") return { t: "symbol", p: String(v) };
    if (seen.indexOf(v) >= 0) return { t: "circular", p: "[Circular]" };
    var out = { t: "object", p: preview(v, 0), c: classOf(v) };
    if (t === "function") {
      out.t = "function";
      out.s = clip(String(v), 2000);
      if (depth < 6) out.e = entries(v, depth, seen.concat([v]));
      return out;
    }
    if (v instanceof Error) {
      out.t = "error";
      out.s = v.stack ? clip(String(v.stack), 4000) : "";
      if (depth < 6) out.e = entries(v, depth, seen.concat([v]));
      return out;
    }
    if (v && v.nodeType === 1) {
      out.t = "dom";
      out.c = classOf(v);
      if (depth < 6) {
        var attrs = {};
        try { for (var a = 0; a < v.attributes.length; a++) attrs[v.attributes[a].name] = v.attributes[a].value; } catch (e) {}
        var kids = [];
        try { kids = Array.prototype.slice.call(v.children || [], 0, 50); } catch (e) {}
        var synth = { tagName: v.tagName, id: v.id || "", className: typeof v.className === "string" ? v.className : "", attributes: attrs, childElementCount: v.childElementCount, children: kids, textContent: clip(v.textContent || "", 500) };
        out.e = entries(synth, depth, seen.concat([v]));
      }
      return out;
    }
    if (Array.isArray(v)) {
      out.t = "array"; out.n = v.length;
      if (depth < 6) out.e = entries(v, depth, seen.concat([v]));
      return out;
    }
    if (typeof Map !== "undefined" && v instanceof Map) {
      out.t = "map"; out.n = v.size;
      if (depth < 6) {
        out.e = [];
        var mi = 0;
        v.forEach(function (val, key) {
          if (mi++ >= 200) return;
          out.e.push([preview(key, 1), node(val, depth + 1, seen.concat([v])), "m", node(key, depth + 1, seen.concat([v]))]);
        });
        if (v.size > 200) out.e.push(["…", { t: "more", p: (v.size - 200) + " more" }, ""]);
      }
      return out;
    }
    if (typeof Set !== "undefined" && v instanceof Set) {
      out.t = "set"; out.n = v.size;
      if (depth < 6) {
        out.e = [];
        var si = 0;
        v.forEach(function (val) {
          if (si++ >= 200) return;
          out.e.push([String(si - 1), node(val, depth + 1, seen.concat([v])), ""]);
        });
        if (v.size > 200) out.e.push(["…", { t: "more", p: (v.size - 200) + " more" }, ""]);
      }
      return out;
    }
    if (v instanceof Date || v instanceof RegExp) {
      out.t = v instanceof Date ? "date" : "regexp";
      if (depth < 6) out.e = entries(v, depth, seen.concat([v]));
      return out;
    }
    if (typeof Promise !== "undefined" && v instanceof Promise) {
      out.t = "promise";
      out.e = [["[[PromiseState]]", { t: "string", p: '"unknown (inspect in DevTools)"' }, "p"]];
      return out;
    }
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) {
      out.t = "typedarray";
      out.n = v.length != null ? v.length : v.byteLength;
      if (depth < 6 && v.length != null) {
        out.e = [];
        for (var i = 0; i < Math.min(v.length, 100); i++) out.e.push([String(i), node(v[i], depth + 1, seen), ""]);
        if (v.length > 100) out.e.push(["…", { t: "more", p: (v.length - 100) + " more" }, ""]);
        out.e.push(["byteLength", { t: "number", p: String(v.byteLength) }, "n"]);
      }
      return out;
    }
    if (typeof WeakMap !== "undefined" && (v instanceof WeakMap || v instanceof WeakSet)) {
      out.t = "object";
      out.e = [["[[Entries]]", { t: "string", p: '"not enumerable"' }, "p"]];
      return out;
    }
    if (depth < 6) out.e = entries(v, depth, seen.concat([v]));
    return out;
  }
  try { return node(root, 0, []); }
  catch (e) { return { t: "error", p: "inspect failed: " + clip((e && e.message) || e, 200), c: "Error" }; }
}
// Source interpolated into sandboxed preview documents (bridge + prelude).
const KONO_INSPECT_SRC = "var konoInspect = " + konoInspect.toString() + ";";

// ---- renderer: expandable DevTools-style value tree ----
function conValueEl(n) {
  const wrap = document.createElement("span");
  wrap.className = "con-val con-" + (n?.t || "object");
  if (!n || typeof n !== "object") { wrap.textContent = String(n ?? "undefined"); return wrap; }
  const head = document.createElement("span");
  head.className = "con-head";
  head.textContent = n.p ?? "";
  wrap.appendChild(head);
  const hasKids = Array.isArray(n.e) && n.e.length > 0;
  if (!hasKids && !n.s) return wrap;
  head.classList.add("con-toggle");
  head.setAttribute("role", "button");
  head.setAttribute("aria-expanded", "false");
  const body = document.createElement("div");
  body.className = "con-body";
  body.hidden = true;
  let built = false;
  head.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!built) {
      built = true;
      if (n.s) {
        const pre = document.createElement("pre");
        pre.className = "con-stack";
        pre.textContent = n.s;
        body.appendChild(pre);
      }
      for (const [key, child, flags, keyNode] of n.e || []) {
        const row = document.createElement("div");
        row.className = "con-row" + (flags?.includes("n") ? " con-nonen" : "") + (flags?.includes("p") ? " con-proto" : "");
        const k = document.createElement("span");
        k.className = "con-key";
        if (keyNode) { k.appendChild(conValueEl(keyNode)); }
        else k.textContent = key;
        if (flags?.includes("g")) k.title = "getter";
        row.append(k, document.createTextNode(": "), conValueEl(child));
        body.appendChild(row);
      }
    }
    body.hidden = !body.hidden;
    head.setAttribute("aria-expanded", String(!body.hidden));
    wrap.classList.toggle("con-open", !body.hidden);
  });
  wrap.appendChild(body);
  return wrap;
}
function conValuesEl(values) {
  const span = document.createElement("span");
  span.className = "con-values";
  (values || []).forEach((v, i) => {
    if (i) span.appendChild(document.createTextNode(" "));
    // Plain strings render bare, like DevTools console.log("x").
    if (v && v.t === "string") {
      const s = document.createElement("span");
      s.className = "con-val con-string-bare";
      try { s.textContent = JSON.parse(v.p); } catch { s.textContent = v.p; }
      span.appendChild(s);
    } else span.appendChild(conValueEl(v));
  });
  return span;
}
globalThis.konoInspect = konoInspect;
globalThis.conValueEl = conValueEl;
globalThis.conValuesEl = conValuesEl;
