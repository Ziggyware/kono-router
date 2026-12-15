// deno-lint-ignore-file no-explicit-any
/** Workspace auto-fix browser regressions, executed against the REAL classic UI
 *  scripts (36 slices in index.html order) inside JSDOM + node:vm, backed by the
 *  real project checker and real sucrase transpiler.
 *
 *  jsdom is a devDependency: run `deno install` first (see tests/jsdom_harness.ts).
 */
import { loadJsdom } from "./jsdom_harness.ts";
import vm from "node:vm";
import { TextDecoder, TextEncoder } from "node:util";
import { transform } from "sucrase";
import { checkProject } from "../toolbox/check.ts";
import { contentId } from "../toolbox/util.ts";
import { uiScriptOrder } from "./ui_src.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = async (s: string) => {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
};

const jsdom = loadJsdom();

const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
const ORDER = uiScriptOrder(html).filter((p) => !/\/(viz|catalog-harvester|lanes|tools-|community|traces|learning|ops|architect|plugins|media|boot)/.test(p));
const SOURCES = new Map(await Promise.all(ORDER.map(async (p) => [p, await Deno.readTextFile(new URL(`../${p}`, import.meta.url))] as const)));

interface Harness {
  dom: any;
  ctx: any;
  files: Map<string, string>;
  reports: any[];
  chats: any[];
  toasts: string[];
  takeQueue: any[];
  checkDelay: number;
  failAssemble: boolean;
  run: (expr: string) => any;
  close: () => void;
}

