// deno-lint-ignore-file no-explicit-any
/** Per-provider stream rows (user spec 2026-12-14):
 *    "${first_8} ... ${latest_24}    ${relative_path}${name}:(${total})"
 *  name = filename for file requests (relative_path shown), else a
 *  single-word descriptor with no relative_path. Changed values start
 *  pastel (.sr-fresh) and fade to the solid base color. Winner marked,
 *  losers dim with their failure class. */
import { loadJsdom } from "./jsdom_harness.ts";
import { StreamAttemptTracker } from "../routes/chat/stream-attempt.ts";

const jsdom = loadJsdom();

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) {
    throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
const test = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

test("tracker counts chars and keeps only first 8 / latest 24", () => {
  const t = new StreamAttemptTracker("a#1", "provA", "m1", "provA::m1", 0, "code");
  t.observe("Hello, ");
  t.observe("world! This stream keeps going and going.");
  eq(t.head, "Hello, w");
  eq(t.tail, "m keeps going and going.");
  eq(t.tail.length, 24);
  eq(t.chars, 48);
  const p = t.payload("streaming");
  eq(p.type, "stream_attempt");
  eq(p.head.length, 8);
  assert(t.shouldEmit(10_000), "first emit immediate");
  assert(!t.shouldEmit(10_050), "throttled inside 150ms");
  t.observe("more");
  assert(t.shouldEmit(10_200), "emits again after throttle window");
});

async function loadRows() {
  const dom = new jsdom.JSDOM(
    `<!doctype html><body><article class="msg a"><div class="meta"></div><div class="md"></div></article></body>`,
    { url: "http://localhost/" },
  );
  const src = await Deno.readTextFile(new URL("../ui/chat-stream-rows.js", import.meta.url));
  const factory = new Function("document", "CSS", `${src}\nreturn StreamRows;`);
  const api = factory(dom.window.document, dom.window.CSS);
  return { dom, api, el: dom.window.document.querySelector("article") };
}

testUi("exact format: file request shows relative_path + filename", async () => {
  const { dom, api } = await loadRows();
  const k: any = {};
  const row = api.onFrame(k, {
    type: "stream_attempt", attempt_id: "p::m#1", provider: "provA", model: "m1",
    state: "streaming", chars: 1234, head: "import {", tail: "export const answer = 42", descriptor: "code",
  });
  const m: any = { tool_calls: [{ function: { name: "fs_write", arguments: JSON.stringify({ path: "ui/chat-stream.js" }) } }] };
  eq(api.format(row, m, k), "import { ... export const answer = 42    ui/chat-stream.js:(1234)");
  dom.window.close();
});

testUi("exact format: non-file request omits relative_path, single-word name", async () => {
  const { dom, api } = await loadRows();
  const k: any = {};
  const row = api.onFrame(k, {
    type: "stream_attempt", attempt_id: "p::m#2", provider: "provB", model: "m2",
    state: "streaming", chars: 57, head: "The answ", tail: "is forty-two, obviously.", descriptor: "qa",
  });
  eq(api.format(row, { content: "" }, k), "The answ ... is forty-two, obviously.    qa:(57)");
  assert(!api.format(row, { content: "" }, k).includes("/"), "no path separator for non-file rows");
  dom.window.close();
});

testUi("changed values get pastel .sr-fresh, unchanged keep settled color", async () => {
  const { dom, api, el } = await loadRows();
  const k: any = {};
  const m: any = { content: "" };
  api.onFrame(k, {
    type: "stream_attempt", attempt_id: "p::m#3", provider: "provA", model: "m1",
    state: "streaming", chars: 10, head: "abcdefgh", tail: "abcdefghij", descriptor: "chat",
  });
  api.paint(el, m, k);
  const tail = el.querySelector(".sr-tail");
  eq(tail.textContent, "abcdefghij");
  assert(tail.classList.contains("sr-fresh"), "first paint is fresh/pastel");
  // Simulate the fade finishing, then repaint with identical values.
  tail.classList.remove("sr-fresh");
  api.paint(el, m, k);
  assert(!tail.classList.contains("sr-fresh"), "unchanged value does not re-flash");
  // New characters arrive: tail + count change, head does not.
  api.onFrame(k, {
    type: "stream_attempt", attempt_id: "p::m#3", provider: "provA", model: "m1",
    state: "streaming", chars: 15, head: "abcdefgh", tail: "abcdefghijklmno", descriptor: "chat",
  });
  api.paint(el, m, k);
  assert(tail.classList.contains("sr-fresh"), "changed tail restarts pastel fade");
  assert(el.querySelector(".sr-count").classList.contains("sr-fresh"), "changed count restarts fade");
  eq(el.querySelector(".sr-count").textContent, ":(15)");
  dom.window.close();
});

testUi("winner marked, loser summarized then dimmed on expand, counts never regress", async () => {
  const { dom, api, el } = await loadRows();
  const k: any = {};
  const m: any = { content: "" };
  api.onFrame(k, { type: "stream_attempt", attempt_id: "a#1", provider: "provA", model: "m1", state: "running", chars: 0, head: "", tail: "", descriptor: "code" });
  api.onFrame(k, { type: "stream_attempt", attempt_id: "b#2", provider: "provB", model: "m2", state: "running", chars: 0, head: "", tail: "", descriptor: "code" });
  api.onFrame(k, { type: "stream_attempt", attempt_id: "a#1", provider: "provA", model: "m1", state: "failed", kind: "wrong_shape", chars: 0, head: "", tail: "", descriptor: "code" });
  api.onFrame(k, { type: "stream_attempt", attempt_id: "b#2", provider: "provB", model: "m2", state: "streaming", chars: 900, head: "function", tail: "return streamRows(rows);", descriptor: "code" });
  // A late hedge "won" frame with 0 chars must not erase progress.
  api.onFrame(k, { type: "stream_attempt", attempt_id: "b#2", provider: "provB", model: "m2", state: "streaming", chars: 0, head: "", tail: "", descriptor: "code" });
  api.onFrame(k, { type: "stream_attempt", attempt_id: "b#2", provider: "provB", model: "m2", state: "winner", chars: 900, head: "function", tail: "return streamRows(rows);", descriptor: "code" });
  api.paint(el, m, k);
  // Attention budget: loser folds into the collapsed summary until tapped.
  eq(el.querySelectorAll(".sr-row").length, 1, "only winner enumerated");
  const summary = el.querySelector(".sr-summary");
  assert(summary.textContent.includes("1 provider failed (wrong_shape)"), summary.textContent);
  summary.click();
  eq(el.querySelectorAll(".sr-row").length, 2, "summary expands to the loser row");
  const loser = el.querySelector('[data-sr="a#1"]');
  const winner = el.querySelector('[data-sr="b#2"]');
  assert(loser.classList.contains("sr-dim"), "loser dimmed");
  assert(loser.querySelector(".sr-outcome").textContent.includes("wrong_shape"), "loser outcome names class");
  assert(winner.classList.contains("sr-winner"), "winner marked");
  assert(winner.textContent.includes("function ... return streamRows(rows);    code:(900)"),
    `winner row text: ${winner.textContent}`);
  dom.window.close();
});

testUi("stream_attempt frames flow through the real chat-stream consumer", async () => {
  const dom = new jsdom.JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
  const errorInfo = await Deno.readTextFile(new URL("../ui/chat-error-info.js", import.meta.url));
  const rows = await Deno.readTextFile(new URL("../ui/chat-stream-rows.js", import.meta.url));
  const stream = await Deno.readTextFile(new URL("../ui/chat-stream.js", import.meta.url));
  const frames = [
    { data: JSON.stringify({ choices: [], kono: { type: "stream_attempt", attempt_id: "a#1", provider: "provA", model: "m1", state: "running", chars: 0, head: "", tail: "", descriptor: "chat" } }) },
    { data: JSON.stringify({ choices: [], kono: { type: "stream_attempt", attempt_id: "a#1", provider: "provA", model: "m1", state: "streaming", chars: 5, head: "hello", tail: "hello", descriptor: "chat" } }) },
    { data: JSON.stringify({ choices: [{ delta: { content: "hello" }, finish_reason: null }], provider: "provA" }) },
    { data: "[DONE]" },
  ];
  async function* fakeSse() { for (const f of frames) yield f; }
  const factory = new Function(
    "document", "CSS", "sse", "cleanErrorText", "hasRawHttpHeaders", "chatGeneration", "saveConv", "performance",
    `${errorInfo}\n${rows}\n${stream}\nreturn { streamInto, StreamRows };`,
  );
  const api = factory(dom.window.document, dom.window.CSS, fakeSse, (s: unknown) => String(s ?? ""), () => false, 1, () => {}, performance);
  const m: any = { content: "" };
  const k: any = {};
  await api.streamInto(null, true, {
    epoch: 1, t0: performance.now(), activity: {}, progress: () => {},
    repaint: () => {}, append: (t: string) => { m.content += t; },
    signal: new AbortController().signal, streamSave: { at: 0 },
    degradedHeader: false, k, m,
  });
  eq(k.streamRows.length, 1);
  eq(k.streamRows[0].chars, 5);
  eq(api.StreamRows.format(k.streamRows[0], m, k), "hello ... hello    chat:(5)");
  dom.window.close();
});
