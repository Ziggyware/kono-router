// Acceptance tests — per-turn token/cost estimate (visibility-and-control packet).
//
// Token usage is NOT recorded per turn anywhere in the chat path today
// (upstream SSE usage is dropped by extractJsonDelta; the only usage
// records live in host/execute/plan.ts ledgers). So the estimate is built
// from real measured characters — the same chars/4 estimator the learning
// path already uses — and labelled estimated. Provider usage, when an
// upstream actually sends it, replaces the estimate for that side. There
// is no price table anywhere in the repo (mesh catalog rows carry no
// pricing), so cost is honestly "unknown", never invented.
//
// Run: deno test --unstable-kv -A tests/chat_turn_usage_test.ts
import { extractJsonDelta } from "../engine/dispatch/sse.ts";
import {
  CHARS_PER_TOKEN,
  estimateTokens,
  promptChars,
  turnUsage,
  TurnUsageTracker,
} from "../routes/chat/usage.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

Deno.test("turn usage: the estimator is chars/4, the same rule the learning path uses", () => {
  assert(CHARS_PER_TOKEN === 4);
  assert(estimateTokens(0) === 0);
  assert(estimateTokens(400) === 100);
  assert(estimateTokens(401) === 101);
  assert(estimateTokens(1) === 1);
});

Deno.test("turn usage: prompt size is the real serialized request the model saw", () => {
  const messages = [{ role: "user", content: "hello" }];
  assert(promptChars(messages) === JSON.stringify(messages).length);
  assert(promptChars([]) === 2, "empty array serializes to []");
});

Deno.test("turn usage: estimate labels itself estimated and cost unknown", () => {
  const u = turnUsage({ promptChars: 4000, completionChars: 800, reasoningChars: 400 });
  assert(u.prompt_tokens === 1000, `prompt ${u.prompt_tokens}`);
  assert(u.completion_tokens === 300, `completion ${u.completion_tokens} (800 content + 400 reasoning)`);
  assert(u.total_tokens === 1300);
  assert(u.estimated === true, "char-based counts are estimates");
  assert(u.source === "estimate");
  assert(u.cost === "unknown", "no price source exists in-repo — cost must say unknown");
});

Deno.test("turn usage: provider usage replaces the estimate for the side it covers", () => {
  const full = turnUsage({
    promptChars: 4000,
    completionChars: 800,
    providerUsage: { prompt_tokens: 123, completion_tokens: 45 },
  });
  assert(full.prompt_tokens === 123 && full.completion_tokens === 45 && full.total_tokens === 168);
  assert(full.estimated === false && full.source === "provider");

  const mixed = turnUsage({
    promptChars: 4000,
    completionChars: 800,
    providerUsage: { completion_tokens: 45 },
  });
  assert(mixed.prompt_tokens === 1000, "prompt stays estimated when the provider only reports completion");
  assert(mixed.completion_tokens === 45);
  assert(mixed.estimated === true && mixed.source === "mixed");
});

Deno.test("turn usage: tracker bills each generation's prompt once and accumulates completion", () => {
  const t = new TurnUsageTracker();
  t.addPrompt([{ role: "user", content: "hello" }]);
  t.addDelta({ content: "abcd" });
  t.addDelta({ content: "ef", reasoning: "ghij" });
  t.addPrompt([{ role: "user", content: "hello" }, { role: "assistant", content: "abcd" }]);
  const u = t.final();
  const prompt = JSON.stringify([{ role: "user", content: "hello" }]).length
    + JSON.stringify([{ role: "user", content: "hello" }, { role: "assistant", content: "abcd" }]).length;
  assert(u.prompt_tokens === Math.ceil(prompt / 4), `prompt ${u.prompt_tokens}`);
  assert(u.completion_tokens === 3, `completion ${u.completion_tokens} (6 content + 4 reasoning chars)`);
  assert(u.estimated === true && u.source === "estimate");
});

Deno.test("turn usage: tracker lets provider usage replace the estimate, and buffered results accumulate", () => {
  const t = new TurnUsageTracker();
  t.addPrompt([{ role: "user", content: "x" }]);
  t.addResult({ content: "abcdefgh", reasoningContent: "ijkl", providerUsage: { prompt_tokens: 50, completion_tokens: 9 } });
  const u = t.final();
  assert(u.prompt_tokens === 50 && u.completion_tokens === 9, "provider numbers win");
  assert(u.estimated === false && u.source === "provider");

  const t2 = new TurnUsageTracker();
  t2.addPrompt([{ role: "user", content: "x" }]);
  t2.addResult({ content: "abcdefgh" });
  t2.addResult({ content: "ijkl" });
  assert(t2.final().completion_tokens === 3, "two buffered generations accumulate (16 chars)");
});

Deno.test("turn usage: upstream usage chunks are parsed, not dropped — including usage-only chunks", () => {
  const withContent = extractJsonDelta({
    choices: [{ delta: { content: "hi" }, finish_reason: null }],
    usage: { prompt_tokens: 10, completion_tokens: 3 },
  });
  assert(withContent?.usage?.prompt_tokens === 10, "usage must survive alongside content");
  assert(withContent?.usage?.completion_tokens === 3);
  assert(withContent?.content === "hi");

  const usageOnly = extractJsonDelta({
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 3 },
  });
  assert(usageOnly?.usage?.prompt_tokens === 10, "a usage-bearing final chunk must not be dropped");

  const bare = extractJsonDelta({
    choices: [{ delta: {} }],
    usage: { prompt_tokens: 7, completion_tokens: 2 },
  });
  assert(bare?.usage?.prompt_tokens === 7, "a bare usage chunk must still yield a delta");

  const camel = extractJsonDelta({
    choices: [{ delta: { content: "x" } }],
    usage: { promptTokens: 11, completionTokens: 4 },
  });
  assert(camel?.usage?.prompt_tokens === 11, "camelCase usage fields are accepted too");
});
