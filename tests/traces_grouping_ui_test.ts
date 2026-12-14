// Acceptance tests for the grouped traces UI (Packet T-U).
// Pure slice in ui/traces.js between "// ---- traces grouping ----" and
// "// ---- end traces grouping ----", loaded via new Function like
// tests/chat_transcript_timeline_test.ts so no DOM is needed. Structural
// requirements (no wholesale rebuild on span events, flame lazy on expand,
// inspector rehouse, CSS injection, index.html markup) are asserted from
// the shipped source text.
import { createSharedUiHarness, loadJsdom } from "./jsdom_harness.ts";
import { readUiBundle, uiBundleSlices } from "./ui_src.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

type Api = {
  TR_OTHER: string;
  trFirstLine: (t: unknown) => string;
  trTrunc: (t: string, n?: number) => string;
  trTextDescriptor: (t: unknown, fallback?: string) => string;
  trJsonSummary: (v: unknown) => string;
  trToolDescriptor: (span: Record<string, any>) => string;
  trRowsForTrace: (e: Record<string, any>) => { userRow: Record<string, any> | null; rows: Array<Record<string, any>> };
  trGroupTraces: (entries: Array<Record<string, any>>) => { groups: Array<Record<string, any>>; other: Record<string, any> };
  trRowHtml: (row: Record<string, any>, open: boolean) => string;
  trOpenGet: (m: Map<string, boolean>, key: string) => boolean;
  trOpenSet: (m: Map<string, boolean>, key: string, v: boolean) => void;
  trStructureKey: (g: Record<string, any>, q: string, errOnly: boolean) => string;
  trScrollAdjust: (a: { scrollTop: number; scrollHeight: number; clientHeight: number; afterHeight: number }) => number;
  trFindRow: (g: Record<string, any>, traceId: string) => { groupKey: string; turnKey: string; rowKey: string } | null;
  trFilterGroups: (g: Record<string, any>, q: string, errOnly: boolean, type?: string) => { groups: Array<Record<string, any>>; visibleRows: number };
  trTraceHasError: (e: Record<string, any>) => boolean;
  trCounts: (groups: Array<Record<string, any>>) => Record<string, number>;
  trDescHtml: (row: Record<string, any>) => string;
  trEventDescriptor: (ev: Record<string, any>) => string;
  trErrorClass: (text: string, code?: string) => string;
  trSessionOf: (e: Record<string, any>) => string | null;
  trRunIdOf: (e: Record<string, any>) => string | null;
};

let cached: Api | null = null;
async function loadApi(): Promise<Api> {
  if (cached) return cached;
  const bundle = await readUiBundle("ui/traces.js");
  const start = bundle.indexOf("// ---- traces grouping ----");
  const end = bundle.indexOf("// ---- end traces grouping ----", start);
  assert(start > 0 && end > start, "traces grouping slice markers missing");
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const ms = (n: unknown) => !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
  // Descriptor helpers + the chat tool-label slice they reuse, loaded
  // exactly as index.html orders them (labels before traces).
  const labels = await Deno.readTextFile(new URL("../ui/chat-render-tool-labels.js", import.meta.url));
  const lStart = labels.indexOf("// ---- tool descriptors ----");
  const lEnd = labels.indexOf("// ---- end tool descriptors ----", lStart);
  assert(lStart > 0 && lEnd > lStart, "tool descriptor slice markers missing");
  const descriptors = await Deno.readTextFile(new URL("../ui/traces-descriptors.js", import.meta.url));
  const fn = new Function("esc", "ms", `${labels.slice(lStart, lEnd)}\n${descriptors}\n${bundle.slice(start, end)}; return { TR_OTHER, trFirstLine, trTrunc, trTextDescriptor, trJsonSummary, trToolDescriptor, trRowsForTrace, trGroupTraces, trRowHtml, trOpenGet, trOpenSet, trStructureKey, trScrollAdjust, trFindRow, trFilterGroups, trTraceHasError, trSessionOf, trRunIdOf, trCounts, trDescHtml, trEventDescriptor, trErrorClass };`);
  cached = fn(esc, ms) as Api;
  return cached;
}

async function loadSources(): Promise<{ traces: string; viz: string; html: string }> {
  return {
    traces: await readUiBundle("ui/traces.js"),
    viz: await Deno.readTextFile(new URL("../ui/traces-viz.js", import.meta.url)),
    html: await Deno.readTextFile(new URL("../index.html", import.meta.url)),
  };
}

const span = (o: Record<string, any>) => ({ id: "s1", parent: null, name: "chat.completions", start: 1000, end: 2000, status: "ok", events: [], attrs: {}, ...o });
const chatIo = (user: string, assistant: string, toolCalls: Array<Record<string, any>> = []) => ({
  request: JSON.stringify({ messages: [{ role: "system", content: "sys" }, { role: "user", content: user }] }),
  response: JSON.stringify({ content: assistant, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }),
});
const entry = (o: Record<string, any>) => ({ id: "t1", session: null, runId: null, newestUser: null, start: 1000, seq: 1, spans: [span({})], ...o });
const chatEntry = (o: Record<string, any>) => entry({
  session: "sess-hash-aaa",
  spans: [span({ io: chatIo("hello there", "hi back") })],
  ...o,
});

Deno.test("grouping: session hash groups newest first; unstamped traces land in Other activity", async () => {
  const api = await loadApi();
  const g = api.trGroupTraces([
    chatEntry({ id: "t-old", session: "sess-old", start: 1000, seq: 1 }),
    chatEntry({ id: "t-new", session: "sess-new", start: 3000, seq: 3 }),
    entry({ id: "t-plain", session: null, start: 2000, seq: 2, spans: [span({ name: "tools.execute" })] }),
    entry({ id: "t-anon", start: 4000, seq: 4, spans: [span({ name: "images.generations" })] }),
  ]);
  eq(g.groups.length, 2, "two conversation groups");
  eq(g.groups[0].key, "sess-new", "newest conversation first");
  eq(g.groups[1].key, "sess-old", "older conversation second");
  eq(g.other.key, api.TR_OTHER, "other bucket key");
  eq(g.other.turns.length, 2, "two unstamped traces in Other");
  eq(g.other.turns[0].traceIds[0], "t-anon", "Other newest first");
  eq(g.other.turns[1].traceIds[0], "t-plain", "Other older second");
  // Nothing is dropped: every trace appears exactly once.
  const seen = [...g.groups, g.other].flatMap((gr) => gr.turns.flatMap((t: any) => t.traceIds));
  eq(seen.length, 4, "all four traces present");
  eq(new Set(seen).size, 4, "no trace duplicated");
});

