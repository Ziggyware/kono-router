// ---------- command palette ----------
const commands = [];
const cmd = (name, run, hint = "") => commands.push({ name, run, hint });
let palSel = 0, palItems = [];
function palRender() {
  const q = $("#palq").value.trim().toLowerCase();
  palItems = commands.filter((c) => q.split(/\s+/).every((w) => c.name.toLowerCase().includes(w)));
  palSel = Math.min(palSel, Math.max(0, palItems.length - 1));
  $("#pall").innerHTML = palItems.map((c, i) => `<li role="option" data-i="${i}" aria-selected="${i === palSel}">${esc(c.name)}<small>${esc(c.hint)}</small></li>`).join("");
  $("#pall [aria-selected=true]")?.scrollIntoView({ block: "nearest" });
}
function palOpen() { $("#pal").hidden = false; $("#palq").value = ""; palSel = 0; palRender(); $("#palq").focus(); }
function palClose() { $("#pal").hidden = true; }
function palRun(i) { const c = palItems[i]; palClose(); c?.run(); }
$("#kbtn").onclick = palOpen;
$("#palx").onclick = () => palClose();
$("#palq").oninput = () => { palSel = 0; palRender(); };
$("#palq").onkeydown = (e) => {
  if (e.key === "ArrowDown") { palSel = Math.min(palSel + 1, palItems.length - 1); palRender(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { palSel = Math.max(palSel - 1, 0); palRender(); e.preventDefault(); }
  else if (e.key === "Enter") palRun(palSel);
  else if (e.key === "Escape") palClose();
};
$("#pall").onclick = (e) => { const li = e.target.closest("[data-i]"); if (li) palRun(Number(li.dataset.i)); };
$("#pal").onclick = (e) => { if (e.target.id === "pal") palClose(); };
addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#pal").hidden ? palOpen() : palClose(); }
});
for (const v of VIEWS) cmd("go " + v, () => go(v), "view");
cmd("connection settings", () => $("#conn").click());
cmd("open api reference", () => window.open("/docs", "_blank", "noopener"));

// ---------- inspector ----------
// Visual JSON: a collapsible tree with typed, coloured values instead of a
// raw dump. Strings/keys/values are capped so a huge payload stays light.
function jsonTree(v, depth = 0) {
  if (v === null || v === undefined) return `<span class="jt-null">null</span>`;
  if (typeof v === "string") return `<span class="jt-str">"${esc(v.length > 300 ? v.slice(0, 300) + "…" : v)}"</span>`;
  if (typeof v === "number" || typeof v === "bigint") return `<span class="jt-num">${v}</span>`;
  if (typeof v === "boolean") return `<span class="jt-bool">${v}</span>`;
  if (Array.isArray(v)) {
    if (!v.length) return `<span class="jt-dim">[ ]</span>`;
    const items = v.slice(0, 50).map((x, i) => `<div class="jt-row"><span class="jt-key">${i}</span>${jsonTree(x, depth + 1)}</div>`).join("");
    return `<details class="jt-node"${depth < 1 ? " open" : ""}><summary><span class="jt-type">array · ${v.length} item${v.length === 1 ? "" : "s"}</span></summary><div class="jt-kids">${items}${v.length > 50 ? `<div class="jt-dim">… ${v.length - 50} more</div>` : ""}</div></details>`;
  }
  if (typeof v === "object") {
    const keys = Object.keys(v);
    if (!keys.length) return `<span class="jt-dim">{ }</span>`;
    const rows = keys.slice(0, 60).map((key) => `<div class="jt-row"><span class="jt-key">${esc(key)}</span>${jsonTree(v[key], depth + 1)}</div>`).join("");
    return `<details class="jt-node"${depth < 1 ? " open" : ""}><summary><span class="jt-type">object · ${keys.length} key${keys.length === 1 ? "" : "s"}</span></summary><div class="jt-kids">${rows}${keys.length > 60 ? `<div class="jt-dim">… ${keys.length - 60} more</div>` : ""}</div></details>`;
  }
  return `<span>${esc(String(v))}</span>`;
}

