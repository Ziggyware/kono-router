// Adaptive router thinking (engine/router-think.ts): difficulty estimation,
// effort escalation that only ever rises above provider default, lane
// nudging restricted to auto mode, and deterministic rationale output.
import { thinkComplexity, thinkRoute, thinkTier } from "../engine/router-think.ts";
import type { ThinkInput } from "../engine/router-think.ts";
import { classifyTask } from "../learning.ts";
import type { RoutingMode } from "../types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const base = (over: Partial<ThinkInput> = {}): ThinkInput => ({
  taskCtx: classifyTask({ messages: [{ role: "user", content: "hello there" }] }),
  mode: "fast",
  autoLane: true,
  planeActive: false,
  builder: false,
  stallArtifact: false,
  hasVerifier: false,
  testChecks: 0,
  gateOn: false,
  agentRounds: 0,
  historyTokens: 40,
  historyMessages: 1,
  ...over,
});

const heavyBuild = (over: Partial<ThinkInput> = {}): ThinkInput => ({
  ...base({
    taskCtx: classifyTask({
      messages: [{
        role: "user",
        content:
          "Refactor the api endpoint and fix every compile error: ```ts\nexport function handler() {}\n``` " +
          "write tests, keep typescript strict, and verify the build. ".repeat(60),
      }],
      hasTools: true,
    }),
    mode: "fast",
    planeActive: true,
    hasVerifier: true,
    testChecks: 3,
    gateOn: true,
    agentRounds: 16,
    historyTokens: 24_000,
    historyMessages: 180,
  }),
  ...over,
});

Deno.test("router think: trivial chat stays cheap — no escalation, no nudge", () => {
  const plan = thinkRoute(base());
  assert(plan.complexity < 0.25, `complexity ${plan.complexity}`);
  assert(plan.tier === "trivial", plan.tier);
  assert(plan.escalateEffort === null, "trivial chat must not escalate effort");
  assert(!plan.modeNudge, "trivial chat must not nudge the lane");
  assert(plan.rationale.length > 10, "rationale present");
});

Deno.test("router think: hard agent builds escalate thinking only when the caller left it unset", () => {
  const unset = thinkRoute(heavyBuild());
  assert(unset.complexity >= 0.55, `complexity ${unset.complexity}`);
  assert(unset.tier === "heavy", unset.tier);
  assert(unset.escalateEffort === "high", "hard non-workspace turn escalates to high");

  const callerSays = thinkRoute(heavyBuild({ callerEffort: "low" }));
  assert(callerSays.escalateEffort === null, "caller effort is never overridden");

  const artifact = thinkRoute(heavyBuild({ stallArtifact: true }));
  assert(artifact.escalateEffort === null, "workspace artifact turns keep provider default");

  const builder = thinkRoute(heavyBuild({ builder: true }));
  assert(builder.escalateEffort === null, "builder profile stays deterministic");
});

Deno.test("router think: auto fast lane nudges to smart only on heavy structure", () => {
  const nudge = thinkRoute(heavyBuild({ mode: "fast", autoLane: true }));
  assert(nudge.modeNudge, "heavy auto request should leave the fast lane");

  const explicitLane = thinkRoute(heavyBuild({ mode: "fast", autoLane: false }));
  assert(!explicitLane.modeNudge, "an explicit free:fast request is never overridden");

  const alreadySmart = thinkRoute(heavyBuild({ mode: "smart", autoLane: true }));
  assert(!alreadySmart.modeNudge, "smart lane needs no nudge");

  const codeLane = thinkRoute(base({ mode: "code" as RoutingMode }));
  assert(!codeLane.modeNudge, "code lane is never nudged");
});

Deno.test("router think: complexity is bounded, tiered consistently and deterministic", () => {
  const light = thinkRoute(base({ taskCtx: classifyTask({ messages: [{ role: "user", content: "what is the capital of France?" }] }) }));
  assert(light.complexity >= 0 && light.complexity <= 1, `bounded: ${light.complexity}`);
  assert(thinkTier(light.complexity) === light.tier, "tier matches complexity");

  const a = thinkRoute(heavyBuild());
  const b = thinkRoute(heavyBuild());
  assert(a.complexity === b.complexity && a.rationale === b.rationale, "deterministic deliberation");

  // Every structural signal can only add difficulty: an empty request is
  // never harder than the same request with the full agent stack.
  const bare = thinkComplexity(base());
  const full = thinkComplexity(heavyBuild());
  assert(full > bare, `stack must raise difficulty: ${bare} -> ${full}`);
  assert(thinkComplexity(base({ historyTokens: 1_000_000 })) <= 1, "clamped at 1");
});