Deno.test("grouping: resumed run stamped as attrs['run.id'] (T-S) merges into one turn", async () => {
  const api = await loadApi();
  // T-S stamps the run id as a span attr named "run.id" (routes/chat.ts:50);
  // the resumed run's new trace must merge into the existing turn, and a
  // different run.id must form a separate turn. No top-level runId anywhere.
  const stamped = (id: string, runId: string, start: number, seq: number, assistant: string) =>
    chatEntry({
      id, runId: null, start, seq,
      spans: [span({ attrs: { "run.id": runId }, io: chatIo("hello there", assistant) })],
    });
  const g = api.trGroupTraces([
    stamped("t-a", "run-77", 1000, 1, "first part"),
    stamped("t-b", "run-77", 2000, 2, "resumed part"),
    stamped("t-c", "run-88", 3000, 3, "other run"),
  ]);
  eq(g.groups.length, 1, "one conversation");
  eq(g.groups[0].turns.length, 2, "two turns: resumed run merged, other run separate");
  const resumed = g.groups[0].turns.find((t: any) => t.key === "run:run-77");
  assert(resumed, "resumed turn keyed run:run-77 from attrs['run.id']");
  eq(resumed.traceIds.length, 2, "both traces of the resumed run in one turn");
  eq(new Set(resumed.traceIds).size, 2, "distinct trace ids merged");
  assert(resumed.traceIds.includes("t-a") && resumed.traceIds.includes("t-b"), "both trace ids present");
  eq(resumed.userText, "hello there", "same user message kept");
  // Second trace's messages appended under the same turn: both assistant
  // rows are present (newest first within the turn).
  const descs = resumed.rows.map((r: any) => r.descriptor).join(" | ");
  assert(descs.includes("resumed part"), `resumed trace's reply appended: ${descs}`);
  assert(descs.includes("first part"), `original trace's reply kept: ${descs}`);
  const other = g.groups[0].turns.find((t: any) => t.key === "run:run-88");
  assert(other, "different run.id forms its own turn");
  eq(other.traceIds.length, 1, "other run holds only its trace");
  eq(other.traceIds[0], "t-c", "other run's trace id");
  eq(g.groups[0].turns[0].key, "run:run-88", "newest turn first");
});

Deno.test("grouping: runId resume merges into one turn under the same user message", async () => {
  const api = await loadApi();
  const g = api.trGroupTraces([
    chatEntry({ id: "t1", session: "sess-a", runId: "run-9", start: 1000, seq: 1 }),
    chatEntry({ id: "t2", session: "sess-a", runId: "run-9", start: 2000, seq: 2, spans: [span({ io: chatIo("hello there", "continued") })] }),
    chatEntry({ id: "t3", session: "sess-a", runId: "run-10", start: 3000, seq: 3, spans: [span({ io: chatIo("second question", "answer two") })] }),
  ]);
  eq(g.groups.length, 1, "one conversation");
  eq(g.groups[0].turns.length, 2, "two turns, resumed run merged");
  const resumed = g.groups[0].turns.find((t: any) => t.key === "run:run-9");
  assert(resumed, "resumed turn keyed by runId");
  eq(resumed.traceIds.length, 2, "both traces of the resumed run in one turn");
  eq(resumed.userText, "hello there", "user message kept");
  // Newest turn first.
  eq(g.groups[0].turns[0].key, "run:run-10", "newest turn first");
});

Deno.test("grouping: session read from stamped span fields and attrs; runId likewise", async () => {
  const api = await loadApi();
  const stamped = entry({ session: null, spans: [span({ session: "sha-abc", runId: "run-1" })] });
  eq(api.trSessionOf(stamped), "sha-abc", "span.session field");
  eq(api.trRunIdOf(stamped), "run-1", "span.runId field");
  const attrStamped = entry({ session: null, spans: [span({ attrs: { session: "sha-attr", runId: "run-2" } })] });
  eq(api.trSessionOf(attrStamped), "sha-attr", "span attrs.session fallback");
  eq(api.trRunIdOf(attrStamped), "run-2", "span attrs.runId fallback");
  // T-S stamp spelling: the run id lives in attrs["run.id"] (routes/chat.ts:50).
  const dotStamped = entry({ session: null, spans: [span({ attrs: { "run.id": "run-3" } })] });
  eq(api.trRunIdOf(dotStamped), "run-3", "span attrs['run.id'] fallback");
  // "run.id" wins over nothing; a plain runId field still wins when both exist.
  const bothStamped = entry({ session: null, spans: [span({ runId: "run-plain", attrs: { "run.id": "run-dot" } })] });
  eq(api.trRunIdOf(bothStamped), "run-plain", "span.runId field keeps precedence");
  // List-payload session wins over nothing; stamped span wins over the list value.
  eq(api.trSessionOf(entry({ session: "list-sess" })), "list-sess", "list entry session");
  eq(api.trSessionOf(entry({ session: "list-sess", spans: [span({ session: "span-sess" })] })), "span-sess", "span stamp beats list value");
  eq(api.trSessionOf(entry({})), null, "unstamped is null");
});

