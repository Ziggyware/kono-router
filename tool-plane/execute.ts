import { effectiveToolParameters } from "../engine/tool-settings.ts";
import { operationalNumber } from "../engine/operational-settings.ts";
import { DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS, toolTimeoutMs } from "../engine/deadline.ts";
export { DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS };
import type { ToolCaps, ToolContext } from "../toolbox/types.ts";
import { utf8Bytes } from "../tools-schema.ts";
import type { JsonValue } from "../tools-schema.ts";
import { isPlainObject } from "../tools-text.ts";
import type { Json } from "../tools-text.ts";
import { parseToolArguments } from "./args.ts";
import { isToolDisabled, refreshDisabledTools } from "./disabled.ts";
import { normalizeToolName, resolveTool } from "./registry.ts";
import type { ToolExecution } from "./registry.ts";
import { ingestToolCall } from "../toolbox/rag-ingest.ts";
import { NamespaceDeniedError, normalizeNamespace } from "../toolbox/store.ts";

// ---------------------------------------------------------------------------
// 5. EXECUTION SANDBOX
// ---------------------------------------------------------------------------

export interface ExecuteOptions {
  timeoutMs?: number;
  maxResultBytes?: number;
  caps?: ToolCaps;
  locals?: Json;
  now?: number;
  signal?: AbortSignal;
  /** Presenting the admin secret unlocks `admin: true` tools. */
  admin?: boolean;
  event?: (name: string, attrs?: Json) => void;
  /** Skip coercion/repair (used by trusted internal callers) — arguments are
   *  still validated strictly against the schema; only lossless fixing is
   *  skipped. A rawArgs call with a wrong-typed argument fails with
   *  INVALID_ARGUMENTS exactly like a model-emitted one. */
  rawArgs?: boolean;
  /** Declared tool set for this turn (canonical names). When present, a call
   *  naming a tool outside the set is refused with TOOL_NOT_DECLARED before
   *  any argument work runs — the execution-level half of read-only modes.
   *  Absent means no enforcement (REST/compile callers keep today's behavior). */
  declared?: Iterable<string>;
  /** Run the batch belongs to (chat run id). When present, each executed
   *  call is indexed for RAG (Packet 3 hook, fire-and-forget); without
   *  it the hook skips indexing — there is no run to link the call to. */
  runId?: string;
}



export const DEFAULT_MAX_RESULT_BYTES = 64 * 1024;
export const MAX_TOOL_CALLS_PER_BATCH = 32;
export const MAX_PARALLEL_TOOL_CALLS = 8;

const MAX_ARG_BYTES = 128 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;

function positiveLimit(value: number | undefined, fallback: number, max: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(max, Math.round(value!))) : fallback;
}



/** Recursively halve the largest arrays until the payload fits the cap. */
function capResult(value: unknown, maxBytes: number): { value: JsonValue; truncated: boolean; bytes: number } {
  let text = safeStringify(value);
  if (utf8Bytes(text) <= maxBytes) return { value: value as JsonValue, truncated: false, bytes: utf8Bytes(text) };

  let current: unknown = value;
  for (let pass = 0; pass < 6; pass++) {
    let cut = false;
    const walk = (node: unknown): unknown => {
      if (Array.isArray(node)) {
        if (node.length > 8) {
          cut = true;
          const keep = Math.max(8, Math.floor(node.length / 2));
          const head = node.slice(0, keep).map(walk);
          head.push({ __truncated__: node.length - keep });
          return head;
        }
        return node.map(walk);
      }
      if (isPlainObject(node)) {
        const out: Json = Object.create(null);
        for (const [k, v] of Object.entries(node)) out[k] = walk(v);
        return out;
      }
      if (typeof node === "string" && node.length > 2048) {
        cut = true;
        return `${node.slice(0, 2048)}…[${node.length - 2048} more chars]`;
      }
      return node;
    };
    current = walk(current);
    text = safeStringify(current);
    if (utf8Bytes(text) <= maxBytes || !cut) break;
  }

  if (utf8Bytes(text) > maxBytes) {
    const originalBytes = utf8Bytes(text);
    let preview = "";
    let fallback = { truncated: true, bytes: originalBytes, preview };
    let fallbackText = JSON.stringify(fallback);
    while (utf8Bytes(fallbackText) <= maxBytes) {
      const next = clipUtf8(text, Math.max(0, maxBytes - utf8Bytes(fallbackText)));
      if (next.length <= preview.length) break;
      preview = next;
      fallback = { truncated: true, bytes: originalBytes, preview };
      fallbackText = JSON.stringify(fallback);
    }
    while (utf8Bytes(fallbackText) > maxBytes && preview.length > 0) {
      preview = clipUtf8(preview, Math.floor(utf8Bytes(preview) / 2));
      fallback = { truncated: true, bytes: originalBytes, preview };
      fallbackText = JSON.stringify(fallback);
    }
    return { value: fallback, truncated: true, bytes: utf8Bytes(fallbackText) };
  }
  return { value: current as JsonValue, truncated: true, bytes: utf8Bytes(text) };
}



