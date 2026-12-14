// deno-lint-ignore-file no-explicit-any
// [ui] Tool-row descriptors: rows say WHAT happened — "add task (fix the
// parser…)", "fs_list (src/) 2 folders, 3 files" — never a bare tool name
// and never "Used fs_list". Descriptors are computed at render time from
// stored arguments/result, so persisted rows saved before descriptors
// existed describe themselves on reload with no migration. Exercised on
// a real jsdom document through paintTimeline (live slice), like
// tests/ui_dom_jsdom_test.ts.
import { loadJsdom } from "./jsdom_harness.ts";
import { readUiBundle } from "./ui_src.ts";

const jsdom = loadJsdom();

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
function eq(actual: unknown, expected: unknown, message = ""): void {
  if (actual !== expected) throw new Error(`${message} expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

const esc = (v: unknown) =>
  String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

async function loadTranscript(document: any, conv: any) {
  const slice = async (file: string, start: string, end?: string) => {
    const src = await Deno.readTextFile(new URL(`../ui/${file}`, import.meta.url));
    const a = src.indexOf(start);
    const b = end ? src.indexOf(end, a) : src.length;
    assert(a >= 0 && b > a, `${file} slice markers ${start}`);
    return src.slice(a, b);
  };
  const bundle = await readUiBundle("ui/chat-render.js");
  const t0 = bundle.indexOf("// ---- tool calls (nested under the response) ----");
  const t1 = bundle.indexOf("// ---- end tool descriptors ----", t0);
  assert(t0 > 0 && t1 > t0, "tool calls slice markers");
  const combined = [
    bundle.slice(t0, t1),
    await slice("chat-render-timeline.js", "// ---- transcript timeline ----"),
    await slice("chat-render-timeline-entries.js", "// ---- transcript timeline entries ----", "// ---- end transcript timeline entries ----"),
    await slice("chat-render-timeline-live.js", "// ---- incremental timeline rendering", "// ---- end transcript timeline ----"),
  ].join("\n");
  const ms = (n: unknown) => !Number.isFinite(n as number) ? "—" : (n as number) >= 1000 ? ((n as number) / 1000).toFixed(2) + "s" : (n as number).toFixed(0) + "ms";
  const fn = new Function(
    "document", "conv", "esc", "ms", "preferences", "textOf", "copyText", "performance", "tlEditInfoForRow",
    `${combined}; return { paintTimeline, toolDescriptor, tlCallLabel };`,
  );
  return fn(
    document, conv, esc, ms,
    { communicationLog: true, toolOutputChars: 4000 },
    (c: unknown) => typeof c === "string" ? c : "",
    async () => {}, { now: () => 0 }, () => null,
  ) as any;
}

function paint(api: any, document: any, m: any) {
  const article = document.createElement("article");
  article.innerHTML = '<div class="md"></div>';
  document.body.append(article);
  api.paintTimeline(article, m, 1);
  return article;
}
const labels = (article: any) =>
  [...article.querySelectorAll(".tl-call-btn .tl-lbl")].map((el: any) => el.textContent);
const blockLabels = (article: any) =>
  [...article.querySelectorAll(".tl-row-btn .tl-lbl")].map((el: any) => el.textContent);

testUi("tool labels: task add and fs_list counts describe what happened", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const m: any = {
    role: "assistant", content: "Working.",
    _m: {
      live: true,
      communications: [
        { seconds: 1, label: "Running tool round 1: task, fs_list" },
      ],
      executed: [
        {
          id: "c1", tool: "task", round: 1, ok: true, ms: 40,
          arguments: JSON.stringify({ op: "add", title: "fix the parser so nested calls survive" }),
          result: JSON.stringify({ op: "add", added: { id: "t9", title: "fix the parser so nested calls survive", status: "pending" }, next: "fix the parser so nested calls survive" }),
        },
        {
          id: "c2", tool: "fs_list", round: 1, ok: true, ms: 120,
          arguments: JSON.stringify({ path: "src/" }),
          result: JSON.stringify({
            prefix: "src", count: 3, total_files: 40,
            dirs: ["src/ui", "src/routes"],
            files: [{ path: "src/a.ts" }, { path: "src/ui/b.ts" }, { path: "src/routes/c.ts" }],
          }),
        },
      ],
    },
  };
  const api = await loadTranscript(document, { messages: [{ role: "user", content: "go" }, m] });
  const article = paint(api, document, m);
  eq(JSON.stringify(labels(article)), JSON.stringify([
    "add t9 pending fix the parser so nested calls survive",
    "fs_list (src/) 2 folders, 3 files",
  ]), "per-call descriptors");
  assert(!article.textContent.includes("Used "), "no 'Used X' anywhere");
});

testUi("tool labels: single-call round block label is the descriptor, not bare 'task'", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const m: any = {
    role: "assistant", content: "Working.",
    _m: {
      live: true,
      communications: [{ seconds: 1, label: "Running tool round 1: task" }],
      executed: [{
        id: "c1", tool: "task", round: 1, ok: true, ms: 40,
        arguments: JSON.stringify({ op: "add", title: "ship the descriptor fix" }),
        result: JSON.stringify({ op: "add", added: { id: "t1", title: "ship the descriptor fix", status: "pending" } }),
      }],
    },
  };
  const api = await loadTranscript(document, { messages: [{ role: "user", content: "go" }, m] });
  const article = paint(api, document, m);
  eq(blockLabels(article)[0], "add t1 pending ship the descriptor fix", "block label describes the call");
  eq(labels(article)[0], "add t1 pending ship the descriptor fix", "call label describes the call");
});

testUi("tool labels: errors ride in the descriptor", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const m: any = {
    role: "assistant", content: "Working.",
    _m: {
      live: true,
      communications: [{ seconds: 1, label: "Running tool round 1: fs_read" }],
      executed: [{
        id: "c1", tool: "fs_read", round: 1, ok: false, ms: 30, status: "failed",
        arguments: JSON.stringify({ path: "missing.ts" }),
        error: "no such file: missing.ts",
        result: JSON.stringify({ error: "no such file: missing.ts" }),
      }],
    },
  };
  const api = await loadTranscript(document, { messages: [{ role: "user", content: "go" }, m] });
  const article = paint(api, document, m);
  eq(labels(article)[0], "fs_read (missing.ts) error: no such file: missing.ts", "error descriptor");
});

testUi("tool labels: unknown tool fallback is descriptive, never bare name or 'Used X'", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const api = await loadTranscript(document, { messages: [] });
  eq(
    api.toolDescriptor({
      name: "mystery_tool", ok: true,
      request: JSON.stringify({ query: "where is the parser", depth: 2 }),
      response: JSON.stringify({ count: 7 }),
    }),
    "mystery_tool (where is the parser) 7 results",
    "fallback: name + key arg + result count",
  );
  eq(
    api.toolDescriptor({ name: "mystery_tool", ok: true, request: "{}", response: "" }),
    "mystery_tool (done)",
    "fallback with nothing stored still states completion",
  );
  eq(
    api.toolDescriptor({ name: "fs_grep", ok: true, request: JSON.stringify({ pattern: "tlCallLabel" }), response: JSON.stringify({ count: 3, matches: [{ path: "a.js" }, { path: "a.js" }, { path: "b.js" }] }) }),
    "fs_grep (tlCallLabel) 3 matches in 2 files",
    "grep descriptor counts matches and files",
  );
  const long = api.toolDescriptor({
    name: "task", ok: true,
    request: JSON.stringify({ op: "add", title: "x".repeat(200) }),
    response: "{}",
  });
  assert(long.startsWith("add pending ") && long.endsWith("…") && long.length < 90, `long title truncated: ${long}`);
});

testUi("tool labels: old persisted row (timing-only executed + tool_calls join) describes itself", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  // Shape saved by older builds: executed carries id/ms/ok/round only;
  // name/arguments live on m.tool_calls, result on the role:"tool" turn.
  const m: any = {
    role: "assistant", content: "Done.",
    tool_calls: [
      { id: "old1", type: "function", function: { name: "fs_list", arguments: '{"path":"ui/"}' } },
      { id: "old2", type: "function", function: { name: "task", arguments: '{"op":"add","title":"old saved task"}' } },
    ],
    _m: {
      communications: [{ seconds: 1, label: "Running tool round 1: fs_list, task" }],
      executed: [
        { id: "old1", round: 1, ok: true, ms: 90 },
        { id: "old2", round: 1, ok: true, ms: 35 },
      ],
    },
  };
  const conv = {
    messages: [
      { role: "user", content: "go" }, m,
      {
        role: "tool", tool_call_id: "old1", name: "fs_list",
        content: JSON.stringify({ prefix: "ui", count: 2, dirs: ["ui/chat"], files: [{ path: "ui/a.js" }, { path: "ui/chat/b.js" }] }),
      },
      {
        role: "tool", tool_call_id: "old2", name: "task",
        content: JSON.stringify({ op: "add", added: { id: "t0", title: "old saved task", status: "pending" } }),
      },
    ],
  };
  const api = await loadTranscript(document, conv);
  const article = paint(api, document, m);
  eq(JSON.stringify(labels(article)), JSON.stringify([
    "fs_list (ui/) 1 folder, 2 files",
    "add t0 pending old saved task",
  ]), "persisted rows improve on reload, no migration");
});

testUi("tool labels: task row is `add 3 pending <title>` with green op and notes panel", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const m: any = {
    role: "assistant", content: "Working.",
    _m: {
      live: true,
      communications: [{ seconds: 1, label: "Running tool round 1: task" }],
      executed: [{
        id: "c1", tool: "task", round: 1, ok: true, ms: 40,
        arguments: JSON.stringify({ op: "add", id: "3", title: "Run checks and tests until clean", status: "pending", notes: "ws_check + app_test all; fix any errors." }),
        result: JSON.stringify({ op: "add", added: { id: "3", title: "Run checks and tests until clean", status: "pending" } }),
      }],
    },
  };
  const api = await loadTranscript(document, { messages: [{ role: "user", content: "go" }, m] });
  const article = paint(api, document, m);
  eq(labels(article)[0], "add 3 pending Run checks and tests until clean", "row text: op id status title");
  const opSpan = article.querySelector(".tl-call-btn .tl-op");
  assert(opSpan, "op span rendered");
  eq(opSpan.textContent, "add", "op text");
  assert(opSpan.classList.contains("tl-op-ok"), "add is green (tl-op-ok)");
  // Expand affordance: chevron present; notes panel in the expanded body.
  assert(article.querySelector(".tl-call-btn .tl-chev"), "expand chevron present");
  const notes = article.querySelector('[data-tl-panel="detail"]');
  assert(notes, "detail panel rendered in expanded body");
  assert(notes.textContent.includes("NOTES"), "notes panel title");
  assert(notes.textContent.includes("ws_check + app_test all; fix any errors."), "notes text shown on expand");
  // Other ops get distinct semantic colours.
  eq(api.toolDescriptor({ name: "task", ok: true, request: JSON.stringify({ op: "update", id: "3", status: "done", title: "Run checks" }), response: "{}" }),
    "update 3 done Run checks", "update row format");
  eq(api.toolDescriptor({ name: "task", ok: true, request: JSON.stringify({ op: "clear" }), response: JSON.stringify({ op: "clear", cleared: 4, remaining: 1 }) }),
    "clear 4 tasks cleared", "clear row format");
});