Deno.test("ordering: newest user message first; messages newest first within a turn; seq breaks timestamp ties", async () => {
  const api = await loadApi();
  const tool = (id: string, start: number, name: string) => span({ id, parent: "s1", name: "tool", start, end: start + 10, attrs: { name, id } });
  const e = chatEntry({
    spans: [
      span({ io: chatIo("ask me", "here you go") }),
      tool("tool-a", 1100, "fs_read"),
      tool("tool-b", 1200, "fs_write"),
    ],
  });
  const { rows } = api.trRowsForTrace(e);
  eq(rows[0].type, "assistant", "assistant response row first");
  eq(rows[1].type, "tool", "then tool rows");
  eq(rows[1].spanId, "tool-b", "newest tool first");
  eq(rows[2].spanId, "tool-a", "older tool second");
  // Identical timestamps: insertion seq decides deterministically.
  const g = api.trGroupTraces([
    chatEntry({ id: "ta", session: "s1", start: 5000, seq: 5, spans: [span({ io: chatIo("first", "a") })] }),
    chatEntry({ id: "tb", session: "s1", start: 5000, seq: 9, spans: [span({ io: chatIo("second", "b") })] }),
  ]);
  eq(g.groups[0].turns[0].userText, "second", "higher seq wins the tie");
  eq(g.groups[0].turns[1].userText, "first", "lower seq second");
});

Deno.test("descriptors: one line, ellipsis, never raw JSON first-lines or base64 noise", async () => {
  const api = await loadApi();
  // 40 KiB message: first line only, truncated at ~120 chars with ellipsis.
  const big = "word ".repeat(8000);
  eq(api.trTextDescriptor(big).length <= 122, true, "40 KiB message truncates");
  assert(api.trTextDescriptor(big).endsWith("…"), "truncation marked");
  assert(!api.trTextDescriptor(big).includes("\n"), "one line");
  // Multi-line: first line only.
  eq(api.trTextDescriptor("first line\nsecond line\nthird"), "first line", "first line wins");
  // JSON body: key summary, never a raw JSON first line.
  const js = api.trTextDescriptor('{"path":"a.ts","edits":[{"old":"x"}]}');
  assert(!js.startsWith("{"), `no raw JSON: ${js}`);
  assert(js.includes("path"), "JSON summary names keys");
  // Base64 response: never the raw blob.
  const b64 = "aGVsbG8gd29ybGQ=".repeat(40);
  const bd = api.trTextDescriptor(b64);
  assert(!bd.includes("aGVsbG8"), `no base64 noise: ${bd}`);
  assert(bd.toLowerCase().includes("base64"), "base64 labelled");
  // Empty content falls back, never blank.
  eq(api.trTextDescriptor("", "chat.completions"), "chat.completions", "empty falls back to span name");
  eq(api.trTextDescriptor("   ", "trace-xyz"), "trace-xyz", "whitespace-only falls back");
  // JSON summary shapes.
  assert(api.trJsonSummary({ a: 1, b: 2 }).includes("a"), "object summary lists keys");
  eq(api.trJsonSummary([1, 2, 3]), "3 items", "array summary counts");
  eq(api.trJsonSummary("plain text"), "plain text", "string summary is the text");
  eq(api.trJsonSummary({ error: "boom failed" }), "error: boom failed", "error object summarised");
});

Deno.test("descriptors: assistant tool-only turn; tool rows reuse chat labels", async () => {
  const api = await loadApi();
  // Tool-only turn: assistant content empty, tool calls named.
  const e = chatEntry({
    spans: [span({
      io: chatIo("read the file", "", [{ id: "c1", function: { name: "fs_read", arguments: "{}" } }]),
    }), span({ id: "tool-1", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "fs_read", id: "c1" }, io: { request: JSON.stringify({ name: "fs_read", arguments: { path: "src/a.ts" } }), response: JSON.stringify({ ok: true, result: "file contents here" }) } })],
  });
  const { rows } = api.trRowsForTrace(e);
  eq(rows[0].type, "assistant", "assistant row present even when content empty");
  assert(rows[0].descriptor.includes("fs_read"), `tool-only descriptor names the calls: ${rows[0].descriptor}`);
  eq(rows[1].descriptor, "fs_read (src/a.ts) 18 B", "tool descriptor reuses chat label format");
  // Tool without a path: first line of the result.
  const e2 = entry({
    spans: [span({}), span({ id: "tool-2", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "web_fetch", id: "c2" }, io: { request: JSON.stringify({ name: "web_fetch", arguments: { url: "https://x.test" } }), response: JSON.stringify({ ok: true, result: "page title\nmore text" }) } })],
  });
  const r2 = api.trRowsForTrace(e2).rows;
  const toolRow = r2.find((r: any) => r.type === "tool");
  assert(toolRow, "tool row found");
  assert(toolRow.descriptor.startsWith("web_fetch (https://x.test)"), `chat label names key arg: ${toolRow.descriptor}`);
  // Tool with a JSON-object result: key summary, not raw JSON.
  const e3 = entry({
    spans: [span({}), span({ id: "tool-3", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "fs_list", id: "c3" }, io: { request: JSON.stringify({ name: "fs_list", arguments: {} }), response: JSON.stringify({ ok: true, result: { files: ["a", "b"], count: 2 } }) } })],
  });
  const toolRow3 = api.trRowsForTrace(e3).rows.find((r: any) => r.type === "tool");
  assert(toolRow3 && !toolRow3.descriptor.includes('{"files"'), `object result summarised: ${toolRow3?.descriptor}`);
});

Deno.test("rows: user text from last user message; group header uses list newestUser without a fetch", async () => {
  const api = await loadApi();
  const e = chatEntry({ spans: [span({ io: chatIo("first ask\nmore", "answer") })] });
  const { userRow } = api.trRowsForTrace(e);
  eq(userRow?.descriptor, "first ask", "last user message, first line");
  eq(userRow?.type, "user", "user row type");
  // No io at all (list-only trace): header comes from newestUser, rows fall back to the root name.
  const bare = chatEntry({ newestUser: "unfetched question text", spans: [span({ io: undefined })] });
  const g = api.trGroupTraces([bare]);
  eq(g.groups[0].turns[0].userText, "unfetched question text", "newestUser covers the header");
  const bareRows = api.trRowsForTrace(bare);
  assert(bareRows.rows[0].descriptor.length > 0, "assistant row never blank without io");
});

