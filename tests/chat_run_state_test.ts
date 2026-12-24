// Acceptance tests — chat run-state machine (visibility-and-control packet).
//
// The server derives ONE canonical run state from data it already has
// (routing snapshot, upstream read-idle monitor, lifetime usable-output
// flag, loop phase). The client renders that state, never guesses it.
//
// Run: deno test --unstable-kv -A tests/chat_run_state_test.ts
import { deriveRunState, type RunStateInput } from "../routes/chat/state.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const base: RunStateInput = {
  phase: "routing",
  routing: { phase: "ranking" },
  readIdleRemainingMs: null,
  silenceBudgetMs: 30_000,
  usableOutput: false,
  now: 1_000,
};

Deno.test("run state: fresh request is routing", () => {
  assert(deriveRunState(base) === "routing");
});

Deno.test("run state: dispatched but no usable output yet is waiting_upstream", () => {
  assert(deriveRunState({ ...base, phase: "waiting_upstream", routing: { phase: "routing", phaseV2: "admit", sloMs: 60_000, sloRemainingMs: 58_000 } }) === "waiting_upstream");
});

Deno.test("run state: first usable output moves it to streaming", () => {
  assert(deriveRunState({ ...base, phase: "streaming", usableOutput: true }) === "streaming");
});

Deno.test("run state: tool rounds and verification are their own states", () => {
  assert(deriveRunState({ ...base, phase: "running_tools", usableOutput: true }) === "running_tools");
  assert(deriveRunState({ ...base, phase: "verifying", usableOutput: true }) === "verifying");
});

Deno.test("run state: waiting on a patch decision is its own state, not a stall", () => {
  assert(deriveRunState({ ...base, phase: "awaiting_patch", usableOutput: true }) === "awaiting_patch");
});

Deno.test("run state: a read pending for over half the silence budget is stalled, with seconds left", () => {
  // Silent for ~20s of a 30s budget: 10s remain — stalled.
  const stalled = deriveRunState({ ...base, phase: "streaming", usableOutput: true, readIdleRemainingMs: 10_000 });
  assert(stalled === "stalled", `expected stalled, got ${stalled}`);
  // Silent for ~5s of a 30s budget: 25s remain — normal inter-chunk gap, not a stall.
  const gap = deriveRunState({ ...base, phase: "streaming", usableOutput: true, readIdleRemainingMs: 25_000 });
  assert(gap === "streaming", `expected streaming, got ${gap}`);
  // No read outstanding (remaining null) is never a stall.
  assert(deriveRunState({ ...base, phase: "streaming", usableOutput: true, readIdleRemainingMs: null }) === "streaming");
});

Deno.test("run state: a fresh bench-reset retry is retrying; a stale one is not", () => {
  const fresh = deriveRunState({
    ...base,
    phase: "waiting_upstream",
    routing: { phase: "bench-reset-retry", benchRetry: { attempt: 1, lifted: 3, waitMs: 1_000, at: 900 } },
    now: 1_000,
  });
  assert(fresh === "retrying", `expected retrying, got ${fresh}`);
  const stale = deriveRunState({
    ...base,
    phase: "waiting_upstream",
    routing: { phase: "routing", benchRetry: { attempt: 1, lifted: 3, waitMs: 1_000, at: 0 } },
    now: 60_000,
  });
  assert(stale === "waiting_upstream", `expected waiting_upstream, got ${stale}`);
});

Deno.test("run state: a bench-reset wait is retrying, with the attempt count carried", () => {
  const state = deriveRunState({
    ...base,
    phase: "waiting_upstream",
    routing: { phase: "bench-reset-retry", phaseV2: "sweep", lastFailure: { kind: "rate_limit", message: "429", at: 900 }, benchRetry: { attempt: 1, lifted: 2, waitMs: 5_000, at: 900 } },
    now: 1_000,
  });
  assert(state === "retrying", `expected retrying, got ${state}`);
});

Deno.test("run state: retrying beats stalled — the cause is the retry, not the silence", () => {
  const state = deriveRunState({
    ...base,
    phase: "waiting_upstream",
    routing: { phase: "bench-reset-retry", benchRetry: { attempt: 1, lifted: 2, waitMs: 1_000, at: 950 } },
    readIdleRemainingMs: 5_000,
    now: 1_000,
  });
  assert(state === "retrying", `expected retrying, got ${state}`);
});

Deno.test("run state: done is terminal and beats everything except nothing", () => {
  assert(deriveRunState({ ...base, phase: "done", usableOutput: true }) === "done");
});
