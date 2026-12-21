// deno-lint-ignore-file no-explicit-any
/** Live turn strip (user 2026-12-21): while a turn streams, the message
 *  shows what the system is doing and the data arriving in real time —
 *  state + elapsed, model + live tool line, char count + the growing
 *  tail of the streamed text (content + reasoning in stream order).
 *  Backend stream-attempt churn is NOT in the strip: it lives in the
 *  collapsed routing-details fold (ui/chat-stream-rows.js). */
import { loadJsdom } from "./jsdom_harness.ts";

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

const stripSrc = await Deno.readTextFile("ui/chat-live-strip.js");
const streamSrc = await Deno.readTextFile("ui/chat-stream.js");
const renderSrc = await Deno.readTextFile("ui/chat-render.js");
const rowsSrc = await Deno.readTextFile("ui/chat-stream-rows.js");
const dashboardCss = await Deno.readTextFile("ui/dashboard.css");

function loadStrip(document: unknown, deadlineState: (run: string, dl: unknown, now: number) => string) {
  const fn = new Function(
    "globalThis", "document", "ChatDeadlineView",
    stripSrc + "\nreturn ChatLiveStrip;",
  );
  const g: Record<string, unknown> = { document };
  const api = fn(g, document, { state: deadlineState }) as Record<string, (...args: unknown[]) => unknown>;
  return api;
}

testUi("strip: state, model, live count, tool line and data tail — while streaming", () => {
  const dom = new jsdom.JSDOM(`<!doctype html><body></body>`, { url: "https://kono.test/" });
  const document = dom.window.document as any;
  const api = loadStrip(document, () => "streaming");
  const el = document.createElement("div");
  el.innerHTML = `<div class="meta"></div><div class="md"></div>`;
  const now = performance.now();
  const k = {
    live: true,
    activity: { started: now - 34_000, progressAt: now - 800, signalAt: now - 400, phase: "Receiving response", runState: "streaming" },
    provider: "solana",
    liveModel: "nemotron-3.5-lightning",
    liveChars: 12_340,
    liveTail: "and the matrix math keeps going",
    toolRun: "fs_read design.md …, ws_checkpoint",
    streamRows: [],
  };
  (api.paint as any)(el, {} as any, k);
  const strip = el.querySelector(".live-strip") as any;
  assert(strip, "strip on the card while live");
  assert(el.querySelector(":scope > .meta").nextElementSibling === strip, "strip sits right under the meta");
  eq(strip.querySelector(".ls-state").textContent, "streaming", "server-derived state wins");
  eq(strip.querySelector(".ls-model").textContent, "nemotron-3.5-lightning");
  eq(strip.querySelector(".ls-count").textContent, "12,340 chars");
  assert(/34s$/.test(strip.querySelector(".ls-time").textContent), strip.querySelector(".ls-time").textContent);
  eq(strip.querySelector(".ls-tools").textContent, "⚙ fs_read design.md …, ws_checkpoint", "requests it is actively executing");
  assert(strip.querySelector(".ls-tail").textContent.includes("matrix math keeps going"), "the streamed data is visible live");
});

testUi("strip: tail updates flash once; turn end removes the strip; tool line hides when idle", () => {
  const dom = new jsdom.JSDOM(`<!doctype html><body></body>`, { url: "https://kono.test/" });
  const document = dom.window.document as any;
  const api = loadStrip(document, () => "streaming");
  const el = document.createElement("div");
  el.innerHTML = `<div class="meta"></div>`;
  const k = { live: true, activity: { started: performance.now() }, liveTail: "abc" };
  (api.paint as any)(el, {} as any, k);
  const tail = el.querySelector(".ls-tail") as any;
  assert(tail.classList.contains("sr-fresh"), "changed value starts pastel");
  k.liveTail = "abcd";
  (api.paint as any)(el, {} as any, k);
  assert(tail.classList.contains("sr-fresh"), "a new value restarts the fade");
  assert((el.querySelector(".ls-tools") as any).hidden, "no tool line while nothing runs");
  k.live = false;
  (api.paint as any)(el, {} as any, k);
  eq(el.querySelector(".live-strip"), null, "strip gone when the turn ends");
});

test("stream feeds the strip: chars/tail tracked in stream order; model recorded", () => {
  assert(streamSrc.includes("k.liveChars = (k.liveChars ?? 0) + contentText.length + reasoningText.length"),
    "live char counter over the data being streamed in");
  assert(streamSrc.includes(`k.liveTail = String((k.liveTail ?? "") + contentText + reasoningText).slice(-120)`),
    "growing tail in true stream order (content + reasoning interleaved)");
  assert(streamSrc.includes(`k.liveModel = j.model`), "model name captured for the strip");
});

test("paint renders the strip beside the message, and stream attempts stay folded", () => {
  assert(renderSrc.includes("ChatLiveStrip.paint(el, m, k)"), "paint() renders the live strip");
  assert(rowsSrc.includes('fold.className = "sr-fold"'), "stream-attempt rows fold away");
  assert(rowsSrc.includes("routing details · ${rows.length} attempt"), "fold label names the machinery plainly");
});

test("strip styles live in the base stylesheet", () => {
  for (const rule of [".live-strip {", ".live-strip .ls-state", ".live-strip .ls-tail", ".sr-fold > summary", ".wire-pre.wire-data"]) {
    assert(dashboardCss.includes(rule), `css rule ${rule}`);
  }
});