Deno.test("expand/collapse: real button rows, aria-expanded sync, state in a JS Map survives refresh", async () => {
  const api = await loadApi();
  const row = { key: "msg:t1:assistant", type: "assistant", label: "Assistant", descriptor: "hello back", traceId: "t1", error: false, dur: 1200 };
  const open = api.trRowHtml(row, true);
  const closed = api.trRowHtml(row, false);
  for (const h of [open, closed]) {
    assert(h.includes("<button"), "row is a real button");
    assert(h.includes('type="button"'), "button type set");
    assert(h.includes('class="tr-row-btn'), "tr- row class");
    assert(h.includes("tr-chev"), "rotating chevron present");
    assert(h.includes('aria-hidden="true"'), "chevron aria-hidden");
  }
  assert(open.includes('aria-expanded="true"'), "open syncs aria-expanded");
  assert(closed.includes('aria-expanded="false"'), "closed syncs aria-expanded");
  assert(open.includes('data-state="open"') && closed.includes('data-state="closed"'), "data-state mirrors");
  assert(!open.includes("<script") && !closed.includes("<script"), "no script injection via descriptor");
  // State lives in a JS Map keyed by stable row id, not the DOM.
  const m = new Map<string, boolean>();
  eq(api.trOpenGet(m, row.key), false, "collapsed by default");
  api.trOpenSet(m, row.key, true);
  eq(api.trOpenGet(m, row.key), true, "open survives a re-render (Map, not DOM)");
  api.trOpenSet(m, "msg:t1:tool:tool-1", true);
  eq(api.trOpenGet(m, row.key), true, "opening row B does not reset row A");
  // Structure key changes when rows change but not when only span data moves.
  const g1 = api.trGroupTraces([chatEntry({ id: "t1" })]);
  const g2 = api.trGroupTraces([chatEntry({ id: "t1" }), chatEntry({ id: "t2", session: "sess-hash-aaa", start: 2000, seq: 2 })]);
  assert(api.trStructureKey(g1, "", false) !== api.trStructureKey(g2, "", false), "new trace changes the structure key");
  const g1b = api.trGroupTraces([chatEntry({ id: "t1", spans: [span({ io: chatIo("hello there", "hi back, longer") })] })]);
  eq(api.trStructureKey(g1, "", false), api.trStructureKey(g1b, "", false), "same rows, changed bodies: structure key stable");
});

Deno.test("live tail: reconnect replay dedups; orphan span waits in Other until its root arrives", async () => {
  const api = await loadApi();
  // Same span arriving twice (reconnect replay) yields one row, not two.
  const toolSpan = span({ id: "tool-1", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "fs_read", id: "c1" } });
  const e = chatEntry({ spans: [span({ io: chatIo("q", "a") }), toolSpan, toolSpan] });
  const rows = api.trRowsForTrace(e).rows;
  eq(rows.filter((r: any) => r.type === "tool").length, 1, "duplicate span id collapses to one tool row");
  // Orphan: a tool span with no root yet is still rendered, in Other activity.
  const orphan = entry({ id: "t-orph", session: null, spans: [toolSpan] });
  const g = api.trGroupTraces([orphan]);
  eq(g.other.turns.length, 1, "orphan kept in Other activity");
  eq(g.other.turns[0].rows[0].type, "tool", "orphan renders as its tool row");
  // Root arrives later: the same trace moves out of Other into its conversation.
  const rooted = chatEntry({ id: "t-orph", spans: [span({ io: chatIo("now i know", "a") }), toolSpan] });
  const g2 = api.trGroupTraces([rooted]);
  eq(g2.other.turns.length, 0, "rooted trace leaves Other");
  eq(g2.groups.length, 1, "trace joins its conversation group");
  eq(g2.groups[0].turns[0].traceIds[0], "t-orph", "same trace id, moved not duplicated");
});

Deno.test("live tail: scroll compensation keeps the user's place when inserts land above", async () => {
  const api = await loadApi();
  // Mid-list reader: scrollTop grows by exactly the inserted height.
  eq(api.trScrollAdjust({ scrollTop: 400, scrollHeight: 2000, clientHeight: 600, afterHeight: 2300 }), 700, "mid-list compensated");
  // At the top: content pushes down naturally, no compensation.
  eq(api.trScrollAdjust({ scrollTop: 0, scrollHeight: 2000, clientHeight: 600, afterHeight: 2300 }), 0, "at top, no compensation");
  // At the bottom: stays pinned to the bottom edge.
  eq(api.trScrollAdjust({ scrollTop: 1400, scrollHeight: 2000, clientHeight: 600, afterHeight: 2300 }), 1700, "bottom stays pinned");
});

Deno.test("filter/count: match shows the whole group; count is visible rows / total traces", async () => {
  const api = await loadApi();
  const g = api.trGroupTraces([
    chatEntry({ id: "t1", session: "sess-a", spans: [span({ io: chatIo("how do I deploy", "use render") }), span({ id: "tool-1", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "fs_read", id: "c1" } })] }),
    chatEntry({ id: "t2", session: "sess-b", spans: [span({ io: chatIo("unrelated question", "other answer") })] }),
  ]);
  const hit = api.trFilterGroups(g, "deploy", false);
  eq(hit.groups.length, 1, "only the matching group survives");
  eq(hit.groups[0].key, "sess-a", "matching group shown whole");
  const toolHit = api.trFilterGroups(g, "fs_read", false);
  eq(toolHit.groups.length, 1, "tool names match across rows");
  const miss = api.trFilterGroups(g, "zzzz-no-match", false);
  eq(miss.groups.length, 0, "no group matches");
  eq(miss.visibleRows, 0, "zero visible rows on no match");
  const all = api.trFilterGroups(g, "", false);
  assert(all.visibleRows > 0, "visible rows counted");
  // Errors-only keeps its meaning: only error traces survive.
  const errEntry = entry({ id: "t-err", session: null, spans: [span({ status: "error", attrs: { error: "boom" } })] });
  const okEntry = entry({ id: "t-ok", session: null, spans: [span({})] });
  assert(api.trTraceHasError(errEntry) && !api.trTraceHasError(okEntry), "error detection per trace");
  const gErr = api.trGroupTraces([errEntry, okEntry]);
  const filtered = api.trFilterGroups(gErr, "", true);
  eq(filtered.groups.flatMap((gr: any) => gr.turns.flatMap((t: any) => t.traceIds)).join(","), "t-err", "errors-only drops clean traces");
});

