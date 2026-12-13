// tool-plane/call-parser.ts — THE canonical tool-call parser.
//
// Five dialects reach this router, and every one of them is parsed here
// (text forms via the adapters in tools-text.ts) into one output type:
//
//   native          structured calls: OpenAI {id,index,function:{name,
//                   arguments}} and the flat {name|tool, arguments|args|
//                   parameters} spellings direct callers use
//   hermes-json     <tool_call>{"name":…,"arguments":{…}}</tool_call>
//   function-xml    <tool_call><function=NAME><parameter=KEY>… and the bare
//                   <function=NAME>{…}</function>
//   attributed-xml  <Function name="NAME">…, <invoke name="NAME">…, and the
//                   <function_calls><invoke …></function_calls> list form
//   bar-token       <|tool_call>call:NAME{key:<|"|>…<|"|>}
//
// Canonical output keeps `arguments` RAW (string stays string, object stays
// object): argument repair/validation is parseToolArguments' job
// (tool-plane/args.ts, the graded ladder behind INVALID_ARGUMENTS /
// already_auto_fixed) and is deliberately not duplicated or bypassed here.
//
// Call sites differ in small, load-bearing ways (name precedence, whether a
// nameless call is dropped or kept for an UNKNOWN_TOOL answer, id policy).
// Those differences are explicit options below, defaulting to the tool
// plane's own semantics (the old partition.normalizeToolCalls), so a site
// migration is a policy declaration, not a behavior change.

import { isPlainObject, parseTextToolCallsDetailed, TEXT_CALL_OPENERS } from "../tools-text.ts";
import type { Json, TextDialect } from "../tools-text.ts";
import type { ToolCallDelta } from "../types.ts";

export { TEXT_CALL_OPENERS };
export type { TextDialect };

export type ToolCallDialect = "native" | TextDialect;

export interface CanonicalToolCall {
  /** Upstream call id, when the dialect carried a string one. Absent means
   *  the caller synthesizes per its own policy (see synthesizeCallId). */
  id?: string;
  /** Wire index attribution: the call's own numeric `index` when present,
   *  else its position. Text calls are indexed by order of appearance. */
  index: number;
  /** Position in the parsed batch (0-based), regardless of wire index.
   *  Deterministic id synthesis keys on this, never on `index`. */
  position: number;
  name: string;
  /** Raw arguments exactly as emitted: JSON string, object, or (only when
   *  the caller asked via defaultArguments) undefined. Never repaired here. */
  arguments: unknown;
  dialect: ToolCallDialect;
  /** Tool round attribution, present only when the caller supplied one. */
  round?: number;
}

/** Deterministic call id when upstream omits one. Stable within a run
 *  (`call_<toolRound>_<index>`) so a checkpoint can match a call to its
 *  recorded result on resume. Random ids made resume matching impossible.
 *  (Single home: partition.ts and routes/chat/checkpoint.ts re-export this;
 *  they previously carried identical private copies.) */
export function synthesizeCallId(toolRound: number, index: number): string {
  return `call_${Math.max(0, Math.floor(toolRound))}_${Math.max(0, Math.floor(index))}`;
}

// ---------------------------------------------------------------------------
// Native / flat structured dialect
// ---------------------------------------------------------------------------

/** Where a name may live, in precedence order. `function.name` is the
 *  nested-or-flat reading (function.name when a function object is present,
 *  else the flat name); `nested-function.name` never reads the flat name. */
export type CallNameKey = "function.name" | "nested-function.name" | "name" | "tool";
/** Where arguments may live, in precedence order. `function.*` is
 *  nested-or-flat; `nested-function.arguments` never reads flat fields. */
export type CallArgumentKey =
  | "function.arguments"
  | "nested-function.arguments"
  | "arguments"
  | "args"
  | "function.parameters"
  | "parameters";