function clipUtf8(text: string, maxBytes: number): string {
  const cap = Math.max(0, Math.floor(Number.isFinite(maxBytes) ? maxBytes : 8 * 1024 * 1024));
  if (utf8Bytes(text) <= cap) return text;
  if (cap < 2) return "0";
  if (cap < 5) return "\"\"";
  let end = 0;
  let contentBytes = 0;
  for (const point of text) {
    const cp = point.codePointAt(0)!;
    const width = point === '"' || point === "\\" || cp < 0x20
      ? (cp < 0x20 && ![8, 9, 10, 12, 13].includes(cp) ? 6 : 2)
      : cp >= 0xd800 && cp <= 0xdfff ? 6
      : cp <= 0x7f ? 1
      : cp <= 0x7ff ? 2
      : cp <= 0xffff ? 3
      : 4;
    if (contentBytes + width > cap - 5) break;
    contentBytes += width;
    end += point.length;
  }
  return JSON.stringify(text.slice(0, end) + "…");
}

export function safeStringify(value: unknown, maxBytes = 8 * 1024 * 1024): string {
  const ancestors: object[] = [];
  try {
    const text = JSON.stringify(value, function (_key, v) {
      if (typeof v === "bigint") return String(v);
      if (typeof v === "number" && !Number.isFinite(v)) return null;
      if (v && typeof v === "object") {
        while (ancestors.length && ancestors[ancestors.length - 1] !== this) ancestors.pop();
        if (ancestors.includes(v as object)) return "[circular]";
        ancestors.push(v as object);
      }
      return v;
    }) ?? "null";
    return clipUtf8(text, maxBytes);
  } catch {
    try { return clipUtf8(String(value), maxBytes); }
    catch { return "[unserializable]"; }
  }
}



/** Rename synonym keys before validation, which would otherwise drop them as undeclared. */
function renameArgs(raw: unknown, aliases: Record<string, string>): unknown {
  let obj = raw;
  if (typeof raw === "string") { try { obj = JSON.parse(raw); } catch { return raw; } }
  if (!isPlainObject(obj)) return raw;
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(obj)) {
    const to = aliases[k.toLowerCase()];
    if (to && obj[to] === undefined) out[to] = v; else out[k] = v;
  }
  return out;
}



