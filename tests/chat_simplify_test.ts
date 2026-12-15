/** Chat simplification: visible changed assistant text batched to the
 * AI every 10s, display-only; no resume-run items in chat. */
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));

async function loadSimplify() {
  const src = await read("ui/chat-simplify.js");
  const sandbox: Record<string, unknown> = {
    textOf: (c: unknown) => typeof c === "string" ? c : "",
    // No document: pure helpers only, no interval started.
    document: undefined,
    setInterval: undefined,
  };
  const run = new Function(...Object.keys(sandbox), `${src}\nreturn globalThis.ChatSimplify;`);
  return run(...Object.values(sandbox)) as {
    INTERVAL_MS: number;
    simplifyHash: (t: string) => string;
    simplifiedText: (m: unknown) => string;
    eligible: (m: unknown, t: string) => boolean;
    parseSimplified: (c: string, n: number) => Map<number, string> | null;
  };
}

Deno.test("simplify: 10s interval, hash-keyed display-only rewrite", async () => {
  const api = await loadSimplify();
  assert(api.INTERVAL_MS === 10000, "every 10 seconds");
  const original = "x".repeat(400);
  const m = { role: "assistant", content: original, _m: { simplified: { hash: api.simplifyHash(original), text: "short" } } };
  assert(api.simplifiedText(m) === "short", "matching rewrite displays");
  assert(m.content === original, "original untouched");
  const changed = { ...m, content: original + "y" };
  assert(api.simplifiedText(changed) === original + "y", "changed original invalidates rewrite");
});

Deno.test("simplify: eligibility skips short/live/error/mostly-code", async () => {
  const api = await loadSimplify();
  const prose = "word ".repeat(100);
  assert(api.eligible({ role: "assistant", _m: {} }, prose), "long prose eligible");
  assert(!api.eligible({ role: "assistant", _m: {} }, "short"), "short skipped");
  assert(!api.eligible({ role: "user", _m: {} }, prose), "user text never rewritten");
  assert(!api.eligible({ role: "assistant", _m: { live: true } }, prose), "streaming skipped");
  assert(!api.eligible({ role: "assistant", _m: { error: "x" } }, prose), "errors skipped");
  assert(!api.eligible({ role: "assistant", _m: {} }, "```js\n" + "code();\n".repeat(80) + "```"), "mostly code skipped");
});

Deno.test("simplify: batched JSON parse, ids bounded", async () => {
  const api = await loadSimplify();
  const out = api.parseSimplified('```json\n{"items":[{"id":0,"text":"a"},{"id":5,"text":"b"},{"id":1,"text":""}]}\n```', 2);
  assert(out?.get(0) === "a" && out.size === 1, "only valid in-range items kept");
  assert(api.parseSimplified("not json", 2) === null, "garbage rejected");
});

Deno.test("simplify: only visible changed messages, one batched request", async () => {
  const src = await read("ui/chat-simplify.js");
  assert(src.includes("getBoundingClientRect"), "visibility checked against viewport");
  assert(src.includes("simplified?.hash === hash"), "unchanged text never re-sent");
  assert(src.includes("inFlight"), "one request in flight");
  assert(src.includes("chatCtl"), "never competes with a live reply");
  assert(src.includes("visibilityState"), "hidden tab sends nothing");
  assert(src.includes("without losing any meaning"), "prompt preserves meaning");
  const index = await read("index.html");
  assert(index.includes("/ui/chat-simplify.js"), "loaded in page");
  const prefs = await read("ui/preferences.js");
  assert(prefs.includes("simplifyChat"), "settings toggle exists");
  const render = await read("ui/chat-render.js");
  assert(render.includes("konoSimplifiedText"), "paint uses display rewrite");
});

Deno.test("chat: no resume-run items", async () => {
  const render = await read("ui/chat-render.js");
  assert(!render.includes('data-act="resume-run"'), "no resume button in error block");
  assert(!render.includes("Waiting to resume"), "no parked-resume heading");
  const banner = await read("ui/runs-banner.js");
  assert(!banner.includes('"Interrupted run"'), "no interrupted-run card");
  assert(!banner.includes('mk("Resume"'), "no Resume button");
  assert(!banner.includes('mk("Reconcile"'), "no Reconcile button");
  assert(banner.includes("Waiting for your answer"), "question card remains");
  assert(banner.includes("continued = true"), "answering continues automatically");
});