// ---- drag primitives (shared) ---------------------------------------------
// armSplit/dragShield/splitter: one pointer-drag primitive for every split
// pane in the dashboard. Lives in core because chat, traces, panes and the
// workspace all call splitter() at load time.
function armSplit(handle) {
  handle.addEventListener("pointerenter", () => document.body.classList.add("split-armed"));
  handle.addEventListener("pointerleave", () => { if (!document.body.classList.contains("splitting")) document.body.classList.remove("split-armed"); });
}
function dragShield(axis, move, done, handle, pointerId) {
  const sh = document.createElement("div");
  sh.className = "split-shield drag-" + axis;
  document.body.appendChild(sh);
  document.body.classList.add("splitting", "split-armed");
  try { handle?.setPointerCapture(pointerId); } catch { /* pointer already released */ }
  const mv = (e) => { if (e.buttons === 0) up(); else move(e); };
  const up = () => {
    removeEventListener("pointermove", mv); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
    sh.remove();
    document.body.classList.remove("splitting");
    if (!handle?.matches(":hover")) document.body.classList.remove("split-armed");
    done();
  };
  addEventListener("pointermove", mv);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
}
// One splitter primitive: pointer drag (shielded), arrows
// (shift = coarse), Home/End to the limits, double-click to the default.
function splitter(handle, { axis, get, set, min, max, reset, layout = wspLayout, save = wspSave }) {
  const apply = (v) => { set(Math.round(Math.min(max(), Math.max(min(), v)))); layout(); };
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const start = axis === "x" ? e.clientX : e.clientY, v0 = get();
    handle.classList.add("drag");
    dragShield(axis, (ev) => apply(v0 + (axis === "x" ? ev.clientX : ev.clientY) - start), () => { handle.classList.remove("drag"); save(); }, handle, e.pointerId);
  });
  armSplit(handle);
  handle.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 80 : 16;
    const k = { [axis === "x" ? "ArrowRight" : "ArrowDown"]: get() + step, [axis === "x" ? "ArrowLeft" : "ArrowUp"]: get() - step, Home: min(), End: max() }[e.key];
    if (k === undefined) return;
    e.preventDefault();
    apply(k);
    save();
  });
  handle.addEventListener("dblclick", () => { reset(); layout(); save(); });
}

// ---- split panes: list | detail ----------------------------------------------
// One primitive for every list/detail view: a persisted, draggable split built
// on splitter(); the detail opens on demand and updates in place so its
// scroll survives live list refreshes. Phones stack the two (CSS).
const paneW = store.get("panes", {});
function pane2(id, def) {
  const root = $("#" + id), a = $(":scope > .p2a", root), bar = $(":scope > .split-x", root), b = $(":scope > .p2b", root);
  const lay = () => root.style.setProperty("--p2", ((paneW[id] ?? def) * 100).toFixed(2) + "%");
  splitter(bar, {
    axis: "x",
    get: () => a.getBoundingClientRect().width,
    set: (px) => { paneW[id] = px / Math.max(1, root.clientWidth); },
    min: () => 200, max: () => Math.max(200, root.clientWidth - 235),
    reset: () => { delete paneW[id]; },
    layout: lay, save: () => store.set("panes", paneW),
  });
  lay();
  b.innerHTML = `<div class="p2b-h"><span class="p"></span><span class="x"></span></div><div class="p2b-b"></div>`;
  const pane = {
    key: null, sig: null, body: $(".p2b-b", b), onhide: null,
    show(key, title, html, { sig = null, extra = "", flush = false } = {}) {
      root.classList.add("open");
      foldSet(b, false);
      if (pane.key === key && sig !== null && pane.sig === sig) return;
      const keep = pane.key === key ? pane.body.scrollTop : 0;
      pane.key = key; pane.sig = sig;
      $(".p", b).textContent = title; $(".p", b).title = title;
      $(".x", b).innerHTML = extra;
      pane.body.classList.toggle("flush", flush);
      pane.body.innerHTML = html;
      pane.body.scrollTop = keep;
    },
    hide() { root.classList.remove("open"); pane.key = pane.sig = null; pane.onhide?.(); },
    get open() { return root.classList.contains("open"); },
  };
  return pane;
}
// Marks the selected row without re-rendering the list (keeps dblclick and focus intact).
function markRow(tbody, attr, key) { for (const tr of tbody.querySelectorAll(`tr[${attr}]`)) tr.setAttribute("aria-selected", String(tr.getAttribute(attr) === key)); }

