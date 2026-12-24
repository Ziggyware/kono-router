import { operationalNumber } from "../../engine/operational-settings.ts";
import { classifyFailure } from "../../engine/dispatch/failure.ts";
import {
  isProvidersExhausted,
  isRetryableElsewhere,
  type ProviderAttempt,
} from "../../engine/dispatch/exhaustion.ts";
import { isUpstreamSilenceTimeout } from "../../engine/deadline.ts";
import { sanitizeUpstreamError } from "../../engine/dispatch/wire.ts";
import { recordTupleFailure } from "../../engine/learning.ts";
import { errText, logErr } from "../../util.ts";
import type { RunStatus } from "./checkpoint.ts";
import { checkpointSaveTimeoutMs, checkpointSaveWithTimeout } from "./checkpoint-resume.ts";
import type { Span } from "../../trace.ts";
/** Transport liveness never extends the run wall budget. */
import { clamp as clampNum } from "../../math.ts";
import type { ChatLifetime } from "./lifetime.ts";

export const HEARTBEAT_MS = 5_000;
export const routingHeartbeatMs = () => operationalNumber("KONO_ROUTING_HEARTBEAT_MS");
export const idleMs = () => clampNum(Number(Deno.env.get("KONO_IDLE_MS")) || 15_000, 50, 60_000);

export function requestError(signal?: AbortSignal) {
  if (!signal?.aborted) return { error: { message: "Chat response failed.", type: "upstream" } };
  const reason = String(signal?.reason);
  // Budget exhaustion is accounting, not a timeout error: the run spent
  // its one shared wall budget. Clients distinguish it from a timeout so
  // they never retry it as a transient failure.
  if (reason.includes("RUN_BUDGET_EXHAUSTED")) return { error: { message: "Run wall-time budget exhausted.", type: "budget" } };
  // Hard bound (Packet C): no usable output within the bound of request start.
  // The run is ended here so the client gets a structured error instead
  // of a bare gateway disconnect at ~120s. The wall budget is untouched.
  // The bound seconds are read from the abort reason (which names the ms),
  // so an env override is reported honestly instead of hardcoding the default.
  if (reason.includes("TIMEOUT_NO_USABLE_OUTPUT")) {
    const m = reason.match(/within (\d+)ms/);
    const secs = m ? Math.round(Number(m[1]) / 1000) : 105;
    return { error: { message: `No usable output within the ${secs}s hard bound (the upstream gateway would have cut the request at ~120s).`, type: "timeout" } };
  }
  const timeout = reason.includes("TIMEOUT");
  return { error: { message: timeout ? "Request deadline exceeded." : "Request cancelled.", type: timeout ? "timeout" : "cancelled" } };
}

/** Context for enriching a chat error frame. The shipped UI renders the
 * error frame's message text only, so the provider, tuple, attempt count
 * and failure kind must appear IN the message text, not only in the
 * structured fields. */
export interface ChatErrorContext {
  provider?: string;
  tuple?: string;
  attempts?: number;
  /** Per-provider attempts from a ProvidersExhaustedError, when present. */
  providerAttempts?: ProviderAttempt[];
}

export interface EnrichedChatError {
  /** Message text for the error frame (and the only part the shipped UI renders). */
  message: string;
  provider: string;
  tuple: string;
  attempts: number;
  kind: string;
  /** True only when every provider was tried (or the deadline hit). */
  exhausted: boolean;
  providerAttempts: ProviderAttempt[];
}

/** Build an enriched chat error: structured fields (provider, tuple,
 * attempts, kind) AND the same facts embedded in the message text. */
export function enrichChatError(e: unknown, ctx: ChatErrorContext = {}): EnrichedChatError {
  const f = classifyFailure(e);
  const provider = ctx.provider ?? "unknown";
  const tuple = ctx.tuple ?? "unknown";
  const providerAttempts = ctx.providerAttempts ??
    (isProvidersExhausted(e) ? e.attempts : []);
  const attempts = ctx.attempts ?? (providerAttempts.length || 0);
  const detail = sanitizeUpstreamError(errTextOf(e), isProvidersExhausted(e) ? 20000 : 200) || f.detail;
  // The original error text leads so downstream classification (which keys
  // on prefixes like TIMEOUT_ / HTTP_429) still sees it; the routing facts
  // follow in brackets, in the message text itself, because the shipped UI
  // renders message text only.
  const message =
    `${detail} [provider ${provider} | tuple ${tuple} | attempts ${attempts} | kind ${f.kind}]`;
  return {
    message, provider, tuple, attempts, kind: f.kind,
    exhausted: isProvidersExhausted(e),
    providerAttempts,
  };
}

function errTextOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e ?? "");
}

/** SSE error frame carrying both the enriched message text and the
 * structured fields, so the UI (message text only) and machines (fields)
 * both see provider/tuple/attempts/kind. */
export function enrichedErrorFrame(e: unknown, ctx: ChatErrorContext = {}): string {
  const enriched = enrichChatError(e, ctx);
  return `data: ${JSON.stringify({
    error: {
      message: enriched.message,
      provider: enriched.provider,
      tuple: enriched.tuple,
      attempts: enriched.attempts,
      kind: enriched.kind,
      exhausted: enriched.exhausted,
      ...(enriched.providerAttempts.length
        ? { provider_attempts: enriched.providerAttempts }
        : {}),
    },
  })}\n\n`;
}

/** Tail-error routing state: anything the client already saw, or work
 * that must not be replayed. */
export interface StreamCommitState {
  streamedText: string;
  reasoning: string;
  streamedToolCalls: number;
  toolRound: number;
  seenCalls: number;
}

/** Committed = streamed text, streamed reasoning, streamed tool calls
 * (the client holds them even though they have not executed yet), or a
 * tool round already executed. */
export function isStreamCommitted(s: StreamCommitState): boolean {
  return s.streamedText.length > 0 || s.reasoning.length > 0 ||
    s.streamedToolCalls > 0 || s.toolRound > 0 || s.seenCalls > 0;
}

/** Packet C policy: mid-stream failover and empty-completion caps for the
 * streaming chat loop (routes/chat/stream.ts). A mid-stream error with
 * zero committed text re-enters dispatch once per generation, like the
 * buffered path; the unusable/empty-completion re-dispatch loop ends
 * after MAX_EMPTY_COMPLETIONS consecutive rejections with a clear error
 * instead of looping forever. */
function failoverCap(envName: string, fallback: number): number {
  const raw = Deno.env.get(envName);
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(100_000, Math.round(n)) : fallback;
}
/** Loop guards for the re-dispatch loop, deliberately far above the
 *  configured provider count: the 2026-12-13 directive is try ALL providers
 *  before returning any form of error, so these are not failover budgets —
 *  the real bounds are candidate exhaustion (structured
 *  ProvidersExhaustedError) and, under KONO_ROUTING_V2, the first-token
 *  SLO. The older Packet C cap of 3 conflicted with that directive
 *  (see tests/chat_fastfail_packet_c_test.ts); tests/fastfail_repro_test.ts
 *  (d) is accordingly stale. Per-tuple shape quarantine in
 *  engine/providers/candidates.ts is the surgical bound on re-proving
 *  deterministically unusable tuples; raise/lower via env per deployment. */
export const MAX_MIDSTREAM_FAILOVERS = failoverCap("KONO_MAX_MIDSTREAM_FAILOVERS", 512);
export const MAX_EMPTY_COMPLETIONS = failoverCap("KONO_MAX_EMPTY_COMPLETIONS", 512);
export const MAX_RATE_LIMIT_FAILOVERS = failoverCap("KONO_MAX_RATE_LIMIT_FAILOVERS", 512);

export type TailErrorAction =
  | { action: "resume" }
  | { action: "failover" }
  | { action: "error"; frame: string };

/** Resolve a tail error to one action (routes/chat/stream.ts). "resume"
 * checkpoints the partial text and resumes via the checkpoint+resume
 * frames; "failover" re-enters dispatch once over the untried pool;
 * "error" ends the run with the enriched error frame. */
