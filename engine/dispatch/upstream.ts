import { operationalNumber } from "../operational-settings.ts";
import { readIdleBody } from "./read-idle.ts";
import type { StallHandler, StallInfo } from "./read-idle.ts";
import { timeoutSetting, withReadDeadline } from "./timeouts.ts";
import type { CompletionResult, Delta, Json, ToolCallDelta, UpstreamStream } from "../../types.ts";
import { UNIVERSAL_MODEL_ALIAS } from "../../state.ts";
import { normalizeToolName } from "../../tools.ts";
import { currentSpan } from "../../trace.ts";
import { buildRotatedHeaders, errText, mergeToolCalls } from "../../util.ts";
import { detectWireBlob, stripCodeForWireCheck, verifyCleanText } from "./wire.ts";
import { unusableCompletionMessage } from "./reasoning.ts";
import { liftTextToolCalls, parseDeltas, refineDeltas } from "./sse.ts";
import { classifyFailure, classifyUpstreamHttpError, isNegotiableClassified, noteBearerKeyFailure, UpstreamFailureError } from "./failure.ts";

export interface UpstreamOptions { onStall?: StallHandler }

/** Per-attempt stall hooks, keyed by the attempt AbortSignal identity.
 * The signal is the only object that flows untouched from hedged dispatch
 * through the provider's executeCompletion into openUpstream, so the chat
 * layer registers its checkpoint hook here without touching any provider
 * file. Entries die with their signal (WeakMap); unregistered attempts
 * keep the default behaviour (trace event only). */
const stallHooks = new WeakMap<AbortSignal, StallHandler>();
export function registerUpstreamStallHook(signal: AbortSignal, handler: StallHandler): () => void {
  stallHooks.set(signal, handler);
  return () => { if (stallHooks.get(signal) === handler) stallHooks.delete(signal); };
}

const MAX_ERROR_BODY_BYTES = 8_192;

/** Read a bounded prefix of an upstream error body without letting a trickled body stall failover. */
export async function readBoundedErrorBody(res: Response, maxBytes = MAX_ERROR_BODY_BYTES): Promise<string> {
  if (!res.body) return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reader = res.body.getReader();
  try {
    const read = async (): Promise<Uint8Array> => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          const take = Math.min(value.length, maxBytes - total);
          chunks.push(value.subarray(0, take));
          total += take;
          if (total >= maxBytes) break;
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.length; }
      return out;
    };
    const bytes = await Promise.race([
      read(),
      new Promise<Uint8Array>((resolve) => {
        timer = setTimeout(() => { void reader.cancel().catch(() => {}); resolve(new Uint8Array(0)); }, operationalNumber("KONO_UPSTREAM_ERROR_BODY_MS"));
      }),
    ]);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

// Enough text for POISON_REGEX phrases and the 32-char entropy floor to be decidable.
export const COMMIT_CHARS = 64;





// Resolves at the first validated tokens (or a tool call), not at completion: the race is decided
// on time-to-first-token and the winner's remainder is piped, never buffered.
export async function openUpstream(
  url: string, headers: Record<string, string>, payload: Record<string, unknown>,
  signal: AbortSignal, stream = true, redirect: RequestRedirect = "follow",
  options?: UpstreamOptions,
): Promise<UpstreamStream> {
  const ctrl = new AbortController();
  const forward = () => ctrl.abort(signal.reason);
  if (signal.aborted) forward();
  else signal.addEventListener("abort", forward, { once: true });
  const cleanup = () => signal.removeEventListener("abort", forward);
  const abort = (error: Error) => ctrl.abort(error);
  let committed = false;
  try {
    const up = await withReadDeadline(
      openUpstreamInner(url, headers, payload, ctrl.signal, stream, abort, () => committed, redirect, options?.onStall ?? stallHooks.get(signal)),
      timeoutSetting("KONO_UPSTREAM_FIRST_TOKEN_MS", 20_000), abort, "FIRST_TOKEN",
    );
    committed = true;
    const tail = up.tail;
    up.tail = (async function* () {
      try {
        for (;;) {
          const r = await tail.next();
          if (r.done) return;
          yield r.value;
        }
      } finally {
        ctrl.abort(new Error("UPSTREAM_CLOSED"));
        cleanup();
        void tail.return(undefined).catch(() => {});
      }
    })();
    return up;
  } catch (error) {
    ctrl.abort(error);
    cleanup();
    throw error;
  }
}

