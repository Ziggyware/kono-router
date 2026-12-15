import { toolRoundDisplay } from "../routes/chat/tool-display.ts";
import type { ToolRoundOutcome } from "../routes/chat-dispatch.ts";
import { readUiBundle } from "./ui_src.ts";
function assert(ok: unknown): asserts ok { if (!ok) throw new Error("assertion failed"); }
Deno.test("tool display joins actual results by id, preserves errors and assistant messages", () => {
  const outcome: ToolRoundOutcome = {
    loop: true,
    executed: [ { id: "read", name: "fs_read", ok: true, ms: 10, repaired: false }, { id: "bad", name: "fs_read", ok: false, ms: 20, repaired: false, error: "not found" } ],
    messages: [ { role: "tool", tool_call_id: "bad", content: '{"error":"not found"}' }, { role: "tool", tool_call_id: "read", content: '{"content":"actual file text"}' } ],
  };
  const before = JSON.stringify(outcome);
  const entries = toolRoundDisplay(outcome, [{ id: "read", function: { name: "fs_read", arguments: '{"path":"index.html"}' } }], "I will inspect the file.");
  assert(entries[0].result === '{"content":"actual file text"}' && entries[0].assistant_content === "I will inspect the file.");
  assert(entries[0].arguments === '{"path":"index.html"}' && entries[1].error === "not found");
  assert(!entries[1].assistant_content && JSON.stringify(outcome) === before);
});
Deno.test("display truncates large results with explicit markers without truncating model messages", () => {
  const outcome: ToolRoundOutcome = { loop: true, executed: [], messages: [] };
  for (let i = 0; i < 6; i++) {
    outcome.executed.push({ id: String(i), name: "web_fetch", ok: true, ms: 1, repaired: false });
    outcome.messages.push({ role: "tool", tool_call_id: String(i), content: "x".repeat(5000) });
  }
  const entries = toolRoundDisplay(outcome, [], "a".repeat(9000));
  assert(entries.every((entry) => entry.result_truncated));
  assert(entries.reduce((sum, entry) => sum + (entry.result?.length ?? 0), 0) === 16000);
  assert(entries[0].assistant_truncated && entries[0].assistant_content!.length === 8000);
  assert(String(outcome.messages[0].content).length === 5000);
});
Deno.test("chat tool rendering nests escaped requests and responses under the answer", async () => {
  const source = await readUiBundle("ui/chat-render.js");
  const start = source.indexOf("// ---- tool calls (nested under the response) ----");
  const end = source.indexOf("// ---- end tool descriptors ----", start);
  assert(start > 0 && end > start);
  const api = loadToolRender(source.slice(start, end));
  const conv = {
    messages: [
      { role: "user", content: "read it" },
      { role: "assistant", content: "Looking now.", tool_calls: [{ id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":"a.ts"}' } }] },
      { role: "tool", tool_call_id: "c1", name: "fs_read", content: '{"content":"file text"}' },
    ],
  };
  const m = conv.messages[1] as Record<string, unknown> & { _m?: Record<string, unknown> };
  m._m = {
    executed: [
      { id: "c1", name: "fs_read", round: 1, ok: true, arguments: '{"path":"a.ts"}', result: '<img src=x onerror=alert(1)>', assistant_content: "<script>bad()</script>", assistant_truncated: true, result_truncated: true },
      { id: "c2", name: "empty", ok: true, result: "" },
    ],
  };
  const html = api.toolSectionHtml({ ...m, _m: m._m }, 1, {});
  if (!html.includes('<details class="tc-group" data-tools="2"')) throw new Error(`missing tool group: ${html.slice(0, 240)}`);
  assert(html.includes("2 tool calls") && html.includes("fs_read, empty"));
  assert(html.includes("assistant · truncated") && html.includes("result · truncated") && !html.includes("No output."));
  assert(html.includes("parameters") && html.includes("&quot;path&quot;: &quot;a.ts&quot;"));
  assert(!html.includes("<img") && !html.includes("<script>"));
  // Nothing opens until the reader asks: the answer stays the only visible thing.
  assert(!/<details class="tc-group"[^>]* open/.test(html) && !/<details class="tc"[^>]* open/.test(html));
  // The tool section follows the answer text inside the same assistant card.
  assert(source.includes('<div class="md"></div><div class="tcalls"></div>'));
  const page = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  if (!page.includes('<script src="/ui/chat-render-tools.js"></script>')) throw new Error("tool rendering slice must be loaded");
  if (page.indexOf("/ui/chat-render.js") > page.indexOf("/ui/chat-render-tools.js")) throw new Error("tool slice loads after the renderer that calls it");
  assert(source.includes("tc.innerHTML = tools") && !source.includes('insertAdjacentHTML("beforeend", executed)'));
  // Tool results are nested, so it re-renders one card per assistant turn instead of flat cards.
  assert(source.includes("nestedToolIndices()"));
  assert([...api.nestedToolIndices(conv)].join(",") === "2");
  const orphan = { messages: [{ role: "user", content: "x" }, { role: "tool", tool_call_id: "gone", content: "{}" }] };
  assert(api.nestedToolIndices(orphan).size === 0);
});
Deno.test("tool groups and rows remember what the reader opened", async () => {
  const source = await readUiBundle("ui/chat-render.js");
  const start = source.indexOf("// ---- tool calls (nested under the response) ----");
  const end = source.indexOf("// ---- end tool descriptors ----", start);
  const api = loadToolRender(source.slice(start, end));
  const msg = { role: "assistant", content: "", tool_calls: [], _m: { executed: [{ id: "a", name: "fs_read", ok: true, result: "x" }] } };
  // Default: collapsed. Preferences can open the list, then the rows.
  assert(!/<details class="tc-group"[^>]* open/.test(api.toolSectionHtml(msg, 0, {})));
  assert(/<details class="tc-group"[^>]* open/.test(api.toolSectionHtml(msg, 0, { toolCallsExpanded: true })));
  assert(!/<details class="tc"[^>]* open/.test(api.toolSectionHtml(msg, 0, { toolCallsExpanded: true })));
  const rowsOpen = api.toolSectionHtml(msg, 0, { toolCallsExpanded: true, toolOutputExpanded: true });
  assert(/<details class="tc-group"[^>]* open/.test(rowsOpen) && /<details class="tc"[^>]* open/.test(rowsOpen));
  // A reader's toggle wins over the preference on the next repaint.
  const toggled = { ...msg, _m: { ...msg._m, tcOpen: true, tcRows: { a: false } } };
  const html = api.toolSectionHtml(toggled, 0, { toolCallsExpanded: false, toolOutputExpanded: true });
  assert(/<details class="tc-group"[^>]* open/.test(html) && !/<details class="tc"[^>]* open/.test(html));
  // A call the dashboard still has to answer opens itself so its result box is reachable.
  const pending = { role: "assistant", content: "", tool_calls: [{ id: "p1", function: { name: "fs_write", arguments: "{}" } }], _m: {} };
  const pendingHtml = api.toolSectionHtml(pending, 0, {});
  assert(pendingHtml.includes('data-act="results"') && pendingHtml.includes('textarea data-id="p1"'));
  assert(/<details class="tc-group"[^>]* open/.test(pendingHtml));
  // Saved tool results feed the request/response pair instead of a bare card.
  const conv = { messages: [{ role: "assistant", content: "", tool_calls: [{ id: "p1", function: { name: "fs_write", arguments: "{}" } }] }, { role: "tool", tool_call_id: "p1", content: '{"ok":true}' }] };
  const answered = loadToolRender(source.slice(start, end)).toolSectionHtml(conv.messages[0], 0, {}, conv);
  assert(answered.includes("&quot;ok&quot;: true") && !answered.includes('data-act="results"'));
});
Deno.test("local tool output preferences hide content and bound the rendered response", async () => {
  const source = await readUiBundle("ui/chat-render.js");
  const start = source.indexOf("// ---- tool calls (nested under the response) ----");
  const end = source.indexOf("// ---- end tool descriptors ----", start);
  const api = loadToolRender(source.slice(start, end));
  const msg = { role: "assistant", content: "", tool_calls: [], _m: { executed: [{ name: "fs_read", ok: true, arguments: '{"path":"secret.txt"}', result: "PRIVATE" }] } };
  const hidden = api.toolSectionHtml(msg, 0, { toolOutputChars: 0 });
  assert(hidden.includes("Result hidden by output settings.") && !hidden.includes("PRIVATE") && !hidden.includes("secret.txt"));
  const clipped = api.toolSectionHtml(msg, 0, { toolOutputChars: 3 });
  assert(clipped.includes("result · truncated") && clipped.includes(">PRI<") && !clipped.includes("PRIVATE"));
});

function loadToolRender(slice: string) {
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const textOf = (c: unknown) => typeof c === "string" ? c : "";
  const build = (conv: unknown, prefs: Record<string, unknown>) => new Function(
    "conv", "esc", "ms", "textOf", "renderToolDiffHtml", "preferences",
    `${slice}; return { toolSectionHtml, toolRowsFor, nestedToolIndices, toolResultsFor };`,
  )(conv, esc, () => "1ms", textOf, () => "", prefs) as {
    toolSectionHtml: (m: unknown, i: number, prefs: Record<string, unknown>) => string;
    toolRowsFor: (m: unknown, i: number) => Array<Record<string, unknown>>;
    nestedToolIndices: (c: { messages: Array<Record<string, unknown>> }) => Set<number>;
    toolResultsFor: (i: number) => unknown[];
  };
  // The section reads the global conversation when it looks up saved tool results.
  return {
    toolSectionHtml: (m: unknown, i: number, prefs: Record<string, unknown>, conversation?: { messages: unknown[] }, opts?: Record<string, unknown>) =>
      (build(conversation ?? { messages: [] }, prefs).toolSectionHtml as any)(m, i, prefs, opts),
    toolRowsFor: (m: unknown, i: number) => build({ messages: [] }, {}).toolRowsFor(m, i),
    nestedToolIndices: (conversation: { messages: Array<Record<string, unknown>> }) => build(conversation, {}).nestedToolIndices(conversation),
    toolResultsFor: (i: number) => build({ messages: [] }, {}).toolResultsFor(i),
  };
}

Deno.test("legacy .tcalls beside the timeline shows only pending client calls (no duplication)", async () => {
  const source = await readUiBundle("ui/chat-render.js");
  const start = source.indexOf("// ---- tool calls (nested under the response) ----");
  const end = source.indexOf("// ---- end tool descriptors ----", start);
  const api = loadToolRender(source.slice(start, end));
  // One executed row (already in the timeline) + one pending client call.
  const msg = {
    role: "assistant", content: "",
    tool_calls: [{ id: "p1", function: { name: "fs_write", arguments: "{}" } }],
    _m: { executed: [{ id: "e1", name: "fs_read", ok: true, arguments: "{}", result: "done-result" }] },
  };
  const full = api.toolSectionHtml(msg, 0, {});
  assert(full.includes("fs_read") && full.includes("fs_write"));
  const only = api.toolSectionHtml(msg, 0, {}, undefined, { onlyPending: true });
  assert(only.includes('textarea data-id="p1"'));
  assert(only.includes("send 1 result"));
  assert(!only.includes("fs_read") && !only.includes("done-result"));
  // paint() wires onlyPending exactly when the timeline is shown.
  assert(source.includes("{ onlyPending: true }"));
});

Deno.test("tl-/tr- collapsibles share the kono-collapse primitive classes", async () => {
  for (const f of ["ui/chat-render-timeline.js", "ui/chat-render-tasks.js", "ui/traces.js", "ui/traces-detail.js"]) {
    const src = await Deno.readTextFile(f);
    assert(src.includes("kono-collapse-btn"));
    assert(src.includes("kono-collapse-chev"));
    if (f !== "ui/traces.js") assert(src.includes("kono-collapse-body"));
  }
  const css = await Deno.readTextFile("ui/dashboard.css");
  assert(css.includes('.kono-collapse-btn[aria-expanded="true"] .kono-collapse-chev'));
});

Deno.test("file tool results are never display-truncated", () => {
  const outcome: ToolRoundOutcome = { loop: true, executed: [{ id: "r", name: "fs_read", ok: true, ms: 1, repaired: false }], messages: [{ role: "tool", tool_call_id: "r", content: "x".repeat(50000) }] };
  const entries = toolRoundDisplay(outcome, []);
  assert(entries[0].result!.length === 50000 && !entries[0].result_truncated);
});