export interface ParseStructuredOptions {
  /** Position attribution for a single call (batch parsing sets it). */
  index?: number;
  /** Tool round attribution, copied onto the canonical call. */
  toolRound?: number;
  /** Name precedence. Default ["function.name"] (tool-plane semantics). */
  nameKeys?: readonly CallNameKey[];
  /** "first-non-nullish" (default): the first present candidate decides,
   *  even if it is not a string. "first-string": non-string candidates are
   *  skipped (checkpoint rendering's historical reading). */
  nameSelection?: "first-non-nullish" | "first-string";
  /** String() a non-string name candidate instead of rejecting it
   *  (direct-execute / dangling-call sites). */
  stringifyName?: boolean;
  /** Trim the name before the emptiness check (host intake). */
  trimName?: boolean;
  /** Name used when no candidate is present at all. Default "". */
  nameFallback?: string;
  /** Drop nameless calls (default). Sites that must answer a nameless call
   *  (UNKNOWN_TOOL, plan errors) pass false and keep name "". */
  requireName?: boolean;
  /** Argument precedence. Default ["function.arguments",
   *  "function.parameters"] (tool-plane semantics). */
  argumentKeys?: readonly CallArgumentKey[];
  /** A `parameters` candidate counts only as a plain object (default);
   *  the compiler plan grammar accepts any JSON value there. */
  parametersObjectOnly?: boolean;
  /** Arguments when no candidate is present. Default {}. */
  defaultArguments?: unknown;
  /** Accept arrays as call objects (sites whose historical filter was
   *  `typeof === "object"`). Default: plain objects only. */
  requirePlainObject?: boolean;
  /** String() a non-string id instead of dropping it (dangling-call scan). */
  stringifyId?: boolean;
}

const DEFAULT_NAME_KEYS: readonly CallNameKey[] = ["function.name"];
const DEFAULT_ARGUMENT_KEYS: readonly CallArgumentKey[] = ["function.arguments", "function.parameters"];

/** Parse one structured (native/flat) call. Null when the value is not a
 *  call object, or when it is nameless and requireName holds. */
export function parseStructuredToolCall(raw: unknown, opts: ParseStructuredOptions = {}): CanonicalToolCall | null {
  if (opts.requirePlainObject === false) {
    if (!raw || typeof raw !== "object") return null;
  } else if (!isPlainObject(raw)) return null;
  const obj = raw as Json;
  const nested = isPlainObject(obj.function) ? obj.function : undefined;
  const fn: Json = nested ?? obj;

  const nameValue = (key: CallNameKey): unknown =>
    key === "function.name" ? fn.name
    : key === "nested-function.name" ? nested?.name
    : key === "name" ? obj.name
    : obj.tool;
  const candidates = (opts.nameKeys ?? DEFAULT_NAME_KEYS).map(nameValue);
  const picked = opts.nameSelection === "first-string"
    ? candidates.find((v) => typeof v === "string")
    : candidates.find((v) => v !== undefined && v !== null);
  let name = picked === undefined
    ? (opts.nameFallback ?? "")
    : typeof picked === "string" ? picked
    : opts.stringifyName ? String(picked)
    : "";
  if (opts.trimName) name = name.trim();
  if (!name && opts.requireName !== false) return null;

  const argumentValue = (key: CallArgumentKey): unknown =>
    key === "function.arguments" ? fn.arguments
    : key === "nested-function.arguments" ? nested?.arguments
    : key === "arguments" ? obj.arguments
    : key === "args" ? obj.args
    : key === "function.parameters" ? fn.parameters
    : obj.parameters;
  let args: unknown;
  let found = false;
  for (const key of opts.argumentKeys ?? DEFAULT_ARGUMENT_KEYS) {
    const value = argumentValue(key);
    if (value === undefined || value === null) continue;
    if ((key === "parameters" || key === "function.parameters") &&
      opts.parametersObjectOnly !== false && !isPlainObject(value)) continue;
    args = value;
    found = true;
    break;
  }
  if (!found) args = "defaultArguments" in opts ? opts.defaultArguments : {};

  const position = opts.index ?? 0;
  const id = typeof obj.id === "string"
    ? obj.id
    : opts.stringifyId && obj.id !== undefined && obj.id !== null ? String(obj.id)
    : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    index: typeof obj.index === "number" && Number.isFinite(obj.index) ? obj.index : position,
    position,
    name,
    arguments: args,
    dialect: "native",
    ...(opts.toolRound !== undefined ? { round: opts.toolRound } : {}),
  };
}

/** Parse a batch of structured calls, dropping non-calls. Positions (and
 *  therefore synthesized ids) key on the original array index, so a dropped
 *  entry never renumbers its neighbours. */
