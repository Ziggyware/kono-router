// @ts-nocheck -- jsdom-based DOM exercise; Deno's default libs exclude lib.dom.
// Chat wire + compact task rows + scrollable full text (user 2026-12-20).
// The wire displays every request/response transmission exactly once, as
// it happens, in scrollable panes; the message body and the task detail
// scroll so every character is reachable. These contracts pin the wire
// recorder/renderer, the transport taps, the compact one-line task row
// with its folded detail, and the scroll-window clamps.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { JSDOM } from "npm:jsdom@24";

const encoder = new TextEncoder();
function bytes(s: string): Uint8Array {
  return encoder.encode(s);
}

const coreSrc = await Deno.readTextFile("ui/core.js");
const completeSrc = await Deno.readTextFile("ui/chat-complete.js");
const tasksSrc = await Deno.readTextFile("ui/chat-render-tasks.js");
const liveSrc = await Deno.readTextFile("ui/chat-render-tasks-live.js");
const wireSrc = await Deno.readTextFile("ui/chat-wire.js");
const dashboardCss = await Deno.readTextFile("ui/dashboard.css");

function loadWire() {
  const dom = new JSDOM(`<!doctype html><body></body>`, { url: "https://kono.test/" });
  const g = dom.window as unknown as Record<string, unknown>;
  // Evaluate as a classic script against the jsdom window.
  const fn = new Function("globalThis", wireSrc);
  fn(g);
  return { dom, konoWire: g.konoWire as { open(meta: unknown): Record<string, unknown> }, ChatWire: g.ChatWire as Record<string, unknown>, g };
}

Deno.test("wire recorder: each transmission appears exactly once, sent bytes as they went out", () => {
  const { konoWire, ChatWire } = loadWire();
  const meta: Record<string, unknown> = {};
  const sink = konoWire.open(meta);
  const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
  sink.sent("/v1/chat/completions", "POST", body);
  sink.status(200);
  sink.chunk(bytes("data: {\"c\":\"hel"));
  sink.chunk(bytes("lo\"}"));
  sink.done();
  const rec = (meta as { wire: { attempts: unknown[] } }).wire;
  assertEquals(rec.attempts.length, 1, "one attempt entry");
  const html = String(ChatWire.wireHtml(rec));
  // Exactly one sent pane and one received pane, each carrying the full text once.
  assertEquals(html.split('class="wire-pre wire-sent"').length - 1, 1);
  assertEquals(html.split('class="wire-pre wire-recv"').length - 1, 1);
  // wireHtml escapes for markup — compare against the escaped form.
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  assertStringIncludes(html, esc(body));
  assertStringIncludes(html, esc(`data: {"c":"hello"}`), "chunks concatenated in order, shown once");
  // Retries/rounds append new numbered attempts — the old one is not re-shown.
  sink.sent("/v1/chat/completions", "POST", body);
  sink.chunk(bytes("data: x"));
  sink.fail("HTTP 502");
  const html2 = String(ChatWire.wireHtml((meta as { wire: { attempts: unknown[] } }).wire));
  assertEquals(html2.split("wire-attempt").length - 1, 2, "two transmissions, two blocks");
  assertEquals(html2.split('class="wire-pre wire-sent"').length - 1, 2, "each sent pane once");
  assertStringIncludes(html2, "HTTP 502");
});

Deno.test("wire view: open() is append-only per message and idempotent", () => {
  const { konoWire } = loadWire();
  const meta: Record<string, unknown> = {};
  const a = konoWire.open(meta);
  const b = konoWire.open(meta);
  a.sent("/v1/chat/completions", "POST", "{}");
  b.sent("/v1/chat/completions", "POST", "{}");
  const rec = (meta as { wire: { attempts: unknown[] } }).wire;
  assertEquals(rec.attempts.length, 2, "both attempts recorded — nothing overwritten");
  a.done();
  assertEquals((rec as { done: boolean }).done, true);
});

Deno.test("wire caps: sent and received panes cap for display with a visible marker", () => {
  const { konoWire, ChatWire } = loadWire();
  const meta: Record<string, unknown> = {};
  const sink = konoWire.open(meta);
  sink.sent("/v1/chat/completions", "POST", "x".repeat(300 * 1024));
  sink.status(200);
  for (let i = 0; i < 300; i++) sink.chunk(bytes("y".repeat(9 * 1024)));
  sink.done();
  const rec = (meta as { wire: { attempts: Array<{ sent: string; recv: string; sentTruncated: boolean; truncated: boolean }> } }).wire;
  const att = rec.attempts[0];
  assert(att.sent.length < 270 * 1024, "sent pane capped for display");
  assert(att.sentTruncated, "sent truncation marked");
  assertStringIncludes(att.sent, "[wire view capped at 256 kB]");
  assert(att.recv.length < 2.2 * 1024 * 1024, "recv pane capped for display");
  assert(att.truncated, "recv truncation marked");
  const html = String(ChatWire.wireHtml(rec));
  assertStringIncludes(html, "[wire view capped at 2 MiB");
});

