// [ui] View-state preservation: slider values + cursor survive a view
// update (innerHTML replacement), intentional changes are not fought.
// deno-lint-ignore-file no-explicit-any
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

const tick = () => new Promise((r) => setTimeout(r, 0));

async function makePage(body: string) {
  const { JSDOM } = jsdom;
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  const src = await Deno.readTextFile(new URL("../ui/view-state.js", import.meta.url));
  w.eval(src);
  return { w, doc: w.document };
}

testUi("view-state: user slider value restored after view update", async () => {
  const { w, doc } = await makePage(
    `<div id="panel"><label><span>quality</span><input type="range" min="0" max="5" step="1" value="3" data-cmodel-weight="quality"><b>3</b></label></div>`);
  const slider = doc.querySelector("[data-cmodel-weight]");
  slider.focus();
  slider.value = "5";
  slider.dispatchEvent(new w.Event("input", { bubbles: true }));
  // View update re-renders from stale state.
  doc.querySelector("#panel").innerHTML =
    `<label><span>quality</span><input type="range" min="0" max="5" step="1" value="3" data-cmodel-weight="quality"><b>3</b></label>`;
  await tick();
  const next = doc.querySelector("[data-cmodel-weight]");
  assert(next !== slider, "node was replaced");
  assert(next.value === "5", `slider restored to user value, got ${next.value}`);
  assert(doc.querySelector("b").textContent === "5", "readout restored");
  assert(doc.activeElement === next, "slider focus restored");
});

testUi("view-state: untouched slider renders from state, preset not fought", async () => {
  const { w, doc } = await makePage(
    `<div id="panel"><input id="ptemp" type="range" min="0" max="2" step="0.05" value="1"></div>`);
  // Never touched: a state-driven re-render stands.
  doc.querySelector("#panel").innerHTML =
    `<input id="ptemp" type="range" min="0" max="2" step="0.05" value="0.5">`;
  await tick();
  assert(doc.querySelector("#ptemp").value === "0.5", "untouched slider not overridden");
  // User sets it, then an intentional reset accepts the new value.
  const slider = doc.querySelector("#ptemp");
  slider.value = "1.5";
  slider.dispatchEvent(new w.Event("input", { bubbles: true }));
  slider.value = "0.7";
  w.konoViewState.accept(slider);
  doc.querySelector("#panel").innerHTML =
    `<input id="ptemp" type="range" min="0" max="2" step="0.05" value="0.7">`;
  await tick();
  assert(doc.querySelector("#ptemp").value === "0.7", "accepted value stands");
});

testUi("view-state: cursor focus/selection/scroll restored after view update", async () => {
  const { doc } = await makePage(
    `<div id="pane"><textarea id="wi-ed" aria-label="Edit a.ts">hello world, hello cursor</textarea></div>`);
  const ed = doc.querySelector("#wi-ed");
  ed.focus();
  ed.setSelectionRange(6, 11, "forward");
  ed.dispatchEvent(new doc.defaultView.Event("select", { bubbles: true }));
  doc.querySelector("#pane").innerHTML =
    `<textarea id="wi-ed" aria-label="Edit a.ts">hello world, hello cursor</textarea>`;
  await tick();
  const next = doc.querySelector("#wi-ed");
  assert(next !== ed, "editor node replaced");
  assert(doc.activeElement === next, "focus restored");
  assert(next.selectionStart === 6 && next.selectionEnd === 11,
    `selection restored, got ${next.selectionStart}-${next.selectionEnd}`);
});

