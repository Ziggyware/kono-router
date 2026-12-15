// [ui] Tools page (2026-12-13 cleanup): one grouped list, search,
// All/Used/Unused/Off chips, tap-to-expand detail, run, disable/enable.
// Real index.html section + real ui/tools.js on a jsdom document; only
// the network (req) and shell helpers are stubbed.
// deno-lint-ignore-file no-explicit-any
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

const TOOLS = [
  { name: "calculate", kind: "compute", description: "Evaluates math", parameters: { type: "object", properties: { expression: { type: "string", description: "expr" } }, required: ["expression"] } },
  { name: "web_fetch", kind: "web", description: "Fetch a URL", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  { name: "fs_read", kind: "system", description: "Read a file", disabled: true, parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "memory_recall", kind: "memory", description: "Recall memories", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
];
const SKILLS = {
  calculate: { calls: 42, errors: 2, success_rate: 0.95, p50_ms: 3, p95_ms: 9, top_errors: [{ code: "BAD_EXPR", count: 2 }], last_error: "boom" },
  web_fetch: { calls: 5, errors: 0, success_rate: 1, p50_ms: 100, p95_ms: 300, top_errors: [], last_error: null },
};

async function makePage(extraTools: any[] = []) {
  const { JSDOM } = jsdom;
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const css = await Deno.readTextFile(new URL("../ui/tools-page.css", import.meta.url));
  const start = html.indexOf('<section class="view" id="v-tools"');
  const section = html.slice(start, html.indexOf('id="v-traces"', start));
  const dom = new JSDOM(`<!doctype html><head><style>${css}</style></head><body>${section}</body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  const calls: Array<{ path: string; opts: any }> = [];
  const workspace = new Map<string, string>();
  const opened: string[] = [];
  const staged: string[] = [];
  let disabled = new Set(["fs_read"]);
  w.$ = (s: string) => doc.querySelector(s);
  w.$$ = (s: string) => [...doc.querySelectorAll(s)];
  w.esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  w.ms = (n: number) => Number.isFinite(n) ? n.toFixed(0) + "ms" : "—";
  w.toast = () => {};
  w.enter = {};
  w.req = async (path: string, opts: any = {}) => {
    calls.push({ path, opts });
    if (path.startsWith("/v1/tools?")) {
      return { data: [...TOOLS, ...extraTools].map((t) => ({ ...t, disabled: disabled.has(t.name) })), skills: SKILLS, totals: { calls: 47 }, agent: {}, enabled: true };
    }
    if (path.endsWith("/disable")) { disabled.add(path.split("/")[3]); return { disabled: true, durable: true }; }
    if (path.endsWith("/enable")) { disabled.delete(path.split("/")[3]); return { disabled: false, durable: true }; }
    if (path === "/v1/tools/execute") return { results: [{ ok: true, ms: 4, result: { value: 444 } }] };
    const sourceMatch = path.match(/^\/v1\/tools\/([a-z0-9_]+)\/source$/);
    if (sourceMatch && opts.method === "PUT") return { ok: true, tool: sourceMatch[1], updated_at: 123 };
    if (sourceMatch) {
      const name = sourceMatch[1];
      const dynamic = extraTools.some((t) => t.name === name && t.dynamic);
      return dynamic
        ? { tool: name, dynamic: true, editable: true, language: "javascript", source: "return { value: 1 };", path: null, start_line: null, end_line: null, workspace_path: `tools/${name}.tool.js`, namespace: "shared", updated_at: 100, definition: { name, description: "Forged probe", parameters: { type: "object", properties: {} }, kind: "compute" }, note: "Forged tool body." }
        : { tool: name, dynamic: false, editable: false, language: "typescript", source: `{ name: "${name}", run: () => 1 }`, path: "toolbox/calc.ts", start_line: 10, end_line: 20, workspace_path: `tools/${name}.tool.ts`, namespace: "shared", updated_at: null, definition: null, note: "Built-in definition." };
    }
    throw new Error("unexpected " + path);
  };
  w.wsExec = async (name: string, args: any) => {
    calls.push({ path: "wsExec:" + name, opts: { body: args } });
    if (name === "fs_write") { workspace.set(args.path, args.content); return { path: args.path, bytes: args.content.length }; }
    throw new Error("unexpected wsExec " + name);
  };
  w.wsReadFull = async (path: string) => {
    if (!workspace.has(path)) throw new Error(`no such file: ${path}`);
    return { content: workspace.get(path) };
  };
  w.openWorkspace = (path: string) => opened.push(path);
  w.stagePrompt = (text: string) => staged.push(text);
  w.eval(await Deno.readTextFile(new URL("../ui/tools.js", import.meta.url)));
  w.eval(await Deno.readTextFile(new URL("../ui/tools-source.js", import.meta.url)));
  await w.eval("loadTools()");
  return { w, doc, calls, workspace, opened, staged };
}
const rows = (doc: any) => [...doc.querySelectorAll(".tp-row")].map((r: any) => r.dataset.tool);

testUi("tools page: grouped rows, usage, OFF state, summary", async () => {
  const { doc } = await makePage();
  assert(JSON.stringify(rows(doc)) === JSON.stringify(["calculate", "fs_read", "web_fetch", "memory_recall"]),
    "grouped rows, got " + rows(doc));
  assert(doc.querySelector("#tp-sum").textContent.includes("4 tools · 2 used · 1 off · 47 calls"), "summary line");
  const off = doc.querySelector('[data-tool="fs_read"]');
  assert(off.classList.contains("is-off") && off.querySelector(".tp-state").textContent === "OFF", "disabled tool visible and marked OFF");
  assert(doc.querySelector('[data-tool="calculate"] .tp-calls').textContent === "42", "usage count on row");
  assert(doc.querySelectorAll(".tp-group").length === 4, "group headers");
  const head = doc.querySelector(".tp-head");
  assert(doc.defaultView.getComputedStyle(head).minHeight === "52px", "44px+ row target from real CSS");
});

testUi("tools page: search and Used/Unused/Off chips filter", async () => {
  const { w, doc } = await makePage();
  const q = doc.querySelector("#tp-q");
  q.value = "fetch";
  q.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert(JSON.stringify(rows(doc)) === '["web_fetch"]', "search filters, got " + rows(doc));
  q.value = "";
  q.dispatchEvent(new w.Event("input", { bubbles: true }));
  doc.querySelector('[data-f="unused"]').click();
  assert(JSON.stringify(rows(doc)) === JSON.stringify(["fs_read", "memory_recall"]), "unused chip, got " + rows(doc));
  doc.querySelector('[data-f="off"]').click();
  assert(JSON.stringify(rows(doc)) === '["fs_read"]', "off chip shows disabled for re-enable");
  doc.querySelector('[data-f="used"]').click();
  assert(JSON.stringify(rows(doc)) === JSON.stringify(["calculate", "web_fetch"]), "used chip, got " + rows(doc));
});

testUi("tools page: expand shows stats, errors, params; run keeps output", async () => {
  const { doc, calls } = await makePage();
  doc.querySelector('[data-tool="calculate"] .tp-head').click();
  const detail = doc.querySelector('[data-detail="calculate"]');
  assert(detail, "detail expands inline");
  assert(detail.textContent.includes("42 calls") && detail.textContent.includes("95% ok"), "stats line");
  assert(detail.textContent.includes("BAD_EXPR ×2") && detail.textContent.includes("last: boom"), "errors shown");
  assert(detail.textContent.includes("expression*"), "required param marked");
  detail.querySelector('[data-act="run"]').click();
  await new Promise((r) => setTimeout(r, 30));
  const exec = calls.find((c) => c.path === "/v1/tools/execute");
  assert(exec && exec.opts.body.name === "calculate", "execute posted");
  const out = doc.querySelector('[data-tool="calculate"] .tp-out');
  assert(!out.hidden && out.textContent.includes("444"), "output survives usage refresh");
});

testUi("tools page: disable and re-enable round-trip", async () => {
  const { doc, calls } = await makePage();
  doc.querySelector('[data-tool="web_fetch"] .tp-head').click();
  doc.querySelector('[data-tool="web_fetch"] [data-act="toggle"]').click();
  await new Promise((r) => setTimeout(r, 30));
  assert(calls.some((c) => c.path === "/v1/tools/web_fetch/disable"), "disable posted");
  assert(doc.querySelector('[data-tool="web_fetch"] .tp-state').textContent === "OFF", "row now OFF, still visible");
  doc.querySelector('[data-tool="web_fetch"] [data-act="toggle"]').click();
  await new Promise((r) => setTimeout(r, 30));
  assert(calls.some((c) => c.path === "/v1/tools/web_fetch/enable"), "enable posted");
  assert(doc.querySelector('[data-tool="web_fetch"] .tp-state').textContent === "ON", "row back ON");
});

testUi("tools page: source shows, Save tool writes workspace, chat/workspace handoff", async () => {
  const { w, doc, workspace, opened, staged } = await makePage();
  doc.querySelector('[data-tool="calculate"] .tp-head').click();
  await new Promise((r) => setTimeout(r, 20));
  const source = doc.querySelector('[data-tool="calculate"] .tp-source');
  assert(source && source.value.includes('name: "calculate"'), "built-in source shown");
  const save = doc.querySelector('[data-tool="calculate"] [data-act="save-tool"]');
  assert(save && save.textContent.trim() === "Save tool" && !save.disabled, "Save tool button present and enabled");
  source.value = '{ name: "calculate", run: () => 2 }';
  source.dispatchEvent(new w.Event("input", { bubbles: true }));
  save.click();
  await new Promise((r) => setTimeout(r, 20));
  const saved = workspace.get("tools/calculate.tool.ts") ?? "";
  assert(saved.includes("KONO tool source: calculate") && saved.includes("run: () => 2"), "Save tool wrote edited workspace copy");
  assert(doc.querySelector('[data-tool="calculate"] .tp-source-stat').textContent.includes("saved workspace copy"), "save status honest for built-in");
  doc.querySelector('[data-tool="calculate"] [data-act="open-workspace"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert(JSON.stringify(opened) === '["tools/calculate.tool.ts"]', "opened in workspace editor");
  workspace.set("tools/calculate.tool.ts", "// KONO tool source: calculate (built-in snapshot)\n// Origin: toolbox/calc.ts:10-20\n\n{ name: \"calculate\", run: () => 3 }\n");
  doc.querySelector('[data-tool="calculate"] [data-act="load-workspace"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert(doc.querySelector('[data-tool="calculate"] .tp-source').value.includes("run: () => 3"), "workspace copy loaded back");
  doc.querySelector('[data-tool="calculate"] [data-act="edit-chat"]').click();
  await new Promise((r) => setTimeout(r, 20));
  assert(staged.length === 1 && staged[0].includes("tools/calculate.tool.ts") && staged[0].includes("[describe the change]"), "chat edit prompt staged");
});

testUi("tools page: forged Save tool applies live via PUT and writes workspace body", async () => {
  const forged = { name: "forged_probe", kind: "compute", dynamic: true, description: "Forged probe", parameters: { type: "object", properties: {} } };
  const { w, doc, calls, workspace } = await makePage([forged]);
  doc.querySelector('[data-tool="forged_probe"] .tp-head').click();
  await new Promise((r) => setTimeout(r, 20));
  const source = doc.querySelector('[data-tool="forged_probe"] .tp-source');
  assert(source.value.includes("value: 1"), "forged body shown");
  source.value = "return { value: 42 };";
  source.dispatchEvent(new w.Event("input", { bubbles: true }));
  doc.querySelector('[data-tool="forged_probe"] [data-act="save-tool"]').click();
  await new Promise((r) => setTimeout(r, 30));
  const put = calls.find((c) => c.path === "/v1/tools/forged_probe/source" && c.opts.method === "PUT");
  assert(put && put.opts.body.code === "return { value: 42 };", "Save tool PUT the edited body");
  assert((workspace.get("tools/forged_probe.tool.js") ?? "").includes("KONO tool body"), "workspace copy has body marker");
  assert(doc.querySelector('[data-tool="forged_probe"] .tp-source-stat').textContent.includes("saved live"), "live save status");
});
