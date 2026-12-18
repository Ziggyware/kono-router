// ---------------------------------------------------------------------------
// Per-request call guard — the ONE identical-call memory for every tool
// entry point (chat rounds via executeOwnedToolCalls, REST via runTracedTool).
//
// Rules make the loop smarter without changing any tool's contract:
//  1. An exact repeat of a call that already FAILED, with no successful
//     mutating call since (the world has not changed), is not executed again
//     — the caller gets an escalated REPEATED_CALL error instead of burning
//     a round on a guaranteed-identical failure.
//  2. An exact repeat of a SUCCESSFUL call to a tool declared `deterministic`
//     replays the first result, until a mutating call succeeds and may have
//     changed the world. Replays never double-count skill telemetry.
//  3. An exact repeat of a successful OBSERVER call (ws_check / app_debug /
//     app_test — read-only verification of the current world) replays its
//     settled result while nothing has mutated since: no forced fresh
//     build, probe, or test run when nothing changed. Pacing arguments
//     (wait_ms / timeout_ms / limit) do not make it a different call. A
//     result still pending external state (runtime unverified) may re-run
//     at most MAX_PENDING_OBSERVER_RERUNS times to collect that state,
//     then replays with a do-not-repeat note like a settled result.
//  4. Identical calls inside one round execute once; the twins share the
//     outcome. (Twin planning lives in the chat planner — the REST entry
//     runs its batch concurrently, so two identical calls racing in one
//     REST batch may both execute; sequential repeats are still blocked.)
//  5. An exact repeat of a successful read-only LOOKUP (web_search, web_fetch,
//     rag_search, memory_recall, embed …) replays its result while nothing
//     has mutated since — the same answer would come back, so the network /
//     index is not hit again. A mutating success re-arms it.
//  6. Tool sweeps: a single round fanning out to many DISTINCT tools with
//     throwaway arguments ("test", "2 + 2", {}) is a smoke test, not work.
//     detectToolSweep() flags it; the dispatcher refuses the whole round
//     and the guard counts sweeps / idle rounds so the chat loop can stop.
//  And the third failure of the same tool in one request earns a router note
//  carrying that tool's measured historical failure mode (applied by the
//  chat planner from the failure count guardRecord returns).
//
// Only MUTATING successes bump the world (isMutatingTool): reads, searches
// and verification itself do not change anything, so they never re-arm a
// repeat. State is keyed by the request's AbortSignal (WeakMap — the state
// dies with the request). A call without a signal gets a fresh throwaway
// guard and is never blocked: callers that pass no signal keep today's
// behavior.
// ---------------------------------------------------------------------------
import type { ToolExecution } from "./registry.ts";
import type { Json } from "../toolbox/types.ts";

/** Extra executions of one pending observer call before it replays. */
export const MAX_PENDING_OBSERVER_RERUNS = 2;

export interface GuardEntry {
  ok: boolean;
  world: number;
  /** The exact execution, for deterministic/observer replay without re-running. */
  execution?: ToolExecution;
  /** Rendered `role:"tool"` content, for the chat planner's messages. */
  content?: string;
  error?: string;
  code?: string;
  /** Observer tool: settled results replay immediately on repeat. */
  observer?: boolean;
  settled?: boolean;
  /** Executions of this exact call in the current world (pending cap). */
  repeats?: number;
}

export interface CallGuard {
  readSignature?: string;
  readRounds: number;
  world: number;
  seen: Map<string, GuardEntry>;
  toolFailures: Map<string, number>;
  /** Rounds refused as tool sweeps in this request. */
  sweeps: number;
  /** Consecutive rounds in which nothing new executed (all replayed / refused). */
  idleRounds: number;
}

function newGuard(): CallGuard {
  return { readRounds: 0, world: 0, seen: new Map(), toolFailures: new Map(), sweeps: 0, idleRounds: 0 };
}

const CALL_GUARDS = new WeakMap<object, CallGuard>();