async function makeHarness(initial: Record<string, string> = {}): Promise<Harness> {
  const { JSDOM } = jsdom;
  const dom = new JSDOM(html, { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  const files = new Map(Object.entries(initial));
  let version = 1;
  let sig = "";
  const computeSig = async () => {
    const entries = [...files.entries()].sort(([a], [b]) => a.localeCompare(b));
    sig = (await sha(JSON.stringify(entries))).slice(0, 16);
  };
  await computeSig();
  w.TextEncoder = TextEncoder;
  w.TextDecoder = TextDecoder;
  w.Response = globalThis.Response;
  w.Request = globalThis.Request;
  w.Headers = globalThis.Headers;
  w.AbortController = globalThis.AbortController;
  w.AbortSignal = globalThis.AbortSignal;
  w.ReadableStream = globalThis.ReadableStream;
  w.WritableStream = globalThis.WritableStream;
  w.TransformStream = globalThis.TransformStream;
  w.TextDecoderStream = globalThis.TextDecoderStream;
  w.TextEncoderStream = globalThis.TextEncoderStream;
  w.Blob = globalThis.Blob;
  w.File = globalThis.File;
  w.structuredClone = globalThis.structuredClone;
  if (typeof w.URL.createObjectURL !== "function") w.URL.createObjectURL = () => "blob:jsdom-stub";
  if (typeof w.URL.revokeObjectURL !== "function") w.URL.revokeObjectURL = () => {};
  // jsdom's crypto has randomUUID but no subtle; wsReadFull verifies the
  // contentId via crypto.subtle.digest, so require subtle too.
  if (!w.crypto?.randomUUID || !w.crypto?.subtle) Object.defineProperty(w, "crypto", { value: globalThis.crypto, configurable: true });
  w.matchMedia = (q: string) => ({ matches: /max-width:\s*899px/.test(q) ? Boolean(w.__mobile) : false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.Element.prototype.scrollIntoView = function () {};
  w.CSS = w.CSS || {};
  w.CSS.escape = (s: string) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
  w.__SBX_TRANSPILER__ = (code: string, opts: any) => {
    const transforms: any[] = [];
    if (opts.ts) transforms.push("typescript");
    if (opts.jsx) transforms.push("jsx");
    return transform(code, { transforms, production: true, filePath: opts.name || "block", ...(opts.automatic ? { jsxRuntime: "automatic" } : {}) }).code;
  };

  const h: Harness = { dom, ctx: null, files, reports: [], chats: [], toasts: [], takeQueue: [], checkDelay: 0, failAssemble: false, run: (e) => vm.runInContext(e, ctx), close: async () => { await sleep(60); dom.window.close(); } };

  const toolCall = async (name: string, args: any): Promise<any> => {
    switch (name) {
      case "fs_list":
        return {
          sig,
          files: await Promise.all([...files.entries()].map(async ([path, content]) => ({ path, bytes: new TextEncoder().encode(content).length, sha256: await sha(content), mtime: version, lines: content.split("\n").length, mime: path.endsWith(".html") ? "text/html" : path.endsWith(".css") ? "text/css" : "text/javascript" }))),
        };
      case "fs_read": {
        const content = files.get(args.path);
        if (content === undefined) return { ok: false, error: "not found" };
        // Mirror the real fs_read (toolbox/files/read.ts): wsReadFull requires
        // the paged base64 protocol — bytes/sha256(contentId)/encoding/
        // start_byte/end_byte/range_bytes/next_byte_offset/truncated.
        const bytes = new TextEncoder().encode(content);
        const sha256 = await contentId(bytes);
        if (args.expect_sha256 && args.expect_sha256 !== sha256) return { ok: false, error: "changed since read" };
        if (args.byte_offset !== undefined) {
          const start = Math.min(args.byte_offset, bytes.length);
          const end = Math.min(bytes.length, start + (args.byte_length ?? 16384));
          let raw = "";
          for (const b of bytes.subarray(start, end)) raw += String.fromCharCode(b);
          return { path: args.path, bytes: bytes.length, sha256, binary: false, mime: "text/plain", encoding: "base64", content: btoa(raw), start_byte: start, end_byte: end, range_bytes: end - start, next_byte_offset: end < bytes.length ? end : null, truncated: end < bytes.length };
        }
        return { path: args.path, content, bytes: bytes.length, truncated: false, sha256, mime: "text/plain" };
      }
      case "fs_write":
        files.set(args.path, String(args.content ?? "")); version++; await computeSig();
        return { path: args.path, sha256: await sha(String(args.content ?? "")), sig };
      case "ws_check": {
        if (h.checkDelay) await sleep(h.checkDelay);
        const res = await checkProject(new Map(files), { semantic: true });
        return { ok: !res.diagnostics.some((d) => d.severity === "error"), sig, entry: res.entry, files_checked: res.files_checked, errors: res.diagnostics.filter((d) => d.severity === "error").length, warnings: res.diagnostics.filter((d) => d.severity === "warning").length, diagnostics: res.diagnostics.slice(0, args.limit ?? 60) };
      }
      case "app_report":
        h.reports.push(args);
        return { stored: true, errors: (args.errors ?? []).length };
      case "app_runner":
        if (args.op === "take") return h.takeQueue.shift() ?? { job: null };
        return { stored: true };
      case "app_debug": {
        const rep = h.reports.at(-1);
        const chk = await toolCall("ws_check", { limit: 40 });
        return { ok: false, sig, static: chk, runtime: rep ? { status: rep.sig === sig ? "current" : "stale", page: rep.page, errors: rep.errors ?? [], warnings: rep.warnings ?? [] } : { status: "none" } };
      }
      default:
        return {};
    }
  };

  w.fetch = async (input: any, init: any = {}) => {
    const url = String(input?.url ?? input);
    const u = new URL(url, "https://router.test/");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.pathname === "/v1/tools/execute") {
      const calls = body.calls ?? [{ name: body.name, arguments: body.arguments }];
      const results = [];
      for (const c of calls) {
        try {
          const r = await toolCall(c.name, c.arguments ?? {});
          results.push(r && r.ok === false && r.error ? { ok: false, error: r.error } : { ok: true, result: r });
        } catch (e) {
          results.push({ ok: false, error: (e as Error).message });
        }
      }
      return new Response(JSON.stringify({ results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (u.pathname === "/v1/chat/completions") {
      h.chats.push(body);
      const sse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Fixed." } }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const ctx = dom.getInternalVMContext();
  h.ctx = ctx;
  for (const p of ORDER) vm.runInContext(SOURCES.get(p)!, ctx, { filename: p });
  // Quiet toasts into an array, speed up test-only debounce knobs when supported.
  vm.runInContext(`
    toast = (m) => { (globalThis.__toasts ??= []).push(String(m)); };
    if (typeof wsp === "object") { wsp.fixDelay = 20; wsp.settleMs = 15; wsp.repDelay = 15; wsp.chkDelay = 15; wsp.loadCapMs = 40; }
  `, ctx);
  w.__toasts = h.toasts;
  return h;
}

const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

testUi("sbxTranspileDoc: transpiles text/babel + text/tsx inline scripts and neutralizes broken TS", async () => {
  const h = await makeHarness();
  try {
    const ok = await h.run(`sbxTranspileDoc('<!DOCTYPE html><html><head></head><body><div id="r"></div><script type="text/babel">const n: number = 2; document.getElementById("r").textContent = String(n);</scr' + 'ipt></body></html>')`);
    assert(ok.errors.length === 0, JSON.stringify(ok.errors));
    assert(!/text\/babel/.test(ok.doc) && !/const n: number/.test(ok.doc), `babel script not transpiled: ${ok.doc}`);

    const bad = await h.run(`sbxTranspileDoc('<!DOCTYPE html><html><head></head><body><script data-sbx="bad.tsx" data-sbx-ts="1">const n: = <div>;</scr' + 'ipt></body></html>')`);
    assert(bad.errors.length === 1, `expected one transpile error, got ${JSON.stringify(bad.errors)}`);
    assert(!/<script data-sbx="bad.tsx" data-sbx-ts="1">/.test(bad.doc), `broken TS script must be made inert so the browser does not throw a secondary SyntaxError: ${bad.doc}`);
  } finally { await h.close(); }
});

testUi("WSP_PRELUDE fetch: missing workspace file is a deterministic 404 + warning, never real network", async () => {
  const h = await makeHarness();
  try {
    // Evaluate the prelude inside a fresh child window with a spy real fetch.
    const { JSDOM } = jsdom;
    const child = new JSDOM(`<!DOCTYPE html><body></body>`, { url: "https://ws.local/index.html", runScripts: "outside-only" });
    const cw = child.window as any;
    cw.Response = globalThis.Response;
    cw.atob = globalThis.atob;
    let realCalls = 0;
    const posted: any[] = [];
    cw.fetch = () => { realCalls++; return Promise.resolve(new Response("external", { status: 200 })); };
    cw.parent = { postMessage: (m: any) => posted.push(m) };
    const cctx = child.getInternalVMContext();
    const argsJson = JSON.stringify({ "data.json": ["application/json", JSON.stringify({ ok: 1 }), 0] }) + `, "", "https://ws.local/", {}`;
    const prelude = h.run("WSP_PRELUDE").replace("__ARGS__", () => argsJson);
    vm.runInContext(prelude, cctx);
    const hit = await vm.runInContext(`fetch("./data.json").then(r => r.json())`, cctx);
    assert(hit.ok === 1 && realCalls === 0, "existing workspace file served from snapshot");
    const miss = await vm.runInContext(`fetch("./missing.json").then(async r => ({ status: r.status, ok: r.ok }))`, cctx);
    assert(miss.status === 404 && miss.ok === false, `missing relative fetch must return 404, got ${JSON.stringify(miss)}`);
    assert(realCalls === 0, "missing relative fetch must NOT fall through to real network");
    assert(posted.some((m) => m.level === "warn" && /missing\.json/.test(m.text)), `missing fetch should surface a warning: ${JSON.stringify(posted)}`);
    await vm.runInContext(`fetch("https://api.example.com/x")`, cctx);
    assert(Number(realCalls) === 1, "external https fetch still passes through");
    child.window.close();
  } finally { await h.close(); }
});

testUi("wspBuild: failure logs an error, reports it, and stays retryable; concurrent builds share settle", async () => {
  const h = await makeHarness({ "index.html": "<p>hi</p>" });
  try {
    h.failAssemble = true;
    h.run(`wspAssemble = async () => { throw new Error("synthetic assemble crash"); }; wspPreviewVisible = () => true; wsp.open = true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    await sleep(80);
    const st = h.run(`({ errs: wsp.errs, builtSig: wsp.builtSig, ssig: wsp.ssig })`);
    assert(st.errs >= 1, `build crash must log a console error, got ${JSON.stringify(st)}`);
    assert(st.builtSig !== st.ssig, `failed build must not mark builtSig = ssig (would block retries): ${JSON.stringify(st)}`);
    assert(h.reports.some((r) => (r.errors ?? []).some((e: any) => /synthetic assemble crash/.test(e.message))), `build crash must reach app_report: ${JSON.stringify(h.reports)}`);
  } finally { await h.close(); }
});

testUi("wspBuild visibility: desktop split builds while editing; mobile chat tab does not churn builds", async () => {
  const h = await makeHarness({ "index.html": "<p>hi</p>", "app.js": "export const x = 1;" });
  try {
    h.run(`wsp.open = true; $("#wsp-layout").value = "vertical"; wsp.tab = "edit"; wsp.editing = "app.js"; wspPanes();`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild()`);
    assert(Boolean(h.run(`$("#wsp-frame").srcdoc`)), "desktop split mode must build even when the editor tab is active alongside the preview");
    const built = h.run(`wsp.builtSig`);
    h.run(`wsp.builtSig = ""; $("#wsp-frame").srcdoc = ""; window.__mobile = true; wsp.mtab = "chat";`);
    await h.run(`wspBuild()`);
    assert(h.run(`wsp.builtSig`) !== built, "mobile chat tab must not rebuild a hidden preview on file polls");
  } finally { await h.close(); }
});

testUi("autofix: debounces until static check lands, sends runtime + static + gate, dedupes identical errors across rebuilds, preserves draft", async () => {
  const h = await makeHarness({
    "index.html": '<script type="module" src="app.js"></script>',
    "app.js": 'const n = 1;\nn = 2;\ndocument.querySelector("#nope").textContent = "x";\n',
  });
  try {
    h.checkDelay = 120; // runtime error arrives BEFORE ws_check resolves
    h.run(`wsp.open = true; wsp.live = false; wsp.mtab = "preview"; wsp.autofix = true; wspPreviewVisible = () => true;`);
    h.run(`$("#cinput").value = "my half typed question"; store.set("draft", "my half typed question");`);
    await h.run(`wsRefresh(true)`);
    const prevRun = h.run(`wsp.run?.id ?? 0`);
    const buildP = h.run(`wspBuild(true)`);
    for (let i = 0; i < 100 && !h.run(`Boolean(wsp.run?.built && wsp.run.id !== ${prevRun})`); i++) await sleep(5);
    // Simulate the iframe posting a runtime exception while ws_check is still in flight.
    h.run(`wspLog({ level: "error", kind: "exception", text: "TypeError: Cannot set properties of null", loc: { path: "app.js", line: 3, col: 1 } })`);
    await buildP;
    await sleep(120);
    assert(h.chats.length === 1, `expected exactly one auto-fix turn, got ${h.chats.length}; toasts ${JSON.stringify(h.toasts)}; conversation ${JSON.stringify(h.run(`conv.messages`).slice(-1))}`);
    const sent = h.chats[0];
    const userText = sent.messages.filter((m: any) => m.role === "user").at(-1).content;
    assert(/TypeError: Cannot set properties of null/.test(userText), `fix prompt missing runtime error: ${userText}`);
    assert(/TS2588|constant/.test(userText), `fix prompt must include static errors even when runtime arrived first: ${userText}`);
    assert(sent.tools === "auto" && sent.kono_gate === "always", `auto-fix must force auto tools + build gate: ${JSON.stringify({ tools: sent.tools, gate: sent.kono_gate })}`);
    assert(h.run(`$("#cinput").value`) === "my half typed question", "user draft must be restored after auto-fix sends");

    // Manual rebuild of the SAME broken files logs the SAME errors: must NOT loop a second turn.
    h.run(`wsp.builtSig = "";`);
    h.checkDelay = 0;
    const prevRun2 = h.run(`wsp.run?.id ?? 0`);
    const reb = h.run(`wspBuild(true)`);
    for (let i = 0; i < 100 && !h.run(`Boolean(wsp.run?.built && wsp.run.id !== ${prevRun2})`); i++) await sleep(5);
    h.run(`wspLog({ level: "error", kind: "exception", text: "TypeError: Cannot set properties of null", loc: { path: "app.js", line: 3, col: 1 } })`);
    await reb;
    await sleep(150);
    assert(h.chats.length === 1, `identical error signature after rebuild must not re-trigger auto-fix (got ${h.chats.length} turns)`);

    // Manual Fix still works on demand.
    await h.run(`wspFix()`);
    await sleep(50);
    assert(Number(h.chats.length) === 2, `manual wspFix must still send even when auto-fix already saw this signature`);
  } finally { await h.close(); }
});

testUi("autofix: failing browser test rows are included in the fix prompt (never an empty error list)", async () => {
  const h = await makeHarness({ "index.html": "<button id='add'>+</button><b id='n'>0</b>" });
  try {
    h.run(`wsp.open = true; wsp.live = false; wspPreviewVisible = () => true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    h.run(`wspLog({ level: "error", static: true, kind: "test", test: { name: "counts", step: 2, action: "expect" }, text: "[test] 0/1 case passed — counts: #n text is \\"0\\"" })`);
    await sleep(60);
    const prompt = h.run(`wspFixPrompt()`);
    assert(/counts/.test(prompt) && /#n text/.test(prompt), `test failure details missing from fix prompt: ${prompt}`);
  } finally { await h.close(); }
});

testUi("hidden test jobs: assembly/transpile errors fail the case without polluting live console", async () => {
  const h = await makeHarness({
    "index.html": '<p>ok</p><script type="text/babel">const bad: = ;</scr' + "ipt>",
  });
  try {
    h.run(`wsp.open = true; wspPreviewVisible = () => true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    const before = h.run(`wsp.errs`);
    const res = await h.run(`wspRunCase({ kind: "ui", name: "smoke", steps: [{ expect: "p", text: "ok" }] }, "job1:0")`);
    assert(res.ok === false && /transform|unexpected|transpil/i.test(JSON.stringify(res)), `inline transpile error in test doc must fail the case with real detail: ${JSON.stringify(res)}`);
    assert(h.run(`wsp.errs`) === before, `hidden test run must not add errors to live console (${before} -> ${h.run(`wsp.errs`)})`);
  } finally { await h.close(); }
});

testUi("workspace runtime reports keep a bounded, structured console tail for app_debug", async () => {
  const h = await makeHarness({ "index.html": "<p>hi</p>" });
  try {
    h.run(`wsp.open = true; wspPreviewVisible = () => true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    h.run(`wspLog({ level: "log", text: "hydrated: 2 items" }); wspLog({ level: "warn", text: "using fallback", loc: { path: "index.html", line: 1, col: 2 } });`);
    await h.run(`wspReport()`);
    const report = h.reports.at(-1);
    assert(report.console?.length === 2 && report.console[0].level === "log" && report.console[0].message === "hydrated: 2 items", JSON.stringify(report));
    assert(report.console[1].level === "warn" && report.console[1].path === "index.html" && report.console[1].line === 1, JSON.stringify(report.console));
  } finally { await h.close(); }
});

testUi("app_test: UI assertions cover ARIA attributes, class/state, and unit matchers give useful results", async () => {
  const h = await makeHarness();
  const child = new jsdom.JSDOM("<!doctype html><html><body></body></html>", { url: "https://ws.local/index.html", runScripts: "outside-only" });
  try {
    const w = child.window as any;
    const reports: any[] = [];
    Object.defineProperty(w, "parent", { configurable: true, value: { postMessage: (m: unknown) => reports.push(m) } });
    const agent = h.run("wspTestAgent.toString()");
    w.eval(`(${agent})()`);
    w.document.body.innerHTML = '<button id="save" class="button primary" aria-label="Save" aria-pressed="true">Save</button><input id="agree" type="checkbox" checked><button id="locked" disabled></button>';
    const dispatch = async (id: string, payload: any) => {
      w.dispatchEvent(new w.MessageEvent("message", { data: { __wsp_test: 1, id, ...payload } }));
      for (let i = 0; i < 100 && !reports.some((r) => r.__wsp_test_result === id); i++) await sleep(5);
      return reports.find((r) => r.__wsp_test_result === id);
    };
    const pass = await dispatch("ui-pass", { kind: "ui", steps: [
      { expect: "#save", text: "Save", attributes: { "aria-label": "Save", "aria-pressed": "true", disabled: false }, classes: ["button", "primary"], disabled: false },
      { expect: "#agree", checked: true },
      { expect: "#locked", attributes: { disabled: true }, disabled: true },
    ] });
    assert(pass.ok && pass.steps_run === 3, JSON.stringify(pass));
    const fail = await dispatch("ui-fail", { kind: "ui", steps: [{ expect: "#save", attributes: { "aria-label": "Submit" }, timeout_ms: 100 }] });
    assert(!fail.ok && /attribute aria-label/.test(fail.failure.message) && /Save/.test(fail.failure.message), JSON.stringify(fail));

    w.test("comparison and object matchers", () => {
      w.expect(3).toBeGreaterThanOrEqual(3);
      w.expect(2).toBeLessThanOrEqual(2);
      w.expect([{ id: 1 }]).toContainEqual({ id: 1 });
      w.expect({ id: 1 }).toHaveProperty("id");
      w.expect(Number.NaN).toBeNaN();
      w.expect(Infinity).not.toBeFinite();
    });
    const unit = await dispatch("unit-pass", { kind: "unit" });
    assert(unit.ok && unit.tests[0].ok, JSON.stringify(unit));
  } finally { child.window.close(); await h.close(); }
});

testUi("toolkit wiring: static check -> Fix with AI, enabling autofix evaluates existing errors, fixtests forces gate", async () => {
  const h = await makeHarness({ "index.html": "<p>hi</p>", "app.js": "const n = 1;\nn = 2;\n" });
  try {
    h.run(`wsp.open = true; wsp.live = false;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`kitStaticCheck()`);
    assert(h.run(`wspHasErrors()`), `kitStaticCheck findings must be adopted so Fix with AI sees them`);
    await h.run(`wspFix()`);
    await sleep(40);
    assert(h.chats.length === 1 && /TS2588|constant/.test(h.chats[0].messages.at(-1).content), `Fix with AI after static check must send diagnostics: ${JSON.stringify(h.chats[0]?.messages?.at(-1))}; toasts ${JSON.stringify(h.toasts)}; conversation ${JSON.stringify(h.run(`conv.messages`).slice(-1))}`);

    // Enabling autofix with existing errors evaluates them — via the
    // Settings toggle, now the only auto-fix control (the workspace-kit
    // duplicate is gone).
    h.chats.length = 0;
    h.run(`wsp.fixSig = ""; document.querySelector("#pauto-fix").checked = false; document.querySelector("#pauto-fix").dispatchEvent(new Event("change", { bubbles: true }));`);
    h.run(`document.querySelector("#pauto-fix").checked = true; document.querySelector("#pauto-fix").dispatchEvent(new Event("change", { bubbles: true }));`);
    for (let i = 0; i < 100 && h.chats.length === 0; i++) await sleep(10);
    assert(h.chats.length === 1, `enabling autofix with existing errors should trigger a fix evaluation`);

    // fixtests forces auto-tools + gateAlways.
    h.chats.length = 0;
    h.run(`kit.lastTestResults = { results: [{ name: "counts", ok: false, failure: { step: 2, action: "expect", message: "#n text is 0" } }] }; $("#pauto").checked = false;`);
    h.run(`document.querySelector("#wsp-kit").innerHTML = '<button data-ko="fixtests">fix</button>'; document.querySelector('[data-ko="fixtests"]').click();`);
    for (let i = 0; i < 100 && h.chats.length === 0; i++) await sleep(10);
    assert(h.chats.length === 1 && h.chats[0].tools === "auto" && h.chats[0].kono_gate === "always", `fixtests must force auto tools + gate: ${JSON.stringify(h.chats[0] && { tools: h.chats[0].tools, gate: h.chats[0].kono_gate })}`);
    assert(/counts/.test(h.chats[0].messages.at(-1).content), "fixtests prompt must include failing test");
  } finally { await h.close(); }
});

testUi("autofix: failed module resources are attributed to the source file and include its imports", async () => {
  const h = await makeHarness({
    "index.html": '<script type="module" src="/src/main.ts"></script>',
    "src/main.ts": 'import * as PIXI from "pixi.js";\nimport { Room } from "colyseus.js";\nconsole.log(PIXI, Room);\\n',
  });
  try {
    h.run(`wsp.open = true; wsp.live = false;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    h.run(`wsp.run = { sig: wsp.ssig, page: "index.html", errors: new Map(), warnings: new Map(), static: [], tests: [] }; const loc = wspLocate({ kind: "resource", ref: "/src/main.ts" }); wsp.run.errors.set("module", { ...loc, kind: "resource", message: "Failed to load module /src/main.ts", count: 1 });`);
    const prompt = h.run(`wspFixPrompt()`);
    assert(/src\/main\.ts/.test(prompt) && /pixi\.js/.test(prompt) && /colyseus\.js/.test(prompt), `module-load fix prompt must include source imports: ${prompt}`);
  } finally { await h.close(); }
});

testUi("autofix: warning-only TypeScript diagnostics remain visible and reach Fix with AI", async () => {
  const h = await makeHarness({ "index.html": "<p>hi</p>", "src/types.ts": "const score: string = 7;\n" });
  try {
    h.run(`wsp.open = true; wsp.live = false;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`kitStaticCheck()`);
    assert(!h.run(`wspHasErrors()`) && h.run(`wspHasFindings()`), "type warnings must be findings even when they are not blocking errors");
    assert(h.run(`wspWarningCount()`) > 0, "warning badge/count should include adopted static warnings");
    await h.run(`wspFix()`);
    await sleep(50);
    const prompt = h.chats[0]?.messages.at(-1).content ?? "";
    assert(h.chats.length === 1 && /Static warnings/.test(prompt) && /TS2322/.test(prompt), `warning-only diagnostics must reach AI fix prompt: ${prompt}; toasts ${JSON.stringify(h.toasts)}; conversation ${JSON.stringify(h.run(`conv.messages`).slice(-1))}`);
  } finally { await h.close(); }
});

testUi("runner probes: app_runner take probe builds hidden preview and reports current sig; kitOnTurnDone awaits probe", async () => {
  const h = await makeHarness({ "index.html": "<p>hello</p>" });
  try {
    h.run(`wsp.open = false; wsp.probe = false;`);
    h.takeQueue.push({ job: null, probe: { sig: "any" } });
    h.run(`chatCtl = null; wsp.open = true; wsp.mtab = "chat"; window.__mobile = true; wspPreviewVisible = () => false;`);
    await h.run(`wspRunnerTick(true)`);
    await sleep(60);
    const sig = h.run(`wsp.ssig`);
    assert(h.reports.some((r) => r.sig === sig), `runner probe must build hidden preview and report sig ${sig}: ${JSON.stringify(h.reports)}`);

    // kitOnTurnDone must not mark ready before probePromise settles.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    (h.dom.window as any).__gate = gate;
    h.run(`wsp.errs = 0; kit.ready = false; kitOnTurnDone({ touched: true }, {}, globalThis.__gate)`);
    await sleep(30);
    assert(h.run(`kit.ready`) === false, "kit.ready must wait for probePromise rather than a fixed 1100ms timer");
    release();
    await sleep(20);
    assert(h.run(`kit.ready`) === true, "kit.ready becomes true once probePromise resolves cleanly");
  } finally { await h.close(); }
});

testUi("stagePrompt preserves displaced drafts while busy; wspTab('edit') keeps split preview alive", async () => {
  const h = await makeHarness({ "index.html": "<p>hi</p>", "app.js": "export const x = 1;\n" });
  try {
    h.run(`wsp.open = true; wsp.live = false; wspPreviewVisible = () => true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    const docBefore = h.run(`$("#wsp-frame").srcdoc`);
    assert(docBefore.includes("<p>hi</p>"), "preview should be built before switching tabs");

    // Desktop split mode: switching the editor tab must NOT blank the visible preview iframe.
    h.run(`$("#wsp-layout").value = "vertical"; wsp.editing = "app.js"; wspPanes(); wspTab("edit");`);
    assert(h.run(`$("#wsp-view").hidden`) === false, "split mode keeps #wsp-view visible");
    assert(h.run(`$("#wsp-frame").srcdoc`) === docBefore, "split mode wspTab('edit') must not blank srcdoc");

    // Back to tab mode: hiding the preview blanks the iframe so timers stop.
    h.run(`$("#wsp-layout").value = "tab"; wspPanes(); wspTab("preview"); wspTab("edit");`);
    assert(h.run(`$("#wsp-view").hidden`) === true && h.run(`$("#wsp-frame").srcdoc`) === "", "tab mode wspTab('edit') blanks hidden preview");

    // stagePrompt while a reply is streaming: never sends mid-turn, never loses the user's draft.
    const beforeChats = h.chats.length;
    h.run(`chatCtl = { abort() {}, signal: new AbortController().signal }; $("#cinput").value = "my precious unfinished draft"; store.set("draft", "my precious unfinished draft");`);
    try {
      h.run(`stagePrompt("Review app.js for bugs", true)`);
      assert(h.chats.length === beforeChats, "stagePrompt(sendNow=true) must not send while chatCtl is busy");
      assert(h.run(`store.get("draft.prev")`) === "my precious unfinished draft", "displaced draft must be preserved in draft.prev");
      assert(h.run(`$("#cinput").value`) === "Review app.js for bugs" && h.run(`store.get("draft")`) === "Review app.js for bugs", "staged prompt should be ready in composer");
    } finally {
      h.run(`chatCtl = null;`);
    }
  } finally { await h.close(); }
});

testUi("console dedupe: shader log splits, repeats count once, undef static+runtime merge", async () => {
  const shader = Array.from({ length: 95 }, (_, i) =>
    i === 91 ? "float x = 1.0 * 2;" : i === 0 ? "precision mediump float;" : `// ${i + 1}`).join("\n");
  const h = await makeHarness({
    "index.html": '<script type="module" src="app.js"></script>',
    "app.js": `const shaderLoaded = false;\nconst frag = \`${shader}\`;\nconsole.log(frag, shaderLoaded);\n`,
  });
  try {
    h.run(`wsp.open = true; wsp.live = false; wspPreviewVisible = () => true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    const shaderLog = "Shader compile failed:\nERROR: 0:92: '*' : wrong operand types: no operation '*' exists that takes a left-hand operand of type 'float' and a right operand of type 'int'\nERROR: 0:93: 'y' : undeclared identifier";
    h.run(`wspLog({ level: "error", text: ${JSON.stringify(shaderLog)} })`);
    h.run(`wspLog({ level: "error", text: ${JSON.stringify(shaderLog)} })`);
    h.run(`wspLog({ level: "error", kind: "exception", text: "ReferenceError: shaderLoadFailed is not defined", loc: { path: "app.js", line: 1, col: 1 } })`);
    h.run(`wspLog({ level: "error", kind: "exception", text: "shaderLoadFailed is not defined", loc: { path: "app.js", line: 1, col: 1 } })`);
    h.run(`wspLog({ level: "error", static: true, text: "[check] Cannot find name 'shaderLoadFailed'. (TS2304)", loc: { path: "app.js", line: 1, col: 1 } })`);
    const st = h.run(`({
      rows: [...document.querySelectorAll("#wsp-con-b .cl")].map((el) => el.textContent),
      errs: wsp.errs,
      errors: [...wsp.run.errors.values()].map((e) => ({ message: e.message, count: e.count, kind: e.kind, path: e.path, line: e.line, shaderLine: e.shaderLine })),
      console: wsp.run.console.map((e) => ({ message: e.message, count: e.count })),
    })`);
    assert(st.rows.length === 3, `duplicate shader/undef errors must collapse to 3 rows, got ${JSON.stringify(st.rows)}`);
    assert(st.errs === 3, `error count is distinct errors, got ${st.errs}`);
    assert(st.rows.some((r: string) => /app\.js:93/.test(r) && /×3/.test(r)),
      `shader line 92 row counted + mapped to source line, got ${JSON.stringify(st.rows)}`);
    assert(st.rows.some((r: string) => /shaderLoadFailed/.test(r) && /×3/.test(r)),
      `undef runtime+static merged with count, got ${JSON.stringify(st.rows)}`);
    assert(st.errors.length === 3 && st.errors.find((e: any) => e.shaderLine === 92)?.count === 2,
      `run errors deduped with counts: ${JSON.stringify(st.errors)}`);
    assert(st.console.length === 3, `console tail deduped: ${JSON.stringify(st.console)}`);
    h.run(`wsp.run.static = [{ severity: "error", path: "app.js", line: 1, col: 1, message: "Cannot find name 'shaderLoadFailed'. (TS2304)" }]`);
    const prompt = h.run(`wspFixPrompt()`);
    assert((prompt.match(/shaderLoadFailed/g) ?? []).length <= 3, `fix prompt lists undef once: ${prompt}`);
    assert(/float literals \(1\.0, not 1\)/.test(prompt), `shader float* hint in fix prompt: ${prompt}`);
    assert(/similar declared names: shaderLoaded/.test(prompt), `undef similar-name hint: ${prompt}`);
    assert(/float x = 1\.0 \* 2;/.test(prompt), `fix excerpt shows mapped shader source line: ${prompt}`);
  } finally { await h.close(); }
});

testUi("preview refresh: same-size file change rebuilds, hidden change builds on show", async () => {
  const h = await makeHarness({ "index.html": "<h1>AAAA</h1>" });
  try {
    h.run(`wsp.open = true; wsp.live = true; wsp.tab = "preview"; wspPreviewVisible = () => wsp.tab === "preview";`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    assert(h.run(`document.querySelector("#wsp-frame").srcdoc.includes("AAAA")`), "initial preview built");
    // External same-size, same-mtime edit: only the content hash differs.
    h.files.set("index.html", "<h1>BBBB</h1>");
    await h.run(`wsRefresh(true)`);
    await sleep(700);
    assert(h.run(`document.querySelector("#wsp-frame").srcdoc.includes("BBBB")`),
      `same-size change must refresh preview, got ${h.run(`document.querySelector("#wsp-frame").srcdoc.slice(0, 200)`)}`);
    // Change while preview hidden: pending, then builds when shown.
    h.run(`wsp.editing = "index.html"; wsp.tab = "edit";`);
    h.files.set("index.html", "<h1>CCCC</h1>");
    await h.run(`wsRefresh(true)`);
    await sleep(700);
    assert(h.run(`wsp.pendingBuild === true`), `hidden preview change is pending, not dropped: ${h.run(`JSON.stringify({p:wsp.pendingBuild,tab:wsp.tab,ssig:wsp.ssig,built:wsp.builtSig,src:document.querySelector("#wsp-frame").srcdoc.slice(0,80)})`)}`);
    h.run(`wsp.tab = "preview"; wspBuildIfStale();`);
    await sleep(3200); // execute coalescing can hold the fs_read up to 2s
    assert(h.run(`document.querySelector("#wsp-frame").srcdoc.includes("CCCC")`), `pending change builds on show: ${h.run(`JSON.stringify({p:wsp.pendingBuild,tab:wsp.tab,building:wsp.building,stat:document.querySelector("#wsp-stat")?.textContent,cache:wsp.cache.get("index.html")?.content})`)}`);
  } finally { await h.close(); }
});

testUi("preview immediate: unsaved modified buffer previews, server cache untouched", async () => {
  const h = await makeHarness({ "index.html": "<h1>SAVED</h1>" });
  try {
    h.run(`wsp.open = true; wsp.live = true; wsp.tab = "preview"; wspPreviewVisible = () => true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    assert(h.run(`document.querySelector("#wsp-frame").srcdoc.includes("SAVED")`), "saved preview");
    h.run(`wsp.editing = "index.html"; wsp.dirty = true; wsp.buffer = "<h1>MODIFIED</h1>";`);
    await h.run(`wspBuild()`);
    assert(h.run(`document.querySelector("#wsp-frame").srcdoc.includes("MODIFIED")`), "modified buffer previewed immediately");
    assert(h.run(`wsp.cache.get("index.html").content.includes("SAVED")`), "server cache not polluted by buffer overlay");
    assert(h.run(`wsp.pendingBuild === true`), "buffer preview does not stamp builtSig");
  } finally { await h.close(); }
});

testUi("editor update preserves scroll, caret and selection", async () => {
  const body = Array.from({ length: 80 }, (_, i) => `line ${i} abcdefghij`).join("\n");
  const h = await makeHarness({ "index.html": '<script type="module" src="app.js"></script>', "app.js": body });
  try {
    h.run(`wsp.open = true;`);
    await h.run(`wsRefresh(true)`);
    h.run(`wsp.cache.set("app.js", { sig: "x", content: ${JSON.stringify(body)}, binary: false }); wsp.editing = "app.js"; wsp.buffer = null; wspRenderEditor(true);`);
    assert(h.run(`Boolean(document.querySelector("#wi-ed"))`), `editor rendered: ${h.run(`JSON.stringify({editing:wsp.editing,tab:wsp.tab,mtab:wsp.mtab})`)}`);
    h.run(`(() => { const ed = document.querySelector("#wi-ed"); ed.focus(); ed.setSelectionRange(120, 145, "backward"); ed.scrollTop = 300; ed.scrollLeft = 12; wspEditorViewCapture(ed, "app.js"); })()`);
    // External update: cache content changes, editor rebuilds.
    h.run(`wsp.cache.set("app.js", { ...wsp.cache.get("app.js"), content: ${JSON.stringify(body + "\n// agent edit")}, sig: "changed" }); wsp.buffer = null; wspRenderEditor(true);`);
    const st = h.run(`(() => { const ed = document.querySelector("#wi-ed"); return { s: ed.selectionStart, e: ed.selectionEnd, d: ed.selectionDirection, top: ed.scrollTop, left: ed.scrollLeft, focused: document.activeElement === ed }; })()`);
    assert(st.s === 120 && st.e === 145, `caret/selection restored: ${JSON.stringify(st)}`);
    assert(st.top === 300 && st.left === 12, `scroll restored: ${JSON.stringify(st)}`);
    // Caret remap: agent inserts 3 lines above the caret; selection must
    // follow its text (+insert length), not stay at the raw offset.
    h.run(`(() => { const ed = document.querySelector("#wi-ed"); wspEditorViewCapture(ed, "app.js"); })()`);
    const ins = "// a\n// b\n// c\n";
    h.run(`wsp.cache.set("app.js", { ...wsp.cache.get("app.js"), content: "// a\\n// b\\n// c\\n" + wsp.cache.get("app.js").content, sig: "ins" }); wsp.buffer = null; wspRenderEditor(true);`);
    const st2 = h.run(`(() => { const ed = document.querySelector("#wi-ed"); return { s: ed.selectionStart, e: ed.selectionEnd, top: ed.scrollTop }; })()`);
    assert(st2.s === 120 + ins.length && st2.e === 145 + ins.length, `caret remapped through insert: ${JSON.stringify(st2)}`);
    assert(st2.top > 300, `scroll followed insert: ${JSON.stringify(st2)}`);
    h.run(`wsp.live = false; clearTimeout(wsp.timer);`); await sleep(300);
  } finally { await h.close(); }
});

testUi("preview: classic script with import m promotes to module (no Unexpected identifier 'm')", async () => {
  const h = await makeHarness({
    "index.html": '<script>import m from "./app.js"; document.body.textContent = m;</script><script type=”module” src="app.js"></script>',
    "app.js": 'export default "ok";',
  });
  try {
    h.run(`wsp.open = true; wsp.live = false; wspPreviewVisible = () => true;`);
    await h.run(`wsRefresh(true)`);
    await h.run(`wspBuild(true)`);
    const doc = h.run(`$("#wsp-frame").srcdoc`) as string;
    assert(/<script type="module">import m from "https:\/\/ws\.local\/app\.js"/.test(doc), `inline import promoted + rewritten: ${doc.slice(0, 600)}`);
    assert(!/<script type=”module”/.test(doc), "smart-quoted module type normalized");
  } finally { await h.close(); }
});
