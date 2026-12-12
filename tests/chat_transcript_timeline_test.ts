// Acceptance tests for the chat transcript timeline (Packet R).
// Pure grouping/rendering slice: groupTimelineEntries + timelineHtml in
// ui/chat-render.js, diff helpers in ui/chat-render-tools.js. Loaded via
// new Function like tests/chat_tool_display_test.ts so no DOM is needed.
import { readUiBundle } from "./ui_src.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const stripTags = (html: string) => html.replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

type Api = {
  toolRowsFor: (m: unknown, i: number) => Array<Record<string, any>>;
  toolSectionHtml: (m: unknown, i: number, prefs: Record<string, unknown>) => string;
  groupTimelineEntries: (events: Array<{ seconds: number; label: string }>, rows: Array<Record<string, any>>, live?: boolean) => Array<Record<string, any>>;
  timelineHtml: (m: unknown, i: number, prefs: Record<string, unknown>, registry?: Map<string, string>, nowSeconds?: number) => string;
  tlDiffStats: (diff: string) => { added: number; removed: number; hunks: number; truncated: boolean };
  tlDiffHtml: (diff: string, opts: { gutter: boolean; truncated: boolean; key: string }) => string;
  tlEditInfoForRow: (row: Record<string, any>) => null | { kind: string; path: string; diff: string; truncated: boolean; gutter: boolean; note: string };
  _unifiedDiffFromEdit: (oldText: string, newText: string, path: string) => string;
  toolDiffPreview: (name: string, argsRaw: unknown, opts?: { full?: boolean }) => { kind: string; path: string; diff: string; gutter: boolean } | string;
  tlIsOpen: (m: Record<string, any>, key: string, fallback: boolean) => boolean;
  tlSetOpen: (m: Record<string, any>, key: string, open: boolean) => void;
  tlCopyRawFor: (registry: Map<string, string> | undefined, key: string) => string | null;
};

async function loadApi(conv: { messages: unknown[] }, prefs: Record<string, unknown>): Promise<Api> {
  const bundle = await readUiBundle("ui/chat-render.js");
  const toolsStart = bundle.indexOf("// ---- tool calls (nested under the response) ----");
  const toolsEnd = bundle.indexOf("// ---- end tool calls ----", toolsStart);
  const diffStart = bundle.indexOf("// ---- timeline diff ----");
  const diffEnd = bundle.indexOf("// ---- end timeline diff ----", diffStart);
  const tlStart = bundle.indexOf("// ---- transcript timeline ----");
  const tlEnd = bundle.indexOf("// ---- end transcript timeline ----", tlStart);
  assert(toolsStart > 0 && toolsEnd > toolsStart, "tool calls slice markers missing");
  assert(diffStart > 0 && diffEnd > diffStart, "timeline diff slice markers missing");
  assert(tlStart > 0 && tlEnd > tlStart, "transcript timeline slice markers missing");
  const coreMd = await Deno.readTextFile(new URL("../ui/core-markdown.js", import.meta.url));
  const highlightCode = new Function(`${coreMd.slice(0, coreMd.indexOf("const mdlib"))};return highlightCode;`)() as (code: string, lang?: string) => string;
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const ms = (n: unknown) => !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
  const textOf = (c: unknown) => typeof c === "string" ? c : "";
  const combined = [bundle.slice(toolsStart, toolsEnd), bundle.slice(diffStart, diffEnd), bundle.slice(tlStart, tlEnd)].join("\n");
  const fn = new Function("conv", "esc", "ms", "textOf", "preferences", "highlightCode",
    `${combined}; return { toolRowsFor, toolSectionHtml, groupTimelineEntries, timelineHtml, tlDiffStats, tlDiffHtml, tlEditInfoForRow, _unifiedDiffFromEdit, toolDiffPreview, tlIsOpen, tlSetOpen, tlCopyRawFor };`);
  return fn(conv, esc, ms, textOf, prefs, highlightCode) as Api;
}

const ev = (seconds: number, label: string) => ({ seconds, label });

// Loads ui/chat-persistence.js as a classic script with stubbed browser
// globals, exposing the persistence API (copied from
// tests/chat_timeline_persistence_test.ts). The file hydrates conv.messages
// at load (boot path), exactly as it does in the dashboard.
function loadPersistence(source: string, conv: { messages: unknown[]; savedAt?: number }) {
  const saved: unknown[] = [];
  const store = {
    get: (_k: string, dflt: unknown) => dflt,
    set: (_k: string, v: unknown) => { saved.push(v); return true; },
  };
  const api = new Function(
    "conv", "store", "addEventListener", "document", "setTimeout", "clearTimeout", "fetch",
    "toast", "apiBase", "headers", "req", "renderThread", "updateModelHint", "sessionId",
    "messageCreated", "netNote",
    `${source}\n; return { persistedConv, restoreTimeline, restoreTimelines, saveConv };`,
  )(
    conv, store, () => {}, { addEventListener: () => {} }, () => 0, () => {},
    async () => { throw new Error("no fetch in tests"); },
    () => {}, () => "", () => ({}), async () => { throw new Error("no req in tests"); },
    () => {}, () => {}, () => "test-session",
    (m: { _m?: { created?: number } }) => (typeof m?._m?.created === "number" ? m._m.created : null),
    (e: unknown) => String(e),
  ) as {
    persistedConv: (lean?: boolean) => { savedAt: number; messages: Array<Record<string, unknown>> };
    restoreTimeline: (m: unknown) => unknown;
    restoreTimelines: (messages: unknown) => unknown;
    saveConv: () => void;
  };
  return { api, saved, store };
}
const RUN1 = "Running tool round 1: fs_read";
const SEAM1 = "Tool round 1 finished; waiting for model";

/** Assistant message + the conversation around it (index 0). */
function turn(opts: {
  events: Array<{ seconds: number; label: string }>;
  executed?: Array<Record<string, any>>;
  toolCalls?: Array<Record<string, any>>;
  toolResults?: Array<Record<string, any>>;
  live?: boolean;
  content?: string;
}) {
  const m: Record<string, any> = {
    role: "assistant",
    content: opts.content ?? "done",
    tool_calls: opts.toolCalls ?? [],
    _m: { communications: opts.events, executed: opts.executed ?? [], live: opts.live ?? false },
  };
  const messages: Array<Record<string, any>> = [m, ...(opts.toolResults ?? []).map((r) => ({ role: "tool", ...r }))];
  return { m, messages };
}

