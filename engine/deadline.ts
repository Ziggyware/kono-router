/** Single deadline authority: every timeout value in the chat/dispatch path
 *  is computed here and only here.
 *
 *  The 120s bug happened because three timeouts disagreed (read-idle kill,
 *  per-mode deadlines, generic request timeout). The slice unified the wall
 *  budget; this module collapses the remaining duplicate knobs — the
 *  per-tier first-token budgets, the attempt kill floor/ceiling, the
 *  upstream first-token and stall-checkpoint budgets, the bench-reset waits,
 *  the specific-endpoint budgets, the per-tool operational timeouts, the
 *  preflight/error-body caps, and the fast-fail silence budget,
 *  no-usable-output hard bound and checkpoint-save cap — into named
 *  getters with one canonical default each. Callers read a getter; they
 *  never name an env var or a default of their own. tests/deadline_authority_test.ts enforces this
 *  statically: no `timeoutSetting(` and no dispatch-timeout env literal
 *  outside this file (except the settings UI's metadata table in
 *  engine/runtime-settings.ts, which displays values the authority computes).
 *
 *  Getters take an optional env reader (default: live Deno.env) so the
 *  settings UI can validate a PROPOSED map without applying it, and so
 *  tests can pin values without mutating process env. The reader is never
 *  cached: every call re-reads, so a runtime settings update applies to
 *  the next request.
 *
 *  Deliberately NOT here: transport keepalive (KONO_IDLE_MS — liveness,
 *  not a deadline, and it never extends the wall budget), the image/host/
 *  web/retention/poll operational timeouts (separate subsystems with their
 *  own budgets), KONO_CHAT_REPEAT_READ_ROUNDS (rounds, not ms) and
 *  KONO_TOOL_RESULT_BYTES (bytes, not ms). */
import { operationalNumber, toolTimeoutKey } from "./operational-settings.ts";
import type { RoutingMode } from "../types.ts";

export type EnvReader = (name: string) => string | undefined;
const liveEnv: EnvReader = (name) => Deno.env.get(name);

/** Positive, bounded millisecond settings. Invalid values retain the default. */
export function timeoutSettingFrom(readEnv: EnvReader, name: string, fallback: number, max = 1_800_000): number {
  const raw = readEnv(name);
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(1, Math.round(n))) : fallback;
}

export function timeoutSetting(name: string, fallback: number, max = 1_800_000): number {
  return timeoutSettingFrom(liveEnv, name, fallback, max);
}

/** Bound a pending operation, including implementations that ignore AbortSignal. */
export async function withReadDeadline<T>(pending: Promise<T>, ms: number, abort: (reason: Error) => void, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`TIMEOUT_UPSTREAM_${phase}: ${ms}ms`);
        abort(error);
        reject(error);
      }, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function positiveLimit(value: number | undefined, fallback: number, max: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(max, Math.round(value!))) : fallback;
}

// --- Shared run wall budget (the slice's one clock) -------------------------

/** Thirty minutes: the single shared wall-time budget for a run, from
 * request start through setup, dispatch, tool rounds and retries. */
export const RUN_WALL_BUDGET_MS = 1_800_000;
export function runWallBudgetMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_RUN_WALL_BUDGET_MS", RUN_WALL_BUDGET_MS, 1_800_000);
}

/** How many deadline auto-continuations a run may consume. Retained as
 * configuration (default 2); continuations draw from the shared wall
 * budget and cannot extend it, so no fresh window is ever granted. */
