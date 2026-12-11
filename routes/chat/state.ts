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