Deno.test("timeline grouping: thought, commands, seam suppression, final thought", async () => {
  const { m, messages } = turn({
    events: [ev(0, "Routing to a model"), ev(2, "Receiving model tool request"), ev(3, RUN1), ev(5, SEAM1), ev(6, "Receiving response")],
    executed: [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 12, arguments: '{"path":"a.ts"}', result: "file text" }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const entries = api.groupTimelineEntries(m._m.communications, api.toolRowsFor(m, 0));
  eq(entries.length, 3, "entries");
  eq(entries[0].type, "thought");
  eq(entries[0].duration, 3);
  assert((entries[0].lines as string[]).join("|") === "Routing to a model|Receiving model tool request", "thought lines");
  eq(entries[1].type, "commands");
  eq(entries[1].round, 1);
  eq((entries[1].rows as unknown[]).length, 1);
  eq(entries[2].type, "thought");
  eq(entries[2].duration, 1);
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes("Thought for 3 seconds"), "closed thought label");
  assert(html.includes("Thought for 1 second"), "singular second");
  assert(html.includes("Ran commands"), "commands label");
  assert(!html.includes("waiting for model"), "seam is never rendered");
  assert(!html.includes("Thought for 0 seconds"), "never zero");
  assert(html.includes('<div class="tl-card">'), "card wrapper");
  assert(!html.includes("<details") && !html.includes("<summary") && !html.includes("<ol"), "no outer details/summary/ol");
});

Deno.test("timeline grouping: zero-duration thought merges into prose lines", async () => {
  const { m, messages } = turn({
    events: [ev(0, "Routing to a model"), ev(0, RUN1)],
    executed: [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 5, arguments: "{}", result: "x" }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const entries = api.groupTimelineEntries(m._m.communications, api.toolRowsFor(m, 0));
  eq(entries.length, 2, "prose + commands");
  eq(entries[0].type, "prose");
  eq(entries[0].text, "Routing to a model");
  eq(entries[1].type, "commands");
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(!html.includes("Thought for 0 seconds"), "never zero");
  assert(html.includes("Routing to a model"), "prose line kept");
});

Deno.test("timeline grouping: null-round rows attach to the most recent round; no round makes one unnumbered entry", async () => {
  const { m, messages } = turn({
    events: [ev(0, "Running tool round 1: fs_read"), ev(2, "Tool round 1 finished; waiting for model"), ev(3, "Running tool round 2: fs_write")],
    executed: [
      { id: "a", name: "fs_read", tool: "fs_read", round: 1, ok: true, arguments: "{}", result: "x" },
      { id: "b", name: "fs_write", tool: "fs_write", round: 2, ok: true, arguments: "{}", result: "y" },
    ],
    toolCalls: [{ id: "p1", function: { name: "fs_read", arguments: "{}" } }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const entries = api.groupTimelineEntries(m._m.communications, api.toolRowsFor(m, 0));
  const cmds = entries.filter((e) => e.type === "commands");
  eq(cmds.length, 2, "two commands entries");
  eq((cmds[0].rows as Array<Record<string, any>>).map((r) => r.callId).join(","), "a", "round 1 keeps only its rows");
  eq((cmds[1].rows as Array<Record<string, any>>).map((r) => r.callId).join(","), "b,p1", "null-round row attaches to most recent round");

  const plain = turn({ events: [ev(0, "Routing to a model")], toolCalls: [{ id: "p1", function: { name: "fs_read", arguments: "{}" } }] });
  const api2 = await loadApi({ messages: plain.messages }, { communicationLog: true, toolOutputChars: 4000 });
  const entries2 = api2.groupTimelineEntries(plain.m._m.communications, api2.toolRowsFor(plain.m, 0));
  const cmds2 = entries2.filter((e) => e.type === "commands");
  eq(cmds2.length, 1, "one unnumbered entry");
  eq(cmds2[0].round, null);
});

Deno.test("timeline: empty trace renders nothing; communicationLog off renders nothing", async () => {
  const { m, messages } = turn({ events: [] });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  eq(api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 }), "");
  const withEvents = turn({ events: [ev(0, "Routing to a model")] });
  const api2 = await loadApi({ messages: withEvents.messages }, { communicationLog: false, toolOutputChars: 4000 });
  eq(api2.timelineHtml(withEvents.m, 0, { communicationLog: false, toolOutputChars: 4000 }), "");
});

Deno.test("timeline: running thought stays open as Thinking…; completed thought collapses", async () => {
  const live = turn({ events: [ev(0, "Routing to a model"), ev(2, "Receiving model tool request")], live: true });
  const api = await loadApi({ messages: live.messages }, { communicationLog: true, toolOutputChars: 4000 });
  const entries = api.groupTimelineEntries(live.m._m.communications, api.toolRowsFor(live.m, 0), true);
  eq(entries.length, 1);
  eq(entries[0].duration, null, "live final thought has no duration");
  const html = api.timelineHtml(live.m, 0, { communicationLog: true, toolOutputChars: 4000 }, new Map(), 5);
  assert(html.includes("Thinking…"), "running label");
  assert(html.includes("5s elapsed"), "elapsed once >= 1s");
  assert(html.includes('data-tl-key="thought:0" data-state="open" aria-expanded="true"'), "running entry open");
  const done = turn({ events: [ev(0, "Routing to a model"), ev(2, "Receiving model tool request")] });
  const api2 = await loadApi({ messages: done.messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html2 = api2.timelineHtml(done.m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html2.includes("Thought for 2 seconds"), "closed label");
  assert(html2.includes('data-tl-key="thought:0" data-state="closed" aria-expanded="false"'), "completed entry collapsed");
  assert(!html2.includes("Thinking…"), "no thinking label when done");
});

Deno.test("timeline: aria-expanded syncs with data-state and user-open survives repaint", async () => {
  const { m, messages } = turn({
    events: [ev(0, "Routing to a model"), ev(3, RUN1), ev(5, SEAM1), ev(6, "Receiving response")],
    executed: [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 12, arguments: "{}", result: "x" }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const prefs = { communicationLog: true, toolOutputChars: 4000 };
  let html = api.timelineHtml(m, 0, prefs);
  const buttons = [...html.matchAll(/<button[^>]*class="tl-(?:row|call)-btn"[^>]*>/g)].map((x) => x[0]);
  assert(buttons.length >= 3, `expected row+call buttons, got ${buttons.length}`);
  for (const b of buttons) {
    assert(b.includes('type="button"'), `button type: ${b}`);
    const state = /data-state="(open|closed)"/.exec(b)?.[1];
    const expanded = /aria-expanded="(true|false)"/.exec(b)?.[1];
    eq(expanded, state === "open" ? "true" : "false", `aria-expanded sync: ${b}`);
  }
  api.tlSetOpen(m, "thought:0", true);
  assert(api.tlIsOpen(m, "thought:0", false) === true, "tlIsOpen reads m._m");
  html = api.timelineHtml(m, 0, prefs);
  assert(html.includes('data-tl-key="thought:0" data-state="open" aria-expanded="true"'), "user-open survives repaint");
  assert(html.includes('data-tl-key="round:1" data-state="closed" aria-expanded="false"'), "untouched entry stays closed");
  api.tlSetOpen(m, "round:1", false);
  html = api.timelineHtml(m, 0, prefs);
  assert(html.includes('data-tl-key="round:1" data-state="closed"'), "manual close sticks");
});

Deno.test("timeline: per-call rows show status marks and never 0ms", async () => {
  const { m, messages } = turn({
    events: [ev(0, RUN1)],
    executed: [
      { id: "ok", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 12, arguments: "{}", result: "x" },
      { id: "bad", name: "fs_read", tool: "fs_read", round: 1, ok: false, ms: 0, error: "not found", arguments: "{}", result: '{"error":"not found"}' },
      { id: "run", name: "fs_read", tool: "fs_read", round: 1, status: "running", ms: null, arguments: "{}" },
    ],
    toolCalls: [{ id: "p1", function: { name: "fs_read", arguments: "{}" } }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes('<span class="tl-ok">✓</span>'), "ok mark");
  assert(html.includes('<span class="tl-bad">✗</span>'), "fail mark");
  assert(html.includes("…"), "running mark");
  assert(html.includes("12ms"), "positive ms shown");
  assert(!html.includes("0ms"), "never 0ms");
  assert(html.includes('<span class="tl-call-dur">—</span>'), "ms 0/null shows —");
  assert(html.includes("Used fs_read"), "plain call label");
});

Deno.test("timeline: interim prose renders at the top of the expanded commands entry", async () => {
  const { m, messages } = turn({
    events: [ev(0, RUN1)],
    executed: [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 1, arguments: "{}", result: "x", assistant_content: "Let me check the file first." }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes("Let me check the file first."), "interim prose kept");
  assert(html.indexOf("Let me check the file first.") < html.indexOf("Used fs_read"), "prose above the call list");
  eq(html.split("Let me check the file first.").length - 1, 1, "prose appears once");
});

Deno.test("timeline: copy registry holds exact raw bytes, not pretty or clipped text", async () => {
  const rawArgs = '{"path":"a.ts"}';
  const rawResult = '{"content":"file text"}';
  const { m, messages } = turn({
    events: [ev(0, RUN1)],
    executed: [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 1, arguments: rawArgs, result: rawResult }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const registry = new Map<string, string>();
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 }, registry);
  eq(api.tlCopyRawFor(registry, "c1:command"), rawArgs, "command copy is the raw arguments");
  eq(api.tlCopyRawFor(registry, "c1:stdout"), rawResult, "stdout copy is the raw result");
  eq(api.tlCopyRawFor(registry, "c1:nope"), null, "unknown key copies nothing");
  assert(html.includes("&quot;path&quot;: &quot;a.ts&quot;"), "display is pretty-printed");
  assert(html.includes('data-tl-copy="c1:command"'), "command copy button wired by key");
  assert(html.includes('data-tl-copy="c1:stdout"'), "stdout copy button wired by key");
  assert(!html.includes("closest("), "no nearest-pre lookup in markup");
});

Deno.test("timeline stdout cases: empty, failed, hidden, running, unanswered, pending", async () => {
  const mk = (executed: Array<Record<string, any>>, toolCalls: Array<Record<string, any>> = []) =>
    turn({ events: [ev(0, RUN1)], executed, toolCalls });
  const prefs = { communicationLog: true, toolOutputChars: 4000 };
  let t = mk([{ id: "e", name: "fs_read", tool: "fs_read", round: 1, ok: true, arguments: "{}", result: "" }]);
  let api = await loadApi({ messages: t.messages }, prefs);
  let html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("No output"), "empty result");
  t = mk([{ id: "e", name: "fs_read", tool: "fs_read", round: 1, ok: false, error: "boom: no such file", arguments: "{}", result: '{"error":"boom"}' }]);
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("boom: no such file"), "failed shows error");
  assert(!html.includes(">No output<"), "failed never shows No output");
  t = mk([{ id: "e", name: "fs_read", tool: "fs_read", round: 1, ok: true, arguments: "{}", result: "PRIVATE" }]);
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, { communicationLog: true, toolOutputChars: 0 });
  assert(html.includes("Response hidden by output settings."), "hidden note");
  assert(!html.includes("PRIVATE"), "hidden body not leaked");
  t = mk([{ id: "e", name: "fs_read", tool: "fs_read", round: 1, status: "running", arguments: "{}" }]);
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("Waiting for tool response…"), "running waits");
  t = mk([{ id: "e", name: "fs_read", tool: "fs_read", round: 1, ok: true, arguments: "{}" }]);
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("Response unavailable for this saved call."), "unanswered saved call");
  t = mk([], [{ id: "p1", function: { name: "fs_write", arguments: "{}" } }]);
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("Waiting for result…"), "pending waits for result");
  t = mk([{ id: "e", name: "fs_read", tool: "fs_read", round: 1, ok: true, arguments: "{}", result: "0123456789", result_truncated: true }]);
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, { communicationLog: true, toolOutputChars: 4 });
  assert(html.includes("· truncated"), "truncation labelled");
  assert(html.includes(">0123<"), "clipped body shown");
  assert(!html.includes("0123456789"), "full body not smuggled in");
});

Deno.test("timeline edit rows: fs_patch real server diff, counts recount from rendered lines", async () => {
  const diff = "--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,4 @@\n ctx\n-old1\n-old2\n+new1\n+new2\n+new3\n";
  const { m, messages } = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: true, ms: 9, arguments: '{"path":"a.ts","edits":[]}', result: '{"ok":true}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: JSON.stringify({ path: "a.ts", changed: true, diff }) }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes("Edit a.ts +3 −2 ×1"), `edit label with recounted stats: ${stripTags(html).slice(0, 400)}`);
  assert(html.includes('<div class="tl-diff">'), "diff panel present");
  assert(html.includes("Copy patch"), "copy patch button");
  assert(html.indexOf("tl-diff") < html.indexOf("COMMAND"), "diff panel first, then command");
  const registry = new Map<string, string>();
  api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 }, registry);
  eq(registry.get("c1:diff"), diff, "diff copy is raw");
});

Deno.test("timeline edit rows: fs_write create vs overwrite labels", async () => {
  const prefs = { communicationLog: true, toolOutputChars: 4000 };
  const args = JSON.stringify({ path: "n.ts", content: "hello\nworld\n" });
  let t = turn({
    events: [ev(0, "Running tool round 1: fs_write")],
    executed: [{ id: "c1", name: "fs_write", tool: "fs_write", round: 1, ok: true, ms: 3, arguments: args, result: '{"ok":true}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_write", content: JSON.stringify({ path: "n.ts", changed: true, created: true }) }],
  });
  let api = await loadApi({ messages: t.messages }, prefs);
  let html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("New file"), "created label");
  assert(html.includes("Edit n.ts +3 −0 ×1"), "create counts all additions");
  t = turn({
    events: [ev(0, "Running tool round 1: fs_write")],
    executed: [{ id: "c1", name: "fs_write", tool: "fs_write", round: 1, ok: true, ms: 3, arguments: args, result: '{"ok":true}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_write", content: JSON.stringify({ path: "n.ts", changed: true, created: false }) }],
  });
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("Previous content not recorded — showing added lines only"), "overwrite honesty label");
  assert(!html.includes("New file"), "overwrite is not labelled new");
});

Deno.test("timeline edit rows: failed call and changed:false show no diff", async () => {
  const prefs = { communicationLog: true, toolOutputChars: 4000 };
  let t = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: false, error: "no such file: a.ts", arguments: '{"path":"a.ts"}', result: '{"error":"no such file"}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: JSON.stringify({ path: "a.ts", changed: false, diff: "" }) }],
  });
  let api = await loadApi({ messages: t.messages }, prefs);
  let html = api.timelineHtml(t.m, 0, prefs);
  assert(!html.includes("tl-diff"), "failed edit has no diff panel");
  assert(html.includes("Used fs_patch"), "failed edit is a plain row");
  assert(html.includes("no such file: a.ts"), "failure error shown");
  t = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: true, ms: 2, arguments: '{"path":"a.ts"}', result: '{"ok":true}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: JSON.stringify({ path: "a.ts", changed: false, message: "edits produced no change", diff: "" }) }],
  });
  api = await loadApi({ messages: t.messages }, prefs);
  html = api.timelineHtml(t.m, 0, prefs);
  assert(html.includes("No change"), "changed:false state");
  assert(!html.includes("tl-diff"), "changed:false has no diff panel");
  assert(html.includes("Used fs_patch"), "no-change edit is a plain row");
});