export function resolveTailError(
  e: unknown,
  s: StreamCommitState,
  failoversUsed: number,
  aborted: boolean,
  ctx: ChatErrorContext,
): TailErrorAction {
  const disposition = tailErrorDisposition(e, s);
  if (disposition === "resume") return { action: "resume" };
  const cap = classifyFailure(e).kind === "rate_limit" ? MAX_RATE_LIMIT_FAILOVERS : MAX_MIDSTREAM_FAILOVERS;
  if (!aborted && failoversUsed < cap && !isStreamCommitted(s) && isRetryableElsewhere(e)) {
    return { action: "failover" };
  }
  return { action: "error", frame: enrichedErrorFrame(e, ctx) };
}

/** Enrich a dispatch-exhaustion error: the enriched Error (its message
 * carries the routing facts into the degraded response) and the
 * strict-mode error frame for the same failure. */
export function enrichedDispatchFailure(e: unknown, ctx: ChatErrorContext): { error: Error; frame: string } {
  const enriched = enrichChatError(e, ctx);
  const error = new Error(enriched.message);
  // Preserve the structured exhaustion payload across enrichment so the
  // degraded/strict surfaces can name every provider tried.
  if (isProvidersExhausted(e)) {
    Object.assign(error, {
      code: e.code, attempts: e.attempts, deadlineHit: e.deadlineHit,
      untriedProviders: e.untriedProviders,
    });
  }
  return { error, frame: enrichedErrorFrame(e, ctx) };
}

/** What the streaming loop hands to handleTailError: the trace span and
 * the per-generation facts it needs; the failure recording, trace ends
 * and failover events happen here so the call site stays small. */
export interface TailErrorSink {
  span: Span;
  tuple: string;
  contentChars: number;
  save: (status: RunStatus, snap: { streamedText: string; finishReason?: string; force?: boolean }) => Promise<{ ok: boolean; seq: number; reason?: string }>;
  frame: (type: "checkpoint" | "resume", seq: number, streamedText: string, status?: RunStatus) => string;
  /** Seq of the last checkpoint that actually persisted (0 when none has).
   *  The resume branch falls back to it when the fresh save fails, so the
   *  client resumes from real state instead of a save that never landed. */
  checkpointSeq: number;
  streamedText: string;
}

/** Handle a tail error end-to-end for the streaming loop. Returns null
 * when the loop must re-dispatch (mid-stream failover, once per
 * generation); otherwise the frames to yield, with `done` set when the
 * run is over (resume: checkpoint+resume+[DONE]; error: the enriched
 * error frame, and the loop then breaks to [DONE] itself). */
