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
 * cut is handled by checkpoint+resume, not by killing the run here.
 *
 * Packet C adds one separate, shorter guard alongside the wall budget: the
 * no-usable-output hard bound (KONO_NO_USABLE_OUTPUT_MS, default 105s). It
 * fires only while the run has produced no usable output at all, and is
 * disarmed by the first usable token. It never replaces or shortens the
 * 1800s wall budget, which still governs runs that are producing. */
import type { RoutingMode } from "../../types.ts";
/** The wall budget, auto-continue rounds and their defaults live in the
 *  single deadline authority (engine/deadline.ts); this module re-exports
 *  the names its callers already use so the import surface is unchanged. */
import { RUN_WALL_BUDGET_MS, chatDeadlineAutoContinueRounds, runWallBudgetMs } from "../../engine/deadline.ts";
export { RUN_WALL_BUDGET_MS, chatDeadlineAutoContinueRounds, runWallBudgetMs };
/** The fast-fail knobs (silence budget, no-usable-output hard bound)
 *  also live in the single deadline authority; the lifetime reads them
 *  from there and hands them to dispatch, which passes the silence
 *  budget to the upstream layer's readIdleBody silenceBudgetMs option.
 *  Env KONO_UPSTREAM_SILENCE_BUDGET_MS (default 30s) and
 *  KONO_NO_USABLE_OUTPUT_MS (default 105s). */
import { NO_USABLE_OUTPUT_HARD_BOUND_MS, noUsableOutputHardBoundMs, upstreamSilenceBudgetMs, upstreamSilenceBudgetMsForMode } from "../../engine/deadline.ts";
/** Re-exported from the single authority in engine/deadline.ts — the
 *  value must never be duplicated here (two literals for one bound is
 *  how the 120s bug happened). */
export { NO_USABLE_OUTPUT_HARD_BOUND_MS };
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
  private hardBoundTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly disconnect: () => void;
  private disposed = false;
  /** Fixed at construction from the shared budget; never reset by mode
   * selection or by any continuation. */
  private readonly budgetMs: number;
  /** Upstream silence budget for committed streams, fixed at construction
   * from KONO_UPSTREAM_SILENCE_BUDGET_MS (default 30s). The chat path
   * hands it to dispatch, which passes it to the upstream layer. */
  private silenceBudgetMsValue: number;
  /** Hard bound for producing any usable output, fixed at construction
   * from KONO_NO_USABLE_OUTPUT_MS (default 105s) and capped at the wall
   * budget. Fires only while no usable output has been produced. */
  private readonly hardBoundMsValue: number;
  private usableOutput = false;
  private readonly extensionsAllowed = chatDeadlineAutoContinueRounds();
  private extensionsUsed = 0;

  constructor(private readonly client: AbortSignal) {
    this.budgetMs = runWallBudgetMs();
    this.silenceBudgetMsValue = upstreamSilenceBudgetMs();
    this.hardBoundMsValue = Math.min(noUsableOutputHardBoundMs(), this.budgetMs);
    this.disconnect = () => this.abort(new Error("CLIENT_DISCONNECTED"));
    if (client.aborted) this.disconnect();
    else client.addEventListener("abort", this.disconnect, { once: true });
    this.arm();
    this.armHardBound();
  }
  get signal() { return this.master.signal; }
  /** Wall time left in the one shared budget, from request start. */
  get remainingMs() { return Math.max(0, this.budgetMs - (performance.now() - this.startedAt)); }
  /** The shared budget itself, for checkpoint accounting. */
  get wallBudgetMs() { return this.budgetMs; }
  get budgetExhausted() { return this.remainingMs <= 0; }
  /** Upstream silence budget for committed streams (ms). */
  get silenceBudgetMs() { return this.silenceBudgetMsValue; }
  /** Hard bound for producing any usable output (ms). */
  get hardBoundMs() { return this.hardBoundMsValue; }
  /** True once the first usable output (text or tool call) was committed. */
  get usableOutputProduced() { return this.usableOutput; }
  /** Mark the first usable output committed. Disarms the hard bound: a run
   * that has produced real output is governed by the wall budget and the
   * upstream silence budget, never by the no-output guard. Idempotent. */
  markUsableOutput() {
    if (this.usableOutput) return;
    this.usableOutput = true;
    clearTimeout(this.hardBoundTimer);
    this.hardBoundTimer = undefined;
  }
  /** Auto-continuations consumed. Always 0 now: no continuation grants a
   * fresh window — every continuation draws from the shared budget. */
  get deadlineExtensions() { return this.extensionsUsed; }
  /** Auto-continuation rounds configured for this run (default 2). */
  get deadlineAutoContinueRounds() { return this.extensionsAllowed; }
  /** Mode selection no longer changes the budget: elapsed setup time stays
   * charged to the shared budget, and the clock is never restarted. */
  selectMode(mode: RoutingMode) {
    this.signal.throwIfAborted();
    // F3: reasoning mode gets its longer silence budget (deadline.ts
    // owns the value + env precedence); other modes keep the global.
    this.silenceBudgetMsValue = upstreamSilenceBudgetMsForMode(mode);
  }
  private budgetExhaustedError(): Error {
    const suffix = this.extensionsUsed > 0 ? ` (after ${this.extensionsUsed} auto-continuation${this.extensionsUsed === 1 ? "" : "s"})` : "";
    return new Error(`RUN_BUDGET_EXHAUSTED: ${this.budgetMs}ms shared run wall budget${suffix}`);
  }
  /** Hard-bound error: no usable output within the bound. The TIMEOUT_
   * prefix classifies it as a timeout (never a budget error: the wall
   * budget is untouched and may still have ~30 minutes left). The chat
   * layer enriches it with provider/tuple/tier/attempts before it reaches
   * the client; the bare text here already names the bound and the reason
   * the gateway kill at ~120s is being pre-empted. */
  private noUsableOutputError(): Error {
    return new Error(
      `TIMEOUT_NO_USABLE_OUTPUT: no usable output within ${this.hardBoundMsValue}ms of request start ` +
        `(hard bound; the external gateway kills silent requests at ~120s)`,
    );
  }
  /** Arm the hard bound. Fires once, only while no usable output has been
   * produced; markUsableOutput() clears it. Never re-armed: continuations
   * and tool rounds do not get a fresh no-output window. */
  private armHardBound(): void {
    clearTimeout(this.hardBoundTimer);
    if (this.disposed || this.signal.aborted || this.usableOutput) return;
    if (this.hardBoundMsValue <= 0) return;
    this.hardBoundTimer = setTimeout(() => {
      if (this.disposed || this.signal.aborted || this.usableOutput) return;
      this.abort(this.noUsableOutputError());
    }, this.hardBoundMsValue);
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
    clearTimeout(this.hardBoundTimer);
    this.hardBoundTimer = undefined;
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
    clearTimeout(this.hardBoundTimer);
    this.hardBoundTimer = undefined;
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