Deno.test("timeline edit rows: patch args without a server diff are an honest preview", async () => {
  const args = JSON.stringify({ path: "a.ts", edits: [{ old: "one\ntwo\n", new: "one\nTWO\n" }] });
  const { m, messages } = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: true, ms: 4, arguments: args, result: '{"ok":true}', result_truncated: true }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: '{"ok":true}' }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html = api.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes("Preview from request (result truncated)"), "preview honesty label");
  assert(html.includes("Edit a.ts +1 −1 ×1"), "synthesised counts");
});

Deno.test("timeline diff: gutter present with real starts, omitted when truncated", async () => {
  const api = await loadApi({ messages: [] }, { communicationLog: true, toolOutputChars: 4000 });
  const diff = "--- a/a.ts\n+++ b/a.ts\n@@ -5,3 +5,3 @@\n ctx\n-old\n+new\n ctx\n";
  const html = api.tlDiffHtml(diff, { gutter: true, truncated: false, key: "k1" });
  assert(html.includes('class="tl-gutter"'), "gutter present");
  const gutterAll = (h: string) => [...h.matchAll(/<pre class="tl-gutter">([\s\S]*?)<\/pre>/g)].map((m) => m[1]).join("\n");
  const gutter = gutterAll(html);
  assert(gutter.includes("5") && gutter.includes("7"), `gutter walks real starts: ${JSON.stringify(gutter)}`);
  const clipped = api.tlDiffHtml(diff, { gutter: true, truncated: true, key: "k1" });
  assert(!clipped.includes("tl-gutter"), "truncated diff omits the gutter entirely");
  const plain = " ctx\n-old\n+new\n";
  const plainHtml = api.tlDiffHtml(plain, { gutter: true, truncated: false, key: "k1" });
  assert(plainHtml.includes('class="tl-gutter"'), "headerless diff gutters from line 1");
  const plainGutter = gutterAll(plainHtml);
  assert(plainGutter.includes("1") && plainGutter.includes("2"), `headerless gutter starts at 1: ${JSON.stringify(plainGutter)}`);
  const t = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: true, ms: 4, arguments: '{"path":"a.ts"}', result: '{"ok":true}', result_truncated: true }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: JSON.stringify({ path: "a.ts", changed: true, diff }) }],
  });
  const api2 = await loadApi({ messages: t.messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html2 = api2.timelineHtml(t.m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html2.includes("Edit a.ts +1 −1 ×1 (truncated)"), "truncated stats suffix");
  assert(!html2.includes("tl-gutter"), "truncated row omits gutter");
});

