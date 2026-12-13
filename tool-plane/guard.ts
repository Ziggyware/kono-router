// ---------------------------------------------------------------------------
// Per-request call guard — the ONE identical-call memory for every tool
// entry point (chat rounds via executeOwnedToolCalls, REST via runTracedTool).
//
// Three rules make the loop smarter without changing any tool's contract:
//  1. An exact repeat of a call that already FAILED, with no successful
//     stateful call since (the world has not changed), is not executed again
//     — the caller gets an escalated REPEATED_CALL error instead of burning
//     a round on a guaranteed-identical failure.
//  2. An exact repeat of a SUCCESSFUL call to a tool declared `deterministic`
//     replays the first result, until a stateful call succeeds and may have
//     changed the world. Replays never double-count skill telemetry.
//  3. Identical calls inside one round execute once; the twins share the
//     outcome. (Twin planning lives in the chat planner — the REST entry
//     runs its batch concurrently, so two identical calls racing in one
//     REST batch may both execute; sequential repeats are still blocked.)
//  And the third failure of the same tool in one request earns a router note
//  carrying that tool's measured historical failure mode (applied by the
//  chat planner from the failure count guardRecord returns).
//
// State is keyed by the request's AbortSignal (WeakMap — the state dies
// with the request). A call without a signal gets a fresh throwaway guard
// and is never blocked: callers that pass no signal keep today's behavior.
// ---------------------------------------------------------------------------
import type { ToolExecution } from "./registry.ts";

export interface GuardEntry {
  ok: boolean;
  world: number;
  /** The exact execution, for deterministic replay without re-running. */
  execution?: ToolExecution;
  /** Rendered `role:"tool"` content, for the chat planner's messages. */
  content?: string;
  error?: string;
  code?: string;
}

export interface CallGuard {
  readSignature?: string;
  readRounds: number;
  world: number;
  seen: Map<string, GuardEntry>;
  toolFailures: Map<string, number>;
}

const CALL_GUARDS = new WeakMap<object, CallGuard>();

export function guardFor(signal?: AbortSignal): CallGuard {
  if (!signal) return { readRounds: 0, world: 0, seen: new Map(), toolFailures: new Map() };
  let g = CALL_GUARDS.get(signal);
  if (!g) {
    g = { readRounds: 0, world: 0, seen: new Map(), toolFailures: new Map() };
    CALL_GUARDS.set(signal, g);
  }
  return g;
}

/** A string that is exactly a JSON number literal, e.g. "1" or "1.0". */
const JSON_NUMBER_LITERAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** One canonical spelling per number: non-finite numbers have no JSON
 *  spelling, so they key as null (the same as JSON.stringify already did). */
function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) return "null";
  return JSON.stringify(value) ?? "null";
}

function stableArgsKey(value: unknown): string {
  if (typeof value === "string") {
    // The repair ladder coerces a numeric string to its number, so "1",
    // "1.0" and 1 are the same call to the guard — otherwise a model that
    // retries a failure with a respelled number burns another round on a
    // guaranteed-identical failure. Only exact JSON number literals
    // collapse: "01" is not one, so it stays a distinct string, and strings
    // are quoted so "true" never collides with the boolean true.
    if (JSON_NUMBER_LITERAL.test(value)) {
      const n = Number(value);
      if (Number.isFinite(n)) return canonicalNumber(n);
    }
    return JSON.stringify(value);
  }
  if (typeof value === "number") return canonicalNumber(value);
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableArgsKey).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableArgsKey(obj[k])}`).join(",")}}`;
}

/** Canonical per-call key: JSON argument strings are parsed first, so the
 *  same call emitted with different key order still keys identically. */
export function callKeyFor(name: string, args: unknown): string {
  let a = args;
  if (typeof args === "string") {
    try {
      a = JSON.parse(args);
    } catch { /* keep the raw string */ }
  }
  return `${name}\n${stableArgsKey(a)}`;
}

export type GuardDecision =
  | { decision: "run" }
  | { decision: "blocked"; entry: GuardEntry }
  | { decision: "replay"; entry: GuardEntry };

/** What should happen to this call, given what this request already did?
 *  `deterministic` is the resolved tool's declared flag: only deterministic
 *  successes replay. */
export function guardCheck(guard: CallGuard, name: string, args: unknown, deterministic: boolean): GuardDecision {
  const key = callKeyFor(name, args);
  const prev = guard.seen.get(key);
  if (prev && prev.world === guard.world) {
    if (!prev.ok) return { decision: "blocked", entry: prev };
    if (deterministic && prev.execution !== undefined) return { decision: "replay", entry: prev };
  }
  return { decision: "run" };
}

/** The escalated error text for a blocked repeat — identical wording at
 *  every entry point, so a model retrying from the text alone gets the
 *  same correction the chat planner used to give. */
export function repeatedCallError(name: string, entry: GuardEntry): string {
  return `This exact ${name} call already failed in this request (${entry.code ?? "error"}: ${entry.error ?? "unknown error"}). Nothing has changed since, so running it again would fail identically. Change the arguments, fix the cause first, or use a different approach.`;
}

/** Record an executed call's outcome. `content` is the rendered tool
 *  message (chat planner only; single-call entries pass undefined).
 *  Returns the consecutive failure count for this tool in this request,
 *  so the caller can append the router note on the third failure.
 *  A successful stateful call bumps the world: cached entries go stale. */
export function guardRecord(
  guard: CallGuard,
  name: string,
  args: unknown,
  execution: ToolExecution,
  opts: { stateful: boolean; content?: string },
): { failures: number } {
  const key = callKeyFor(name, args);
  if (execution.ok) {
    guard.seen.set(key, { ok: true, world: guard.world, execution, content: opts.content });
    if (opts.stateful) guard.world++;
    return { failures: 0 };
  }
  guard.seen.set(key, {
    ok: false,
    world: guard.world,
    execution,
    content: opts.content,
    error: execution.error.slice(0, 200),
    code: execution.code,
  });
  const fails = (guard.toolFailures.get(name) ?? 0) + 1;
  guard.toolFailures.set(name, fails);
  return { failures: fails };
}
