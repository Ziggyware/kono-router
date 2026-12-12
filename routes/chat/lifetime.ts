/** Request-scoped wall budget and cooperative cancellation, independent of transport traffic.
 *
 * One shared wall budget per run (KONO_RUN_WALL_BUDGET_MS, 1800s default),
 * measured from request start. It replaces the old spread of per-mode
 * 900s deadlines, the five-minute floor, and the master overall deadline:
 * stale 120s overrides can no longer kill a run, and no continuation —
 * tool round, stall/gate continuation, or deadline auto-continuation —
 * draws from any clock but this one. Auto-continue rounds still exist as
 * configuration (default 2) but grant no fresh windows: the budget is the
 * only clock, and when it is spent the run ends with RUN_BUDGET_EXHAUSTED
 * (budget accounting) instead of a TIMEOUT_GLOBAL abort.
 *
 * Host-side truth: Render free-tier and upstream gateway limits still
 * exist outside this code and cannot be removed by a timer. A host-side
 * cut is handled by checkpoint+resume, not by killing the run here. */
import type { RoutingMode } from "../../types.ts";
import { timeoutSetting } from "../../engine/dispatch/timeouts.ts";

/** Thirty minutes: the single shared wall-time budget for a run, from
 * request start through setup, dispatch, tool rounds and retries. */
export const RUN_WALL_BUDGET_MS = 1_800_000;
export const runWallBudgetMs = () => timeoutSetting("KONO_RUN_WALL_BUDGET_MS", RUN_WALL_BUDGET_MS, 1_800_000);
/** How many deadline auto-continuations a run may consume. Retained as
 * configuration (default 2); continuations draw from the shared wall
 * budget and cannot extend it, so no fresh window is ever granted. */
export const chatDeadlineAutoContinueRounds = (): number => {
  const raw = Deno.env.get("KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS");
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.min(10, Math.max(0, Math.round(n))) : 2;
};
/** Deprecated aliases kept for import compatibility: there is one shared
 * budget now, so every mode and every overall deadline resolves to it. */
export const CHAT_DEADLINE_FLOOR_MS = 300_000;
export const chatDeadlineFloorMs = () => runWallBudgetMs();
export const chatOverallDeadlineMs = () => runWallBudgetMs();
export const chatTimeoutMs = (_mode: RoutingMode) => runWallBudgetMs();

export class ChatLifetime {
  readonly master = new AbortController();
  readonly startedAt = performance.now();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly disconnect: () => void;
  private disposed = false;
  /** Fixed at construction from the shared budget; never reset by mode
   * selection or by any continuation. */
  private readonly budgetMs: number;
  private readonly extensionsAllowed = chatDeadlineAutoContinueRounds();
  private extensionsUsed = 0;

  constructor(private readonly client: AbortSignal) {
    this.budgetMs = runWallBudgetMs();
    this.disconnect = () => this.abort(new Error("CLIENT_DISCONNECTED"));
    if (client.aborted) this.disconnect();
    else client.addEventListener("abort", this.disconnect, { once: true });
    this.arm();
  }
  get signal() { return this.master.signal; }
  /** Wall time left in the one shared budget, from request start. */
  get remainingMs() { return Math.max(0, this.budgetMs - (performance.now() - this.startedAt)); }
  /** The shared budget itself, for checkpoint accounting. */
  get wallBudgetMs() { return this.budgetMs; }
  get budgetExhausted() { return this.remainingMs <= 0; }
  /** Auto-continuations consumed. Always 0 now: no continuation grants a
   * fresh window — every continuation draws from the shared budget. */
  get deadlineExtensions() { return this.extensionsUsed; }
  /** Auto-continuation rounds configured for this run (default 2). */
  get deadlineAutoContinueRounds() { return this.extensionsAllowed; }
  /** Mode selection no longer changes the budget: elapsed setup time stays
   * charged to the shared budget, and the clock is never restarted. */
  selectMode(_mode: RoutingMode) {
    this.signal.throwIfAborted();
  }
  private budgetExhaustedError(): Error {
    const suffix = this.extensionsUsed > 0 ? ` (after ${this.extensionsUsed} auto-continuation${this.extensionsUsed === 1 ? "" : "s"})` : "";
    return new Error(`RUN_BUDGET_EXHAUSTED: ${this.budgetMs}ms shared run wall budget${suffix}`);
  }
  private arm(): void {
    clearTimeout(this.timer);
    if (this.disposed || this.signal.aborted) return;
    if (this.remainingMs <= 0) return this.abort(this.budgetExhaustedError());
    this.timer = setTimeout(() => {
      if (this.disposed || this.signal.aborted) return;
      this.abort(this.budgetExhaustedError());
    }, this.remainingMs);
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