Deno.test("timeline diff: long context collapses into an expandable … N more lines button", async () => {
  const api = await loadApi({ messages: [] }, { communicationLog: true, toolOutputChars: 4000 });
  const ctx = Array.from({ length: 10 }, (_, i) => ` line${i}`).join("\n");
  const diff = `${ctx}\n-old\n+new\n${ctx}\n`;
  const html = api.tlDiffHtml(diff, { gutter: true, truncated: false, key: "k1" });
  assert(html.includes('class="tl-hunk"'), "hunk collapse button");
  assert(/… \d+ more lines/.test(html), "button counts dropped lines");
  assert(!html.includes(" @@ ..."), "no literal separator survives");
  assert(html.includes("line0") && html.includes("line9"), "collapsed lines kept hidden in DOM");
  assert(html.includes("hidden"), "collapsed segment hidden until expanded");
  const legacy = "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n-old\n+new\n @@ ...\n ctx\n";
  const legacyHtml = api.tlDiffHtml(legacy, { gutter: true, truncated: false, key: "k1" });
  assert(!legacyHtml.includes(" @@ ..."), "legacy separator replaced");
  assert(legacyHtml.includes('class="tl-hunk"'), "legacy separator becomes a hunk button");
});

Deno.test("timeline diff stats recount from rendered lines, headers excluded", async () => {
  const api = await loadApi({ messages: [] }, { communicationLog: true, toolOutputChars: 4000 });
  const stats = api.tlDiffStats("--- a/x\n+++ b/x\n@@ -1,3 +1,4 @@\n ctx\n-old1\n-old2\n+new1\n+new2\n+new3\n");
  eq(stats.added, 3);
  eq(stats.removed, 2);
  eq(stats.hunks, 1);
  eq(stats.truncated, false);
  const write = api.tlDiffStats("--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,2 @@ (write)\n+hello\n+world\n+... (3 more lines)\n");
  eq(write.added, 2, "the '+... (N more lines)' marker is not an addition");
  eq(write.truncated, true, "capped write preview is truncated");
});

