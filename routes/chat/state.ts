/** Mutable request-scoped state shared across chat setup, buffered and SSE stages. */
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
  lastFailure?: { kind: string; message: string; at: number };
  benchRetry?: { attempt: number; lifted: number; waitMs: number; at: number };
}

export interface ChatRequestState {
  routing?: RoutingStatus;
  readStatus?: import("../../types.ts").UpstreamStream["readStatus"];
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