export async function handleTailError(
  e: unknown,
  s: StreamCommitState,
  failoversUsed: number,
  aborted: boolean,
  cand: { providerId: string; tupleId: string },
  attempts: number,
  sink: TailErrorSink,
): Promise<{ frames: string; done: boolean } | null> {
  const ctx: ChatErrorContext = { provider: cand.providerId, tuple: cand.tupleId, attempts };
  const outcome = resolveTailError(e, s, failoversUsed, aborted, ctx);
  if (!aborted) recordTupleFailure(cand.tupleId, errText(e)).catch(logErr);
  const errMsg = errText(e).slice(0, 300);
  if (outcome.action === "resume") {
    sink.span.end("error", { tuple: sink.tuple, error: errMsg, content_chars: sink.contentChars });
    // The save is bounded (see CHECKPOINT_SAVE_TIMEOUT_MS in
    // checkpoint-resume.ts): a KV store stalled behind lock contention
    // must never hold this response open. A timed-out or failed save ends
    // the run here, with the best state available — never a silent hang.
    const saved = await checkpointSaveWithTimeout(
      sink.save("checkpointed", { streamedText: sink.streamedText, finishReason: "gateway_cutoff", force: true }),
    );
    if (saved !== null && saved.ok) {
      const frames = sink.frame("checkpoint", saved.seq, sink.streamedText) +
        sink.frame("resume", saved.seq, sink.streamedText, "checkpointed") +
        "data: [DONE]\n\n";
      return { frames, done: true };
    }
    if (sink.checkpointSeq > 0) {
      // Best effort: an earlier checkpoint did persist, and the client
      // already holds the streamed text, so resume from the last real
      // checkpoint seq even though this save did not land.
      const frames = sink.frame("resume", sink.checkpointSeq, sink.streamedText, "checkpointed") +
        "data: [DONE]\n\n";
      return { frames, done: true };
    }
    // No checkpoint could be saved at all: say so plainly instead of
    // claiming a resume point that does not exist. The original failure
    // rides along so the client still sees what killed the stream. The
    // loop yields [DONE] itself after an error frame (done: false).
    const reason = saved === null
      ? `checkpoint save timed out after ${checkpointSaveTimeoutMs()}ms (KV store stalled)`
      : (saved.reason ?? "checkpoint save failed");
    const saveError = new Error(`CHECKPOINT_SAVE_TIMEOUT: ${reason}; original failure: ${errMsg}`);
    return { frames: enrichedErrorFrame(saveError, ctx), done: false };
  }
  if (outcome.action === "failover") {
    sink.span.event("midstream_failover", { tuple: sink.tuple, attempt: failoversUsed + 1, error: errText(e).slice(0, 200) });
    return null;
  }
  sink.span.end("error", { tuple: sink.tuple, error: errMsg, content_chars: sink.contentChars });
  // Terminal save: a non-cutoff error ends the run for good, so retire
  // its checkpoint as "failed". Without this the last "running" save
  // (e.g. the tool-round checkpoint) stays stale-but-resumable in the
  // reattach banner for the full 7-day KV TTL — every failed attempt
  // during an outage piled up another indistinguishable card there.
  // Only when a checkpoint actually persisted (seq > 0): a failure
  // before the first save has no manifest to retire and must not mint
  // junk rows. Bounded like the resume save above; best-effort.
  if (sink.checkpointSeq > 0) {
    await checkpointSaveWithTimeout(
      sink.save("failed", { streamedText: sink.streamedText, finishReason: "error", force: true }),
    ).catch(() => null);
  }
  return { frames: outcome.frame, done: false };
}


/** Outer safety net for streamChatSse: errors outside the generation try
 *  (routing wait, dispatch bookkeeping, checkpoint machinery) used to
 *  escape the generator and kill the stream with no terminal frame and
 *  nothing saved. Checkpoint the partial progress (bounded, best-effort),
 *  then end with a resume frame (when a checkpoint exists, so the client
 *  auto-resumes) plus the real error. Caller yields [DONE] after. */
export async function outerStreamErrorFrames(
  e: unknown,
  sink: TailErrorSink & { runId: string },
): Promise<string> {
  let seq = sink.checkpointSeq;
  try {
    const saved = await checkpointSaveWithTimeout(
      sink.save("checkpointed", { streamedText: sink.streamedText, finishReason: "stream_error", force: true }),
    );
    if (saved !== null && saved.ok) seq = saved.seq;
  } catch { /* checkpoint best-effort; error frame still goes out */ }
  const resume = seq > 0 ? sink.frame("resume", seq, sink.streamedText, "checkpointed") : "";
  const message = sanitizeUpstreamError(errText(e), 300) || "Chat stream failed.";
  return resume + `data: ${JSON.stringify({ error: { message, type: "stream_error", run_id: sink.runId, checkpoint_seq: seq } })}\n\n`;
}

export type TailDisposition = "resume" | "failover" | "fail";

/** Route a tail error (routes/chat/stream.ts). Gateway-cutoff routing:
 * pre-commit it is failover-eligible; post-commit it checkpoints and
 * resumes — never re-pay the full generation, never re-execute a tool.
 * TIMEOUT_UPSTREAM_SILENCE is routed the same way by prefix even before
 * the upstream classifier names it. Anything that is not a gateway
 * cutoff is "fail". */
export function tailErrorDisposition(e: unknown, s: StreamCommitState): TailDisposition {
  const committed = isStreamCommitted(s);
  if (isUpstreamSilenceTimeout(e)) return committed ? "resume" : "failover";
  // No upstream failure class is terminal mid-stream: 429, 5xx, auth,
  // credits, WAF, content policy, context length, bad request, provider
  // refusal and malformed streams are all properties of the provider
  // that just failed. Pre-commit the generation fails over to the next
  // provider; post-commit it checkpoints and resumes there — partial
  // text preserved, completed tools never re-executed (checkpoint
  // seen-calls), and the tried-tuple exclusion walks the provider list
  // until dispatch itself reports exhaustion. Only a client abort fails.
  if (isRetryableElsewhere(e)) return committed ? "resume" : "failover";
  return "fail";
}