Deno.test("openTrace resolution: trace id resolves to its conversation / turn / row", async () => {
  const api = await loadApi();
  const g = api.trGroupTraces([
    chatEntry({ id: "t1", session: "sess-a" }),
    chatEntry({ id: "t2", session: "sess-b", start: 2000, seq: 2 }),
  ]);
  const found = api.trFindRow(g, "t2");
  assert(found, "t2 resolves");
  eq(found!.groupKey, "sess-b", "conversation key");
  assert(found!.turnKey.length > 0 && found!.rowKey.includes("t2"), "turn and row keys name the trace");
  eq(api.trFindRow(g, "no-such-trace"), null, "unknown id resolves to nothing");
});

Deno.test("inspector rehouse: source wires tabs + flame + latency inside expanded rows, no bottom pane", async () => {
  const { traces, viz, html } = await loadSources();
  // Bottom pane + splitter + persisted preference are gone from the markup.
  assert(!html.includes('id="trx-split"'), "splitter removed from #v-traces");
  assert(!html.includes('class="trx-bot"'), "bottom pane removed from #v-traces");
  assert(!html.includes('id="trx-out"'), "old detail outlet removed");
  assert(!html.includes('id="trx-meta"'), "old detail meta removed");
  assert(!traces.includes('store.get("traces.top"') && !traces.includes("traces.top"), "splitter preference removed");
  assert(!traces.includes("#trx-out") && !traces.includes("#trx-split"), "no references to the removed pane");
  // Row expansion is the inspector host: detail renders into the row body.
  assert(traces.includes("tr-body"), "expanded row body class");
  assert(/trRenderRowInspector|renderRowInspector/.test(traces), "row inspector renderer exists");
  assert(traces.includes("trEnsureDetail") || traces.includes("ensureDetail"), "lazy detail fetch on expand");
  // Flame renders lazily on expand (inside the inspector), never from a hidden container.
  assert(/flame/.test(traces) && traces.includes("renderTraceFlame"), "flame renderer wired from traces.js");
  assert(!viz.includes("240px") || viz.includes("clientWidth"), "no 240px hidden-container fallback drives the flame");
  // Latency tab inside a row: per-trace histogram + per-conversation dumbbell; global aggregate cut.
  assert(viz.includes("renderTraceLatency"), "latency renderer kept");
  assert(!viz.includes("Cross-trace e2e latency"), "global cross-trace aggregate cut");
  assert(!viz.includes("tvAggregateByKind") || !/tvAggregateByKind\(\)/.test(viz.replace(/function tvAggregateByKind[\s\S]*?^}/m, "")), "global aggregate no longer called");
  assert(/conversation|group/i.test(viz), "latency scoped to the conversation group");
  // Per-row inspector state is keyed per row.
  assert(/trRowState|rowState/.test(traces) || /trRowState|rowState/.test(viz), "per-row inspector state exists");
  // Theme hook covers expanded rows.
  assert(viz.includes("vizOnTheme"), "theme hook present");
  assert(/trOpen|expanded.*row|open.*row/i.test(viz) || /renderTraceDetail|trRenderRowInspector/.test(traces), "theme re-render reaches expanded rows");
});

