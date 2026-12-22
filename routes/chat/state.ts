/** Mutable request-scoped state shared across chat setup, buffered and SSE stages. */

/** Caller error (malformed body): a 400, never a degraded 200 completion. */
export class ChatRequestError extends Error {
  readonly status = 400;
  readonly code = "invalid_request";
  constructor(message: string) { super(message); this.name = "ChatRequestError"; }
}
import type { ChatLifetime } from "./lifetime.ts";
import type { Span } from "../../trace.ts";
import type { DegradedOpts } from "../chat-dispatch.ts";

/** Live routing snapshot for SSE deadline frames. Mutable, request-scoped;
 * timestamps are performance.now() stamps resolved to ms at snapshot time. */
export interface RoutingStatus {
  phase: string;
  mode?: string;
  tier?: number;
  tierLabel?: string;
  tierBudgetMs?: number;
  tierStartedAt?: number;
  candidates?: number;
  winner?: string;
  /** Provider of the winning tuple (F8: winner alone is a tuple id). */
  winnerProvider?: string;
  lastFailure?: { kind: string; message: string; at: number };
  benchRetry?: { attempt: number; lifted: number; waitMs: number; at: number };
  /** Routing v2 (KONO_ROUTING_V2=1): admit → widen → sweep → degrade,
   *  and the shared first-token SLO clock. */
  phaseV2?: string;
  sloMs?: number | null;
  sloRemainingMs?: number | null;
}

/** One canonical run state for the chat UI's live status header, derived
 *  server-side from data the server already has — never guessed client-side.
 *
 *  Priority is cause-first: a fresh retry explains the wait better than the
 *  silence that accompanies it, and a stalled upstream explains it better
 *  than "streaming". "stalled" means the upstream read has been pending for
 *  over half the silence budget (a normal inter-chunk gap leaves most of
 *  the budget unspent); the caller renders the seconds left from
 *  readIdleRemainingMs. */
export type RunState =
  | "routing"
  | "waiting_upstream"
  | "streaming"
  | "stalled"
  | "retrying"
  | "running_tools"
  | "awaiting_patch"
  | "awaiting_answer"
  | "verifying"
  | "done";

export interface RunStateInput {
  phase?: string;
  routing?: RoutingStatus;
  /** Milliseconds left on the upstream silence budget, or null when no read is outstanding. */
  readIdleRemainingMs?: number | null;
  silenceBudgetMs?: number;
  usableOutput: boolean;
  /** performance.now() stamp, same clock as routing.at fields. */
  now: number;
}

/** True when the routing snapshot reports a retry that is still in effect:
 *  a bench-reset wait that has not yet elapsed, or a tier that just
 *  exhausted and is moving to the next one. */
export function isRetrying(r: RoutingStatus | undefined, now: number): boolean {
  if (!r) return false;
  if (r.phase === "tier-exhausted") return true;
  const bench = r.benchRetry;
  if (!bench) return false;
  return now - bench.at < bench.waitMs + 5_000;
}

export function deriveRunState(input: RunStateInput): RunState {
  const { phase, routing, readIdleRemainingMs, silenceBudgetMs, usableOutput, now } = input;
  if (phase === "done") return "done";
  if (isRetrying(routing, now)) return "retrying";
  // Waiting on the user beats a stalled upstream: no upstream read is
  // outstanding while a patch decision or an ask_user answer is pending,
  // so the silence that accompanies the wait is not a stall.
  if (phase === "awaiting_patch") return "awaiting_patch";
  if (phase === "awaiting_answer") return "awaiting_answer";
  if (
    readIdleRemainingMs !== null && readIdleRemainingMs !== undefined &&
    silenceBudgetMs !== undefined && silenceBudgetMs > 0 &&
    readIdleRemainingMs < silenceBudgetMs / 2
  ) return "stalled";
  if (phase === "running_tools") return "running_tools";
  if (phase === "verifying") return "verifying";
  if (phase === "waiting_upstream") return "waiting_upstream";
  if (usableOutput) return "streaming";
  return "routing";
}

export interface ChatRequestState {
  /** Prepared transcript (post-preflight) reused by the local ONNX fallback so it doesn't re-parse the request body. */
  preparedMessages?: unknown;
  routing?: RoutingStatus;
  /** Per-provider stream attempt events queued by hedge dispatch,
   *  drained by the SSE generator into stream_attempt frames
   *  (routes/chat/stream-attempt.ts). */
  streamAttemptEvents?: import("./stream-attempt.ts").StreamAttemptEvent[];
  /** Single-word request descriptor (task class) for stream rows. */
  streamDescriptor?: string;
  /** Tool round dispatch is currently routing for (stream rows). */
  streamRound?: number;
  /** tupleId -> stream row attempt_id for the current dispatch, so the
   *  winning generation's tracker updates the same row the hedge opened. */
  streamAttemptIds?: Record<string, string>;
  readStatus?: import("../../types.ts").UpstreamStream["readStatus"];
  /** Loop phase the chat generator last reported: "routing" |
   *  "waiting_upstream" | "streaming" | "running_tools" | "verifying" |
   *  "done". The deadlines frame derives the user-visible run state from
   *  this plus the routing snapshot and read-idle monitor — the client
   *  renders it, never guesses it. */
  runPhase?: string;
  completionId: string;
  /** Persisted run id for this chat run. completionId is `chatcmpl-<runId>`;
   *  a resume re-uses the same runId (via the x-kono-run-id header) so the
   *  checkpoint, the SSE frames and the resumed turn all name one run. */
  runId: string;
  /** sha256 owner key (routes/protocols/shared.ts) for checkpoint scoping. */
  owner: string;
  /** Monotonic SSE event sequence for checkpoint/resume frames. */
  checkpointSeq: number;
  /** Date.now() ms of the last checkpoint save (5s streaming throttle). */
  lastCheckpointSavedAt: number | undefined;
  /** Per-turn output budget (tokens) for this request. */
  turnBudgetTokens: number;
  /** Claim token minted for this request's checkpoint saves. */
  runClaim: string;
  /**
   * Tool round the run had already reached when this request resumes it
   * (0 for a fresh run). The loops seed their local toolRound from it so
   * synthesized call ids (`call_<round>_<index>`) cannot collide with ids
   * the previous holder already issued and checkpointed.
   */
  resumedToolRound?: number;
  created: number;
  tried: Set<string>;
  root: Span;
  traceHeaders: Record<string, string>;
  reqModel: string;
  wantsStream: boolean;
  endpointsAvailable: number;
  lastErr: unknown;
  lifetime: ChatLifetime;
  degradedOpts: (err: unknown) => DegradedOpts;
  endDegraded: (err: unknown) => void;
}