Deno.test("wire paint: section folds by default, lives on the card, follows the stream live", () => {
  const { dom, konoWire, ChatWire } = loadWire();
  const document = dom.window.document;
  const el = document.createElement("div");
  el.innerHTML = `<div class="md">reply</div><div class="foot">model</div>`;
  const m = { _m: {} } as { _m: Record<string, unknown> };
  const sink = konoWire.open(m._m);
  (ChatWire.paint as (el: unknown, m: unknown) => void)(el, m);
  assertEquals(el.querySelector(":scope > details.wire"), null, "no wire until there is a transmission");
  sink.sent("/v1/chat/completions", "POST", "{\"a\":1}");
  (ChatWire.paint as (el: unknown, m: unknown) => void)(el, m);
  const node = el.querySelector(":scope > details.wire") as HTMLElement | null;
  assert(node, "wire section on the message card");
  assertEquals(node.hasAttribute("open"), false, "folded by default — compact chat view preserved");
  assert(el.querySelector(":scope > .foot")!.previousElementSibling === node, "wire sits above the footer");
  // Chunk lands → the received pane grows as it is transmitted.
  sink.chunk(bytes("data: {\"delta\""));
  const recv = node.querySelector(".wire-recv") as HTMLElement;
  assertEquals(recv.textContent, "data: {\"delta\"");
  sink.chunk(bytes(":\"x\"}\n\n"));
  assertEquals(recv.textContent, "data: {\"delta\":\"x\"}\n\n");
  // Repaint keeps the node and the open/closed state.
  node.setAttribute("open", "");
  (ChatWire.paint as (el: unknown, m: unknown) => void)(el, m);
  assertEquals(el.querySelector(":scope > details.wire"), node, "node identity preserved across paints");
  assert(node.hasAttribute("open"), "reader's open state survives repaint");
  sink.done();
  assertEquals((node.querySelector(".wire-recv") as HTMLElement).textContent, "data: {\"delta\":\"x\"}\n\n");
});

Deno.test("transport taps: chatRequest records sent/status/chunk/done/fail as they happen", () => {
  assertStringIncludes(coreSrc, "options.wire?.sent(path, options.method", "request body recorded before fetch");
  assertStringIncludes(coreSrc, "options.wire?.status(res.status)");
  assertStringIncludes(coreSrc, "options.wire?.chunk(result.value)", "every received chunk handed over as it lands");
  assertStringIncludes(coreSrc, "options.wire?.done()");
  assertStringIncludes(coreSrc, "options.wire?.fail(err?.message || err)");
  // The message turns the sink on for every transmission site: send,
  // resume, and continuation rounds alike.
  assertStringIncludes(completeSrc, "konoWire.open(m._m)");
  assertEquals(completeSrc.split("session: cs.session, wire").length - 1, 5, "all five chatRequest call sites pass the sink");
});