Deno.test("_unifiedDiffFromEdit emits real hunk headers and counts", async () => {
  const api = await loadApi({ messages: [] }, { communicationLog: true, toolOutputChars: 4000 });
  const one = api._unifiedDiffFromEdit("a\nb\nc", "a\nB\nc", "f.ts");
  assert(one.includes("@@ -1,3 +1,3 @@"), `whole-snippet header: ${one.split("\n").slice(0, 4).join("|")}`);
  assert(!one.includes("@@ -1 +1 @@"), "no hardcoded header");
  const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`);
  const changed = [...lines];
  changed[9] = "CHANGED";
  const late = api._unifiedDiffFromEdit(lines.join("\n"), changed.join("\n"), "f.ts");
  assert(late.includes("@@ -7,6 +7,6 @@"), `late-change header starts at the real row: ${late.split("\n").slice(0, 4).join("|")}`);
  assert(late.includes(" @@ ..."), "trimmed preview still marks dropped context");
  const full = api.toolDiffPreview("fs_patch", JSON.stringify({ path: "f.ts", edits: [{ old: lines.join("\n"), new: changed.join("\n") }] }), { full: true });
  assert(typeof full === "object" && !(full as { diff: string }).diff.includes(" @@ ..."), "full preview drops no context");
  assert(typeof full === "object" && (full as { diff: string }).diff.includes(" l1"), "full preview keeps leading context");
  const preview = api.toolDiffPreview("fs_patch", JSON.stringify({ path: "f.ts", edits: [{ old: "a\n", new: "b\n" }] }), { full: true });
  assert(typeof preview === "object" && (preview as { diff: string }).diff.includes("+b"), "edits preview survives");
});

Deno.test("timeline keeps the existing tool section untouched", async () => {
  const { m, messages } = turn({
    events: [ev(0, RUN1)],
    executed: [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 1, arguments: '{"path":"a.ts"}', result: "file text" }],
  });
  const api = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html = api.toolSectionHtml(m, 0, {});
  assert(html.includes('<details class="tc-group" data-tools="1"'), "tool group markup unchanged");
  assert(html.includes("fs_read"), "tool group still lists the call");
  const bundle = await readUiBundle("ui/chat-render.js");
  assert(bundle.includes("toolSectionHtml(m, i)"), "paint still renders the tool section");
  assert(!bundle.includes("chat-communications"), "old trace markup is gone");
  assert(bundle.includes("tl-card"), "paint renders the timeline card");
  assert(bundle.includes("data-tl-key"), "focus restore keys off data-tl-key");
  assert(bundle.includes("data-tl-copy"), "copy buttons are keyed");
  assert(bundle.includes("tl-hunk"), "hunk toggle wiring exists");
});

Deno.test("restore B1: save → load → restoreTimeline keeps real names, args, results with persisted durations", async () => {
  const persistSrc = await readUiBundle("ui/chat-persistence");
  const live: Record<string, any> = {
    role: "assistant",
    content: "done",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":"a.ts"}' } },
      { id: "c2", type: "function", function: { name: "fs_write", arguments: '{"path":"b.ts","content":"hi"}' } },
    ],
    _m: {
      communications: [
        { label: "Routing to a model", seconds: 0 },
        { label: "Running tool round 1: fs_read, fs_write", seconds: 1 },
      ],
      executed: [
        { id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 42, arguments: '{"path":"a.ts"}', result: "file text" },
        { id: "c2", name: "fs_write", tool: "fs_write", round: 1, ok: true, ms: 7, arguments: '{"path":"b.ts","content":"hi"}', result: '{"ok":true}' },
      ],
    },
  };
  const liveConv = {
    messages: [
      live,
      { role: "tool", tool_call_id: "c1", name: "fs_read", content: "file text" },
      { role: "tool", tool_call_id: "c2", name: "fs_write", content: '{"ok":true}' },
    ],
    savedAt: 0,
  };
  const { api: persistApi } = loadPersistence(persistSrc, liveConv);
  const saved = persistApi.persistedConv();
  // The stored summary is timing-only: no names, arguments, or results.
  const storedExec = (saved.messages[0] as Record<string, any>)._m.timeline.executed as Array<Record<string, any>>;
  eq(storedExec.length, 2, "two timing rows stored");
  for (const e of storedExec) assert(!("name" in e || "tool" in e || "arguments" in e || "result" in e), "stored summary stays timing-only");
  // Load: a fresh conversation built from the saved payload hydrates at boot.
  const loaded = JSON.parse(JSON.stringify(saved.messages)) as Array<Record<string, any>>;
  loadPersistence(persistSrc, { messages: loaded, savedAt: 0 });
  const m = loaded[0];
  // The restored executed rows are still timing-only summaries...
  eq((m._m.executed as Array<Record<string, any>>).map((e) => e.id).join(","), "c1,c2");
  assert(!("name" in (m._m.executed as Array<Record<string, any>>)[0]), "restored summary has no name");
  // ...but the renderer joins them back to the real calls.
  const prefs = { communicationLog: true, toolOutputChars: 4000 };
  const api = await loadApi({ messages: loaded }, prefs);
  const rows = api.toolRowsFor(m, 0);
  eq(rows.length, 2, "two rows, no duplicates");
  eq(rows[0].name, "fs_read");
  eq(rows[1].name, "fs_write");
  assert(rows[0].request.includes('"a.ts"'), "read args restored");
  assert(rows[1].request.includes('"b.ts"'), "write args restored");
  eq(rows[0].response, "file text", "read result from the answered tool message");
  assert(String(rows[1].response).includes('"ok":true'), "write result restored");
  eq(rows[0].ms, 42, "duration comes from the persisted summary");
  eq(rows[1].ms, 7);
  const html = api.timelineHtml(m, 0, prefs);
  assert(html.includes("Used fs_read"), "real read name in the timeline");
  assert(html.includes("Edit b.ts +1 −0 ×1"), "write renders as a real edit row with its path");
  assert(!html.includes("Used tool"), "no anonymous Used tool row");
  assert(html.includes("42ms") && html.includes("7ms"), "persisted durations shown");
  assert(html.includes("file text"), "real result shown");
  assert(!html.includes("Response unavailable for this saved call"), "no unavailable-result fallback");
  assert(!html.includes("(no arguments)"), "arguments present, not empty");
  const legacy = api.toolSectionHtml(m, 0, {});
  assert(legacy.includes("fs_read") && legacy.includes("fs_write"), "real names in the legacy section");
  assert(!legacy.includes("<b>tool</b>"), "no anonymous row in the legacy section");
});

Deno.test("legacy tool section renders the real server diff when available", async () => {
  const prefs = { communicationLog: true, toolOutputChars: 4000 };
  const serverDiff = "--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx\n";
  // The request args would synthesise a DIFFERENT diff; the server diff must win.
  const args = JSON.stringify({ path: "a.ts", edits: [{ old: "synth-old", new: "synth-new" }] });
  const { m, messages } = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: true, ms: 9, arguments: args, result: '{"ok":true,"changed":true}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: JSON.stringify({ path: "a.ts", changed: true, diff: serverDiff }) }],
  });
  const api = await loadApi({ messages }, prefs);
  const rows = api.toolRowsFor(m, 0);
  eq(rows[0].diff, serverDiff, "row carries the server diff");
  const legacyHtml = api.toolSectionHtml(m, 0, {});
  const text = stripTags(legacyHtml);
  assert(text.includes("-old") && text.includes("+new"), "legacy section shows the server diff lines");
  assert(text.includes("diff · a.ts"), "server diff panel header");
  // The synth preview from the request args must not appear as a diff
  // block (the args themselves still show in the request panel, which is
  // expected — only the diff block has to be the server's).
  const codeBlocks = [...legacyHtml.matchAll(/<code class="language-diff">([\s\S]*?)<\/code>/g)].map((x) => stripTags(x[1]));
  eq(codeBlocks.length, 1, "exactly one diff block");
  assert(codeBlocks[0].includes("-old") && codeBlocks[0].includes("+new"), "diff block shows the server diff lines");
  assert(!codeBlocks[0].includes("synth-old") && !codeBlocks[0].includes("synth-new"), "synth preview does not shadow the server diff");

  // changed:false never wires the server diff, even when one is present.
  const noChange = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: true, ms: 2, arguments: args, result: '{"ok":true}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: JSON.stringify({ path: "a.ts", changed: false, diff: serverDiff }) }],
  });
  const api2 = await loadApi({ messages: noChange.messages }, prefs);
  eq(api2.toolRowsFor(noChange.m, 0)[0].diff, undefined, "changed:false wires no server diff");
  // A failed call never wires the server diff either.
  const failed = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: false, status: "failed", error: "boom", arguments: args, result: '{"error":"boom"}' }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: JSON.stringify({ path: "a.ts", changed: true, diff: serverDiff }) }],
  });
  const api3 = await loadApi({ messages: failed.messages }, prefs);
  eq(api3.toolRowsFor(failed.m, 0)[0].diff, undefined, "failed call wires no server diff");
});

Deno.test("toolDiffPreview: headerless patch gets no gutter, @@ patch keeps it", async () => {
  const api = await loadApi({ messages: [] }, { communicationLog: true, toolOutputChars: 4000 });
  const headerless = api.toolDiffPreview("fs_patch", JSON.stringify({ path: "a.ts", patch: "-old\n+new\n" }));
  assert(typeof headerless === "object" && headerless.gutter === false, "headerless patch carries no gutter");
  const headed = api.toolDiffPreview("fs_patch", JSON.stringify({ path: "a.ts", patch: "@@ -1,2 +1,2 @@\n-old\n+new\n" }));
  assert(typeof headed === "object" && headed.gutter === true, "@@ patch keeps its gutter");
  const git = api.toolDiffPreview("fs_patch", JSON.stringify({ path: "a.ts", patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n" }));
  assert(typeof git === "object" && git.gutter === true, "full git patch keeps its gutter");
  // Through the timeline: a headerless synth patch renders no gutter column.
  const { m, messages } = turn({
    events: [ev(0, "Running tool round 1: fs_patch")],
    executed: [{ id: "c1", name: "fs_patch", tool: "fs_patch", round: 1, ok: true, ms: 4, arguments: JSON.stringify({ path: "a.ts", patch: "-old\n+new\n" }), result: '{"ok":true}', result_truncated: true }],
    toolResults: [{ tool_call_id: "c1", name: "fs_patch", content: '{"ok":true}' }],
  });
  const api2 = await loadApi({ messages }, { communicationLog: true, toolOutputChars: 4000 });
  const html = api2.timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 });
  assert(html.includes("Edit a.ts"), "headerless patch still renders as an edit row");
  assert(!html.includes("tl-gutter"), "headerless patch renders no gutter");
});

Deno.test("timeline grouping: literal 20-phase turn — 6 rounds, routing inside thoughts, seams never entries", async () => {
  const phases: Array<[number, string]> = [
    [3, "Waiting for router updates"],
    [3, "Routing to a model"],
    [5, "Routing tier 1: mode-ranked"],
    [12, "Running tool round 1: app_debug"],
    [19, "Tool round 1 finished; waiting for model"],
    [20, "Routing to a model"],
    [28, "Running tool round 2: fs_read"],
    [28, "Tool round 2 finished; waiting for model"],
    [33, "Routing to a model"],
    [36, "Running tool round 3: fs_read"],
    [36, "Tool round 3 finished; waiting for model"],
    [40, "Routing to a model"],
    [43, "Running tool round 4: fs_read"],
    [43, "Tool round 4 finished; waiting for model"],
    [46, "Routing to a model"],
    [49, "Running tool round 5: fs_read"],
    [49, "Tool round 5 finished; waiting for model"],
    [52, "Routing to a model"],
    [59, "Running tool round 6: fs_read"],
    [59, "Tool round 6 finished; waiting for model"],
  ];
  const executed = [
    { id: "r1", name: "app_debug", tool: "app_debug", round: 1, ok: true, ms: 120, arguments: '{"command":"ls"}', result: "ok" },
    { id: "r2", name: "fs_read", tool: "fs_read", round: 2, ok: true, ms: 30, arguments: '{"path":"a.ts"}', result: "x" },
    { id: "r3", name: "fs_read", tool: "fs_read", round: 3, ok: true, ms: 25, arguments: '{"path":"b.ts"}', result: "y" },
    { id: "r4", name: "fs_read", tool: "fs_read", round: 4, ok: true, ms: 40, arguments: '{"path":"c.ts"}', result: "z" },
    { id: "r5", name: "fs_read", tool: "fs_read", round: 5, ok: true, ms: 22, arguments: '{"path":"d.ts"}', result: "w" },
    { id: "r6", name: "fs_read", tool: "fs_read", round: 6, ok: true, ms: 18, arguments: '{"path":"e.ts"}', result: "v" },
  ];
  const { m, messages } = turn({ events: phases.map(([s, l]) => ev(s, l)), executed });
  const prefs = { communicationLog: true, toolOutputChars: 4000 };
  const api = await loadApi({ messages }, prefs);
  const entries = api.groupTimelineEntries(m._m.communications, api.toolRowsFor(m, 0));
  eq(entries.length, 12, "6 thoughts + 6 commands");
  const cmds = entries.filter((e) => e.type === "commands");
  eq(cmds.length, 6, "six commands entries");
  eq(cmds.map((e) => e.round).join(","), "1,2,3,4,5,6", "rounds in chronological order");
  for (const c of cmds) eq((c.rows as unknown[]).length, 1, "one call per round");
  eq((cmds[0].rows as Array<Record<string, any>>)[0].name, "app_debug", "round 1 ran app_debug");
  for (let k = 1; k < 6; k++) eq((cmds[k].rows as Array<Record<string, any>>)[0].name, "fs_read", `round ${k + 1} ran fs_read`);
  const thoughts = entries.filter((e) => e.type === "thought");
  eq(thoughts.length, 6, "six thought entries");
  eq(thoughts.map((e) => e.duration).join(","), "9,9,8,7,6,10", "thought durations from the pasted seconds");
  eq((thoughts[0].lines as string[]).join("|"), "Waiting for router updates|Routing to a model|Routing tier 1: mode-ranked", "first thought keeps all three routing lines");
  for (let k = 1; k < 6; k++) eq((thoughts[k].lines as string[]).join("|"), "Routing to a model", `thought ${k + 1} is the routing label alone`);
  for (let k = 0; k < entries.length; k++) eq(entries[k].type, k % 2 === 0 ? "thought" : "commands", `entry ${k} alternates`);
  assert(!entries.some((e) => ((e.lines as string[] | undefined) ?? []).some((l) => /waiting for model/.test(l))), "no seam line survives grouping");
  const html = api.timelineHtml(m, 0, prefs);
  assert(!html.includes("waiting for model"), "seam never rendered");
  assert(!html.includes("Thought for 0 seconds"), "never zero");
  assert(html.includes("Thought for 9 seconds") && html.includes("Thought for 10 seconds"), "thought labels");
  assert(html.includes("Used app_debug"), "round 1 tool name");
  eq((html.match(/Used fs_read/g) ?? []).length, 5, "five fs_read rows");
  assert(html.includes("Routing to a model") && html.includes("Routing tier 1: mode-ranked"), "routing labels inside the enclosing thought");
});

// ---- Streaming harness: MiniDOM + vm-sliced paint() frames ----
// Route chosen: vm-sliced functions simulating progress()/paint() frames
// against a minimal in-test DOM. The Playwright route
// (tests/chat_ui_browser.mjs) needs a local Chromium binary plus a running
// server; neither exists on this machine, so mid-stream DOM is observed
// here instead: real paint() code, real MiniDOM nodes, identity checks
// (===) proving rows are updated in place, never rebuilt.
const decodeEntities = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

class MiniClassList {
  set = new Set<string>();
  constructor(private el: MiniEl) {}
  add(...names: string[]) { for (const n of names) this.set.add(n); this.sync(); }
  remove(...names: string[]) { for (const n of names) this.set.delete(n); this.sync(); }
  toggle(name: string, force?: boolean) {
    const on = force !== undefined ? force : !this.set.has(name);
    if (on) this.set.add(name); else this.set.delete(name);
    this.sync();
    return on;
  }
  contains(name: string) { return this.set.has(name); }
  private sync() { this.el.attrs.set("class", [...this.set].join(" ")); }
}
class MiniEl {
  tagName: string;
  children: MiniEl[] = [];
  parentNode: MiniEl | null = null;
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  classList: MiniClassList;
  hidden = false;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  private _text: string | null = null;
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(tag: string) {
    this.tagName = tag === "#text" ? "#text" : tag.toUpperCase();
    this.classList = new MiniClassList(this);
  }
  get parentElement(): MiniEl | null { return this.parentNode && this.parentNode.tagName !== "#text" ? this.parentNode : null; }
  get firstElementChild(): MiniEl | null { return this.children.find((c) => c.tagName !== "#text") ?? null; }
  get nextElementSibling(): MiniEl | null {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.children.filter((c) => c.tagName !== "#text");
    return sibs[sibs.indexOf(this) + 1] ?? null;
  }
  get textContent(): string {
    if (this.tagName === "#text") return this._text ?? "";
    if (this.children.length) return this.children.map((c) => c.textContent).join("");
    return this._text ?? "";
  }
  set textContent(v: string) { this.children = []; this._text = String(v ?? ""); }
  get innerHTML() { return this.children.map((c) => c.outerHTML).join(""); }
  set innerHTML(html: string) { this.children = []; this._text = null; parseHtml(html, this); }
  get outerHTML(): string {
    if (this.tagName === "#text") return this._text ?? "";
    const attrs = [...this.attrs.entries()].map(([k, v]) => ` ${k}="${String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`).join("");
    return `<${this.tagName.toLowerCase()}${attrs}>${this.children.map((c) => c.outerHTML).join("")}</${this.tagName.toLowerCase()}>`;
  }
  get className() { return [...this.classList.set].join(" "); }
  set className(v: string) {
    this.classList.set = new Set(String(v ?? "").split(/\s+/).filter(Boolean));
    this.attrs.set("class", this.className);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === "class") this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean));
    if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    if (k === "hidden") this.hidden = true;
  }
  getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === "hidden") this.hidden = false;
    if (k === "class") this.classList.set.clear();
  }
  appendChild(child: MiniEl) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: MiniEl, ref: MiniEl | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
    return child;
  }
  removeChild(child: MiniEl) {
    const at = this.children.indexOf(child);
    if (at >= 0) this.children.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  remove() { this.parentNode?.removeChild(this); }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, event: unknown) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  querySelector(sel: string): MiniEl | null { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel: string): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (el: MiniEl) => {
      for (const c of el.children) {
        if (c.tagName !== "#text" && matchesSelector(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  closest(sel: string): MiniEl | null {
    let el: MiniEl | null = this;
    while (el) { if (el.tagName !== "#text" && matchesSelector(el, sel)) return el; el = el.parentNode; }
    return null;
  }
  matches(sel: string) { return matchesSelector(this, sel); }
}

function parseCompound(compound: string): { tag?: string; id?: string; classes: string[]; attrs: Array<[string, string | null]> } {
  const out: { tag?: string; id?: string; classes: string[]; attrs: Array<[string, string | null]> } = { classes: [], attrs: [] };
  const re = /(^[a-zA-Z][a-zA-Z0-9]*)|^\*|#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]/y;
  let m: RegExpExecArray | null;
  let rest = compound;
  while (rest) {
    re.lastIndex = 0;
    m = re.exec(rest);
    if (!m) break;
    if (m[1]) out.tag = m[1].toUpperCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4]) out.attrs.push([m[4], m[5] ?? m[6] ?? null]);
    rest = rest.slice(m[0].length);
  }
  return out;
}
function matchesCompound(el: MiniEl, compound: string): boolean {
  const c = parseCompound(compound);
  if (c.tag && el.tagName !== c.tag) return false;
  if (c.id && el.getAttribute("id") !== c.id) return false;
  for (const cls of c.classes) if (!el.classList.contains(cls)) return false;
  for (const [k, v] of c.attrs) {
    if (!el.hasAttribute(k)) return false;
    if (v !== null && el.getAttribute(k) !== v) return false;
  }
  return true;
}
function matchesSelector(el: MiniEl, selector: string): boolean {
  for (const group of selector.split(",")) {
    const tokens = group.trim().match(/[^>\s]+|>/g) ?? [];
    // Walk right-to-left: [compound, combinator-to-left...]
    let current: MiniEl | null = el;
    let i = tokens.length - 1;
    if (!matchesCompound(current, tokens[i])) continue;
    i--;
    let ok = true;
    while (i >= 0) {
      const combinator = tokens[i] === ">" ? ">" : " ";
      if (tokens[i] === ">") i--;
      const compound = tokens[i];
      if (combinator === ">") {
        current = current!.parentElement;
        if (!current || !matchesCompound(current, compound)) { ok = false; break; }
      } else {
        let found: MiniEl | null = null;
        let up: MiniEl | null = current!.parentElement;
        while (up) { if (matchesCompound(up, compound)) { found = up; break; } up = up.parentElement; }
        if (!found) { ok = false; break; }
        current = found;
      }
      i--;
    }
    if (ok) return true;
  }
  return false;
}
function parseHtml(html: string, parent: MiniEl) {
  const stack: MiniEl[] = [parent];
  const re = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>|[^<]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (tok.startsWith("<!--")) continue;
    if (tok.startsWith("</")) { if (stack.length > 1) stack.pop(); continue; }
    if (tok.startsWith("<")) {
      const inner = tok.slice(1, -1).trim();
      const selfClose = inner.endsWith("/");
      const parts = inner.replace(/\/$/, "").trim().match(/^([a-zA-Z][a-zA-Z0-9]*)\s*(.*)$/);
      if (!parts) continue;
      const el = new MiniEl(parts[1]);
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(parts[2]))) el.setAttribute(am[1], decodeEntities(am[2] ?? am[3] ?? am[4] ?? ""));
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
      continue;
    }
    const text = decodeEntities(tok);
    if (text) {
      const node = new MiniEl("#text");
      node.textContent = text;
      stack[stack.length - 1].appendChild(node);
    }
  }
}

