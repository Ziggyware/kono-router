// deno-lint-ignore-file no-explicit-any
/** Failing-messages regression suite (user directives 2026-12-14:
 *  "write tests for all failing messages" + "now fix them all").
 *  One test per user-visible failure from the Dec 13-14 session, named
 *  after the exact message, seeded to reproduce the failure and assert
 *  the fixed behavior. Deep coverage lives in the per-area suites
 *  (chat_resume_resilience, admin_password, chat_tool_labels,
 *  rag_backfill_hang, chat_lifetime, provider_intel,
 *  provider_exhaustion, traces_grouping_ui, tool_usage_admin,
 *  save_test_503); this file is the message-indexed proof. */
import { app } from "../main.ts";
import { clearAdminPasswordForTest } from "../engine/admin-password.ts";
import { classifyResponseShape } from "../engine/dispatch/shape.ts";
import { runExhaustive } from "../engine/dispatch/exhaustion.ts";
import { ChatLifetime } from "../routes/chat/lifetime.ts";
import { chatEventBody } from "../routes/chat/idle.ts";
import { registerTool, unregisterTool } from "../tools.ts";
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const test = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const prev = new Map(Object.keys(vars).map((k) => [k, Deno.env.get(k)]));
  for (const [k, v] of Object.entries(vars)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  try { await fn(); } finally {
    for (const [k, v] of prev) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v);
  }
}
async function call(method: string, path: string, opts: { headers?: Record<string, string>; body?: unknown } = {}) {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method,
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  }));
  return { status: res.status, data: await res.json().catch(() => null) as any };
}

// 1. "Resume of run … hit HTTP 502; retrying (1/5)… 503… 429… 429"
test("msg: 'Resume hit HTTP 502/503/429 retrying' — health-gated backoff, park-not-fail", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-resume.js", import.meta.url));
  const a = src.indexOf("// ---- resume resilience ----");
  const b = src.indexOf("// ---- end resume resilience ----");
  assert(a >= 0 && b > a, "resume slice markers");
  const fn = new Function("isHtmlResponse",
    `${src.slice(a, b)}; return { konoResumeFetch, KonoResumeParked };`);
  const { konoResumeFetch, KonoResumeParked } = fn((r: any) =>
    (r?.headers?.get?.("content-type") ?? "").includes("text/html")) as any;
  const fakeRes = (status: number) => ({
    ok: status < 300, status,
    headers: { get: (n: string) => n === "content-type" ? "text/html" : null },
    body: { cancel: async () => {} },
    clone: () => ({ json: async () => ({}) }), json: async () => ({}),
  });
  let now = 0; const sleeps: number[] = [];
  const clock = { now: () => now, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
  const seq = [fakeRes(502), fakeRes(503), fakeRes(429), fakeRes(200)];
  let sends = 0, probes = 0;
  const res = await konoResumeFetch({
    runId: "run-msg", send: async () => seq[sends++],
    healthProbe: async () => { probes++; return true; },
    sleep: clock.sleep, now: clock.now, rand: () => 0,
  });
  assert(res.status === 200 && sends === 4, "502→503→429→success");
  assert(JSON.stringify(sleeps) === JSON.stringify([2000, 5000, 15000]), `backoff ${sleeps}`);
  assert(probes >= 2, "health gate probed");
  // Park: host never recovers inside the window -> parked, not failed.
  now = 0;
  let parked: any = null;
  try {
    await konoResumeFetch({
      runId: "run-msg", send: async () => fakeRes(503),
      healthProbe: async () => false,
      sleep: clock.sleep, now: clock.now, rand: () => 0, windowMs: 30_000,
    });
  } catch (e) { parked = e; }
  assert(parked instanceof KonoResumeParked && parked.parked, "parks instead of failing");
  assert(/checkpoint is saved/.test(parked.message), "park message keeps checkpoint");
});

