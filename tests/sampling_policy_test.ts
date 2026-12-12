// Packet 3 acceptance: ONE sampling policy (engine/sampling.ts).
// max_tokens, temperature and every other sampling clamp live there; the
// chat route, the sampling builder and the resume path all read it.
// The 79b7d04 contract is pinned: an explicit max_tokens reaches upstream
// verbatim up to 32768 (50000 clamps to 32768); the per-turn budget (8192
// default) applies ONLY when the caller did not request max_tokens.
// Written BEFORE the implementation: the import fails until the policy
// module exists, and the resume-path pins fail while runs.ts still clamps
// explicit requests to the turn budget.
import {
  DEFAULT_TURN_BUDGET_TOKENS,
  MAX_TOKENS_CEILING,
  artifactOutputTokens,
  clampSampling,
  clampTemperature,
  resolveMaxTokens,
  turnOutputBudget,
} from "../engine/sampling.ts";
import { buildCompletionOptions } from "../routes/chat/sampling.ts";
import { resumeRequestMessages } from "../routes/chat/runs.ts";
import type { Json } from "../types.ts";

function assertEq(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) throw new Error(`${message}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// KV keeps a long-lived resource open; background syncs may outlive a test.
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
}

test("sampling policy: the 79b7d04 contract — explicit max_tokens is verbatim up to 32768", () => {
  assertEq(MAX_TOKENS_CEILING, 32_768, "max_tokens ceiling");
  assertEq(DEFAULT_TURN_BUDGET_TOKENS, 8_192, "default turn budget");
  assertEq(resolveMaxTokens(32_768, 8_192), 32_768, "explicit 32768 reaches upstream verbatim");
  assertEq(resolveMaxTokens(50_000, 8_192), 32_768, "explicit 50000 clamps to the 32768 ceiling, not the turn budget");
  assertEq(resolveMaxTokens(4_000, 8_192), 4_000, "explicit 4000 is untouched");
  assertEq(resolveMaxTokens(0, 8_192), 1, "explicit 0 clamps to at least 1");
  assertEq(resolveMaxTokens(undefined, 8_192), 8_192, "absent request falls back to the turn budget");
  assertEq(resolveMaxTokens(undefined, undefined), undefined, "absent request with no fallback stays undefined");
});

test("sampling policy: turn budget env handling", async () => {
  await withEnv({ KONO_TURN_OUTPUT_BUDGET_TOKENS: undefined }, () => {
    assertEq(turnOutputBudget(), 8_192, "default turn budget");
  });
  await withEnv({ KONO_TURN_OUTPUT_BUDGET_TOKENS: "100000" }, () => {
    assertEq(turnOutputBudget(), 32_768, "env turn budget clamps to the 32768 ceiling");
  });
  await withEnv({ KONO_TURN_OUTPUT_BUDGET_TOKENS: "0" }, () => {
    assertEq(turnOutputBudget(), 1, "env turn budget clamps to at least 1");
  });
  await withEnv({ KONO_TURN_OUTPUT_BUDGET_TOKENS: "banana" }, () => {
    assertEq(turnOutputBudget(), 8_192, "unparseable env falls back to the default");
  });
});

test("sampling policy: every numeric sampling bound lives in the policy", () => {
  assertEq(clampTemperature(3), 2, "temperature caps at 2");
  assertEq(clampTemperature(-1), 0, "temperature floors at 0");
  assertEq(clampSampling("temperature", 3), 2, "temperature via the bounds table");
  assertEq(clampSampling("top_p", 2), 1, "top_p caps at 1");
  assertEq(clampSampling("top_k", 0), 1, "top_k floors at 1");
  assertEq(clampSampling("top_k", 999), 500, "top_k caps at 500");
  assertEq(clampSampling("top_a", 2), 1, "top_a caps at 1");
  assertEq(clampSampling("min_p", -1), 0, "min_p floors at 0");
  assertEq(clampSampling("frequency_penalty", 5), 2, "frequency_penalty caps at 2");
  assertEq(clampSampling("presence_penalty", -5), -2, "presence_penalty floors at -2");
  assertEq(clampSampling("repetition_penalty", 5), 2, "repetition_penalty caps at 2");
  assertEq(clampSampling("seed", 3_000_000_000), 2_147_483_647, "seed caps at int32 max");
  assertEq(clampSampling("max_tokens", 50_000), 32_768, "max_tokens caps at 32768");
  assertEq(clampSampling("max_tokens", 0), 1, "max_tokens floors at 1");
});

test("sampling policy: buildCompletionOptions reads the policy, not its own bounds", () => {
  const explicit = buildCompletionOptions({ max_tokens: 32_768, temperature: 3 } as Json, 8_192, false, []);
  assertEq(explicit.max_tokens, 32_768, "explicit 32768 survives the builder");
  assertEq(explicit.temperature, 2, "temperature 3 clamps to 2 in the builder");
  const clamped = buildCompletionOptions({ max_tokens: 50_000 } as Json, 8_192, false, []);
  assertEq(clamped.max_tokens, 32_768, "explicit 50000 clamps to 32768 in the builder");
  const fallback = buildCompletionOptions({} as Json, 16_384, false, []);
  assertEq(fallback.max_tokens, 16_384, "absent request uses the artifact budget");
  const none = buildCompletionOptions({} as Json, undefined, false, []);
  assertEq(none.max_tokens, undefined, "absent request with no budget stays undefined for the route to default");
});

test("sampling policy: the resume path honors the same contract", () => {
  const base = { messages: [], streamedText: "", pendingToolCalls: [] };
  const explicit = resumeRequestMessages({ ...base, maxTokens: 32_768 });
  assertEq(explicit.maxTokens, 32_768, "resumed explicit 32768 must not shrink to the turn budget");
  const over = resumeRequestMessages({ ...base, maxTokens: 50_000 });
  assertEq(over.maxTokens, 32_768, "resumed explicit 50000 clamps to 32768");
  const absent = resumeRequestMessages(base);
  assertEq(absent.maxTokens, 8_192, "resumed absent request uses the turn budget");
});

test("sampling policy: artifact output floor keeps its env handling", async () => {
  await withEnv({ KONO_MAX_OUTPUT_TOKENS: undefined, NOKEY_MAX_OUTPUT_TOKENS: undefined }, () => {
    assertEq(artifactOutputTokens(), 16_384, "default artifact floor");
  });
  await withEnv({ KONO_MAX_OUTPUT_TOKENS: "4096" }, () => {
    assertEq(artifactOutputTokens(), 4_096, "env artifact floor");
  });
  await withEnv({ KONO_MAX_OUTPUT_TOKENS: "100000" }, () => {
    assertEq(artifactOutputTokens(), 65_536, "artifact floor caps at 65536");
  });
  await withEnv({ KONO_MAX_OUTPUT_TOKENS: "0" }, () => {
    assertEq(artifactOutputTokens(), 0, "0 disables the artifact floor");
  });
});