export function chatDeadlineAutoContinueRounds(readEnv: EnvReader = liveEnv): number {
  const raw = readEnv("KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n))) : 2;
}

/** Waits before the single allowed bench-reset recovery retry per dispatch.
 *  One 5s wait: this retry re-attempts providers that just rate-limited,
 *  so it paces instead of immediately re-hitting their quotas (the
 *  immediate-retry rule governs checkpoint resume, not quota walls).
 *  Still one element — no doubling schedule is resurrected. */
export function benchResetWaitsMs(readEnv: EnvReader = liveEnv): number[] {
  return [timeoutSettingFrom(readEnv, "KONO_CHAT_BENCH_WAIT_MS", 5_000, 60_000)];
}

/** How long an auth/credits/WAF failure benches a whole provider (all of its
 *  tuples) in the ranked pools. Those failure classes are properties of the
 *  credential or the edge, not of one model, so sibling models fail
 *  identically until a human fixes the key. Long by design (2 h); the
 *  exhaustive sweep still re-attempts benched providers when the ranked pool
 *  comes up empty (same contract as the provider breaker). 0 disables. */
export function providerFatalMs(readEnv: EnvReader = liveEnv): number {
  const raw = readEnv("KONO_PROVIDER_FATAL_MS");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(86_400_000, Math.round(n)) : 7_200_000;
}

/** How long a 429 / anonymous-quota failure benches a whole provider
 *  (all of its tuples). Free-tier upstreams answer with 429 long before the
 *  per-tuple cooldown heals; without a provider-level bench every sibling
 *  model behind the same exhausted quota gets re-tried on every request —
 *  pure quota burn. The effective bench is max(this value, upstream
 *  Retry-After) so a long server-side wait is never shortened. The
 *  exhaustive sweep still re-attempts benched providers when the pool comes
 *  up empty (try-all-before-error). 0 disables. */
export function providerRateLimitMs(readEnv: EnvReader = liveEnv): number {
  const raw = readEnv("KONO_PROVIDER_RATELIMIT_MS");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(900_000, Math.round(n)) : 120_000;
}

// --- Routing v2: one time-to-first-token SLO -----------------------------------
// The v2 phase machine (admit → widen → sweep → degrade) shares ONE SLO
// clock instead of four sequential tier budgets. The SLO stops ADMISSION
// of new attempts when it expires; in-flight attempts (bounded by their
// own kill ceilings / the silence budget) settle or win. 0 disables the
// SLO stop-admission (phases then behave like an unbounded ladder) —
// never recommended outside debugging.

/** Hard cap on the admit→degrade first-token race, seconds-of-wall, not
 *  a per-tier slice. Try-all-before-error survives: the sweep under the
 *  SLO attempts every configured endpoint in parallel windows. */
export const TTFT_SLO_MS = 60_000;
export function ttftSloMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_CHAT_TTFT_SLO_MS", TTFT_SLO_MS, 600_000);
}

/** admit phase length when the pin/top-K has not produced a winner: the
 *  machine widens to a bounded window instead of waiting out the ranked
 *  ladder. */
export const PHASE_ADMIT_MS = 1_500;
export function phaseAdmitMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_CHAT_PHASE_ADMIT_MS", PHASE_ADMIT_MS, 60_000);
}
/** widen phase target window (concurrent attempts over the ranked pool). */
export const PHASE_WIDEN_WIDTH = 8;
export function phaseWidenWidth(readEnv: EnvReader = liveEnv): number {
  const raw = readEnv("KONO_CHAT_PHASE_WIDEN_WIDTH");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(32, Math.round(n)) : PHASE_WIDEN_WIDTH;
}

/** widen phase length: bounded parallel window over the ranked pool.
 *  After this the full catalog sweeps through a deep window. */
export const PHASE_WIDEN_MS = 6_000;
export function phaseWidenMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_CHAT_PHASE_WIDEN_MS", PHASE_WIDEN_MS, 120_000);
}

/** Sliding-window width for the sweep phase (sockets admitted at once,
 *  refilled on settle). Bounded by the host connection budget; every
 *  configured endpoint is still attempted across the window. */
export const SWEEP_WINDOW = 12;
export function sweepWindow(readEnv: EnvReader = liveEnv): number {
  const raw = readEnv("KONO_SWEEP_WINDOW");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(32, Math.round(n)) : SWEEP_WINDOW;
}

/** Per-tuple shape quarantine: N consecutive wrong-shape/empty
 *  completions keep a tuple out of the RANKED pools for the quarantine
 *  window. Deterministic failures re-proven every round are pure quota
 *  burn; the exhaustive sweep still reaches quarantined tuples. */
export const SHAPE_QUARANTINE_MS = 600_000;
/** Default strikes before quarantine; the live reader is used at the call
 *  sites so the setting applies without a restart. */
export const SHAPE_QUARANTINE_STRIKES = 3;
export function shapeQuarantineStrikes(readEnv: EnvReader = liveEnv): number {
  const raw = readEnv("KONO_TUPLE_SHAPE_QUARANTINE_STRIKES");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(10, Math.round(n)) : SHAPE_QUARANTINE_STRIKES;
}
export function shapeQuarantineMs(readEnv: EnvReader = liveEnv): number {
  const raw = readEnv("KONO_TUPLE_SHAPE_QUARANTINE_MS");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(86_400_000, Math.round(n)) : SHAPE_QUARANTINE_MS;
}