/** Execute one tool call end-to-end: resolve → repair → validate → run → cap. */
export async function executeTool(name: string, rawArgs: unknown, options: ExecuteOptions = {}): Promise<ToolExecution> {
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));
  if (options.signal?.aborted) {
    return { ok: false, tool: null, code: "ABORTED", error: "tool execution cancelled before start", ms: elapsed() };
  }
  // Absent budget keeps the operational default; a provided-but-garbage
  // budget (NaN/+Infinity/-Infinity) falls back to the bounded 64 KiB
  // default instead of silently inheriting the larger operational cap.
  const maxResultBytes = Math.max(256, positiveLimit(
    options.maxResultBytes,
    options.maxResultBytes === undefined
      ? operationalNumber("KONO_TOOL_RESULT_BYTES")
      : DEFAULT_MAX_RESULT_BYTES,
    MAX_RESULT_BYTES,
  ));

  const namespace = normalizeNamespace(options.caps?.namespace);
  const { tool, suggestions, namespaceDenied } = resolveTool(name, namespace);
  if (namespaceDenied) {
    return {
      ok: false,
      tool: normalizeToolName(name) || null,
      code: "NAMESPACE_DENIED",
      error: `tool "${String(name).slice(0, 64)}" exists in another namespace and is not visible in namespace "${namespace}"`,
      ms: elapsed(),
      suggestions,
    };
  }
  if (!tool) {
    // The nearest names go in the message too, not only in the structured
    // field: a model retrying from the text alone still gets the correction.
    let hint = suggestions.length > 0 ? `; did you mean ${suggestions.slice(0, 3).map((x) => `"${x.name}"`).join(", ")}?` : "";
    if (!hint && /(?:^|_)(mkdir|makedir|md|create_?dir|touch)(?:_|$)/i.test(String(name))) {
      // Directory creation is a very common hallucinated verb; fs_write
      // already creates parent directories, so name the real path out.
      hint = `; there is no directory tool — fs_write creates parent folders automatically (e.g. fs_write path "folder/file.ts")`;
    }
    return {
      ok: false,
      tool: null,
      code: "UNKNOWN_TOOL",
      error: `unknown tool "${String(name).slice(0, 64)}"${hint}`,
      ms: elapsed(),
      suggestions,
    };
  }
  if (tool.admin && !options.admin) {
    return { ok: false, tool: tool.name, code: "ADMIN_REQUIRED", error: `${tool.name} requires the admin secret`, ms: elapsed() };
  }
  // Execution-level declared-set enforcement (Packet B): the model was only
  // shown the declared tools, so a call outside that set — a hallucinated
  // write in a read-only turn, a stale name, a phase-2 tool in a phase-1
  // turn — is refused here, before arguments are even validated. Unknown
  // names never reach this point (UNKNOWN_TOOL above); aliases resolve to
  // their canonical name first, so the check compares canonical to canonical.
  if (options.declared !== undefined) {
    const allowed = new Set([...options.declared].map((n) => normalizeToolName(n)));
    if (!allowed.has(normalizeToolName(tool.name))) {
      const error = `TOOL_NOT_DECLARED: ${tool.name} is not in this turn's declared tool set`;
      console.log(`[tools] ${error} (declared ${allowed.size} tools)`);
      options.event?.("tool_not_declared", { tool: tool.name });
      return { ok: false, tool: tool.name, code: "TOOL_NOT_DECLARED", error, ms: elapsed() };
    }
  }

  // Disabled tools are refused before any argument work or execution, so
  // a model that somehow still names one (stale preamble, explicit
  // request) gets a clear refusal instead of a run. The check reads the
  // shared in-process set on every dispatch, so a disable/enable served
  // by this instance applies to the very next call — no TTL wait. The
  // refresh only reconciles peer-instance/restart state from KV and is
  // TTL-cached: after a cold start it costs a resolved promise, never a
  // KV round-trip per call, and it never clobbers a local change.
  await refreshDisabledTools();
  if (isToolDisabled(tool.name)) {
    return { ok: false, tool: tool.name, code: "TOOL_DISABLED", error: `tool "${tool.name}" is disabled`, ms: elapsed() };
  }

  const argBytes = utf8Bytes(typeof rawArgs === "string" ? rawArgs : safeStringify(rawArgs, MAX_ARG_BYTES + 1));
  if (argBytes > MAX_ARG_BYTES) {
    return { ok: false, tool: tool.name, code: "INVALID_ARGUMENTS", error: `arguments exceed ${MAX_ARG_BYTES} bytes`, ms: elapsed(), strategy: "strict" };
  }

  if (tool.argAliases) rawArgs = renameArgs(rawArgs, tool.argAliases);
  // rawArgs skips only the repair ladder's coercion: the payload is still
  // validated strictly against the schema, so a trusted caller cannot
  // smuggle a wrong-typed argument past validation into a tool.
  const parsed = parseToolArguments(rawArgs, effectiveToolParameters(tool), { coerce: !options.rawArgs });
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    let error = parsed.error ?? "invalid arguments";
    if (tool.name === "fs_patch") {
      const wholeStringEdits = parsed.issues.filter((i) => i.path === "/edits" && /expected array, got string/.test(i.message));
      if (wholeStringEdits.length) {
        error += `. No changes were applied. edits must be an actual JSON array of {"old","new"} objects — if you built it as a text payload, pass the parsed array itself, never the text of it. For a whole-file replacement use fs_write; for a unified diff use the patch argument.`;
      }
      const stringEdits = parsed.issues.filter((i) => /^\/edits\/\d+$/.test(i.path) && /expected object, got string/.test(i.message));
      if (stringEdits.length) {
        const indexes = stringEdits.map((i) => i.path.slice("/edits/".length)).join(", ");
        error += `. No changes were applied. edits entries must be objects such as {"old":"exact current text","new":"replacement"}; got string entries at ${indexes}. If a value is a unified diff, pass it in the patch argument instead. Re-read the file and use a current anchor before retrying.`;
      }
    }
    return {
      ok: false,
      tool: tool.name,
      code: "INVALID_ARGUMENTS",
      error,
      ms: elapsed(),
      strategy: parsed.strategy,
      repaired: parsed.repaired,
      repairs: parsed.repairs,
      issues: parsed.issues.filter((i) => i.severity === "error"),
    };
  }

  // Apply the alias semantic after tolerant parsing/default filling as well.
  // A repaired append_file call must never silently become an overwrite.
  if (tool.name === "fs_write" && normalizeToolName(name).replace(/_/g, "") === "appendfile") parsed.value = { ...parsed.value, mode: "append" };

  // Per-tool deadlines are the default; an explicit caller timeout (timeout_ms) overrides it either way.
  // Resolved by the single deadline authority: dynamic tools carry their
  // own declared timeout_ms, built-ins read the operational registry.
  const timeoutMs = toolTimeoutMs(tool.name, options.timeoutMs, { dynamic: tool.dynamic, declaredMs: tool.timeoutMs });
  const ctrl = new AbortController();
  const onOuter = () => ctrl.abort(options.signal?.reason ?? new Error("CLIENT_DISCONNECTED"));
  options.signal?.addEventListener("abort", onOuter, { once: true });
  if (options.signal?.aborted) onOuter();
  const timer = setTimeout(() => ctrl.abort(new Error("TOOL_TIMEOUT")), timeoutMs);
  const ctx: ToolContext = {
    signal: ctrl.signal,
    now: options.now ?? Date.now(),
    deadlineMs: performance.now() + timeoutMs,
    caps: options.caps,
    locals: options.locals ?? {},
    event: options.event,
  };

  // The deadline promise is armed BEFORE the tool starts, so its rejection is
  // queued first: a tool that resolves politely on abort cannot win the race.
  const deadline = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(ctrl.signal.reason ?? new Error("TOOL_TIMEOUT"));
    ctrl.signal.addEventListener("abort", abort, { once: true });
    if (ctrl.signal.aborted) abort();
  });
  try {
    const work = Promise.resolve().then(() => { ctrl.signal.throwIfAborted(); return tool.run(parsed.value as Json, ctx); });
    const result = await Promise.race([deadline, work]);
    const capped = capResult(result, maxResultBytes);
    return {
      ok: true,
      tool: tool.name,
      result: capped.value,
      ms: elapsed(),
      strategy: parsed.strategy,
      repaired: parsed.repaired,
      repairs: parsed.repairs,
      issues: parsed.issues,
      truncated: capped.truncated,
      bytes: capped.bytes,
    };
  } catch (err) {
    const aborted = ctrl.signal.aborted;
    const reason = ctrl.signal.reason;
    const timedOut = aborted && (reason instanceof Error ? /TOOL_TIMEOUT/.test(reason.message) : true);
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof NamespaceDeniedError) {
      return {
        ok: false,
        tool: tool.name,
        code: "NAMESPACE_DENIED",
        error: message.slice(0, 400),
        ms: elapsed(),
        strategy: parsed.strategy,
        repaired: parsed.repaired,
        repairs: parsed.repairs,
        issues: parsed.issues,
      };
    }
    return {
      ok: false,
      tool: tool.name,
      code: timedOut ? "TIMEOUT" : aborted || /CLIENT_DISCONNECTED|aborted/i.test(message) ? "ABORTED" : "TOOL_ERROR",
      error: message.slice(0, 400),
      ms: elapsed(),
      strategy: parsed.strategy,
      repaired: parsed.repaired,
      repairs: parsed.repairs,
      issues: parsed.issues,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuter);
  }
}