async function openUpstreamInner(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  stream = true,
  abort: (error: Error) => void,
  committed: () => boolean,
  redirect: RequestRedirect,
  onStall?: StallHandler,
): Promise<UpstreamStream> {
  const t0 = performance.now();
  const res = await fetch(url, {
    redirect,
    method: "POST",
    headers: buildRotatedHeaders(headers),
    body: JSON.stringify({ ...payload, stream }),
    signal,
  });

  if (!res.ok || !res.body) {
    const errBody = res.body ? await readBoundedErrorBody(res) : "";
    const failure = classifyUpstreamHttpError(res.status, res.headers, errBody);
    noteBearerKeyFailure(headers, failure);
    throw new UpstreamFailureError(failure);
  }

  // A proxy login page, WAF challenge, or misconfigured relay often answers
  // 200 text/html. Never let it enter the TTFT race as a model answer.
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType === "text/html" || contentType === "application/xhtml+xml") {
    const errBody = await readBoundedErrorBody(res);
    throw new UpstreamFailureError(classifyUpstreamHttpError(200, res.headers, errBody || `Upstream returned ${contentType} instead of a completion`));
  }

  const declared = Array.isArray(payload.tools)
    ? new Set((payload.tools as Json[]).map((t) => normalizeToolName(String(((t?.function ?? t) as Json)?.name ?? ""))).filter(Boolean))
    : null;
  // No read-idle kill: after first-token commitment, upstream silence is
  // a stall, not a death. Every KONO_UPSTREAM_STALL_CHECKPOINT_MS (60s)
  // without bytes emits a stall event and runs the checkpoint hook; the
  // same read is then awaited again. The run ends only on client
  // disconnect, the shared run wall budget, or a first-token failure.
  // Host-side truth: Render free-tier and upstream gateway limits still
  // exist outside this code and cannot be removed by a timer; a host-side
  // cut is handled by checkpoint+resume, not by killing the run here.
  const stallMs = timeoutSetting("KONO_UPSTREAM_STALL_CHECKPOINT_MS", 60_000);
  const readMonitor: import("./read-idle.ts").ReadIdleMonitor = { budgetMs: stallMs, bytes: 0 };
  const readStatus = () => ({ budget_ms: readMonitor.budgetMs, remaining_ms: readMonitor.pendingSince === undefined ? null : Math.max(0, Math.round(readMonitor.budgetMs - (performance.now() - readMonitor.pendingSince))), bytes: readMonitor.bytes });
  const stallHandler = (info: StallInfo) => {
    currentSpan()?.event("upstream_stall", { stall_ms: info.stallMs, bytes: info.bytes, stalls: info.stalls });
    return onStall?.(info);
  };
  const refined = refineDeltas(parseDeltas(readIdleBody(res.body, signal, abort, readMonitor.budgetMs, committed, readMonitor, stallHandler)));
  const lifted = declared?.size ? liftTextToolCalls(refined, declared) : refined;
  // Guard the tail too: a model that opens with prose and then dumps an
  // unfenced HTML document or raw HTTP header block is cut off before any of
  // that blob is yielded downstream. A trailing line-start document tag (e.g.
  // `<!DOCTYPE html>\n` or `<ht`) is held for one chunk until the following
  // text proves whether it is a page or a one-line snippet.
  let streamed = "";
  let tailChecked = 0;
  let pending: Delta[] = [];
  const checkTail = () => {
    const blob = detectWireBlob(streamed);
    if (blob) {
      throw new Error(`POISON_SOFTBLOCK: Upstream ${blob === "html_document" ? "HTML page" : "raw HTTP headers"} in stream`);
    }
  };
  const unresolvedDocStart = (s: string): boolean => {
    const stripped = stripCodeForWireCheck(s.slice(-2048)).replace(/[\r\n]+$/, "");
    const line = stripped.slice(stripped.lastIndexOf("\n") + 1);
    return /^ {0,3}<(?:!doctype\b[^>]*>?|\/?(?:html|head|body|meta|title|link|style|script|base|header|footer|form|iframe)\b[^>]*)$/i.test(line);
  };
  const tail = (async function* (): AsyncGenerator<Delta> {
    for await (const d of lifted) {
      if (d.content) {
        streamed += d.content;
        if (d.content.includes("<") || streamed.length - tailChecked >= 32 || d.finish) {
          tailChecked = streamed.length;
          checkTail();
        }
        if (!d.finish && d.content.includes("<") && unresolvedDocStart(streamed)) {
          pending.push(d);
          continue;
        }
      }
      if (pending.length) {
        for (const p of pending) yield p;
        pending = [];
      }
      yield d;
    }
    checkTail();
    for (const p of pending) yield p;
  })();
  const head: Delta[] = [];
  let ttftMs = 0;
  let content = "";
  let text = "";
  while (true) {
    const r = await tail.next();
    if (r.done) {
      // Reasoning may commit the stream, but it is never accepted as answer text.
      verifyCleanText(content.trim() ? content : text);
      break;
    }
    const d = r.value;
    if (!ttftMs) ttftMs = Math.max(1, Math.round(performance.now() - t0));
    content += d.content ?? "";
    text += (d.reasoning ?? "") + (d.content ?? "");
    // Validate before buffering into head so a poisoned delta is never queued.
    if (d.content && detectWireBlob(content)) {
      throw new Error("POISON_SOFTBLOCK: Upstream HTML/HTTP body instead of a completion");
    }
    head.push(d);
    if (d.toolCalls) break;
    if (text.length >= COMMIT_CHARS) {
      verifyCleanText(text);
      break;
    }
  }
  return { t0, ttftMs: ttftMs || Math.round(performance.now() - t0), head, tail, readStatus };
}





