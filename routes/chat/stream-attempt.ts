/** Per-provider stream attempt telemetry for the live stream rows.
 *
 *  Every hedged/failover attempt gets one row on screen:
 *    "${head8} ... ${tail24}    ${relative_path}${name}:(${chars})"
 *  This module owns the server half: counting characters read from a
 *  provider stream and keeping ONLY the first 8 / latest 24 characters
 *  as content previews. Snippets are capped by construction, carry no
 *  headers or credentials, and are the exact slices the row renders.
 *
 *  Hedge attempts (routes/dispatch/hedge.ts) report started/failed/
 *  won/lost through HedgeHooks.onAttempt into a request-scoped queue on
 *  ChatRequestState; the SSE generator drains the queue into
 *  `stream_attempt` status frames. The winning generation additionally
 *  reports live chars/head/tail via StreamAttemptTracker below.
 */

export type StreamAttemptState =
  | "running"
  | "streaming"
  | "winner"
  | "complete"
  | "failed"
  | "lost"
  | "aborted";

export interface StreamAttemptEvent {
  type: "stream_attempt";
  attempt_id: string;
  provider: string;
  model: string;
  tuple: string;
  state: StreamAttemptState;
  /** Tool round this generation belongs to (0-based). */
  round: number;
  /** Total characters read from this provider stream so far. */
  chars: number;
  /** First 8 characters received ("" until the first token). */
  head: string;
  /** Latest 24 characters received. */
  tail: string;
  /** Single-word request descriptor (task class) used as the row name
   *  when the request is not file-related. */
  descriptor: string;
  /** Failure class for failed/lost rows (rate_limit, wrong_shape, …). */
  kind?: string;
  /** ISO date/time this attempt reached its reported state. */
  tested_at?: string;
  [key: string]: unknown;
}

let attemptSeq = 0;
/** Unique row id per attempt; tuple alone repeats across rounds/tiers. */
export function nextAttemptId(tuple: string): string {
  attemptSeq += 1;
  return `${tuple}#${attemptSeq}`;
}

/** Live counter for the winning generation's stream. observe() is fed
 *  every delta piece (content, reasoning, tool-call name/arguments) so
 *  chars/head/tail describe everything read from the provider. */
export class StreamAttemptTracker {
  chars = 0;
  head = "";
  tail = "";
  private lastEmitAt = 0;
  private lastEmitChars = -1;

  constructor(
    readonly attemptId: string,
    readonly provider: string,
    readonly model: string,
    readonly tuple: string,
    readonly round: number,
    readonly descriptor: string,
  ) {}

  observe(text: string | undefined | null): void {
    if (!text) return;
    this.chars += text.length;
    if (this.head.length < 8) this.head = (this.head + text.slice(0, 8)).slice(0, 8);
    // Never concat a whole delta just to keep 24 chars.
    this.tail = text.length >= 24 ? text.slice(-24) : (this.tail + text).slice(-24);
  }

  /** Throttle progress frames: first token immediately, then at most
   *  one per 150ms while chars keep moving. */
  shouldEmit(now = performance.now()): boolean {
    if (this.chars === this.lastEmitChars) return false;
    if (this.lastEmitChars >= 0 && now - this.lastEmitAt < 150) return false;
    this.lastEmitAt = now;
    this.lastEmitChars = this.chars;
    return true;
  }

  payload(state: StreamAttemptState, kind?: string): StreamAttemptEvent {
    return {
      type: "stream_attempt",
      attempt_id: this.attemptId,
      provider: this.provider,
      model: this.model,
      tuple: this.tuple,
      state,
      round: this.round,
      chars: this.chars,
      head: this.head,
      tail: this.tail,
      descriptor: this.descriptor,
      tested_at: new Date().toISOString(),
      ...(kind ? { kind } : {}),
    };
  }
}

/** Payload for a hedge attempt that never produced a stream (or lost
 *  the race): no characters were read, so head/tail stay empty and the
 *  row renders its outcome instead of pretending to stream. */
export function hedgeAttemptPayload(input: {
  attemptId: string;
  provider: string;
  model: string;
  tuple: string;
  state: StreamAttemptState;
  round: number;
  descriptor: string;
  kind?: string;
}): StreamAttemptEvent {
  return {
    type: "stream_attempt",
    attempt_id: input.attemptId,
    provider: input.provider,
    model: input.model,
    tuple: input.tuple,
    state: input.state,
    round: input.round,
    chars: 0,
    head: "",
    tail: "",
    descriptor: input.descriptor,
    tested_at: new Date().toISOString(),
    ...(input.kind ? { kind: input.kind } : {}),
  };
}

/** Above this many queued attempt events the server coalesces them into ONE
 *  `stream_attempt_batch` frame instead of one frame per attempt. A mass-fail
 *  sweep otherwise floods the wire with hundreds of near-identical status
 *  frames; the client renders a batch identically to individual frames. */
export const STREAM_ATTEMPT_BATCH_MIN = 6;

export interface StreamAttemptBatch {
  type: "stream_attempt_batch";
  attempts: StreamAttemptEvent[];
}

/** Drain queued hedge attempt events into SSE status frames. Small queues
 *  flush individually (each frame paints one live row); large queues flush
 *  as one batch frame. */
export function* drainStreamAttempts(
  state: { streamAttemptEvents?: StreamAttemptEvent[] },
  status: (payload: StreamAttemptEvent) => string,
): Generator<string> {
  const queued = state.streamAttemptEvents ?? [];
  state.streamAttemptEvents = [];
  if (queued.length >= STREAM_ATTEMPT_BATCH_MIN) {
    const batch: StreamAttemptBatch = { type: "stream_attempt_batch", attempts: queued };
    // Reuse the status() wrapper so id/model/run_state stay consistent; the
    // client unwraps `attempts` before the per-frame handlers run.
    yield (status as (payload: StreamAttemptEvent | StreamAttemptBatch) => string)(batch);
    return;
  }
  for (const e of queued) yield status(e);
}

/** Tracker for the winning candidate, reusing the hedge row id. */
export function startStreamAttempt(
  state: { streamAttemptIds?: Record<string, string>; streamDescriptor?: string },
  cand: { tupleId: string; providerId: string; modelId: string },
  round: number,
): StreamAttemptTracker {
  return new StreamAttemptTracker(
    state.streamAttemptIds?.[cand.tupleId] ?? nextAttemptId(cand.tupleId),
    cand.providerId, cand.modelId, cand.tupleId, round, state.streamDescriptor ?? "chat",
  );
}