/** Execute several calls in one round, preserving result order.
 *
 *  Scheduling: calls whose tool is marked `parallelizable` (read-only /
 *  idempotent — see ToolSpec) run concurrently in segments, capped by
 *  KONO_TOOL_PARALLEL_MAX. Every unmarked call is a SERIAL BARRIER: it
 *  runs alone, after all earlier calls finished and before any later
 *  call starts, so `fs_write` then `fs_read` (or `memory_write` then
 *  `memory_recall`) still sees the write. Results are returned in
 *  original call order regardless of completion order; one call's
 *  error/timeout never cancels its batch-mates (executeTool already
 *  isolates per-call failures into its result). */
// Tools that read or write tenant state (guard bookkeeping: identical
// stateful calls are never replayed from cache).
const STATEFUL_TOOL = /^(?:fs_|memory_|rag_|ws_|app_|clipboard$|task$|agent_team$|agent_workflow$|durable_workflow_|eval_agents$)/;



/** True when a call reads or writes tenant state. Forged (dynamic)
 *  tools run operator code with kv/fetch access, so any of them may read or
 *  write tenant state regardless of its name — resolve the name the same way
 *  executeTool does, so the classification matches what will actually run. */
export function isStatefulTool(name: string): boolean {
  if (STATEFUL_TOOL.test(normalizeToolName(name))) return true;
  return resolveTool(name).tool?.dynamic === true;
}