Deno.test("live tail + styles: no wholesale rebuild on span events; tr- CSS injected from the slices", async () => {
  const { traces, viz } = await loadSources();
  // upsert schedules an incremental render, never a direct wholesale rebuild.
  assert(traces.includes("requestAnimationFrame"), "upsert schedules via rAF");
  assert(!/function upsert[\s\S]{0,400}renderTraces\(\)/.test(traces), "upsert does not call renderTraces directly");
  assert(/trStructureKey|structureKey/.test(traces), "render keys off structure to skip wholesale rebuilds");
  assert(traces.includes("innerHTML") && /trPatch|patchRow|updateRowInPlace|incremental/i.test(traces), "in-place patch path exists for span updates");
  // Each slice owns one injected <style> with tr- classes only, CSS variables only.
  assert(traces.includes("<style") || traces.includes("createElement(\"style\")") || traces.includes('createElement("style")'), "traces.js injects its own style element");
  assert(viz.includes("<style") || viz.includes("createElement(\"style\")") || viz.includes('createElement("style")'), "traces-viz.js injects its own style element");
  const styleBlocks = [...traces.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n")
    + [...viz.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");
  assert(styleBlocks.includes(".tr-"), "injected CSS uses tr- classes");
  assert(!/#[0-9a-fA-F]{3,8}\b/.test(styleBlocks.replace(/var\(--/g, "")), "no hard-coded hex colors in injected CSS");
  assert(styleBlocks.includes("min-width: 0") || styleBlocks.includes("min-width:0"), "ellipsis truncation guards min-width");
  assert(/@media[^{]*max-width:\s*360px|360px/.test(traces + viz) || styleBlocks.includes("overflow-x"), "mobile 360px handled");
  // traces-viz.js stays inside the viz contract budget.
  const st = await Deno.stat(new URL("../ui/traces-viz.js", import.meta.url));
  assert(st.size < 24 * 1024, `traces-viz.js is ${st.size} B (>24 KiB budget)`);
});

// ---- jsdom focus harness (optional dep; same pattern as workspace_autofix_ui_test.ts) ----
// Real DOM/focus assertions for the inspector tab switch: the real ui/traces.js
// runs inside JSDOM + node:vm against the real index.html markup, with the
// app globals it needs stubbed on the window.
// jsdom is a devDependency: run `deno install` first (see tests/jsdom_harness.ts).
const jsdomMod = loadJsdom();

// Shared window + reset (tests/jsdom_harness.ts). The seed appends row
// DOM and fills the traces/row maps, so resetScript undoes exactly that.
const tracesHtml = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const makeTracesDomHarness = createSharedUiHarness(jsdomMod, {
  html: tracesHtml,
  slices: ["ui/chat-render-tool-labels.js", ...uiBundleSlices(tracesHtml, "ui/traces.js")], // labels load before traces in index.html
  setup: (w) => {
    w.CSS = w.CSS || {};
    w.CSS.escape = (s: string) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
    w.$ = (sel: string) => w.document.querySelector(sel);
    w.$$ = (sel: string) => [...w.document.querySelectorAll(sel)];
    w.esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    w.ms = (n: unknown) => !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
    w.highlightCode = (t: string) => w.esc(t);
    w.req = async () => ({});
    w.toast = () => {};
    w.vizOnTheme = () => {}; // ui/viz-frame.js, loaded before traces in index.html but not in this bundle
    w.go = () => {};
    w.cmd = () => {};
    w.enter = {};
    w.current = "traces";
    w.apiBase = () => "";
    w.headers = () => ({});
    w.creds = () => ({});
  },
  resetScript: `
    traces.clear();
    trRowEls.clear();
    document.querySelector("#tlist").innerHTML = "";
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  `,
});

const SEED_ROW_KEY = "msg:trace-abc123:assistant";

// One expanded row with a real trace behind it, inspector rendered on the
// default "request" tab. `var` (not const) so the seed stays re-runnable.
// deno-lint-ignore no-explicit-any
function seedInspector(h: { run: (expr: string) => any }): void {
  h.run(`
    traces.set("trace-abc123", new Map([["s1", {
      id: "s1", parent: null, name: "chat.completions", start: 1000, end: 2000,
      status: "ok", events: [], attrs: {},
      io: {
        request: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
        response: JSON.stringify({ content: "hi back" }),
      },
    }]]));
    var __row = { key: "${SEED_ROW_KEY}", type: "assistant", label: "Assistant", descriptor: "hi back", traceId: "trace-abc123", spanId: null, start: 1000, seq: 1, error: false, durLabel: "1.00s" };
    var __wrap = trEl(trRowWrapHtml(__row));
    document.querySelector("#tlist").appendChild(__wrap);
    trRowEls.set(__row.key, __wrap);
    trRenderRowInspector(__row.key);
  `);
}

Deno.test({
  name: "inspector tabs: switching tabs keeps focus on the new tab button",
  ignore: !jsdomMod,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const h = await makeTracesDomHarness();
    try {
      seedInspector(h);
      const doc = h.w.document;
      const reqTab = doc.querySelector('[data-tr-tab="request"]');
      const respTab = doc.querySelector('[data-tr-tab="response"]');
      assert(reqTab && respTab, "request and response tabs render");
      reqTab.focus();
      eq(doc.activeElement, reqTab, "request tab focused before the switch");
      // A keyboard user tabs to the response tab, then activates it: focus
      // is on the response tab when the click handler rebuilds the inspector.
      respTab.focus();
      respTab.click();
      const newRespTab = doc.querySelector('[data-tr-tab="response"]');
      assert(newRespTab, "response tab still rendered after the switch");
      assert(newRespTab !== respTab, "tab button is a fresh node after the rebuild");
      eq(doc.activeElement, newRespTab, "focus restored to the new response tab button");
      eq((doc.activeElement as any).dataset.trTab, "response", "focused tab key is response");
      eq(newRespTab.getAttribute("aria-selected"), "true", "response tab selected after switch");
      assert(doc.activeElement !== doc.body, "focus is not left on <body>");
    } finally {
      h.close();
    }
  },
});

Deno.test({
  name: "inspector tabs: focused tab gone after rebuild falls back to the row header button",
  ignore: !jsdomMod,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const h = await makeTracesDomHarness();
    try {
      seedInspector(h);
      const doc = h.w.document;
      // Plant a focusable element carrying a tab key that no longer exists
      // after the rebuild — simulates a tab dropped from the tab set.
      h.run(`
        var __ghost = document.createElement("button");
        __ghost.type = "button";
        __ghost.dataset.trTab = "ghost-tab";
        __ghost.textContent = "ghost";
        document.querySelector(".tr-body").appendChild(__ghost);
        __ghost.focus();
      `);
      eq((doc.activeElement as any)?.dataset?.trTab, "ghost-tab", "ghost tab focused before rebuild");
      h.run(`trRenderRowInspector("${SEED_ROW_KEY}");`);
      const headerBtn = doc.querySelector(`[data-tr-row="${SEED_ROW_KEY}"]`);
      assert(headerBtn, "row header button exists");
      eq(doc.activeElement, headerBtn, "focus falls back to the row header button, never <body>");
      assert(doc.activeElement !== doc.body, "focus is not left on <body>");
    } finally {
      h.close();
    }
  },
});

// ---- trace view rework (2026-12-13): descriptors from internal data ----

Deno.test("descriptors: task tool row says 'add 3 pending Run checks and tests until clean' with op colour + notes", async () => {
  const api = await loadApi();
  const e = chatEntry({
    spans: [span({ io: chatIo("plan it", "") }),
      span({ id: "tool-1", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "task", id: "c1" },
        io: { request: JSON.stringify({ name: "task", arguments: { op: "add", id: 3, status: "pending", title: "Run checks and tests until clean", notes: "deno task check, then full suite" } }),
              response: JSON.stringify({ ok: true, result: { op: "add", added: { id: 3, status: "pending", title: "Run checks and tests until clean" } } }) } }),
      span({ id: "tool-2", parent: "s1", name: "tool", start: 1300, end: 1400, attrs: { name: "fs_list", id: "c2" },
        io: { request: JSON.stringify({ name: "fs_list", arguments: { path: "src/" } }),
              response: JSON.stringify({ ok: true, result: { dirs: ["a", "b"], files: ["x", "y", "z"] } }) } })],
  });
  const { rows } = api.trRowsForTrace(e);
  const task = rows.find((r: any) => r.label === "task");
  eq(task?.descriptor, "add 3 pending Run checks and tests until clean", "user's task example verbatim");
  eq(task?.opCls, "tl-op-ok", "add is colour-coded create-green");
  assert(String(task?.detail).includes("deno task check"), "notes ride in the detail panel");
  const html = api.trRowHtml(task!, false);
  assert(html.includes('class="tl-op tl-op-ok">add</span>'), `op coloured in row html: ${html}`);
  assert(!html.includes("tr-badge"), "tool row has no redundant badge; descriptor leads");
  const list = rows.find((r: any) => r.label === "fs_list");
  eq(list?.descriptor, "fs_list (src/) 2 folders, 3 files", "fs_list chat label with counts");
});

Deno.test("descriptors: user/assistant/thinking/error/event rows built from stored fields, never bare type names", async () => {
  const api = await loadApi();
  const io = {
    request: JSON.stringify({ model: "req-model", tools: [{}, {}], messages: [{ role: "system", content: "s" }, { role: "user", content: "fix the parser\nplease" }] }),
    response: JSON.stringify({ model: "vendor/model-x", provider: "prov-a", finish: "tool_calls", content: "On it — patching now.", reasoning_content: "First inspect the lexer.\nThen patch.", usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 }, tool_calls: [{ id: "c1", function: { name: "fs_read", arguments: "{}" } }] }),
  };
  const e = chatEntry({
    spans: [span({ io, attrs: { tuple: "vendor/model-x", ttft_ms: 250, attempts: 2, content_chars: 21, reasoning_chars: 34 } }),
      span({ id: "att-1", parent: "s1", name: "attempt", start: 1050, end: 1150, status: "error", attrs: { tuple: "vendor/model-y", error: "TimeoutError: upstream stalled" },
        events: [{ t: 1100, name: "checkpoint_saved", attrs: { seq: 7, reason: "stall" } }, { t: 1120, name: "first_token", attrs: {} }] })],
  });
  const { userRow, rows } = api.trRowsForTrace(e);
  eq(userRow?.descriptor, "fix the parser", "user row first-line preview");
  assert(String(userRow?.meta).includes("2 messages") && String(userRow?.meta).includes("2 tools offered"), `user meta counts: ${userRow?.meta}`);
  const asst = rows.find((r: any) => r.type === "assistant");
  eq(asst?.descriptor, "On it — patching now.", "assistant preview");
  eq(asst?.badge, "model-x", "assistant badge is the model, not a bare type");
  assert(String(asst?.meta).includes("140 tok") && String(asst?.meta).includes("finish tool_calls") && String(asst?.meta).includes("1 tool call"), `assistant meta: ${asst?.meta}`);
  const think = rows.find((r: any) => r.type === "thinking");
  eq(think?.descriptor, "First inspect the lexer.", "thinking preview from reasoning_content");
  assert(String(think?.detail).includes("Then patch."), "thinking detail is the full text");
  const err = rows.find((r: any) => r.type === "error");
  eq(err?.badge, "TimeoutError", "error class extracted");
  assert(String(err?.descriptor).includes("attempt (vendor/model-y)") && String(err?.descriptor).includes("upstream stalled"), `error descriptor: ${err?.descriptor}`);
  const ev = rows.find((r: any) => r.type === "event");
  assert(String(ev?.descriptor).startsWith("checkpoint saved") && String(ev?.descriptor).includes("seq=7"), `checkpoint event row: ${ev?.descriptor}`);
  assert(!rows.some((r: any) => r.descriptor.includes("first_token") || r.descriptor.includes("first token")), "routine events stay out of rows");
  for (const r of rows) assert(!["tool", "message", "task", "assistant", "thinking", "error", "event"].includes(r.descriptor.trim().toLowerCase()), `never a bare type name: ${r.descriptor}`);
});

