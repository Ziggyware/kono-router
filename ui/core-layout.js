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
  if (!handle) return;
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
