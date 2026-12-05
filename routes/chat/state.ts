/** Mutable request-scoped state shared across chat setup, buffered and SSE stages. */
import type { Span } from "../../trace.ts";
import type { DegradedOpts } from "../chat-dispatch.ts";

export interface ChatRequestState {
  completionId: string;
  created: number;
  tried: Set<string>;
  root: Span;
  traceHeaders: Record<string, string>;
  reqModel: string;
  wantsStream: boolean;
  endpointsAvailable: number;
  lastErr: unknown;
  globalTimeout: ReturnType<typeof setTimeout> | undefined;
  degradedOpts: (err: unknown) => DegradedOpts;
  endDegraded: (err: unknown) => void;
}
