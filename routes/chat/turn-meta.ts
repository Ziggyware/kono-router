// Per-turn metadata for chat setup (Packet B): acceptance checks, the
// verifier derivation, and the one-line turn log. Pure helpers, split out
// of routes/chat/setup.ts so that file stays under the 24 KB cohesive
// ceiling the code-index architecture test enforces.
import type { TaskClass } from "../../learning.ts";

/** The user's acceptance checks, cleaned: non-empty lines, capped at 20.
 *  Shared by the hasVerifier derivation and the prompt injection so the two
 *  can never disagree about what counts as a check. */
export function acceptanceChecks(tests: unknown): string[] {
  return (Array.isArray(tests) ? tests : []).map((t) => String(t).trim()).filter(Boolean).slice(0, 20);
}

/** Whether this turn has an independent verifier. Math/json/tool turns are
 *  verifiable by construction; a code turn is verifiable only when the
 *  caller supplied acceptance checks (kono_tests) — the checks are what the
 *  agent must cover with tests, and the gate then requires those tests to
 *  pass. This is the wire decideCompute's escalation hangs off: with checks
 *  present a high-variance code turn escalates to verify_retry/best_of_n,
 *  without them it stays single-shot. */
export function hasVerifierFor(taskClass: TaskClass, tests: unknown): boolean {
  return taskClass === "math" || taskClass === "json" || taskClass === "tool" ||
    (taskClass === "code" && acceptanceChecks(tests).length > 0);
}

/** One server log line per turn: selected modes + derived settings. Pure, so
 *  tests can pin the format; prepareChatSetup logs exactly this string.
 *  Packet C: `component` is the active code-index feature for the turn
 *  (or "" when none was detected) — it reads `component=none`, never blank,
 *  so a missing component is visible in the log rather than ambiguous. */
export function turnLogLine(f: {
  modes: string[];
  rounds: number;
  gate: string;
  gateRounds: number;
  continueOn: boolean;
  tools: number;
  readonly: boolean;
  preamble: boolean;
  rag: boolean;
  tests: number;
  hasVerifier: boolean;
  compute: string;
  traceId: string;
  component?: string;
}): string {
  const gate = f.gateRounds > 0 ? `${f.gate}+${f.gateRounds}` : f.gate;
  return `[chat] modes=${f.modes.join(",") || "none"} component=${f.component || "none"} rounds=${f.rounds} gate=${gate} continue=${f.continueOn} tools=${f.tools}${f.readonly ? " readonly" : ""} preamble=${f.preamble} rag=${f.rag} tests=${f.tests} has_verifier=${f.hasVerifier} compute=${f.compute} trace=${f.traceId}`;
}