const ipane = pane2("ip2", 0.56);
ipane.onhide = () => markRow($("#itb"), "data-k", null);
function inspectDetail(e) {
  const k = `${e.t}-${e.path}`;
  ipane.show(k, `${e.method} ${e.path}`, `<div class="wi-kv"><span>url</span><b>${esc(e.url)}</b><span>status</span><b class="${e.status >= 200 && e.status < 300 ? "ok" : e.status ? "no" : "dim"}">${e.status || "pending"}</b><span>time</span><b>${new Date(e.t).toLocaleTimeString()} · ${ms(e.ms)}</b>${e.trace ? `<span>trace</span><b><a href="#" data-tr="${e.trace}">open request trace ${e.trace}</a></b>` : ""}</div>
    <div class="jt-wrap"><div class="jt-sec" id="inspect-request">request <a href="#inspect-request" data-io="inspect-request">jump to request</a></div>${jsonTree(e.req)}<div class="jt-sec" id="inspect-response">response <a href="#inspect-response" data-io="inspect-response">jump to response</a></div>${jsonTree(e.res)}<details class="jt-raw"><summary>raw JSON</summary><pre class="wrap">${esc(JSON.stringify({ request: e.req, response: e.res }, null, 2).slice(0, 20000))}</pre></details></div>`,
    { sig: `${e.status}|${e.ms}|${e.trace}` });
}
$("#ip2 .p2b").addEventListener("click", (ev) => {
  const trace = ev.target.closest("[data-tr]");
  if (trace) { ev.preventDefault(); openTrace(trace.dataset.tr); return; }
  const io = ev.target.closest("[data-io]");
  if (io) { ev.preventDefault(); $("#" + CSS.escape(io.dataset.io))?.scrollIntoView({ block: "start", behavior: "smooth" }); }
});

function renderInspector() {
  const q = $("#ifilter").value.trim().toLowerCase();
  const rows = ilog.filter((e) => !q || `${e.method} ${e.path} ${e.status} ${e.trace}`.toLowerCase().includes(q));
  $("#icount").textContent = `${rows.length}/${ilog.length}`;
  $("#itb").innerHTML = rows.map((e) => {
    const k = `${e.t}-${e.path}`;
    const head = `<tr class="click" data-k="${esc(k)}" aria-selected="${ipane.key === k}"><td class="l">${new Date(e.t).toLocaleTimeString()}</td><td class="l">${e.method}</td><td class="l t" title="${esc(e.url)}">${esc(e.path)}</td>
      <td class="${e.status >= 200 && e.status < 300 ? "ok" : e.status ? "no" : "dim"}">${e.status || "…"}</td><td>${ms(e.ms)}</td><td class="l">${e.trace ? `<a href="#" data-tr="${e.trace}">${e.trace.slice(0, 12)}</a>` : ""}</td></tr>`;
    if (ipane.key === k) inspectDetail(e);
    return head;
  }).join("");
}
$("#ifilter").oninput = renderInspector;
$("#iclear").onclick = () => { ilog.length = 0; ipane.hide(); renderInspector(); };
$("#itb").onclick = (ev) => {
  const a = ev.target.closest("[data-tr]");
  if (a) { ev.preventDefault(); openTrace(a.dataset.tr); return; }
  const tr = ev.target.closest("tr[data-k]");
  if (!tr) return;
  if (ipane.key === tr.dataset.k) { ipane.hide(); return; }
  const e = ilog.find((x) => `${x.t}-${x.path}` === tr.dataset.k);
  if (e) { inspectDetail(e); markRow($("#itb"), "data-k", tr.dataset.k); }
};
enter.inspector = renderInspector;