export function guardFor(signal?: AbortSignal): CallGuard {
  if (!signal) return newGuard();
  let g = CALL_GUARDS.get(signal);
  if (!g) {
    g = newGuard();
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

/** How a resolved tool participates in the guard (from its ToolSpec). */
export interface GuardToolInfo {
  deterministic?: boolean;
  observes?: boolean;
  observesSettled?: (result: unknown) => boolean;
  unchangedArgs?: (args: Json) => unknown;
}

/** Canonical per-call key: JSON argument strings are parsed first, so the
 *  same call emitted with different key order still keys identically.
 *  Observer tools project arguments through `unchangedArgs` first, so a
 *  repeat that only changes pacing (wait_ms) keys as the same call. */
export function callKeyFor(name: string, args: unknown, unchangedArgs?: (args: Json) => unknown): string {
  let a = args;
  if (typeof args === "string") {
    try {
      a = JSON.parse(args);
    } catch { /* keep the raw string */ }
  }
  if (unchangedArgs && a && typeof a === "object" && !Array.isArray(a)) {
    try {
      a = unchangedArgs(a as Json);
    } catch { /* a broken projection keys on the raw arguments */ }
  }
  return `${name}\n${stableArgsKey(a)}`;
}

export type GuardDecision =
  | { decision: "run" }
  | { decision: "blocked"; entry: GuardEntry }
  | { decision: "replay"; entry: GuardEntry; unchanged?: boolean };

/** Read-only lookups whose answer cannot change until something mutates. */
const REPLAYABLE_LOOKUP = /^(?:web_search|web_fetch|rag_search|workspace_rag_search|memory_recall|memory_graph|embed)$/;
export function isReplayableLookup(name: string): boolean {
  return REPLAYABLE_LOOKUP.test(String(name ?? "").toLowerCase());
}

/** What should happen to this call, given what this request already did?
 *  `info` is the resolved tool's guard-relevant spec flags. */
export function guardCheck(
  guard: CallGuard,
  name: string,
  args: unknown,
  info: boolean | GuardToolInfo,
): GuardDecision {
  const tool: GuardToolInfo = typeof info === "boolean" ? { deterministic: info } : info;
  const key = callKeyFor(name, args, tool.observes ? tool.unchangedArgs : undefined);
  const prev = guard.seen.get(key);
  if (prev && prev.world === guard.world) {
    if (!prev.ok) return { decision: "blocked", entry: prev };
    if (tool.deterministic && prev.execution !== undefined) return { decision: "replay", entry: prev };
    const resolvedName = (tool as { name?: string }).name ?? name;
    if (isReplayableLookup(resolvedName) && prev.execution !== undefined) {
      return { decision: "replay", entry: prev, unchanged: true };
    }
    if (tool.observes && prev.observer && prev.execution !== undefined) {
      // Settled verification of an unchanged world replays at once; a
      // pending result (runtime unverified) gets a bounded number of
      // re-runs to collect the external state, then also replays.
      if (prev.settled || (prev.repeats ?? 1) > MAX_PENDING_OBSERVER_RERUNS) {
        return { decision: "replay", entry: prev, unchanged: true };
      }
    }
  }
  return { decision: "run" };
}

/** The escalated error text for a blocked repeat — identical wording at
 *  every entry point, so a model retrying from the text alone gets the
 *  same correction the chat planner used to give. */
export function repeatedCallError(name: string, entry: GuardEntry): string {
  return `This exact ${name} call already failed in this request (${entry.code ?? "error"}: ${entry.error ?? "unknown error"}). Nothing has changed since, so running it again would fail identically. Change the arguments, fix the cause first, or use a different approach.`;
}

/** Note appended to a replayed observer result, so the model stops
 *  re-asking for verification of a world that has not changed. */
export function unchangedObserverNote(name: string): string {
  if (isReplayableLookup(name)) {
    return `[router] This exact ${name} call already ran in this request and nothing has changed since, so it was not run again — the result above is the current one. Do not repeat it; use the result or change the query.`;
  }
  return `[router] Nothing has changed since the last ${name} call (no file or state mutation in between), so it was not run again — the result above is the current one. Do not call ${name} again until you change something; act on this result or answer.`;
}

/** Record an executed call's outcome. `content` is the rendered tool
 *  message (chat planner only; single-call entries pass undefined).
 *  Returns the consecutive failure count for this tool in this request,
 *  so the caller can append the router note on the third failure.
 *  A successful MUTATING call bumps the world: cached entries go stale.
 *  Reads and observer verification never bump it. */
export function guardRecord(
  guard: CallGuard,
  name: string,
  args: unknown,
  execution: ToolExecution,
  opts: { stateful: boolean; content?: string; tool?: GuardToolInfo },
): { failures: number } {
  const tool = opts.tool ?? {};
  const key = callKeyFor(name, args, tool.observes ? tool.unchangedArgs : undefined);
  const prev = guard.seen.get(key);
  const repeats = prev && prev.world === guard.world ? (prev.repeats ?? 1) + 1 : 1;
  if (execution.ok) {
    let settled = true;
    if (tool.observes && tool.observesSettled) {
      try {
        settled = tool.observesSettled(execution.result);
      } catch {
        settled = true;
      }
    }
    guard.seen.set(key, {
      ok: true,
      world: guard.world,
      execution,
      content: opts.content,
      observer: tool.observes === true,
      settled,
      repeats,
    });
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
    repeats,
  });
  const fails = (guard.toolFailures.get(name) ?? 0) + 1;
  guard.toolFailures.set(name, fails);
  return { failures: fails };
}

// ---------------------------------------------------------------------------
// Tool sweeps — a round that pokes many unrelated tools with throwaway input.
// ---------------------------------------------------------------------------

const PLACEHOLDER_WORD = /\b(?:test(?:s|ing)?|hello|hi|ping|pong|example|sample|demo|dummy|foo|bar|baz|lorem|probe|smoke|placeholder|abc|xyz)\b/i;
const PLACEHOLDER_EXACT = /^(?:x|a|b|ok|1|2|3|123|true|false|null|undefined|\d+ ?[-+*\/^%] ?\d+(?: ?[-+*\/^%] ?\d+)*)$/i;

function stringLeaves(value: unknown, out: string[] = [], depth = 0): string[] {
  if (typeof value === "string") out.push(value.trim());
  else if (depth < 4 && Array.isArray(value)) for (const v of value.slice(0, 20)) stringLeaves(v, out, depth + 1);
  else if (depth < 4 && value && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>).slice(0, 20)) stringLeaves(v, out, depth + 1);
  return out;
}