Deno.test("descriptors: conversation + turn headers aggregate model/duration/tools/outcome; counts header math", async () => {
  const api = await loadApi();
  const g = api.trGroupTraces([chatEntry({
    spans: [span({ io: { request: JSON.stringify({ messages: [{ role: "user", content: "ship it" }] }), response: JSON.stringify({ model: "m/one", content: "done" }) }, attrs: { tuple: "m/one" } }),
      span({ id: "tool-1", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "fs_read", id: "c1" }, io: { request: JSON.stringify({ arguments: { path: "a.ts" } }), response: JSON.stringify({ ok: true, result: { lines: 9 } }) } })],
  })]);
  const grp = g.groups[0];
  eq(grp.descriptor, "ship it", "conversation descriptor is newest user preview");
  assert(String(grp.meta).includes("1 turn") && String(grp.meta).includes("1 tool") && String(grp.meta).includes("m/one"), `conversation meta: ${grp.meta}`);
  const turn = grp.turns[0];
  assert(String(turn.userRow?.meta).includes("m/one") && String(turn.userRow?.meta).includes("1.00s") && String(turn.userRow?.meta).includes("1 tool") && String(turn.userRow?.meta).includes("ok"), `turn header meta: ${turn.userRow?.meta}`);
  const c = api.trCounts([grp, g.other].filter((x: any) => x.turns.length));
  eq(c.conversations, 1, "counts conversations"); eq(c.turns, 1, "counts turns");
  eq(c.tools, 1, "counts tools"); eq(c.errors, 0, "counts errors");
});