/** The empty-completion cap error frame: after `count` consecutive
 * unusable/empty completions the run ends with this clear, enriched
 * error instead of re-dispatching forever. Returns null below the cap. */
export function emptyCompletionExhaustedFrame(
  count: number,
  cap: number,
  unusable: string,
  ctx: ChatErrorContext,
): string | null {
  if (count < cap) return null;
  return enrichedErrorFrame(
    new Error(`EMPTY_COMPLETION_EXHAUSTED: upstream returned ${count} consecutive unusable/empty completions (${unusable})`),
    ctx,
  );
}

/** Terminal frames for a capped empty-completion run: the enriched error
 * frame plus [DONE]. Returns null while the loop may continue. */
export function emptyCompletionTerminal(
  count: number,
  unusable: string,
  ctx: ChatErrorContext,
  endError: () => void,
): string | null {
  const frame = emptyCompletionExhaustedFrame(count, MAX_EMPTY_COMPLETIONS, unusable, ctx);
  if (!frame) return null;
  endError();
  return frame + "data: [DONE]\n\n";
}

export async function* keepalive(src: AsyncGenerator<string>, idle: number, lifetime?: ChatLifetime, telemetry?: () => string, telemetrySignature?: () => string): AsyncGenerator<string> {
  let next = src.next();
  const done = /(?:^|\n)data: \[DONE\]\n/; // JSON strings never hold a raw newline, so content cannot forge this
  let terminated = false;
  let nextStatusAt = performance.now() + (telemetry ? operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") : idle);
  // Quiet-wait coalescing: the status snapshot the client interpolates from
  // (at + budgets) only carries new information when the signature changed.
  // Unchanged snapshots (same phase/attempts/winner/failure state) are not
  // re-sent — the client keeps its countdown local — but the transport
  // comment still goes out so proxies don't idle-cut the connection.
  let lastTelemetrySig: string | undefined;
  // Attach a rejection handler even if cancellation happens between pulls.
  void next.catch(() => {});
  try {
    for (;;) {
      if (telemetry && performance.now() >= nextStatusAt) {
        lifetime?.signal.throwIfAborted();
        nextStatusAt = performance.now() + operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS");
        const sig = telemetrySignature ? telemetrySignature() : undefined;
        if (sig !== undefined && sig === lastTelemetrySig) {
          yield ": keepalive\n\n";
          continue;
        }
        lastTelemetrySig = sig;
        yield telemetry();
        continue;
      }
      let quiet: ReturnType<typeof setTimeout> | undefined;
      try {
        const poll = () => Promise.race([next, new Promise<null>((res) => quiet = setTimeout(() => res(null), telemetry ? Math.min(idle, Math.max(1, nextStatusAt - performance.now())) : idle))]);
        const r = lifetime ? await lifetime.wait(poll) : await poll();
        if (r === null) {
          if (telemetry) nextStatusAt = performance.now() + operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS");
          const sig = telemetry && telemetrySignature ? telemetrySignature() : undefined;
          const changed = telemetry !== undefined && (!telemetrySignature || sig !== lastTelemetrySig);
          if (telemetry && !changed) { yield ": keepalive\n\n"; continue; }
          lastTelemetrySig = sig;
          yield ": keepalive\n\n" + (telemetry ? telemetry() : "");
          continue;
        }
        if (r.done) { if (!terminated) throw new Error("Chat stream ended without a terminal frame."); return; }
        if (done.test(r.value)) terminated = true;
        yield r.value;
        next = src.next();
        void next.catch(() => {});
      } finally { clearTimeout(quiet); }
    }
  } catch (error) {
    // NEVER end silently: an error escaping the generator (routing wait,
    // checkpoint save, tail handling) used to rethrow here, killing the
    // transport with no terminal frame — the client saw only "stream
    // ended unexpectedly" and nothing was saved. Every termination now
    // carries the real error in a terminal frame plus [DONE]; only a
    // client disconnect ends without one (nobody is listening).
    const reason = lifetime?.signal.aborted ? String(lifetime.signal.reason) : "";
    if (!reason.includes("CLIENT_DISCONNECTED")) {
      const payload = lifetime?.signal.aborted
        ? requestError(lifetime.signal)
        : { error: { message: sanitizeUpstreamError(errText(error), 300) || "Chat stream failed.", type: "stream_error" } };
      yield `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`;
    }
  } finally {
    lifetime?.abort(new Error("STREAM_CLOSED"));
    lifetime?.dispose();
    // An uncooperative source may not finish return() until its pending read
    // settles. Never block response cancellation on that operation.
    void src.return(undefined).catch(() => {});
  }
}

/** Unlike ReadableStream.from(asyncGenerator), cancel aborts immediately even
 * while pull()/next() is blocked in an uncooperative tool. */
export function chatEventBody(src: AsyncGenerator<string>, lifetime: ChatLifetime): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        const result = await src.next();
        if (closed) return;
        if (result.done) { closed = true; lifetime.dispose(); controller.close(); }
        else controller.enqueue(encoder.encode(result.value));
      } catch (error) {
        // Defense in depth (keepalive already frames errors): enqueue a
        // terminal error frame + [DONE] and close cleanly instead of
        // erroring the transport, which the client can only report as a
        // silent cutoff.
        if (!closed) {
          closed = true;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: sanitizeUpstreamError(errText(error), 300) || "Chat stream failed.", type: "stream_error" } })}\n\ndata: [DONE]\n\n`));
            controller.close();
          } catch { /* consumer already gone */ }
        }
        lifetime.abort(new Error("STREAM_CLOSED")); lifetime.dispose();
      }
    },
    cancel() {
      closed = true;
      lifetime.abort(new Error("CLIENT_DISCONNECTED")); lifetime.dispose();
      void src.return(undefined).catch(() => {});
    },
  });
}

export async function idleBuffered(pending: Promise<Response>, onError: (e: unknown) => Promise<Response>, headers: Record<string, string>, lifetime?: ChatLifetime): Promise<Response> {
  const settled = (lifetime ? lifetime.wait(() => pending) : pending).then((v) => ({ v }), (e: unknown) => ({ e }));
  const idle = idleMs();
  let hold: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([settled, new Promise<undefined>((res) => hold = setTimeout(() => res(undefined), idle))]);
  clearTimeout(hold);
  const response = async (r: Awaited<typeof settled>) => {
    if (lifetime?.signal.aborted) return new Response(JSON.stringify(requestError(lifetime.signal)), { status: 504, headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } });
    return "v" in r ? r.v : lifetime ? lifetime.wait(() => onError(r.e)) : onError(r.e);
  };
  if (early) {
    try { return await response(early); }
    catch { return new Response(JSON.stringify(requestError(lifetime?.signal)), { status: 504, headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } }); }
    finally { lifetime?.dispose(); }
  }
  const encoder = new TextEncoder();
  let tick: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const cleanup = () => { clearInterval(tick); lifetime?.dispose(); };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string, keepaliveTick = false) => {
        if (closed) return;
        // Keepalive whitespace is droppable: never queue it behind a
        // slow consumer (unbounded queue growth on a stalled socket).
        if (keepaliveTick && (controller.desiredSize ?? 1) <= 0) return;
        controller.enqueue(encoder.encode(text));
      };
      send(" "); tick = setInterval(() => send(" ", true), idle);
      void (async () => {
        try {
          const res = await response(await settled);
          // Error handlers/custom Response bodies must not hang this transport.
          const text = lifetime && !lifetime.signal.aborted ? await lifetime.wait(() => res.text()) : await res.text();
          send(text);
        } catch {
          send(JSON.stringify(requestError(lifetime?.signal)));
        } finally {
          cleanup();
          if (!closed) { closed = true; controller.close(); }
        }
      })();
    },
    cancel() {
      closed = true; lifetime?.abort(new Error("CLIENT_DISCONNECTED")); cleanup();
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } });
}