type StreamApi = Api & {
  paint: (el: MiniEl, m: Record<string, any>, i: number) => void;
  paintTimeline: (el: MiniEl, m: Record<string, any>, i: number) => void;
  tlHandleClick: (el: MiniEl, m: Record<string, any>, target: MiniEl) => Promise<void> | void;
};

async function loadStreamApi(conv: { messages: unknown[] }, prefs: Record<string, unknown>, clock: { now: number }, copies: string[]) {
  const bundle = await readUiBundle("ui/chat-render.js");
  const toolsStart = bundle.indexOf("// ---- tool calls (nested under the response) ----");
  const toolsEnd = bundle.indexOf("// ---- end tool calls ----", toolsStart);
  const diffStart = bundle.indexOf("// ---- timeline diff ----");
  const diffEnd = bundle.indexOf("// ---- end timeline diff ----", diffStart);
  const tlStart = bundle.indexOf("// ---- transcript timeline ----");
  const tlEnd = bundle.indexOf("// ---- end transcript timeline ----", tlStart);
  const paintStart = bundle.indexOf("function paint(el, m, i) {");
  const paintEnd = bundle.indexOf("function renderThread()", paintStart);
  assert(toolsStart > 0 && diffStart > 0 && tlStart > 0 && paintStart > 0 && paintEnd > paintStart, "all slices present");
  const coreMd = await Deno.readTextFile(new URL("../ui/core-markdown.js", import.meta.url));
  const highlightCode = new Function(`${coreMd.slice(0, coreMd.indexOf("const mdlib"))};return highlightCode;`)() as (code: string, lang?: string) => string;
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const ms = (n: unknown) => !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
  const textOf = (c: unknown) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("\n") : "";
  const f = (n: number, d = 0) => Number.isFinite(n) ? n.toFixed(d) : "—";
  const kfmt = (n: number) => n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n);
  const document = { createElement: (tag: string) => new MiniEl(tag) };
  const $ = (s: string, r?: MiniEl) => (r ?? null)?.querySelector(s) ?? null;
  const $$ = (s: string, r?: MiniEl) => (r ? [...r.querySelectorAll(s)] : []);
  const renderMd = (el: MiniEl, text: string) => { el.textContent = text; };
  const chatActivityText = (activity: { phase?: string } | undefined) => activity?.phase ?? "working";
  const performance = { now: () => clock.now };
  const copyText = async (text: string) => { copies.push(text); };
  const combined = [
    bundle.slice(toolsStart, toolsEnd),
    bundle.slice(diffStart, diffEnd),
    bundle.slice(tlStart, tlEnd),
    bundle.slice(paintStart, paintEnd),
  ].join("\n");
  const fn = new Function("conv", "document", "$", "$$", "esc", "ms", "f", "kfmt", "textOf", "preferences", "performance", "highlightCode", "renderMd", "chatActivityText", "copyText",
    `${combined}; return { paint, paintTimeline, groupTimelineEntries, timelineHtml, tlHandleClick, toolRowsFor, tlIsOpen, tlSetOpen, tlCopyRawFor };`);
  return fn(conv, document, $, $$, esc, ms, f, kfmt, textOf, prefs, performance, highlightCode, renderMd, chatActivityText, copyText) as StreamApi;
}