/** The v2 phase window schedule — pure, so tests can pin every boundary.
 *  admit: launch only the pin + top-K intel picks. widen: a bounded
 *  parallel window over the ranked pool. sweep: the deep sliding window
 *  over the whole catalog. Degrade (post-SLO): admit nothing new; live
 *  attempts settle or win on their own bounds. 0 SLO disables the stop
 *  (sweep window applies from widenMs onward, unbounded in time). */
export interface PhaseWindowConfig {
  admitMs: number;
  widenMs: number;
  sloMs: number;
  topK: number;
  widenWidth: number;
  sweepWindow: number;
}
export type RoutingPhase = "admit" | "widen" | "sweep" | "degrade";
export function phaseWindowAt(elapsedMs: number, cfg: PhaseWindowConfig): { phase: RoutingPhase; width: number } {
  if (cfg.sloMs > 0 && elapsedMs >= cfg.sloMs) return { phase: "degrade", width: 0 };
  if (elapsedMs >= cfg.widenMs) return { phase: "sweep", width: Math.max(1, Math.round(cfg.sweepWindow)) };
  if (elapsedMs >= cfg.admitMs) return { phase: "widen", width: Math.max(1, Math.round(cfg.widenWidth)) };
  return { phase: "admit", width: Math.max(1, Math.round(cfg.topK)) };
}

// --- Upstream ----------------------------------------------------------------

/** First-token deadline per wire-negotiation attempt. */
export function firstTokenMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_UPSTREAM_FIRST_TOKEN_MS", 20_000);
}

/** Silence during an outstanding upstream byte read after first-token
 *  commitment. A stall event fires and the run checkpoints — the stream
 *  is NOT aborted. */
export function stallCheckpointMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_UPSTREAM_STALL_CHECKPOINT_MS", 60_000);
}

/** Maximum time spent reading an upstream HTTP error body for diagnosis.
 *  A registry read, not an env read: the operational rule is the store. */
export function upstreamErrorBodyMs(): number {
  return operationalNumber("KONO_UPSTREAM_ERROR_BODY_MS");
}

// --- Fast-fail (Packet C) -----------------------------------------------------
// Ported from engine/dispatch/timeouts.ts (deleted by the unify landing):
// these are the fast-fail knobs, and they live here so there is still
// exactly one deadline authority — no second timeout surface.

/** Upstream silence budget for a committed stream: how long a committed
 *  upstream may go without emitting a byte before the tail read aborts
 *  with TIMEOUT_UPSTREAM_SILENCE (classified as a timeout and
 *  gateway-cutoff-routable). Default 30s: above the 20s first-token
 *  timeout (a committed stream has already proven liveness once) and the
 *  few-second inter-chunk gaps of healthy providers, below the 60s
 *  stall-checkpoint interval and far below the ~120s external gateway
 *  kill, so a dead relay is cut while resume is still cheap. */
export const UPSTREAM_SILENCE_BUDGET_MS = 30_000;
export function upstreamSilenceBudgetMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_UPSTREAM_SILENCE_BUDGET_MS", UPSTREAM_SILENCE_BUDGET_MS);
}

/** F3: a reasoning-mode upstream may legitimately think silently
 *  post-commit far longer than 30s (its first-token kill floor is
 *  already 90s). Reasoning mode therefore defaults to a 90s silence
 *  budget — still below the ~120s gateway kill, and the 60s stall
 *  checkpoint fires first. Precedence: reasoning-specific env, then
 *  the global env (an explicit operator setting always wins over the
 *  mode default), then the mode default. */
export const UPSTREAM_SILENCE_BUDGET_REASONING_MS = 90_000;
export function upstreamSilenceBudgetMsForMode(mode: RoutingMode, readEnv: EnvReader = liveEnv): number {
  if (mode !== "reasoning") return upstreamSilenceBudgetMs(readEnv);
  const specific = readEnv("KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS");
  if (specific?.trim() && Number.isFinite(Number(specific)) && Number(specific) > 0) {
    return timeoutSettingFrom(readEnv, "KONO_UPSTREAM_SILENCE_BUDGET_REASONING_MS", UPSTREAM_SILENCE_BUDGET_REASONING_MS);
  }
  const global = readEnv("KONO_UPSTREAM_SILENCE_BUDGET_MS");
  if (global?.trim() && Number.isFinite(Number(global)) && Number(global) > 0) {
    return upstreamSilenceBudgetMs(readEnv);
  }
  return UPSTREAM_SILENCE_BUDGET_REASONING_MS;
}