// Tools whose success can change the world an observer verifies (workspace
// files, memory, index, board, forged definitions, delegated work that may
// edit). Everything else — reads, searches, ws_check/app_debug/app_test
// verification itself — leaves the world unchanged, so it must not re-arm
// a repeat verification call. Multiplexed names (task, clipboard,
// http_request) and forged/dynamic tools count as mutating: unknown code
// may write. When in doubt a name belongs here; the cost is one re-run.
const MUTATING_TOOL = /^(?:fs_(?:write|patch|patch_symbol|move|delete)|ws_(?:replace|restore)|memory_(?:write|forget)|rag_index|learn_topic|task|clipboard|http_request|forge_tool|retire_tool|agent_team|agent_workflow|ask_specialist|peer_rpc|durable_workflow_(?:create|continue|reconcile)|app_report|app_runner|eval_cases)$/;

/** True when a successful call may have changed state that verification
 *  observes. The call guard bumps its world only for these. */
export function isMutatingTool(name: string): boolean {
  if (MUTATING_TOOL.test(normalizeToolName(name))) return true;
  return resolveTool(name).tool?.dynamic === true;
}



/** True when the resolved tool is marked parallelizable. Dynamic/forged
 *  tools are never parallelizable, whatever their spec claims. */
export function isParallelizableTool(name: string, namespace?: string): boolean {
  const tool = resolveTool(name, namespace).tool;
  return tool?.parallelizable === true && tool.dynamic !== true;
}



export interface ToolBatchMeta {
  /** Shared by every call in one concurrent segment. */
  id: string;
  /** Calls in the segment (>1 only; serial calls carry no batch). */
  size: number;
  started_at: number;
  ended_at: number;
}

export type ToolCallResult = {
  id?: string;
  name: string;
  execution: ToolExecution;
  batch?: ToolBatchMeta;
  started_at: number;
  ended_at: number;
};

let batchSeq = 0;