/** "empty" = no arguments at all; "placeholder" = throwaway input such as
 *  {"text":"test"}, {"expression":"2 + 2"}, {"query":"hello"}; "real" otherwise. */
export function argsKind(args: unknown): "empty" | "placeholder" | "real" {
  let a = args;
  if (typeof a === "string") {
    try { a = JSON.parse(a); } catch { /* raw string */ }
  }
  if (a === null || a === undefined || (typeof a === "object" && Object.keys(a as object).length === 0)) return "empty";
  const leaves = stringLeaves(a).filter((s) => s.length > 0);
  if (leaves.length === 0) return "real";
  const isPlaceholder = (s: string) => PLACEHOLDER_EXACT.test(s) || (s.length <= 40 && PLACEHOLDER_WORD.test(s));
  if (!leaves.some(isPlaceholder)) return "real";
  // Every non-placeholder string must be a short option word ("hash", "parse"), not real content.
  return leaves.every((s) => isPlaceholder(s) || (s.length <= 16 && !/[\/\\.]/.test(s))) ? "placeholder" : "real";
}

export interface SweepVerdict {
  sweep: boolean;
  tools: string[];
}

/** True when one round fans out to `min`+ distinct tools, most of them with
 *  empty or throwaway arguments, including at least 3 explicit placeholders.
 *  `min` <= 0 disables detection. Ordinary parallel work (real paths, real
 *  queries) never matches. */
export function detectToolSweep(calls: Array<{ name: string; arguments: unknown }>, min: number): SweepVerdict {
  if (!(min > 0)) return { sweep: false, tools: [] };
  const names = new Set(calls.map((c) => c.name));
  if (names.size < min) return { sweep: false, tools: [] };
  let placeholder = 0, empty = 0;
  for (const c of calls) {
    const k = argsKind(c.arguments);
    if (k === "placeholder") placeholder++;
    else if (k === "empty") empty++;
  }
  const sweep = placeholder >= 3 && (placeholder + empty) / calls.length >= 0.7;
  return { sweep, tools: sweep ? [...names] : [] };
}

export function sweepRefusal(tools: string[]): string {
  return `Refused: this round called ${tools.length} unrelated tools (${tools.slice(0, 8).join(", ")}${tools.length > 8 ? ", …" : ""}) with throwaway arguments, which is a smoke test, not work on the task. None of them ran. Do not probe or exercise tools to see if they work — call only the tools the user's task needs, with real arguments, and answer once the task is done.`;
}
