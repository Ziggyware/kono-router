/** Request-scoped deadline and cooperative cancellation, independent of transport traffic. */
import type { RoutingMode } from "../../types.ts";
import { timeoutSetting } from "../../engine/dispatch/timeouts.ts";

/** Five minutes: the shortest chat stream any stale override may impose.
 * `KONO_CHAT_DEADLINE_FLOOR_MS` can lower or raise it deliberately; the mode
 * deadlines themselves stay configurable up to the thirty-minute ceiling. */
export const CHAT_DEADLINE_FLOOR_MS = 300_000;
export const chatDeadlineFloorMs = () => timeoutSetting("KONO_CHAT_DEADLINE_FLOOR_MS", CHAT_DEADLINE_FLOOR_MS, 1_800_000);
/** Master overall stream deadline (the knob behind the reported "stream
 * exceeded overall deadline" aborts). 0/unset = per-mode deadlines below.
 * An explicit positive value is deliberate operator intent, so it wins
 * over the stale-override floor; it stays capped at thirty minutes. */
export const chatOverallDeadlineMs = () => timeoutSetting("KONO_CHAT_OVERALL_DEADLINE_MS", 0, 1_800_000);
export const chatTimeoutMs = (mode: RoutingMode) => {
  const overall = chatOverallDeadlineMs();
  if (overall > 0) return overall;
  return Math.min(1_800_000, Math.max(chatDeadlineFloorMs(), timeoutSetting(`KONO_CHAT_TIMEOUT_${mode.toUpperCase()}_MS`, 900_000)));
};

export class ChatLifetime {
  readonly master = new AbortController();
  readonly startedAt = performance.now();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly disconnect: () => void;
  private disposed = false;
  private budgetMs: number;

  constructor(private readonly client: AbortSignal) {
    // Mode is unknown while parsing/preflighting. Use the largest configured
    // mode cap, then charge all elapsed time to the resolved mode's budget.
    this.budgetMs = Math.max(...(["fast", "smart", "code", "reasoning"] as const).map(chatTimeoutMs));
    this.disconnect = () => this.abort(new Error("CLIENT_DISCONNECTED"));
    if (client.aborted) this.disconnect();
    else client.addEventListener("abort", this.disconnect, { once: true });
    this.arm();
  }
  get signal() { return this.master.signal; }
  get remainingMs() { return Math.max(0, this.budgetMs - (performance.now() - this.startedAt)); }
  selectMode(mode: RoutingMode) {
    this.signal.throwIfAborted();
    this.budgetMs = chatTimeoutMs(mode);
    this.arm();
    this.signal.throwIfAborted();
  }
  private arm() {
    clearTimeout(this.timer);
    if (this.disposed || this.signal.aborted) return;
    const error = new Error(`TIMEOUT_GLOBAL: ${this.budgetMs}ms total request deadline`);
    if (this.remainingMs <= 0) this.abort(error);
    else this.timer = setTimeout(() => this.abort(error), this.remainingMs);
  }
  abort(reason: unknown) {
    this.master.abort(reason);
    clearTimeout(this.timer);
    this.client.removeEventListener("abort", this.disconnect);
  }
  /** Stops waiting and prevents the caller from continuing after abort. Does
   * not claim to undo side effects in implementations that ignore the signal. */
  async wait<T>(work: () => PromiseLike<T> | T): Promise<T> {
    this.signal.throwIfAborted();
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.signal.reason);
      this.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const result = await Promise.race([Promise.resolve().then(() => {
        this.signal.throwIfAborted();
        return work();
      }), aborted]);
      this.signal.throwIfAborted();
      return result;
    } finally {
      this.signal.removeEventListener("abort", onAbort);
    }
  }
  dispose() {
    this.disposed = true;
    this.abort(new Error("REQUEST_CLOSED"));
    clearTimeout(this.timer);
    this.client.removeEventListener("abort", this.disconnect);
  }
}

/** Optional context work has its own cap and inherits global cancellation. */
export async function optionalPreflight<T>(lifetime: ChatLifetime, ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  const local = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, local.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await lifetime.wait(() => Promise.race([
      work(signal),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => { resolve(null); local.abort(new Error("PREFLIGHT_LIMIT")); }, ms);
      }),
    ]));
  } finally {
    clearTimeout(timer);
    local.abort(new Error("PREFLIGHT_CLOSED"));
  }
}