Deno.test("filter: type + tool-name search narrow rows; old persisted shapes still describe themselves", async () => {
  const api = await loadApi();
  // Old persisted trace: choices[] wrapper, stringified tool arguments,
  // no session stamp on spans (list session only), no reasoning field.
  const old = entry({
    id: "t-old", session: "sess-old", start: 1000, seq: 1,
    spans: [span({ io: { request: JSON.stringify({ messages: [{ role: "user", content: "legacy ask" }] }),
      response: JSON.stringify({ model: "old/model", choices: [{ message: { content: "", tool_calls: [{ id: "c9", function: { name: "task", arguments: "{\"op\":\"add\",\"title\":\"Legacy task\"}" } }] }, finish_reason: "tool_calls" }] }) } }),
      span({ id: "tool-9", parent: "s1", name: "tool", start: 1100, end: 1200, attrs: { name: "task", id: "c9" },
        io: { request: JSON.stringify({ name: "task", arguments: "{\"op\":\"add\",\"id\":5,\"title\":\"Legacy task\"}" }),
              response: JSON.stringify({ ok: true, result: { added: { id: 5, status: "pending", title: "Legacy task" } } }) } })],
  });
  const g = api.trGroupTraces([old]);
  const rows = g.groups[0].turns[0].rows;
  eq(rows.find((r: any) => r.type === "tool")?.descriptor, "add 5 pending Legacy task", "old persisted tool row improves on reload");
  assert(String(rows[0].descriptor).includes("task"), "old assistant row names its calls");
  const toolsOnly = api.trFilterGroups(g, "", false, "tool");
  eq(toolsOnly.groups[0].turns[0].rows.length, 1, "type filter keeps only tool rows");
  eq(toolsOnly.groups[0].turns[0].rows[0].type, "tool", "kept row is the tool");
  const byToolName = api.trFilterGroups(g, "legacy task", false, "");
  eq(byToolName.groups.length, 1, "text search matches descriptor text");
  const noThinking = api.trFilterGroups(g, "", false, "thinking");
  eq(noThinking.groups.length, 0, "type with no rows drops the turn");
});

Deno.test("layout: trace list fills available height, dense 44px rows, no 42% split", async () => {
  const { traces, html } = await loadSources();
  const css = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url));
  assert(!css.includes("var(--trx-top, 42%)"), "42% split-pane height removed from dashboard.css");
  assert(css.includes(".trx-top { flex: 1 1 auto; min-height: 0; }"), "list flexes to full height");
  assert(html.includes('class="trx trx-full"') && html.includes("trx-fill"), "full-height classes on trace markup");
  assert(html.includes('id="trtype"'), "row-type filter in markup");
  assert(traces.includes("#v-traces .trx-top { flex: 1 1 auto; min-height: 0; }"), "injected full-height rule");
  assert(traces.includes("max-height: none; height: 100%"), "list height is the container, not a cap");
  assert(traces.includes(".tr-row-btn {") && traces.includes("min-height: 44px"), "44px tap targets");
  assert(traces.includes("@media (max-width: 640px)"), "mobile full-bleed rules");
  assert(traces.includes("data-tr-more") && traces.includes("trRenderLimit"), "incremental render with show-more");
  assert(traces.includes("conv ·") && traces.includes("trCounts"), "counts header wired");
  for (const f of ["ui/traces.js", "ui/traces-descriptors.js", "ui/traces-detail.js", "ui/traces-styles.js"]) {
    const st = await Deno.stat(new URL(`../${f}`, import.meta.url));
    assert(st.size < 24000, `${f} is ${st.size} B (24 KB cohesive ceiling)`);
  }
});

Deno.test({
  name: "jsdom render: grouped rows, counts header, full-height style, type filter",
  ignore: !jsdomMod,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const h = await makeTracesDomHarness();
    try {
      h.run(`
        traces.clear(); trMeta.clear(); trGroupEls.clear(); trTurnEls.clear(); trRowEls.clear();
        trLastStructureKey = null; trRenderLimit = 40;
        document.querySelector("#tlist").innerHTML = "";
        document.querySelector("#trfilter").value = "";
        document.querySelector("#terr").checked = false;
        document.querySelector("#trtype").value = "";
        var __io = { request: JSON.stringify({ messages: [{ role: "user", content: "fix the parser" }] }),
                     response: JSON.stringify({ model: "m/one", content: "patched", reasoning_content: "inspect first" }) };
        traces.set("trace-1", new Map([
          ["s1", { id: "s1", parent: null, name: "chat.completions", start: 1000, end: 2000, status: "ok", events: [], attrs: { tuple: "m/one" }, session: "sess-abcdef123456", io: __io }],
          ["tool-1", { id: "tool-1", parent: "s1", name: "tool", start: 1100, end: 1200, status: "ok", events: [], attrs: { name: "task", id: "c1" },
            io: { request: JSON.stringify({ name: "task", arguments: { op: "add", id: 3, status: "pending", title: "Run checks and tests until clean", notes: "full suite" } }),
                  response: JSON.stringify({ ok: true, result: { added: { id: 3, status: "pending", title: "Run checks and tests until clean" } } }) } }],
        ]));
        trSeqOfId.set("trace-1", 1);
        renderTraces();
      `);
      const doc = h.w.document;
      const text = doc.querySelector("#tlist")?.textContent ?? "";
      assert(text.includes("fix the parser"), "user preview rendered");
      assert(text.includes("add 3 pending Run checks and tests until clean"), `task descriptor rendered: ${text.slice(0, 300)}`);
      assert(text.includes("inspect first"), "thinking row rendered");
      assert(text.includes("1 turn") && text.includes("1 tool"), "conversation meta rendered");
      eq(doc.querySelector("#tcount")?.textContent, "1 conv · 1 turns · 1 tools · 0 errors · 4 rows", "counts header");
      const style = doc.querySelector("#tr-style")?.textContent ?? "";
      assert(style.includes("#v-traces .trx-top { flex: 1 1 auto"), "full-height style injected in DOM");
      assert(doc.querySelector(".trx-full") && doc.querySelector(".trx-fill"), "full-height layout classes present");
      // Type filter narrows to tool rows only.
      h.run(`document.querySelector("#trtype").value = "tool"; trLastStructureKey = null; renderTraces();`);
      const filtered = doc.querySelector("#tlist")?.textContent ?? "";
      assert(filtered.includes("add 3 pending"), "tool row survives type filter");
      assert(!filtered.includes("inspect first"), "thinking row filtered out");
    } finally {
      h.close();
    }
  },
});
