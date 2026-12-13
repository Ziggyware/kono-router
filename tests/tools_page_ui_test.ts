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

async function makePage() {
  const { JSDOM } = jsdom;
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  const css = await Deno.readTextFile(new URL("../ui/tools-page.css", import.meta.url));
  const start = html.indexOf('<section class="view" id="v-tools"');
  const section = html.slice(start, html.indexOf('id="v-traces"', start));
  const dom = new JSDOM(`<!doctype html><head><style>${css}</style></head><body>${section}</body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window, doc = w.document;
  const calls: Array<{ path: string; opts: any }> = [];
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
      return { data: TOOLS.map((t) => ({ ...t, disabled: disabled.has(t.name) })), skills: SKILLS, totals: { calls: 47 }, agent: {}, enabled: true };
    }
    if (path.endsWith("/disable")) { disabled.add(path.split("/")[3]); return { disabled: true, durable: true }; }
    if (path.endsWith("/enable")) { disabled.delete(path.split("/")[3]); return { disabled: false, durable: true }; }
    if (path === "/v1/tools/execute") return { results: [{ ok: true, ms: 4, result: { value: 444 } }] };
    throw new Error("unexpected " + path);
  };
  w.eval(await Deno.readTextFile(new URL("../ui/tools.js", import.meta.url)));
  await w.eval("loadTools()");
  return { w, doc, calls };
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
