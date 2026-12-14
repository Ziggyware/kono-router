// deno-lint-ignore-file no-explicit-any
/** Save & test 503 + host flapping (user 2026-12-14): clicking
 *  "Save & test" surfaced raw `Non-JSON response (HTTP 503)` while the
 *  host flapped after provider-intel/stream-display deploys.
 *  Diagnosis pinned here:
 *   - arenaLookup linear scan: 833ms CPU per candidate ordering
 *   - listTraces(256) with root io: ~15MB JSON, +40MB transient RSS
 *   - every hedged attempt: its own atomic KV CAS write
 *  Fixes: health-gated retrying save&test with cause-classed messages
 *  (save persists regardless), indexed arena lookup, bounded trace
 *  summaries, coalesced scoreboard writes. */
import { arenaLookup, type ArenaPrior } from "../engine/arena-prior.ts";
import { startTrace, listTracesBounded } from "../trace.ts";
import { flushTupleRecords, recordTupleFailure, tupleWriteStats } from "../engine/learning.ts";
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const test = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn });
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

async function loadShell(fetchFn: (url: string) => Promise<any>) {
  const dom = new jsdom.JSDOM(`<!doctype html><body>
    <nav><button data-v="chat"></button></nav>
    <main><section class="view" id="v-chat"></section></main>
    <button id="conn"><i></i><span></span></button>
    <dialog id="dconn"></dialog>
    <input id="curl"><input id="ckey"><input id="cadm">
    <span id="cstat"></span><button id="csave"></button>
    <div id="toast" hidden></div></body>`,
    { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  w.parsePreferences = () => ({});
  w.fetch = (url: string) => fetchFn(String(url));
  // One eval: const/function declarations don't persist across evals.
  const diag = await Deno.readTextFile(new URL("../ui/error-diag.js", import.meta.url));
  const core = await Deno.readTextFile(new URL("../ui/core.js", import.meta.url));
  const shell = await Deno.readTextFile(new URL("../ui/core-shell.js", import.meta.url));
  w.eval(diag + "\n" + core + "\n" + shell + "\nwindow.saveTestConnection = saveTestConnection;");
  return w;
}
const resp = (status: number, body: string, ct = "application/json") => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (n: string) => n.toLowerCase() === "content-type" ? ct : null },
  text: async () => body,
});

testUi("save & test: 503 HTML twice then healthy — retries, succeeds, never raw Non-JSON", async () => {
  let healthCalls = 0;
  const w = await loadShell(async (url) => {
    if (url.includes("/health")) {
      healthCalls++;
      if (healthCalls <= 2) return resp(503, "<!DOCTYPE html><html><title>503</title>", "text/html");
      return resp(200, JSON.stringify({ ok: true, coverage: { configured_endpoints: 103 } }));
    }
    if (url.includes("/v1/models")) return resp(200, JSON.stringify({ data: [] }));
    if (url.includes("/v1/traces")) return resp(200, JSON.stringify({ object: "list", data: [] }));
    throw new Error("unexpected " + url);
  });
  const sleeps: number[] = [];
  const st = w.document.querySelector("#cstat");
  const checks = await w.saveTestConnection(st,
    { url: "https://router.test", key: "k", admin: "a" },
    async (ms: number) => { sleeps.push(ms); });
  assert(healthCalls === 3, `health gated with retries, got ${healthCalls}`);
  assert(sleeps.length === 2, "backed off between transient failures");
  assert(checks?.join(" ").includes("key ✓") && checks.join(" ").includes("admin ✓"), `checks: ${checks}`);
  assert(st.textContent.startsWith("saved ·"), `saved prefix: ${st.textContent}`);
  assert(!st.textContent.includes("Non-JSON"), "never raw Non-JSON");
  const saved = JSON.parse(w.localStorage.getItem("nk.creds"));
  assert(saved.key === "k" && saved.admin === "a", "creds persisted");
});

