// Streaming display spec: thinking shown in a 6-line view, never auto-scrolled;
// view; tool calls under that thinking item in an expanded
// "tool calls" group, first call expanded, sections
// parameters/stdout/stderr (+stdwarn only with warnings); new
// thinking collapses the previous thinking block + its tool calls.
import { readUiBundle } from "./ui_src.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}

async function loadApi(messages: unknown[]) {
  const bundle = await readUiBundle("ui/chat-render.js");
  const slice = (a: string, b: string) => bundle.slice(bundle.indexOf(a), bundle.indexOf(b, bundle.indexOf(a)));
  const combined = [
    slice("// ---- tool calls (nested under the response) ----", "// ---- end tool descriptors ----"),
    slice("// ---- timeline diff ----", "// ---- end timeline diff ----"),
    slice("// ---- transcript timeline ----", "// ---- end transcript timeline ----"),
  ].join("\n");
  const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const fn = new Function("conv", "esc", "ms", "textOf", "preferences", "highlightCode",
    `${combined}; return { timelineHtml, toolRowsFor };`);
  return fn({ messages }, esc, (n: number) => `${n}ms`, (c: unknown) => typeof c === "string" ? c : "",
    { communicationLog: true, toolOutputChars: 4000 }, (t: string) => esc(t)) as {
      timelineHtml: (m: unknown, i: number, p: Record<string, unknown>) => string;
      toolRowsFor: (m: unknown, i: number) => Array<Record<string, any>>;
    };
}

const ev = (label: string) => ({ seconds: 0, label });
function turn(executed: Array<Record<string, any>>) {
  const m: Record<string, any> = {
    role: "assistant", content: "", tool_calls: [],
    _m: {
      live: true, executed,
      communications: [
        ev("Running tool round 1: fs_read"),
        ev("Tool round 1 finished; waiting for model"),
        ev("Running tool round 2: fs_write"),
      ],
    },
  };
  return m;
}

Deno.test("stream display: consecutive thinking rounds group under one expanded main block", async () => {
  const m = turn([
    { id: "a", name: "fs_read", tool: "fs_read", round: 1, ok: true, arguments: "{}", result: "x", thinking: "first thought\nline2" },
    { id: "b", name: "fs_write", tool: "fs_write", round: 2, ok: true, arguments: "{}", result: "y", thinking: "second thought" },
    { id: "c", name: "fs_read", tool: "fs_read", round: 2, ok: false, error: "boom", arguments: "{}", result: JSON.stringify({ stdout: "out-text", stderr: "err-text", warnings: ["careful now"] }) },
  ]);
  const api = await loadApi([m]);
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes('data-tl-key="work:1"'), "one grouped work block");
  assert(!html.includes('data-tl-key="work:2"'), "no second work block");
  assert(!html.includes("first thought") && !html.includes("second thought"), "thinking box removed: no thinking text");
  assert(!html.includes(">thinking<"), "no thinking header");
  assert(html.includes('data-tl-key="toolcalls:1" data-state="open" aria-expanded="true"'), "one tool calls group starts expanded");
  assert(html.includes('data-tl-key="call:a" data-state="closed" aria-expanded="false"'), "settled call folds to its header line");
  assert(html.includes('data-tl-key="call:b" data-state="closed" aria-expanded="false"'), "second call collapsed");
  assert(html.includes('data-tl-key="call:c" data-state="closed" aria-expanded="false"'), "later call collapsed");
  assert(!html.includes('data-tl-panel="thinking"'), "no thinking panel");
  assert(!html.includes("tl-panel-copy"), "no panel copy boxes");
});

Deno.test("stream display: sections in order, calm by default — only the failure's reason opens", async () => {
  const m = turn([
    { id: "b", name: "fs_write", tool: "fs_write", round: 2, ok: false, error: "boom", arguments: '{"path":"a.ts"}', result: JSON.stringify({ stdout: "out-text", stderr: "err-text", warnings: [{ message: "careful now" }] }), thinking: "t" },
  ]);
  const api = await loadApi([m]);
  const rows = api.toolRowsFor(m, 0);
  assert(rows[0].stdout === "out-text" && rows[0].stderr === "err-text" && rows[0].stdwarn === "careful now", "streams extracted");
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  const order = ["parameters", "result", "stderr", "stdwarn"].map((t) => html.indexOf(`>${t}<`));
  assert(order.every((v) => v >= 0), `all sections present: ${order}`);
  assert(order[0] < order[1] && order[1] < order[2] && order[2] < order[3], "section order");
  for (const kind of ["command", "stdout", "error", "stdwarn"]) {
    const expanded = kind === "error" ? "true" : "false";
    const re = new RegExp(`data-tl-panel="${kind}"><div class="tl-panel-bar"><div[^>]*aria-expanded="${expanded}"`);
    assert(re.test(html), `${kind} section ${expanded === "true" ? "opens with the failed call" : "starts as a small window"}`);
  }
  assert(html.includes("out-text") && html.includes("err-text") && html.includes("boom") && html.includes("careful now"), "stream contents shown");
});

Deno.test("stream display: no warnings means no stdwarn; empty stderr section is absent", async () => {
  const m = turn([
    { id: "b", name: "fs_read", tool: "fs_read", round: 2, ok: true, arguments: "{}", result: "plain output", thinking: "t" },
  ]);
  const api = await loadApi([m]);
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(!html.includes("stdwarn"), "stdwarn only with warnings");
  assert(!html.includes(">stderr<") && !html.includes("No error output."), "empty stderr section is absent");
  assert(html.includes(">result<") && html.includes("plain output"), "plain result shown");
});

Deno.test("stream display: scroll-window clamp + live reasoning shown as it arrives", async () => {
  const css = await Deno.readTextFile(new URL("../ui/cli.css", import.meta.url));
  assert(css.includes("max-height: calc(6 * 1.55em"), "expanded thinking view scrolls in a 6-line window");
  assert(css.includes("tl-thinking-pre"), "thinking pre styled");
  const shared = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url));
  assert(shared.includes("max-height: min(44vh, 30em) !important"), "collapsed sections are scroll windows + fade + edge — all text reachable");
  const render = await Deno.readTextFile(new URL("../ui/chat-render.js", import.meta.url));
  assert(render.includes("rsSet(rs, k, false)"), "reasoning clamps when the turn ends unless the reader touched it");
  assert(render.includes("rb.scrollTop = rb.scrollHeight"), "clamped live reasoning follows the newest text (shown as it arrives)");
  assert(render.includes("rb.scrollTop = keepRb"), "an expanded reasoning view keeps the reader's place");
  const live = await Deno.readTextFile(new URL("../ui/chat-render-timeline-live.js", import.meta.url));
  assert(!live.includes("preEl.scrollTop = panel.preEl.scrollHeight") && !live.includes("preEl.scrollTop = node.thinkingPanel.preEl.scrollHeight"), "round thinking never auto-scrolls its expanded panel");
});