testUi("view-state: caret not carried into a different file, focus not stolen", async () => {
  const { doc } = await makePage(
    `<div id="pane"><textarea id="wi-ed" aria-label="Edit a.ts">aaaaaaaaaa</textarea></div><button id="other">x</button>`);
  const ed = doc.querySelector("#wi-ed");
  ed.focus();
  ed.setSelectionRange(4, 4);
  ed.dispatchEvent(new doc.defaultView.Event("select", { bubbles: true }));
  // File switch: same id, different path in aria-label.
  doc.querySelector("#pane").innerHTML =
    `<textarea id="wi-ed" aria-label="Edit b.ts">bbbbbbbbbb</textarea>`;
  await tick();
  const next = doc.querySelector("#wi-ed");
  assert(next.selectionStart === 0, `new file starts at 0, got ${next.selectionStart}`);
  // Focus deliberately moved elsewhere is never stolen by an update.
  next.focus();
  next.setSelectionRange(3, 3);
  next.dispatchEvent(new doc.defaultView.Event("select", { bubbles: true }));
  doc.querySelector("#other").focus();
  doc.querySelector("#pane").innerHTML =
    `<textarea id="wi-ed" aria-label="Edit b.ts">bbbbbbbbbb</textarea>`;
  await tick();
  assert(doc.activeElement.id === "other", "focus not stolen");
  assert(doc.querySelector("#wi-ed").selectionStart === 3, "selection still restored silently");
});

testUi("view-state: text input cursor restored; preserve() snapshot API", async () => {
  const { doc, w } = await makePage(
    `<div id="box"><input id="q" type="search" value="abcdef"></div>`);
  const q = doc.querySelector("#q");
  q.focus();
  q.setSelectionRange(2, 4);
  q.dispatchEvent(new w.Event("select", { bubbles: true }));
  w.konoViewState.preserve(doc.querySelector("#box"), () => {
    doc.querySelector("#box").innerHTML = `<input id="q" type="search" value="abcdef">`;
  });
  await tick();
  const next = doc.querySelector("#q");
  assert(doc.activeElement === next, "focus restored via preserve");
  assert(next.selectionStart === 2 && next.selectionEnd === 4, "selection restored via preserve");
});

testUi("view-state: container scroll restored after node replacement", async () => {
  const { w, doc } = await makePage(
    `<div id="pane"><div id="list"><p>a</p></div><div class="tl-task-list task-pin-list" data-view-state-key="task-pin-list"><p>b</p></div></div>`);
  const list = doc.querySelector("#list");
  list.scrollTop = 420; list.scrollLeft = 35;
  list.dispatchEvent(new w.Event("scroll", { bubbles: false }));
  const pin = doc.querySelector(".task-pin-list");
  pin.scrollTop = 180;
  pin.dispatchEvent(new w.Event("scroll", { bubbles: false }));
  doc.querySelector("#pane").innerHTML =
    `<div id="list"><p>a2</p></div><div class="tl-task-list task-pin-list" data-view-state-key="task-pin-list"><p>b2</p></div>`;
  await tick();
  assert(doc.querySelector("#list").scrollTop === 420, "id container scrollTop restored");
  assert(doc.querySelector("#list").scrollLeft === 35, "id container scrollLeft restored");
  assert(doc.querySelector(".task-pin-list").scrollTop === 180, "keyed class container scroll restored");
});

testUi("view-state: persistent container scroll repaired only when lost", async () => {
  const { w, doc } = await makePage(`<div id="panel"><p>old</p></div>`);
  const panel = doc.querySelector("#panel");
  panel.scrollTop = 300;
  panel.dispatchEvent(new w.Event("scroll", { bubbles: false }));
  // Children replaced and the browser reset the position to 0.
  panel.innerHTML = `<p>new</p>`;
  panel.scrollTop = 0;
  await tick();
  assert(panel.scrollTop === 300, `reset scroll repaired, got ${panel.scrollTop}`);
  // Deliberate app scroll to another non-zero position stands.
  panel.innerHTML = `<p>newer</p>`;
  panel.scrollTop = 900;
  await tick();
  assert(panel.scrollTop === 900, "deliberate non-zero scroll not fought");
  // Deliberate scroll-to-top accepted via accept() stands.
  panel.scrollTop = 0;
  w.konoViewState.accept(panel);
  panel.innerHTML = `<p>newest</p>`;
  await tick();
  assert(panel.scrollTop === 0, "accepted scroll-to-top not fought");
});

