// Conversation-save resilience (user 2026-12-19): the
// "/v1/conversations/current: net error (PUT) Failed to fetch" console row
// was the browser rejecting oversized keepalive PUTs at page teardown plus
// net-watch duplicating a save failure the persistence queue already
// retries. The save must survive, and the console must not carry teardown
// or app-handled noise.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const read = (p: string) => Deno.readTextFile(new URL(`../${p}`, import.meta.url));

Deno.test("keepalive saves never send a body the browser will reject", async () => {
  const src = await read("ui/chat-persistence.js");
  assert(src.includes("if (keepalive && body.length > 60000)"), "keepalive bodies are size-checked");
  assert(src.includes("convPutStats.skipped++"), "the doomed PUT is skipped and counted");
  assert(src.includes('putConv(copy, true, sess)'), "pagehide still sends small conversations keepalive");
  assert(src.includes('addEventListener("pagehide", () => flushConv(true))'), "pagehide flush knows the page is closing");
  assert(src.includes('document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushConv(false); })'), "hidden pages flush over a normal fetch");
  assert(src.includes("clearTimeout(q.debounce)"), "the hidden-page flush sends immediately, not after the debounce");
});

Deno.test("handled and teardown fetches are quiet in the workspace console", async () => {
  const src = await read("ui/chat-persistence.js");
  assert(src.includes("konoQuiet: true"), "the save fetch is marked app-handled");
  const watch = await read("ui/net-watch.js");
  assert(watch.includes("init?.keepalive || init?.konoQuiet"), "keepalive teardown and quiet fetches are never reported");
  assert(watch.includes("res.status >= 500 && !init?.konoQuiet"), "quiet fetch 5xx responses are not reported either");
  assert(watch.includes("err?.name === \"AbortError\""), "aborts stay unreported");
});

Deno.test("a failed save still backs off and retries (never silently dropped)", async () => {
  const src = await read("ui/chat-persistence.js");
  assert(src.includes("scheduleConvRetry(sess, backoff)"), "transient failures back off and retry");
  assert(src.includes("if (!q.pending || q.pending.savedAt < copy.savedAt) q.pending = copy;"), "the latest copy is kept pending");
  assert(src.includes("noteSaveState()"), "real data risk (local write failed too) still toasts");
});
