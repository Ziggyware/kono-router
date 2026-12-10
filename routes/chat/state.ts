/** Mutable request-scoped state shared across chat setup, buffered and SSE stages. */
import type { ChatLifetime } from "./lifetime.ts";
import type { Span } from "../../trace.ts";
import type { DegradedOpts } from "../chat-dispatch.ts";

export interface ChatRequestState {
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