function streamTurn() {
  const m: Record<string, any> = {
    role: "assistant",
    content: "",
    tool_calls: [],
    _m: { communications: [], executed: [], live: true, activity: { phase: "Routing to a model", started: 0, progressAt: 0, signalAt: 0 } },
  };
  const conv = { messages: [{ role: "user", content: "read it" }, m] };
  const doc = { createElement: (tag: string) => new MiniEl(tag) };
  const thread = doc.createElement("div");
  thread.scrollTop = 50;
  thread.scrollHeight = 1000;
  thread.clientHeight = 200;
  const article = doc.createElement("article");
  article.dataset.i = "1";
  for (const cls of ["meta", "md", "tcalls", "foot"]) {
    const d = doc.createElement("div");
    d.className = cls;
    article.appendChild(d);
  }
  thread.appendChild(article);
  return { m, conv, thread, article };
}

Deno.test("streaming: text tokens, partial tool args and thought elapsed appear mid-stream", async () => {
  const clock = { now: 0 };
  const copies: string[] = [];
  const { m, conv, article } = streamTurn();
  const api = await loadStreamApi(conv, { communicationLog: true, toolOutputChars: 4000 }, clock, copies);
  const md = () => article.querySelector(".md")!;
  const card = () => article.querySelector(".tl-card");

  // Frame 0: thinking starts — a thought row exists immediately, no text yet.
  m._m.communications.push({ seconds: 0, label: "Routing to a model" });
  api.paint(article, m, 1);
  assert(card(), "card exists at stream start");
  const thoughtBtn = article.querySelector('[data-tl-key="thought:0"]') as MiniEl;
  assert(thoughtBtn, "thought row created when its phase starts");
  assert(thoughtBtn.textContent.includes("Thinking…"), "live thought label");
  assert(!thoughtBtn.textContent.includes("elapsed"), "no elapsed before 1s");

  // Frame 1 (t=2s): elapsed ticks live, same node, updated in place.
  clock.now = 2000;
  m._m.communications.push({ seconds: 2, label: "Receiving model tool request" });
  api.paint(article, m, 1);
  const thoughtBtn2 = article.querySelector('[data-tl-key="thought:0"]') as MiniEl;
  assert(thoughtBtn2 === thoughtBtn, "thought row updated in place, not rebuilt");
  assert(thoughtBtn2.textContent.includes("2s elapsed"), `elapsed ticks live: ${thoughtBtn2.textContent}`);

  // Frames 2–3: text tokens render live, token by token.
  m.content = "Hel";
  api.paint(article, m, 1);
  eq(md().textContent, "Hel", "first tokens visible mid-stream");
  m.content = "Hello world";
  api.paint(article, m, 1);
  eq(md().textContent, "Hello world", "later tokens visible mid-stream");

  // Frame 4: a tool call streams in — row appears at once, partial args visible, in-progress marked.
  m._m.communications.push({ seconds: 3, label: "Running tool round 1: fs_read" });
  m.tool_calls = [{ id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":' } }];
  api.paint(article, m, 1);
  const callBtn = article.querySelector('[data-tl-key="call:c1"]') as MiniEl;
  assert(callBtn, "call row appears the moment the call starts");
  assert(callBtn.textContent.includes("fs_read"), "tool name visible immediately");
  const callNode = callBtn.closest(".tl-call") as MiniEl;
  assert(callNode.classList.contains("tl-running"), "streaming call carries tl-running");
  const cmdPre = callNode.querySelector('[data-tl-panel="command"] pre') as MiniEl;
  assert(cmdPre && cmdPre.textContent.includes('{"path":'), `partial JSON shown as received: ${cmdPre?.textContent}`);
  const cmdTitle = callNode.querySelector('[data-tl-panel="command"] .tl-panel-title') as MiniEl;
  assert(cmdTitle.textContent.includes("streaming"), "explicit in-progress text marker");

  // Frame 5: arguments finish filling in — same node, args updated in place.
  m.tool_calls[0].function.arguments = '{"path":"a.ts"}';
  api.paint(article, m, 1);
  const callBtn2 = article.querySelector('[data-tl-key="call:c1"]') as MiniEl;
  assert(callBtn2 === callBtn, "call row updated in place as arguments arrive");
  const cmdPre2 = callBtn2.closest(".tl-call")!.querySelector('[data-tl-panel="command"] pre') as MiniEl;
  assert(cmdPre2.textContent.includes('"a.ts"'), "completed arguments visible");

  // Frame 6: the call finishes — marker clears, duration appears, node still identical.
  m._m.executed = [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 42, arguments: '{"path":"a.ts"}', result: "file text" }];
  m._m.communications.push({ seconds: 5, label: "Tool round 1 finished; waiting for model" });
  api.paint(article, m, 1);
  const callBtn3 = article.querySelector('[data-tl-key="call:c1"]') as MiniEl;
  assert(callBtn3 === callBtn, "finished call is never rebuilt");
  assert(!callBtn3.closest(".tl-call")!.classList.contains("tl-running"), "in-progress marker clears on finish");
  assert(callBtn3.textContent.includes("42ms"), "duration appears on finish");
  const outPre = callBtn3.closest(".tl-call")!.querySelector('[data-tl-panel="stdout"] pre') as MiniEl;
  assert(outPre.textContent.includes("file text"), "result visible on finish");
  // The thought closed: its elapsed time is frozen, not still ticking.
  const thoughtBtn3 = article.querySelector('[data-tl-key="thought:0"]') as MiniEl;
  assert(thoughtBtn3.textContent.includes("Thought for 3 seconds"), `closed thought frozen: ${thoughtBtn3.textContent}`);
});

Deno.test("streaming: expanding a row mid-stream survives 5+ frames with content updated", async () => {
  const clock = { now: 0 };
  const copies: string[] = [];
  const { m, conv, article } = streamTurn();
  const api = await loadStreamApi(conv, { communicationLog: true, toolOutputChars: 4000 }, clock, copies);
  m._m.communications.push({ seconds: 0, label: "Routing to a model" });
  m._m.communications.push({ seconds: 1, label: "Running tool round 1: fs_read" });
  m.tool_calls = [{ id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":' } }];
  api.paint(article, m, 1);
  // The thought row folded itself once the round opened; the reader expands it mid-stream.
  const thoughtBtn = article.querySelector('[data-tl-key="thought:0"]') as MiniEl;
  assert(thoughtBtn, "thought row exists mid-stream");
  eq(thoughtBtn.getAttribute("aria-expanded"), "false", "thought folded once its round opened");
  await api.tlHandleClick(article, m, thoughtBtn);
  eq(thoughtBtn.getAttribute("aria-expanded"), "true", "expanded by the reader");
  const body = thoughtBtn.nextElementSibling as MiniEl;
  assert(body && !body.hidden, "body open after expand");
  // Five more frames: more tokens, more arguments, another phase line.
  for (let f = 0; f < 5; f++) {
    clock.now += 1000;
    m.content = `token${f} `;
    m.tool_calls[0].function.arguments = `{"path":"a${f}"}`;
    if (f === 2) m._m.communications.push({ seconds: 4, label: "Receiving model tool request" });
    api.paint(article, m, 1);
  }
  const thoughtBtn2 = article.querySelector('[data-tl-key="thought:0"]') as MiniEl;
  assert(thoughtBtn2 === thoughtBtn, "expanded row is the same node after 5 frames");
  eq(thoughtBtn2.getAttribute("aria-expanded"), "true", "still open after 5 frames");
  assert(!(thoughtBtn2.nextElementSibling as MiniEl).hidden, "body still open after 5 frames");
  const callBtn = article.querySelector('[data-tl-key="call:c1"]') as MiniEl;
  const cmdPre = callBtn.closest(".tl-call")!.querySelector('[data-tl-panel="command"] pre') as MiniEl;
  assert(cmdPre.textContent.includes('"a4"'), "content kept updating inside the open row");
  eq(article.querySelector(".md")!.textContent, "token4 ", "answer text kept updating");
});

Deno.test("streaming: appends do not reset scroll position; completed rows are never rebuilt", async () => {
  const clock = { now: 0 };
  const copies: string[] = [];
  const { m, conv, thread, article } = streamTurn();
  const api = await loadStreamApi(conv, { communicationLog: true, toolOutputChars: 4000 }, clock, copies);
  m._m.communications.push({ seconds: 0, label: "Routing to a model" });
  api.paint(article, m, 1);
  const thoughtBtn = article.querySelector('[data-tl-key="thought:0"]') as MiniEl;
  eq(thread.scrollTop, 50, "scroll untouched by first paint");
  // A round starts, a call streams, text arrives — all appends.
  m._m.communications.push({ seconds: 1, label: "Running tool round 1: fs_read" });
  m.tool_calls = [{ id: "c1", type: "function", function: { name: "fs_read", arguments: "{}" } }];
  m.content = "some text";
  api.paint(article, m, 1);
  eq(thread.scrollTop, 50, "scroll untouched by appends");
  // Finish the round and the turn.
  m._m.executed = [{ id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 7, arguments: "{}", result: "done" }];
  m._m.communications.push({ seconds: 2, label: "Tool round 1 finished; waiting for model" });
  m._m.live = false;
  m.content = "some text, finished";
  api.paint(article, m, 1);
  const callBtn = article.querySelector('[data-tl-key="call:c1"]') as MiniEl;
  const thoughtBtn2 = article.querySelector('[data-tl-key="thought:0"]') as MiniEl;
  eq(thread.scrollTop, 50, "scroll untouched by completion");
  // Repaints after completion change nothing about the finished rows.
  for (let f = 0; f < 3; f++) api.paint(article, m, 1);
  assert(article.querySelector('[data-tl-key="call:c1"]') === callBtn, "completed call row never rebuilt");
  assert(article.querySelector('[data-tl-key="thought:0"]') === thoughtBtn2, "completed thought never rebuilt");
  assert(article.querySelector('[data-tl-key="thought:0"]') === thoughtBtn, "thought node stable across the whole turn");
});