testUi("save & test: host stays down — save persists, cause named with next step", async () => {
  const w = await loadShell(async () => resp(503, "<html>spin up</html>", "text/html"));
  const st = w.document.querySelector("#cstat");
  const out = await w.saveTestConnection(st,
    { url: "https://router.test", key: "k2", admin: "" }, async () => {});
  assert(out === null, "test failed");
  assert(st.textContent.includes("saved"), `save acknowledged: ${st.textContent}`);
  assert(/host restarting/i.test(st.textContent), `cause class: ${st.textContent}`);
  assert(!st.textContent.includes("Non-JSON"), "never raw Non-JSON");
  const saved = JSON.parse(w.localStorage.getItem("nk.creds"));
  assert(saved.key === "k2", "save persisted despite test failure (save ≠ test)");
});

testUi("save & test: auth rejected is not retried and names the fix", async () => {
  let modelCalls = 0;
  const w = await loadShell(async (url) => {
    if (url.includes("/health")) return resp(200, JSON.stringify({ ok: true, coverage: {} }));
    if (url.includes("/v1/models")) { modelCalls++; return resp(401, JSON.stringify({ error: { message: "bad key" } })); }
    throw new Error("unexpected " + url);
  });
  const st = w.document.querySelector("#cstat");
  await w.saveTestConnection(st, { url: "https://router.test", key: "bad", admin: "" }, async () => {});
  assert(modelCalls === 1, "auth failure not retried");
  assert(/auth rejected/.test(st.textContent), `cause: ${st.textContent}`);
});

test("arena lookup is indexed: exact + variant, 4600 lookups fast", () => {
  const prior: ArenaPrior = {
    source: "test", fetchedAt: Date.now(), publishDate: null,
    entries: Array.from({ length: 500 }, (_, i) => ({
      model: i === 0 ? "claude-opus-4-6-thinking" : `model-${i}-thinking`,
      rank: i + 1, rating: 1500 - i,
    })),
  };
  assert(arenaLookup(prior, "anthropic/claude-opus-4.6")?.rank === 1, "variant match");
  assert(arenaLookup(prior, "org/model-42-thinking")?.rank === 43, "exact match");
  assert(arenaLookup(prior, "org/unknown-xyz") === undefined, "miss");
  const t = performance.now();
  let hits = 0;
  for (let i = 0; i < 4600; i++) if (arenaLookup(prior, `org/model-${i % 700}`)) hits++;
  const ms = performance.now() - t;
  assert(hits > 0 && ms < 200, `4600 lookups took ${ms.toFixed(0)}ms (was ~833ms linear)`);
});

test("traces list bounded: summaries without io, partial under budget", () => {
  for (let i = 0; i < 40; i++) {
    const s = startTrace("chat", {});
    s.io("request", JSON.stringify({ messages: [{ role: "user", content: "hello " + "x".repeat(30000) }] }));
    s.io("response", "y".repeat(30000));
    s.end("ok");
  }
  const { entries, total } = listTracesBounded(40, 250);
  assert(entries.length === 40 && total >= 40, "entries returned");
  assert(entries[0].root.io === undefined, "io stripped from list summary");
  assert(entries[0].newestUser.startsWith("hello"), "newestUser still derived");
  const bytes = JSON.stringify(entries).length;
  assert(bytes < 200_000, `list payload ${bytes} bytes (was ~60KB per entry with io)`);
  const cut = listTracesBounded(40, -1);
  assert(cut.partial === true && cut.entries.length < 40, "budget cut reports partial");
});

test("scoreboard writes coalesce: burst on one tuple = one KV write", async () => {
  const before = { ...tupleWriteStats };
  const id = `savetest-${Date.now()}::m1`;
  const pending = Array.from({ length: 6 }, () => recordTupleFailure(id, "HTTP_500: upstream exploded"));
  await Promise.all(pending);
  await flushTupleRecords();
  const writes = tupleWriteStats.writes - before.writes;
  const coalesced = tupleWriteStats.coalesced - before.coalesced;
  assert(writes === 1, `6 observations -> ${writes} KV writes`);
  assert(coalesced === 5, `coalesced ${coalesced}`);
});