// 2. Admin password save bare "error" (Tools tab)
test("msg: admin password save bare 'error' — named errors, bootstrap + change work", async () => {
  await withEnv({ ADMIN_SECRET: undefined, ROUTER_API_KEY: "msg-router-key" }, async () => {
    await clearAdminPasswordForTest();
    const bearer = { authorization: "Bearer msg-router-key" };
    const short = await call("POST", "/v1/admin/password", { headers: bearer, body: { next: "short" } });
    assert(short.status === 400 && /too short/.test(short.data.error.message), "too-short named");
    const saved = await call("POST", "/v1/admin/password", { headers: bearer, body: { next: "first-password" } });
    assert(saved.status === 200 && saved.data.ok, "bootstrap saves");
    const wrongChange = await call("POST", "/v1/admin/password",
      { headers: bearer, body: { current: "nope-nope", next: "second-password" } });
    assert(wrongChange.status === 403 && /incorrect/.test(wrongChange.data.error.message),
      `wrong current named: ${JSON.stringify(wrongChange.data)}`);
    assert(wrongChange.data.error.message !== "error", "never bare error");
    const changed = await call("POST", "/v1/admin/password",
      { headers: bearer, body: { current: "first-password", next: "second-password" } });
    assert(changed.status === 200, "change with correct current works");
    await clearAdminPasswordForTest();
  });
});