export function isNegotiableFailure(e: unknown): boolean {
  return isNegotiableClassified(classifyFailure(e));
}





// Adaptive wire-protocol negotiation. A keyless relay that rejects streaming,
// optional params, or the requested model name is retried with progressively
// simpler payloads instead of being written off as dead. This is what lets the
// exhaustive sweep actually use heterogeneous endpoints.
export async function openUpstreamAdaptive(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  options?: UpstreamOptions,
): Promise<UpstreamStream> {
  const model = String(payload.model ?? "");
  const messages = payload.messages;
  // Tool fields are semantic, not optional tuning: simpler rungs keep them.
  const toolFields = Object.fromEntries(
    ["tools", "tool_choice", "parallel_tool_calls"].filter((k) => payload[k] !== undefined).map((k) => [k, payload[k]]),
  );
  const minimal: Record<string, unknown> = { model, messages, ...toolFields };
  const alias: Record<string, unknown> = { model: UNIVERSAL_MODEL_ALIAS, messages, ...toolFields };
  const rungs: Array<{ p: Record<string, unknown>; stream: boolean }> = [
    { p: payload, stream: true },
    { p: minimal, stream: true },
  ];
  if (model.toLowerCase() !== UNIVERSAL_MODEL_ALIAS) rungs.push({ p: alias, stream: true });
  rungs.push({ p: minimal, stream: false }, { p: alias, stream: false });

  let lastErr: unknown = null;
  for (let i = 0; i < rungs.length; i++) {
    if (signal.aborted) throw signal.reason ?? new Error("ABORTED_BY_RACE");
    try {
      return await openUpstream(url, headers, rungs[i].p, signal, rungs[i].stream, "follow", options);
    } catch (e) {
      lastErr = e;
      noteBearerKeyFailure(headers, classifyFailure(e));
      if (!isNegotiableFailure(e) || signal.aborted || i === rungs.length - 1) throw e;
      currentSpan()?.event("negotiate", { rung: i, stream: rungs[i].stream, error: errText(e).slice(0, 200) });
    }
  }
  throw lastErr ?? new Error("Upstream protocol negotiation exhausted");
}





// Drains a committed upstream into the buffered (non-stream) completion shape.
export async function collectUpstream(up: UpstreamStream): Promise<CompletionResult & { finish?: string }> {
  let content = "";
  let rawReasoning = "";
  let finish: string | undefined;
  const tools = new Map<number, ToolCallDelta>();
  const take = (d: Delta) => {
    content += d.content ?? "";
    rawReasoning += d.reasoning ?? "";
    if (d.toolCalls) mergeToolCalls(tools, d.toolCalls);
    finish = d.finish ?? finish;
  };
  up.head.forEach(take);
  for await (const d of up.tail) take(d);

  content = content.trim();
  const reasoningContent = rawReasoning.trim() || null;
  const toolCalls = tools.size > 0 ? [...tools.values()].sort((a, b) => a.index - b.index) : undefined;
  // Internal reasoning is not a completion. Reject it so routing can try a
  // different endpoint; never turn it into assistant-visible content.
  const unusable = unusableCompletionMessage(content, toolCalls, reasoningContent);
  if (unusable) throw new Error(unusable);
  if (!toolCalls) verifyCleanText(content);
  return {
    content,
    reasoningContent,
    toolCalls,
    finish,
    ttftMs: up.ttftMs,
    totalMs: Math.max(up.ttftMs + 1, Math.round(performance.now() - up.t0)),
    estTokens: Math.max(1, Math.ceil((content.length + (reasoningContent?.length ?? 0)) / 4)),
  };
}
