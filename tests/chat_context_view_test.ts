// Context view (user 2026-12-19): clicking "context" above the chat shows
// what the chat sends — every content segment, color-coded by origin.
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

async function loadCtx() {
  const dom = new jsdom.JSDOM(
    `<!doctype html><body><div class="chat-topbar"><button id="ctx-btn"><span class="ctx-btn-t">context</span></button></div><div id="task-pin" hidden></div><div id="thread"></div><textarea id="psys"></textarea></body>`,
    { url: "http://localhost/" },
  );
  const src = await Deno.readTextFile(new URL("../ui/chat-context.js", import.meta.url));
  const conv = {
    messages: [
      { role: "user", content: "make a clock" },
      {
        role: "assistant", content: "building it",
        reasoning_content: "I should use requestAnimationFrame.",
        tool_calls: [{ id: "c1", type: "function", function: { name: "fs_write", arguments: '{"path":"clock.js"}' } }],
      },
      { role: "tool", tool_call_id: "c1", name: "fs_write", content: '{"ok":true}' },
    ],
  };
  const api = new Function(
    "document", "conv", "setInterval", "globalThis",
    `${src}; return globalThis.KonoChatContext;`,
  )(dom.window.document, conv, () => 0, { conv, KonoChatContext: undefined });
  return { dom, api, conv };
}

testUi("segments tag every part of the request with its origin", async () => {
  const { dom, api } = await loadCtx();
  dom.window.document.querySelector("#psys")!.value = "Be terse.";
  const segs = api.segments() as Array<{ kind: string; label: string; text: string; chars: number; tokens: number }>;
  const kinds = segs.map((s) => s.kind);
  eq(kinds[0], "system", "system prompt first");
  assert(kinds.includes("user"), "user text segment present");
  assert(kinds.includes("thinking"), "thinking segment present");
  assert(kinds.includes("assistant"), "assistant segment present");
  assert(kinds.includes("tool-call"), "tool call segment present");
  assert(kinds.includes("tool-result"), "tool result segment present");
  eq(kinds[kinds.length - 1], "router", "router-injected note closes the list");
  const sys = segs.find((s) => s.kind === "system")!;
  eq(sys.text, "Be terse.", "system text carried verbatim");
  eq(sys.chars, 9, "sizes counted from the real text");
  eq(sys.tokens, 3, "token estimate = ceil(chars/4)");
  for (const s of segs) assert(api.KINDS[s.kind] && api.KINDS[s.kind].color, `kind ${s.kind} is color-coded`);
  dom.window.close();
});

testUi("the context button opens the segment view with the stacked visualization", async () => {
  const { dom, api } = await loadCtx();
  const doc = dom.window.document;
  api.toggle(true);
  const panel = doc.querySelector("#ctx-panel")!;
  assert(!panel.hidden, "panel visible after open");
  assert(panel.querySelectorAll(".ctx-seg").length >= 5, "one row per segment");
  assert(panel.querySelectorAll(".ctx-viz > i").length >= 5, "stacked bar has one block per segment");
  assert(panel.querySelector(".ctx-legend .ctx-lg"), "legend lists the origins used");
  eq(doc.querySelector("#ctx-btn")!.getAttribute("aria-expanded"), "true", "button reflects open state");
  api.toggle(false);
  assert(panel.hidden, "panel hides again");
  eq(doc.querySelector("#ctx-btn")!.getAttribute("aria-expanded"), "false", "button reflects closed state");
  dom.window.close();
});

testUi("the bottom edge expands a segment preview (shared clamp)", async () => {
  const { dom, api } = await loadCtx();
  api.toggle(true);
  const panel = dom.window.document.querySelector("#ctx-panel")!;
  const seg = panel.querySelector(".ctx-seg")!;
  const pre = seg.querySelector(".ctx-text")!;
  eq(pre.getAttribute("data-clamp"), "on", "segment previews start clamped");
  const edge = seg.querySelector(".sec-edge")!;
  edge.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  eq(pre.getAttribute("data-clamp"), "off", "the edge expands the segment");
  dom.window.close();
});