testUi("view-state: deliberate positioning of replacement stands", async () => {
  const { w, doc } = await makePage(`<div id="pane"><div id="list"><p>a</p></div></div>`);
  const list = doc.querySelector("#list");
  list.scrollTop = 420;
  list.dispatchEvent(new w.Event("scroll", { bubbles: false }));
  doc.querySelector("#pane").innerHTML = `<div id="list"><p>b</p></div>`;
  doc.querySelector("#list").scrollTop = 77; // app go-to position, same task
  await tick();
  assert(doc.querySelector("#list").scrollTop === 77, "app position not reverted");
});

testUi("view-state: opt-out container scroll never tracked", async () => {
  const { w, doc } = await makePage(
    `<div id="wrap"><div id="thread" data-view-state-scroll="off"><article data-i="0"><pre class="rb">a</pre></article></div></div>`);
  const thread = doc.querySelector("#thread");
  thread.scrollTop = 500;
  thread.dispatchEvent(new w.Event("scroll", { bubbles: false }));
  const rb = doc.querySelector(".rb");
  rb.scrollTop = 90;
  rb.dispatchEvent(new w.Event("scroll", { bubbles: false }));
  doc.querySelector("#wrap").innerHTML =
    `<div id="thread" data-view-state-scroll="off"><article data-i="0"><pre class="rb">b</pre></article></div>`;
  await tick();
  assert(doc.querySelector("#thread").scrollTop === 0, "opt-out scroll not restored");
  assert(doc.querySelector(".rb").scrollTop === 90, "nested scroller inside opt-out retained");
});

testUi("view-state: wheel-scrolled textarea scroll+caret restored, focus not stolen", async () => {
  const { w, doc } = await makePage(
    `<div id="pane"><textarea id="ed">hello world, hello cursor</textarea></div><button id="other">x</button>`);
  const ed = doc.querySelector("#ed");
  ed.focus();
  ed.setSelectionRange(6, 11);
  ed.dispatchEvent(new w.Event("select", { bubbles: true }));
  // Wheel scroll: no caret movement, no input event.
  ed.scrollTop = 240; ed.scrollLeft = 12;
  ed.dispatchEvent(new w.Event("scroll", { bubbles: false }));
  doc.querySelector("#other").focus();
  doc.querySelector("#pane").innerHTML = `<textarea id="ed">hello world, hello cursor</textarea>`;
  await tick();
  const next = doc.querySelector("#ed");
  assert(next.scrollTop === 240 && next.scrollLeft === 12,
    `field scroll restored, got ${next.scrollTop}/${next.scrollLeft}`);
  assert(next.selectionStart === 6 && next.selectionEnd === 11, "selection restored");
  assert(doc.activeElement.id === "other", "focus not stolen");
});

testUi("view-state: focused button refocused after rebuild", async () => {
  const { doc } = await makePage(
    `<div id="task-pin"><button type="button" data-task-pin="filter">incomplete</button><button type="button" data-task-cancel="t1">x</button></div>`);
  doc.querySelector("[data-task-cancel]").focus();
  doc.querySelector("#task-pin").innerHTML =
    `<button type="button" data-task-pin="filter">incomplete</button><button type="button" data-task-cancel="t1">x</button>`;
  await tick();
  assert(doc.activeElement?.dataset?.taskCancel === "t1",
    `cancel button refocused, got ${doc.activeElement?.tagName}`);
});

testUi("view-state: preserve() snapshots descendant scroll", async () => {
  const { w, doc } = await makePage(
    `<div id="box"><div id="inner"><p>a</p></div></div>`);
  doc.querySelector("#inner").scrollTop = 150;
  w.konoViewState.preserve(doc.querySelector("#box"), () => {
    doc.querySelector("#box").innerHTML = `<div id="inner"><p>b</p></div>`;
  });
  await tick();
  assert(doc.querySelector("#inner").scrollTop === 150, "preserve restored descendant scroll");
});

testUi("view-state: loaded before other UI slices", async () => {
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const vs = html.indexOf("/ui/view-state.js");
  assert(vs > 0 && vs < html.indexOf("/ui/config.js"), "view-state loads first");
  const picker = await Deno.readTextFile(new URL("../ui/models-picker.js", import.meta.url));
  assert(picker.includes("cmodel-options"), "options render separately from sort bar");
  assert(picker.includes('e.target.closest(".cmodel-option")'), "mousedown guard scoped to options");
});