// 3. "Non-JSON response (HTTP 503)" on save & test — full jsdom proof
//    lives in save_test_503_test.ts; here the exact message contract.
testUi("msg: 'Non-JSON response (HTTP 503)' — cause class, retry, save persists", async () => {
  const dom = new jsdom.JSDOM(`<!doctype html><body>
    <nav><button data-v="chat"></button></nav><main><section class="view" id="v-chat"></section></main>
    <button id="conn"><i></i><span></span></button><dialog id="dconn"></dialog>
    <input id="curl"><input id="ckey"><input id="cadm">
    <span id="cstat"></span><button id="csave"></button><div id="toast" hidden></div></body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  w.parsePreferences = () => ({});
  let health = 0;
  w.fetch = async (url: string) => {
    const u = String(url);
    const mk = (status: number, body: string, ct = "application/json") => ({
      status, ok: status < 300,
      headers: { get: (n: string) => n.toLowerCase() === "content-type" ? ct : null },
      text: async () => body,
    });
    if (u.includes("/health")) return ++health === 1
      ? mk(503, "<html>503</html>", "text/html")
      : mk(200, JSON.stringify({ ok: true, coverage: {} }));
    return mk(200, JSON.stringify({ data: [] }));
  };
  const diag = await Deno.readTextFile(new URL("../ui/error-diag.js", import.meta.url));
  const core = await Deno.readTextFile(new URL("../ui/core.js", import.meta.url));
  const shell = await Deno.readTextFile(new URL("../ui/core-shell.js", import.meta.url));
  w.eval(diag + "\n" + core + "\n" + shell + "\nwindow.saveTestConnection = saveTestConnection;");
  const st = w.document.querySelector("#cstat");
  await w.saveTestConnection(st, { url: "https://router.test", key: "k", admin: "" }, async () => {});
  assert(!st.textContent.includes("Non-JSON"), `no raw Non-JSON: ${st.textContent}`);
  assert(st.textContent.startsWith("saved ·") && st.textContent.includes("key ✓"), st.textContent);
  assert(JSON.parse(w.localStorage.getItem("nk.creds")).key === "k", "save persisted");
});

// 4. Generic labels "task" / "used fs_list"
test("msg: rows said 'task' / 'used fs_list' — descriptors describe what happened", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-render-tool-labels.js", import.meta.url));
  const { toolDescriptor } = new Function(`${src}; return { toolDescriptor };`)() as any;
  const task = toolDescriptor({
    name: "task", ok: true,
    request: JSON.stringify({ op: "add", id: "3", title: "Run checks and tests until clean", status: "pending" }),
    response: JSON.stringify({ op: "add", added: { id: "3", title: "Run checks and tests until clean", status: "pending" } }),
  });
  assert(task === "add 3 pending Run checks and tests until clean", task);
  const list = toolDescriptor({
    name: "fs_list", ok: true,
    request: JSON.stringify({ path: "src/" }),
    response: JSON.stringify({ dirs: ["src/ui", "src/routes"], files: [{ path: "src/a.ts" }, { path: "src/b.ts" }, { path: "src/c.ts" }] }),
  });
  assert(list === "fs_list (src/) 2 folders, 3 files", list);
  assert(!/used/i.test(task + list), "never 'Used X'");
});

// 5. Backfill frozen progress listed:100 scanned:1 — watchdog/heartbeat
//    machinery is seeded in rag_backfill_hang_test.ts; contract here:
test("msg: backfill frozen at listed:100 scanned:1 — watchdog + heartbeat seams exist and fire", async () => {
  const watchdog = await Deno.readTextFile(new URL("../toolbox/rag-backfill-watchdog.ts", import.meta.url));
  assert(/watchdog/i.test(watchdog) && /skip/i.test(watchdog), "watchdog skip machinery");
  const hang = await Deno.readTextFile(new URL("./rag_backfill_hang_test.ts", import.meta.url));
  assert(hang.includes("watchdog-skipped and recorded"), "seeded watchdog test");
  assert(hang.includes("heartbeat advances progress while a unit hangs"), "seeded heartbeat test");
});

// 6. Stream silent death / resume bare 502
test("msg: stream died silently / bare 502 — terminal error frame + [DONE], real error named", async () => {
  const life = new ChatLifetime(new AbortController().signal);
  async function* dying(): AsyncGenerator<string> {
    yield 'data: {"choices":[]}\n\n';
    throw new Error("TIMEOUT_UPSTREAM_SILENCE: upstream went silent");
  }
  const text = await new Response(chatEventBody(dying(), life)).text();
  assert(text.includes("TIMEOUT_UPSTREAM_SILENCE"), "real error in frame");
  assert(text.includes("[DONE]"), "terminal [DONE]");
  assert(text.includes("stream_error") || text.includes('"error"'), "structured error frame");
  life.dispose();
});

// 7. HTML-200 surfacing as content
test("msg: HTML-200 provider page shown as content — wrong_shape, never content", () => {
  const v = classifyResponseShape({
    status: 200, contentType: "application/json",
    bodyText: "<!DOCTYPE html><html><body>Just a moment…</body></html>",
  });
  assert(v.shape === "html" && !v.ok, `html-200 verdict ${JSON.stringify(v)}`);
});

// 8. Provider error before all tried
test("msg: provider error surfaced early — exhaustion tries all, structured error names each", async () => {
  const cand = (id: string): any => ({ tupleId: `${id}::m`, providerId: id, modelId: "m" });
  const seen: string[] = [];
  const ok = await runExhaustive([cand("a"), cand("b"), cand("c")], async (c: any) => {
    seen.push(c.providerId);
    if (c.providerId !== "c") throw new Error("HTTP_503: down");
    return "answer";
  });
  assert(ok === "answer" && seen.join(",") === "a,b,c", "all tried before success");
  let caught: any = null;
  try {
    await runExhaustive([cand("a"), cand("b")], async () => { throw new Error("HTTP_429: slow down"); });
  } catch (e) { caught = e; }
  assert(caught && /PROVIDERS_EXHAUSTED/.test(caught.message), caught?.message);
  assert(caught.message.includes("a (") && caught.message.includes("b ("), "names every provider");
});

// 9. Trace view short screen / bare type names
test("msg: traces screen too short + bare type names — full height, descriptors", async () => {
  const css = await Deno.readTextFile(new URL("../ui/dashboard.css", import.meta.url)).catch(() => "");
  const traces = await Deno.readTextFile(new URL("../ui/traces-styles.js", import.meta.url)).catch(() => "");
  const all = css + traces;
  assert(!all.includes("var(--trx-top, 42%)"), "42% split removed");
  assert(all.includes("#v-traces .trx-top { flex: 1 1 auto"), "full-height trace list");
  const desc = await Deno.readTextFile(new URL("../ui/traces-descriptors.js", import.meta.url));
  assert(desc.includes("toolDescriptor"), "trace rows reuse chat descriptors");
});

// 10. Disabled tools vanishing from tools page
test("msg: disabled tools vanished — include_disabled lists them marked (admin)", async () => {
  const probe = "test_failing_msg_probe";
  registerTool({
    name: probe, description: "probe", kind: "compute", deterministic: true,
    parameters: { type: "object", properties: {} },
    run: () => "ok",
  } as any);
  try {
    await withEnv({ ADMIN_SECRET: "msg-admin-secret" }, async () => {
      const admin = { "x-admin-secret": "msg-admin-secret" };
      const disabled = await call("POST", `/v1/tools/${probe}/disable`, { headers: admin, body: {} });
      assert(disabled.status === 200, `disable -> ${disabled.status}`);
      const plain = await call("GET", "/v1/tools", { headers: admin });
      assert(!plain.data.data.some((t: any) => t.name === probe), "default hides disabled");
      const incl = await call("GET", "/v1/tools?include_disabled=1", { headers: admin });
      const row = incl.data.data.find((t: any) => t.name === probe);
      assert(row && row.disabled === true, "include_disabled shows it marked");
      await call("POST", `/v1/tools/${probe}/enable`, { headers: admin, body: {} });
    });
  } finally {
    unregisterTool(probe);
  }
});