Deno.test("compact tasks: the row is one line; evidence and nested blocks fold inside the detail", () => {
  // Pull taskRowHtml with its render dependencies stubbed — the shape of
  // the row is the contract: one line, detail hidden by default, nested
  // blocks (evidence/calls/msgs) inside the detail rectangle.
  const from = tasksSrc.indexOf("function taskRowHtml(");
  const to = tasksSrc.indexOf("// Task-name expansion state");
  assert(from > 0 && to > from, "taskRowHtml slice found");
  const slice = tasksSrc.slice(from, to);
  const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const fn = new Function(
    "esc", "taskResumeMark", "taskRowClass", "taskStatusMark", "taskDescOpen", "taskCallsHtml", "taskMsgsHtml",
    slice + "\nreturn taskRowHtml;",
  );
  const taskRowHtml = fn(
    esc,
    () => null,
    (status: string) => `tl-task ${status}`,
    () => "✓ done",
    new Set<string>(),
    () => `<span class="tl-call">plan()</span>`,
    () => `<div class="tl-msg">on it</div>`,
  ) as (t: unknown, r?: unknown) => string;
  const h = taskRowHtml({ id: "t1", title: "Create a simple simulation", notes: "bolted joint", status: "done", seq: 3, evidence: "done [\"criterion\": \"motion\"]" });
  assertStringIncludes(h, `class="tl-task-desc" hidden>`, "detail closed by default");
  // Nested inside the detail: desc-text first, then evidence, calls, msgs.
  assert(h.indexOf('class="tl-task-desc-text">') < h.indexOf('class="tl-task-evidence">'), "evidence inside the detail");
  assert(h.indexOf('class="tl-task-evidence">') < h.indexOf('class="tl-task-calls">'), "calls inside the detail");
  assert(h.indexOf('class="tl-task-calls">') < h.indexOf('class="tl-task-msgs">'), "msgs inside the detail");
  assertStringIncludes(h, "bolted joint");
  assertStringIncludes(h, `done [&quot;criterion&quot;: &quot;motion&quot;]`, "full evidence text present exactly once");
  assertEquals(h.split('class="tl-task-evidence">').length - 1, 1, "evidence rendered once");
  // The open detail survives a repaint and shows the same blocks.
  const openSet = new Set(["t1"]);
  const fn2 = new Function(
    "esc", "taskResumeMark", "taskRowClass", "taskStatusMark", "taskDescOpen", "taskCallsHtml", "taskMsgsHtml",
    slice + "\nreturn taskRowHtml;",
  );
  const taskRowHtml2 = fn2(esc, () => null, (s: string) => `tl-task ${s}`, () => "✓ done", openSet, () => "", () => "") as (t: unknown) => string;
  const again = taskRowHtml2({ id: "t1", title: "Create a simple simulation", notes: "bolted joint", status: "done", seq: 3, evidence: "done" });
  assertStringIncludes(again, 'class="tl-task-desc">', "open detail has no hidden attr");
  assert(!/tl-task-desc" hidden/.test(again), "open state survives repaint");
});

Deno.test("header summary clips to one short line — a preview, never a second full rendering", () => {
  const from = tasksSrc.indexOf("function taskSummaryClip(");
  const to = tasksSrc.indexOf("function taskCountsText(");
  assert(from > 0 && to > from, "summary slice found");
  const fn = new Function(tasksSrc.slice(from, to) + "\nreturn [taskSummaryClip, taskHeaderSummary];");
  const [taskSummaryClip, taskHeaderSummary] = fn() as [(v: unknown) => string, (t: unknown[]) => string];
  assertEquals(taskSummaryClip("done [\"criterion\": \"motion\"]"), "done", "raw JSON payload dropped from the preview");
  assertEquals(taskHeaderSummary([{ id: "t1", title: "Ship it", status: "active", seq: 1 }]), "▶ Ship it");
  const s = taskHeaderSummary([{ id: "t1", title: "Ship it", status: "done", seq: 1, evidence: `done ["criterion":"x".repeat] ${"z".repeat(400)}` }]);
  assert(s.length <= 130, `summary stays one short line (${s.length})`);
  assert(!s.includes('["criterion"'), "no raw JSON in the header line");
});

Deno.test("live updater: nested blocks go inside the detail; assignee attaches after the name", () => {
  assertStringIncludes(liveSrc, "descEl: root.querySelector(\".tl-task-desc\")", "rows index their detail rectangle");
  assertStringIncludes(liveSrc, "tlTaskNestRoot(rowNode).appendChild(span)", "evidence nests in the detail");
  assertStringIncludes(liveSrc, "tlTaskNestRoot(rowNode).appendChild(div)", "calls/msgs nest in the detail");
  assertStringIncludes(liveSrc, "rowNode.titleEl.after(span)", "assignee anchors to the name — never the (possibly nested) evidence node");
  assert(!liveSrc.includes("insertBefore(span, rowNode.evidenceEl"), "old crash-prone anchor gone");
});

Deno.test("full text: every clamp is a scroll window — all text reachable by scrolling", () => {
  // The [data-clamp="on"] window and the user-message clamp both scroll.
  const clamp = dashboardCss.slice(dashboardCss.indexOf('[data-clamp="on"] {'));
  const rule = clamp.slice(0, clamp.indexOf("}"));
  assertStringIncludes(rule, "overflow-y: auto !important", "clamped sections scroll");
  assertStringIncludes(rule, "min(44vh, 30em) !important", "generous window — most text visible at once");
  assertStringIncludes(dashboardCss, ".msg.u .body.clamped { max-height: min(44vh, 30em); overflow-y: auto; overflow-x: hidden; }");
  // The task detail rectangle scrolls its folded blocks; the wire panes
  // scroll their payloads. Evidence itself keeps no cap (asserted elsewhere).
  assertStringIncludes(dashboardCss, ".tl-task-desc { flex: 1 1 100%;");
  assertStringIncludes(dashboardCss, "max-height: 22em; overflow-y: auto; overflow-x: hidden; }");
  assertStringIncludes(dashboardCss, ".wire-pre { margin: 2px 0 8px; padding: 6px 8px; max-height: 26em; overflow: auto;");
});

Deno.test("wire view: the received side shows the streamed data live, with a compact router log (user Dec 21)", () => {
  // The raw SSE wall was unreadable (user 2026-12-21): the wire now
  // renders what is being streamed in (content + reasoning deltas) as it
  // arrives, and reduces the router's own frames to one line per fact —
  // no raw data:{...} dumps, no keepalive/trace comment noise.
  const { konoWire, ChatWire } = loadWire();
  const meta: Record<string, unknown> = {};
  const sink = konoWire.open(meta);
  sink.sent("/v1/chat/completions", "POST", "{}");
  sink.status(200);
  sink.chunk(bytes('data:{"choices":[{"delta":{"content":"Hello "}}]}\n\n'));
  sink.chunk(bytes(': keepalive\n: trace 2026-12-20T23:33:20.638Z h=chat887823d46fc14a3b\n\ndata:{"choices":[{"delta":{"reasoning_content":"thinking it through"}}]}\n\n'));
  sink.chunk(bytes('data:{"kono":{"type":"stream_attempt","attempt_id":"a1","provider":"solana","model":"nemotron-3.5-lightning","state":"streaming","chars":14024,"head":"Let me a","tail":"matrix math"}}\n\n'));
  sink.chunk(bytes('data:{"kono":{"type":"tool_round","round":2,"stage":"running","tools":[{"name":"fs_read","status":"running"}]}}\n\n'));
  sink.chunk(bytes('data:{"kono":{"run_id":"run_648","run_state":"streaming","tool_rounds":2,"attempts":3,"routing":{"summary":"model=nemotron-3.5-lightning tier=lightning; tool-calls=53"}}}\n\n'));
  sink.chunk(bytes("data:[DONE]\n\n"));
  sink.done();
  const rec = (meta as { wire: unknown }).wire;
  const html = String(ChatWire.wireHtml(rec));
  // The data being streamed in, in real time — content and reasoning,
  // concatenated in arrival order, in one growing pane.
  const dataPane = html.split('class="wire-pre wire-data">')[1].split("</pre>")[0];
  assertStringIncludes(dataPane, "Hello ", "content deltas in the data pane");
  assertStringIncludes(dataPane, "thinking it through", "reasoning deltas join the same stream");
  // Router/tool chatter becomes one readable line per fact.
  const lines = html.split('class="wire-lines">')[1].split('<details class="wire-raw">')[0];
  assertStringIncludes(lines, "stream · solana / nemotron-3.5-lightning · streaming · 14,024 chars", "attempt progress as one plain line");
  assertStringIncludes(lines, "round 2 · running · fs_read …", "tool round as one plain line");
  assertStringIncludes(lines, "routing · 3 attempts · model=nemotron-3.5-lightning tier=lightning; tool-calls=53");
  assert(!lines.includes("matrix math"), "backend attempt head/tail churn is not the display");
  assert(!lines.includes("data:{"), "no raw JSON walls in the readable log");
  assert(!lines.includes("keepalive") && !lines.includes("trace 2026"), "keepalive/trace comments are folded away");
  assertStringIncludes(html, "2 idle comments hidden", "their count is still visible");
});

Deno.test("wire view: raw bytes stay exactly as transmitted, in the nested fold", () => {
  // Nothing is lost or rewritten: the complete raw stream is still shown
  // once in its entirety — inside the raw fold — for audit and debugging.
  const { konoWire, ChatWire } = loadWire();
  const meta: Record<string, unknown> = {};
  const sink = konoWire.open(meta);
  sink.sent("/v1/chat/completions", "POST", "{\"a\":1}");
  sink.status(200);
  sink.chunk(bytes('data:{"choices":[{"delta":{"content":"answer"}}]}\n\n'));
  sink.done();
  const rec = (meta as { wire: { attempts: Array<{ recv: string }> } }).wire;
  const html = String(ChatWire.wireHtml(rec));
  assertStringIncludes(html, '<details class="wire-raw">');
  assertStringIncludes(html, "raw stream (as transmitted)");
  assertEquals(html.split('class="wire-pre wire-recv"').length - 1, 1, "exactly one raw pane");
  const rawPane = html.split('class="wire-pre wire-recv">')[1].split("</pre>")[0];
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  assertEquals(rawPane, esc(rec.attempts[0].recv), "raw pane carries the full stream once, verbatim");
});