export async function executeToolCalls(
  calls: Array<{ id?: string; name?: string; arguments?: unknown }>,
  options: ExecuteOptions = {},
): Promise<ToolCallResult[]> {
  const cap = Math.max(1, Math.min(MAX_TOOL_CALLS_PER_BATCH, operationalNumber("KONO_TOOL_PARALLEL_MAX")));
  const results: Array<ToolCallResult | undefined> = new Array(calls.length);
  const runOne = async (index: number, batch?: { id: string; size: number }): Promise<void> => {
    const call = calls[index];
    const name = call.name ?? "";
    const started_at = Date.now();
    if (index >= MAX_TOOL_CALLS_PER_BATCH) {
      const execution: ToolExecution = {
        ok: false,
        tool: normalizeToolName(name) || name || null,
        code: "BATCH_LIMIT",
        error: `tool batch exceeds the ${MAX_TOOL_CALLS_PER_BATCH}-call limit`,
        ms: 0,
      };
      results[index] = { id: call.id, name: execution.tool ?? name, execution, started_at, ended_at: started_at };
      return;
    }
    const execution = await executeTool(name, call.arguments, options);
    const ended_at = Date.now();
    results[index] = {
      id: call.id,
      name: execution.tool ?? (normalizeToolName(name) || name),
      execution,
      started_at,
      ended_at,
      ...(batch ? { batch: { ...batch, started_at, ended_at } } : {}),
    };
    // RAG hook (Packet 3): index the call + its result as one unit.
    // Fire-and-forget — ingestToolCall only enqueues and never throws,
    // and a dead embedder must never fail the call. Skipped without a
    // runId (nothing to link the call to) and for BATCH_LIMIT pseudo
    // results (a batch-shape artifact, not a tool outcome). Result text
    // comes from toolResultContent(), already capped at 64 KiB.
    if (options.runId && !("code" in execution && execution.code === "BATCH_LIMIT")) {
      try {
        const code = "code" in execution ? execution.code : undefined;
        ingestToolCall({
          namespace: options.caps?.namespace ?? "shared",
          runId: options.runId,
          call: { id: call.id, name: results[index]!.name, arguments: call.arguments },
          result: {
            ok: execution.ok,
            text: toolResultContent(execution),
            ms: execution.ms,
            ...(code ? { code } : {}),
          },
        });
      } catch {
        // Indexing must never fail a tool call.
      }
    }
  };
  // Segment walk: maximal runs of parallelizable calls execute
  // concurrently (worker pool at the cap); a serial call is a barrier
  // awaited alone between segments.
  let i = 0;
  while (i < calls.length) {
    if (!isParallelizableTool(calls[i].name ?? "", options.caps?.namespace)) {
      await runOne(i);
      i++;
      continue;
    }
    let j = i;
    while (j < calls.length && isParallelizableTool(calls[j].name ?? "", options.caps?.namespace)) j++;
    const size = j - i;
    const batch = size > 1 ? { id: `pb-${++batchSeq}`, size } : undefined;
    if (batch) {
      options.event?.("tool_parallel_batch", {
        batch_id: batch.id,
        size,
        cap,
        tools: calls.slice(i, j).map((c) => normalizeToolName(c.name ?? "")).join(","),
      });
    }
    let next = i;
    const worker = async () => {
      while (true) {
        const index = next++;
        if (index >= j) return;
        await runOne(index, batch);
      }
    };
    await Promise.all(Array.from({ length: Math.min(cap, size) }, worker));
    i = j;
  }
  return results as ToolCallResult[];
}



/** Shape a tool execution into the OpenAI `role: "tool"` message body. */
export function toolResultContent(execution: ToolExecution): string {
  if (execution.ok) {
    return safeStringify(execution.result, DEFAULT_MAX_RESULT_BYTES);
  }
  return safeStringify({
    error: execution.error,
    code: execution.code,
    ...(execution.suggestions?.length ? { did_you_mean: execution.suggestions.map((s) => s.name) } : {}),
    ...(() => {
      const real = execution.issues?.filter((i) => i.severity === "error") ?? [];
      return real.length ? { issues: real.slice(0, 8).map((i) => `${i.path || "/"} ${i.message}`) } : {};
    })(),
    // Tell the model what the repair ladder already fixed, so its next attempt
    // targets what is actually still wrong instead of re-breaking the rest.
    ...(execution.code === "INVALID_ARGUMENTS" && execution.repairs?.length
      ? { already_auto_fixed: execution.repairs.slice(0, 8) }
      : {}),
  });
}