export function parseStructuredToolCalls(calls: unknown[], opts: ParseStructuredOptions = {}): CanonicalToolCall[] {
  const out: CanonicalToolCall[] = [];
  calls.forEach((raw, i) => {
    const call = parseStructuredToolCall(raw, { ...opts, index: i });
    if (call) out.push(call);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Text dialects (adapters in tools-text.ts) + the one dispatcher
// ---------------------------------------------------------------------------

export interface ParsedToolCalls {
  calls: CanonicalToolCall[];
  /** Prose outside the calls (text input only; "" for structured input). */
  rest: string;
}

/** Parse text-format calls out of model prose. Null when none parse — the
 *  text is prose, and callers must release it untouched. */
export function parseTextToolCallsCanonical(
  text: string,
  opts: { toolRound?: number } = {},
): ParsedToolCalls | null {
  const parsed = parseTextToolCallsDetailed(text);
  if (!parsed) return null;
  return {
    calls: parsed.calls.map((call, i) => ({
      index: i,
      position: i,
      name: call.name,
      arguments: call.arguments,
      dialect: call.dialect,
      ...(opts.toolRound !== undefined ? { round: opts.toolRound } : {}),
    })),
    rest: parsed.rest,
  };
}

/** The canonical entry point: text prose, a structured batch, a message
 *  object carrying `tool_calls`, or a single structured call — one output
 *  type regardless of dialect. Null when the input holds no calls. */
export function parseToolCalls(
  input: unknown,
  opts: ParseStructuredOptions = {},
): ParsedToolCalls | null {
  if (typeof input === "string") return parseTextToolCallsCanonical(input, opts);
  if (Array.isArray(input)) {
    const calls = parseStructuredToolCalls(input, opts);
    return calls.length ? { calls, rest: "" } : null;
  }
  if (isPlainObject(input)) {
    if (Array.isArray(input.tool_calls)) {
      const calls = parseStructuredToolCalls(input.tool_calls, opts);
      return calls.length ? { calls, rest: "" } : null;
    }
    const call = parseStructuredToolCall(input, opts);
    return call ? { calls: [call], rest: "" } : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Canonical views the call sites render from
// ---------------------------------------------------------------------------

/** Arguments as wire text: a string passes through untouched (repair is
 *  parseToolArguments' job, downstream); anything else is stringified with
 *  the caller's stringifier (the plane passes safeStringify). */
export function canonicalArgumentsText(
  call: CanonicalToolCall,
  stringify: (value: unknown) => string = (v) => JSON.stringify(v ?? {}),
): string {
  return typeof call.arguments === "string" ? call.arguments : stringify(call.arguments);
}

/** OpenAI wire shape for a canonical call. `id` is the caller's to supply
 *  when the dialect carried none (synthesis policy stays at the site). */
export function toOpenAiToolCall(
  call: CanonicalToolCall,
  opts: { id?: string; index?: number } = {},
): { index: number; id: string; type: "function"; function: { name: string; arguments: string } } {
  return {
    index: opts.index ?? call.index,
    id: opts.id ?? call.id ?? synthesizeCallId(call.round ?? 0, call.position),
    type: "function",
    function: { name: call.name, arguments: canonicalArgumentsText(call) },
  };
}

/** Flat {id, name, arguments} view of a native delta/call for pending,
 *  gate, and display bookkeeping. Nested function fields only, exactly as
 *  the historical `call.function?.name ?? "tool"` extractions read them;
 *  a missing name falls back, missing arguments render "". */
export function toolCallView(
  raw: unknown,
  fallbackName = "tool",
): { id: string | undefined; name: string; arguments: string } {
  const call = parseStructuredToolCall(raw, {
    requirePlainObject: false,
    requireName: false,
    nameKeys: ["nested-function.name"],
    nameFallback: fallbackName,
    argumentKeys: ["nested-function.arguments"],
    defaultArguments: "",
  });
  return {
    id: call?.id,
    name: call?.name ?? fallbackName,
    arguments: typeof call?.arguments === "string" ? call.arguments : "",
  };
}

/** Wire-faithful native normalization for message history: every extra
 *  field rides through untouched, `type` defaults to "function", and
 *  arguments become a JSON string. Nameless entries are kept — history is
 *  replayed to the upstream, not executed, so nothing is dropped here. */
export function wireToolCall(raw: Json): Json {
  const fn = (raw.function ?? {}) as Json;
  return {
    ...raw,
    type: raw.type ?? "function",
    function: {
      ...fn,
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    },
  };
}

/** Streaming accumulation of native tool-call deltas, keyed by wire index:
 *  argument fragments concatenate, name/id/type fill in as they arrive.
 *  Partial deltas are not complete calls, so this deliberately does not go
 *  through parseStructuredToolCall (which would drop name-less fragments). */
export function mergeToolCalls(acc: Map<number, ToolCallDelta>, deltas: ToolCallDelta[]): void {
  for (const t of deltas) {
    const cur = acc.get(t.index);
    if (!cur) {
      acc.set(t.index, { ...t, function: { name: t.function?.name, arguments: t.function?.arguments ?? "" } });
      continue;
    }
    if (t.id) cur.id = t.id;
    if (t.type) cur.type = t.type;
    if (t.function?.name) cur.function!.name = t.function.name;
    cur.function!.arguments = (cur.function!.arguments ?? "") + (t.function?.arguments ?? "");
  }
}
