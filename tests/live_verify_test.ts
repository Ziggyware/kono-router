import {
  classifyChat,
  classifyImages,
  classifySse,
  classifyStorage,
  parseBaseUrl,
  parseConfig,
  probePlan,
  sanitizeDetail,
  summarize,
} from "../scripts/live-verify.ts";

function assert(value: unknown, message = "assertion failed"): asserts value {
  if (!value) throw new Error(message);
}
function throws(fn: () => unknown, pattern: RegExp, label: string) {
  try { fn(); throw new Error(`${label}: unexpected success`); }
  catch (e) { assert(pattern.test(String(e)), `${label}: ${String(e)}`); }
}

Deno.test("live-verify: base URL requires https off-loopback and rejects credentials/query", () => {
  assert(parseBaseUrl("http://localhost:8000/") === "http://localhost:8000");
  assert(parseBaseUrl("https://example.com/") === "https://example.com");
  throws(() => parseBaseUrl("http://example.com"), /https/, "plain http remote");
  throws(() => parseBaseUrl("https://user:pass@example.com"), /credentials/, "embedded credentials");
  throws(() => parseBaseUrl("https://example.com/?x=1"), /query/, "query string");
  throws(() => parseBaseUrl("not-a-url"), /valid URL/, "garbage");
});

Deno.test("live-verify: defaults are read-only; spendy probes need explicit flags", () => {
  const cfg = parseConfig({});
  assert(cfg.model === "free:auto" && cfg.timeoutMs === 30_000);
  assert(JSON.stringify(probePlan(cfg)) === JSON.stringify(["health", "models", "storage", "dashboard", "openapi"]));
  const all = parseConfig({
    KONO_LIVE_CHAT: "1", KONO_LIVE_STREAM: "true", KONO_LIVE_IMAGES: "yes",
    KONO_LIVE_PROTOCOLS: "1", KONO_LIVE_MCP_CALL: "1", KONO_LIVE_A2A_TASK: "1",
    KONO_LIVE_SPECIFIC_ENDPOINTS: "1", KONO_LIVE_MCP_ARGS: '{"expression":"1+1"}',
  });
  const plan = probePlan(all);
  for (const p of ["chat", "stream", "images", "mcp-initialize", "mcp-tools-list", "a2a-agent-card", "mcp-tools-call", "a2a-task", "specific-endpoints"]) {
    assert(plan.includes(p), `expected ${p} in plan`);
  }
  assert(all.mcpArgs.expression === "1+1");
  throws(() => parseConfig({ KONO_LIVE_TIMEOUT_MS: "5" }), /1000\.\.180000/, "timeout too small");
  throws(() => parseConfig({ KONO_LIVE_MCP_ARGS: "[1]" }), /JSON object/, "mcp args not object");
});

Deno.test("live-verify: degraded chat is a fail even with HTTP 200 content", () => {
  const degraded = { kono: { degraded: true }, choices: [{ message: { content: "[kono-router] No upstream..." } }] };
  const c = classifyChat(degraded, false);
  assert(!c.ok && c.degraded);
  assert(!classifyChat({ choices: [{ message: { content: "hi" } }] }, true).ok, "header-only degraded must fail");
  assert(classifyChat({ choices: [{ message: { content: "live-ok" } }] }, false).ok);
  assert(!classifyChat({ choices: [{ message: { content: "  " } }] }, false).ok, "empty content must fail");
});

Deno.test("live-verify: SSE requires content, [DONE], and no in-band degradation", () => {
  const good = 'data: {"choices":[{"delta":{"content":"live-ok"}}]}\n\ndata: [DONE]\n\n';
  const g = classifySse(good);
  assert(g.ok && g.done && g.frames === 1 && g.contentChars === 7);
  assert(!classifySse('data: {"choices":[{"delta":{"content":"x"}}]}\n\n').ok, "missing DONE");
  assert(!classifySse('data: {"kono":{"degraded":true},"choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n').ok, "in-band degraded");
  assert(!classifySse("data: [DONE]\n\n").ok, "no frames");
  assert(!classifySse(": keepalive\n\ndata: [DONE]\n\n").ok, "keepalive is not progress");
});

Deno.test("live-verify: images pass only with a usable image; still_processing is warn", () => {
  assert(classifyImages(200, { data: [{ url: "https://img.example/x.png" }] }).status === "pass");
  assert(classifyImages(200, { data: [{ b64_json: "AAAA" }] }).status === "pass");
  assert(classifyImages(200, { data: [{}] }).status === "fail", "empty data item is not an image");
  assert(classifyImages(503, { kono: { still_processing: true } }).status === "warn");
  assert(classifyImages(503, {}).status === "fail", "bare 503 is not still_processing");
});

Deno.test("live-verify: storage classification surfaces volatile memory; sanitize redacts secrets", () => {
  const volatile = classifyStorage({ storage: { backend: "memory", persistent: false, durability: "volatile" } });
  assert(volatile.backend === "memory" && !volatile.persistent && volatile.durability === "volatile");
  assert(classifyStorage({ storage: { backend: "turso", persistent: true, durability: "remote" } }).persistent);
  const out = sanitizeDetail("failed Bearer abc123 at https://user:pw@host/x with key sekret", ["sekret"]);
  assert(!out.includes("abc123") && !out.includes("sekret") && !out.includes("pw@") && !out.includes("https://"), out);
});

Deno.test("live-verify: summarize fails the run only on fail, never on skip/warn", () => {
  const base = { name: "x", detail: "" };
  assert(summarize([{ ...base, status: "pass" }, { ...base, status: "skip" }, { ...base, status: "warn" }]).exitCode === 0);
  assert(summarize([{ ...base, status: "fail" }]).exitCode === 1);
});
