// Packet H: tool rows show everything — name, parameters, duration,
// result, error, and the model's thinking — for live AND saved runs.
// Root cause of the 2026-12-13 screenshot ("· Call ✓", "(no arguments)",
// "Response unavailable for this saved call."): persistence kept only a
// timing summary of executed calls and the renderer joined by id to
// m.tool_calls / role:"tool" messages, which router-executed rounds
// never enter. These tests pin the full-record round-trip and the
// honest legacy reconstruction, through the real UI slices.
import { readUiBundle } from "./ui_src.ts";
import { toolRoundDisplay } from "../routes/chat/tool-display.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

type Msg = Record<string, any>;

function loadPersistence(source: string, conv: { messages: unknown[]; savedAt?: number }) {
  const store = { get: (_k: string, d: unknown) => d, set: () => true };
  return new Function(
    "conv", "store", "addEventListener", "document", "setTimeout", "clearTimeout", "fetch",
    "toast", "apiBase", "headers", "req", "renderThread", "updateModelHint", "sessionId",
    "messageCreated", "netNote",
    `${source}\n; return { persistedConv, restoreTimelines };`,
  )(
    conv, store, () => {}, { addEventListener: () => {} }, () => 0, () => {},
    async () => { throw new Error("no fetch"); },
    () => {}, () => "", () => ({}), async () => { throw new Error("no req"); },
    () => {}, () => {}, () => "test-session",
    (m: Msg) => (typeof m?._m?.created === "number" ? m._m.created : null),
    (e: unknown) => String(e),
  ) as { persistedConv: () => { messages: Msg[] }; restoreTimelines: (m: unknown) => unknown };
}

async function loadRender(conv: { messages: unknown[] }) {
  const bundle = await readUiBundle("ui/chat-render.js");
  const slice = (a: string, b: string) => {
    const i = bundle.indexOf(a), j = bundle.indexOf(b, i);
    assert(i > 0 && j > i, `slice markers missing: ${a}`);
    return bundle.slice(i, j);
  };
  const combined = [
    slice("// ---- tool calls (nested under the response) ----", "// ---- end tool descriptors ----"),
    slice("// ---- timeline diff ----", "// ---- end timeline diff ----"),
    slice("// ---- transcript timeline ----", "// ---- end transcript timeline ----"),
  ].join("\n");
  const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const ms = (n: unknown) => Number.isFinite(n as number) ? `${n}ms` : "—";
  const textOf = (c: unknown) => typeof c === "string" ? c : "";
  return new Function("conv", "esc", "ms", "textOf", "preferences", "highlightCode",
    `${combined}; return { toolRowsFor, toolSectionHtml, timelineHtml };`,
  )(conv, esc, ms, textOf, {}, (code: string) => esc(code)) as {
    toolRowsFor: (m: unknown, i: number) => Msg[];
    toolSectionHtml: (m: unknown, i: number, prefs: Msg) => string;
    timelineHtml: (m: unknown, i: number, prefs: Msg) => string;
  };
}

const PREFS = { communicationLog: true, toolOutputChars: 4000 };

/** A live turn as the stream leaves it: router rounds only in _m.executed. */
function liveTurn(): Msg {
  return {
    role: "assistant",
    content: "Done.",
    reasoning_content: "final round thinking",
    _m: {
      communications: [{ label: "Running tool round 1: fs_read, fs_write", seconds: 1 }],
      executed: [
        { id: "c1", name: "fs_read", tool: "fs_read", round: 1, ok: true, ms: 1234, status: "completed", arguments: '{"path":"a.ts"}', result: "file text here", thinking: "I should read a.ts first", assistant_content: "Reading it now." },
        { id: "c2", name: "fs_write", tool: "fs_write", round: 1, ok: false, ms: 56, status: "failed", arguments: '{"path":"b.ts","content":"hi"}', result: '{"error":"disk full"}', error: "disk full", code: "ENOSPC" },
      ],
    },
  };
}

Deno.test("packet H: checkpoint round-trip keeps all six fields incl. error and thinking", async () => {
  const src = await readUiBundle("ui/chat-persistence");
  const conv = { messages: [{ role: "user", content: "go" }, liveTurn()], savedAt: 0 };
  const saved = loadPersistence(src, conv).persistedConv();
  const am = saved.messages[1];
  eq(am.reasoning_content, "final round thinking", "final-round thinking persists");
  const exec = am._m.timeline.executed as Msg[];
  eq(exec.length, 2);
  eq([exec[0].name, exec[0].ms, exec[0].arguments, exec[0].result, exec[0].thinking].join("|"),
    'fs_read|1234|{"path":"a.ts"}|file text here|I should read a.ts first', "name/ms/params/result/thinking intact");
  eq([exec[1].name, exec[1].ms, exec[1].error, exec[1].code].join("|"), "fs_write|56|disk full|ENOSPC", "error intact");
  // Load into a fresh conversation (boot hydration) and re-save: identical.
  const loaded = JSON.parse(JSON.stringify(saved.messages)) as Msg[];
  const api2 = loadPersistence(src, { messages: loaded, savedAt: 0 });
  // Boot hydration in loadPersistence already restored _m.executed.
  api2.restoreTimelines(loaded);
  eq(JSON.stringify(loaded[1]._m.executed), JSON.stringify(exec), "restore puts the full record back");
  eq(JSON.stringify(api2.persistedConv().messages[1]._m.timeline), JSON.stringify(am._m.timeline), "save→load→save idempotent");
});