/** True when the error is the upstream silence-budget abort. Checked by
 *  message prefix so the chat layer routes it correctly even if the
 *  upstream layer's classifier has not yet been extended for it. */
export function isUpstreamSilenceTimeout(e: unknown): boolean {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  return raw.includes("TIMEOUT_UPSTREAM_SILENCE");
}

/** Hard bound for producing any usable output: a request that has
 *  produced no usable output (no text, no tool call) within this long of
 *  request start is ended with TIMEOUT_NO_USABLE_OUTPUT instead of being
 *  left for the external ~120s gateway kill. Default 900s, matching the provider-exhaustion deadline: try ALL
 *  providers before any error. SSE keepalives / buffered idle spaces
 *  hold the transport open, so the old ~120s gateway-kill rationale no
 *  longer justifies cutting a run that is still walking providers. */
export const NO_USABLE_OUTPUT_HARD_BOUND_MS = 900_000;
export function noUsableOutputHardBoundMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_NO_USABLE_OUTPUT_MS", NO_USABLE_OUTPUT_HARD_BOUND_MS);
}

/** Bound on one checkpoint save (fast-fail repair). A KV checkpoint save
 *  is a few small writes that normally complete in milliseconds; under KV
 *  lock contention it can stall indefinitely, and the resume path used to
 *  await it with no timeout — the silence abort fired at ~150ms but the
 *  response stayed open past 10s with nothing left to send. 3000ms is
 *  orders of magnitude above a healthy save yet far below the 30s
 *  upstream-silence budget and the no-usable-output bound, so a
 *  stalled save can never eat the window the client needs for a result
 *  or a clear error. */
export const CHECKPOINT_SAVE_TIMEOUT_MS = 10_000; // KV under lock/memory contention routinely exceeds 3s; a timed-out checkpoint loses the run
export function checkpointSaveTimeoutMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_CHECKPOINT_SAVE_TIMEOUT_MS", CHECKPOINT_SAVE_TIMEOUT_MS);
}

/** Human-decision waits PARK by default (Dec 14: "the system shouldn't
 *  timeout so easily" — a patch decision auto-rejected while the user was
 *  reading the diff). Awaiting the human is never a hang to protect
 *  against: the proposal/question is persisted, the run checkpoints, and
 *  the card stays actionable across stream cuts, resumes and deploys.
 *  0 = park indefinitely (the default); a positive env value opts back
 *  into a bounded wait. Timeouts in this module protect against hung
 *  PROVIDERS/tools (fail over / abort); they never discard user work or
 *  user decisions. See docs/timeouts.md for the full audit. */
export function parkSettingFrom(readEnv: EnvReader, name: string, max: number): number {
  const raw = readEnv(name);
  if (!raw?.trim()) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n === 0 ? 0 : Math.min(max, Math.max(1, Math.round(n)));
}

export const PATCH_DECISION_TIMEOUT_MS = 0;
export function patchDecisionMs(readEnv: EnvReader = liveEnv): number {
  return parkSettingFrom(readEnv, "KONO_PATCH_DECISION_MS", 7 * 24 * 60 * 60_000);
}

/** ask_user wait: parks indefinitely by default (0), same rule as patch
 *  decisions. A positive KONO_ASK_USER_MS opts into expiry (cap raised
 *  from 900s to 7 days); expiry then resolves as an explicit timed-out
 *  tool result, never as an answer. */
export const ASK_USER_TIMEOUT_MS = 0;
export function askUserMs(readEnv: EnvReader = liveEnv): number {
  return parkSettingFrom(readEnv, "KONO_ASK_USER_MS", 7 * 24 * 60 * 60_000);
}

// --- Attempt kill floor / ceiling -------------------------------------------

/** Mode cap on the kill floor default: the policy floor is never allowed
 *  to exceed it (reasoning attempts get longer; everything else is 6s). */
const KILL_FLOOR_MODE_CAP: Record<RoutingMode, number> = { fast: 6_000, smart: 6_000, code: 6_000, reasoning: 20_000 };
const KILL_CEIL_DEFAULT: Record<RoutingMode, number> = { fast: 30_000, smart: 30_000, code: 30_000, reasoning: 45_000 };

/** Adaptive first-token kill floor for one attempt. An env override wins;
 *  otherwise the tier policy's floor, capped by the mode cap. */
export function killFloorMs(mode: RoutingMode, policyKillFloorMs: number, readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(
    readEnv,
    `KONO_CHAT_KILL_FLOOR_${mode.toUpperCase()}_MS`,
    Math.min(policyKillFloorMs, KILL_FLOOR_MODE_CAP[mode]),
  );
}

/** Adaptive first-token kill ceiling for one attempt. Never below the
 *  floor that was just computed for the same attempt. */
export function killCeilMs(mode: RoutingMode, floorMs: number, readEnv: EnvReader = liveEnv): number {
  return Math.max(
    floorMs,
    timeoutSettingFrom(readEnv, `KONO_CHAT_KILL_CEIL_${mode.toUpperCase()}_MS`, KILL_CEIL_DEFAULT[mode]),
  );
}

/** Floor/ceiling consistency check for the settings UI: returns an error
 *  message when the proposed floor exceeds the proposed (raw, unfloored)
 *  ceiling, else null. */
export function checkKillFloorCeil(mode: RoutingMode, policyKillFloorMs: number, readEnv: EnvReader): string | null {
  const floor = killFloorMs(mode, policyKillFloorMs, readEnv);
  const ceil = timeoutSettingFrom(readEnv, `KONO_CHAT_KILL_CEIL_${mode.toUpperCase()}_MS`, KILL_CEIL_DEFAULT[mode]);
  return floor > ceil ? `${mode.toUpperCase()}: attempt floor must not exceed ceiling.` : null;
}

/** Hedge pacing bounds for the phase dispatch (Performance · Hedges). The
 *  operational rules are the store; this is the only read site. */
export function hedgeMinMs(): number {
  return operationalNumber("KONO_CHAT_HEDGE_MIN_MS");
}
export function hedgeMaxMs(): number {
  return operationalNumber("KONO_CHAT_HEDGE_MAX_MS");
}

/** Provider endpoint cool-down after a network-level endpoint failure
 *  (refused/timeout). The operational rule is the store; this is the only
 *  read site. */
export function providerCoolMs(): number {
  return operationalNumber("KONO_PROVIDER_COOL_MS");
}

// --- Specific endpoints -------------------------------------------------------

/** First-token attempt budget for each admitted specific endpoint. */
export function specificAttemptMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_SPECIFIC_ATTEMPT_MS", 20_000);
}

/** First usable-token probe deadline before a configured endpoint/key/model
 *  can be added. */
export function specificProbeMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_SPECIFIC_PROBE_MS", 10_000, 60_000);
}

/** Deadline for listing models on a specific endpoint. */
export function specificModelsMs(readEnv: EnvReader = liveEnv): number {
  return timeoutSettingFrom(readEnv, "KONO_SPECIFIC_MODELS_MS", 10_000, 60_000);
}

// --- Tool execution -----------------------------------------------------------

export const DEFAULT_TOOL_TIMEOUT_MS = 4_000;
export const MAX_TOOL_TIMEOUT_MS = 900_000;

/** The per-tool execution deadline, resolved in one place: an explicit
 *  per-call timeout overrides either way; otherwise a dynamic/forged tool
 *  uses its own declared timeout_ms (4000ms when it declares none — dynamic
 *  tools have no operational rule, so they must never reach the registry
 *  read), and a built-in tool uses its operational registry default.
 *  One call site: the executor reads its deadline here, never via
 *  operationalNumber directly. */
export function toolTimeoutMs(
  name: string,
  explicitMs?: number,
  opts: { dynamic?: boolean; declaredMs?: number } = {},
): number {
  const base = opts.dynamic
    ? positiveLimit(opts.declaredMs, DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS)
    : operationalNumber(toolTimeoutKey(name));
  return positiveLimit(explicitMs, base, MAX_TOOL_TIMEOUT_MS);
}

// --- Optional context ---------------------------------------------------------

/** Time cap for optional specialist context lookup during chat setup;
 *  expiration skips optional context, never resets the chat deadline.
 *  A registry read, not an env read: the operational rule is the store. */
export function preflightSpecialistMs(): number {
  return operationalNumber("KONO_PREFLIGHT_SPECIALIST_MS");
}