Deno.test("packet H: saved run renders name, parameters, duration, result, error, thinking", async () => {
  const src = await readUiBundle("ui/chat-persistence");
  const saved = loadPersistence(src, { messages: [liveTurn()], savedAt: 0 }).persistedConv();
  const loaded = JSON.parse(JSON.stringify(saved.messages)) as Msg[];
  loadPersistence(src, { messages: loaded, savedAt: 0 }).restoreTimelines(loaded);
  const api = await loadRender({ messages: loaded });
  const html = api.timelineHtml(loaded[0], 0, PREFS);
  for (const want of ["fs_read (a.ts)", "fs_write (b.ts) error: disk full", "THINKING", "I should read a.ts first",
    "PARAMETERS", "&quot;path&quot;: &quot;a.ts&quot;", "RESULT", "file text here",
    "ERROR", "disk full", "1234 ms", "56 ms", "1s"]) {
    assert(html.includes(want), `saved timeline shows ${want}`);
  }
  assert(!html.includes("(no arguments)"), "no fake empty parameters");
  assert(!html.includes("Response unavailable"), "no fake unavailable result");
  assert(!/>Call</.test(html) && !html.includes("Used "), "no generic call row");
  assert(html.includes("tl-error"), "error panel carries semantic class");
  // The fallback section (timeline off) shows the same six fields.
  const legacy = api.toolSectionHtml(loaded[0], 0, {});
  for (const want of ["fs_read", "thinking", "I should read a.ts first", "parameters", "result", "error", "disk full", "1234 ms"]) {
    assert(legacy.includes(want), `fallback section shows ${want}`);
  }
  assert(!legacy.includes("(no arguments)") && !legacy.includes("Response unavailable"), "fallback has no fake boxes");
});

Deno.test("packet H: legacy timing-only rows reconstruct from tool_calls + tool results", async () => {
  const m: Msg = {
    role: "assistant", content: "done",
    tool_calls: [{ id: "c1", type: "function", function: { name: "fs_read", arguments: '{"path":"old.ts"}' } }],
    _m: {
      communications: [{ label: "Running tool round 1: fs_read", seconds: 0 }],
      executed: [{ id: "c1", ms: 2500, ok: true, status: "completed", round: 1 }],
    },
  };
  const messages = [m, { role: "tool", tool_call_id: "c1", name: "fs_read", content: "old file text" }];
  const api = await loadRender({ messages });
  const html = api.timelineHtml(m, 0, PREFS);
  assert(html.includes("fs_read (old.ts)") && html.includes("old file text"), "descriptor/params/result reconstructed");
  assert(html.includes("2500 ms"), "duration from the timing summary");
  assert(!html.includes("Not saved for this call"), "nothing missing after reconstruction");
});

Deno.test("packet H: legacy rows with nothing to reconstruct get one honest line, no fake boxes", async () => {
  const m: Msg = {
    role: "assistant", content: "done",
    _m: {
      communications: [{ label: "Running tool round 1: fs_read", seconds: 0 }],
      executed: [{ id: "gone", ms: 900, ok: true, status: "completed", round: 1 }],
    },
  };
  const api = await loadRender({ messages: [m] });
  const html = api.timelineHtml(m, 0, PREFS);
  assert(html.includes("Tool call (name not saved)"), "honest label, never generic Call");
  assert(html.includes("Not saved for this call: tool name, parameters, result."), "one honest line");
  assert(html.includes("900 ms"), "known duration still shown");
  assert(!html.includes("PARAMETERS") && !html.includes("RESULT"), "no fake panels");
  assert(!html.includes("(no arguments)") && !html.includes("Response unavailable"), "screenshot strings are gone");
  const legacy = api.toolSectionHtml(m, 0, {});
  assert(legacy.includes("Not saved for this call: tool name, parameters, result."), "fallback agrees");
  assert(!legacy.includes("(no arguments)") && !legacy.includes("Response unavailable"), "fallback screenshot strings gone");
});

Deno.test("packet H: server display rows carry the round's thinking", () => {
  const outcome = {
    loop: true,
    messages: [{ role: "tool", tool_call_id: "c1", name: "fs_read", content: "text" }],
    executed: [{ id: "c1", name: "fs_read", ok: true, ms: 5, repaired: false }],
  } as never;
  const rows = toolRoundDisplay(outcome, [{ id: "c1", function: { name: "fs_read", arguments: '{"path":"a.ts"}' } }], "interim words", "round thinking");
  eq((rows[0] as Msg).thinking, "round thinking", "thinking attached to first call");
  eq((rows[0] as Msg).assistant_content, "interim words");
  eq((rows[0] as Msg).arguments, '{"path":"a.ts"}');
});
