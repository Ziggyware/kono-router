/**
 * routes/chat/resume-guard.ts — resume idempotency + deploy drain.
 *
 * Duplicate/concurrent resume calls for one run must produce ONE
 * execution. The KV claim fence alone has a race: two resumes can both
 * load a "checkpointed" record before either saves its claim, and both
 * proceed. A per-run in-process lock closes that window on this
 * instance; the loser gets 409 {code:"run_resuming", state, retry_after}
 * instead of a second execution. (Cross-instance duplicates still meet
 * the 60s live-claim fence in claimRunCheckpoint.)
 *
 * Deploy drain: container hosts SIGTERM the old instance on deploy.
 * In-flight runs register a checkpoint flush here; on SIGTERM/SIGINT
 * every registered run checkpoints as "checkpointed" (resumable, never
 * discarded) before the process exits, instead of dying mid-round with
 * only the last throttled streaming save to resume from.
 */

import { honoApp } from "../../state.ts";
import { trackChatRun } from "../../toolbox/chat-activity.ts";

const JSON_HEADERS = { "Content-Type": "application/json" };

/** Pre-stream resume work (KV reads, claim) must fail fast with a real
 *  JSON error — never hang silently until the host proxy answers with a
 *  bare HTML/plain 502 the client cannot explain (live 2026-12-13). */
const RESUME_STEP_TIMEOUT_MS = 10_000;
export async function boundedResumeStep<T>(label: string, op: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      op,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`resume step "${label}" timed out after ${RESUME_STEP_TIMEOUT_MS}ms (checkpoint store slow or unreachable)`)),
          RESUME_STEP_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function resumeFailure(c: { json: (b: unknown, s: number, h: Record<string, string>) => Response }, err: unknown): Response {
  const message = err instanceof Error ? err.message : String(err);
  const timedOut = /timed out/.test(message);
  return c.json(
    { error: { message: `Resume failed: ${message}`, code: timedOut ? "resume_store_timeout" : "resume_failed", retryable: true, retry_after_sec: 5 } },
    timedOut ? 503 : 502,
    { ...JSON_HEADERS, "Retry-After": "5" },
  );
}

/** Internal continuation call: identity headers forwarded, caller IP
 *  pinned, depth bumped, plus run id/claim/tool-round seed. */
// deno-lint-ignore no-explicit-any
type Ctx = any;

export async function internalResumeCall(c: Ctx, runId: string, claim: string, toolRound: number, body: unknown): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const h of ["authorization", "x-admin-secret", "x-kono-session", "x-session-id", "traceparent"]) {
    const v = c.req.header(h);
    if (v) headers[h] = v;
  }
  headers["x-forwarded-for"] = c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0].trim() || "127.0.0.1";
  headers["x-kono-depth"] = String((parseInt(c.req.header("x-kono-depth") || c.req.header("x-nokey-depth") || "0", 10) || 0) + 1);
  headers["x-kono-run-id"] = runId;
  headers["x-kono-run-claim"] = claim;
  headers["x-kono-resumed-tool-round"] = String(Math.max(0, Math.floor(toolRound)));
  return await honoApp.request("/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: c.req.raw.signal,
  });
}

const resumeLocks = new Set<string>();

/** Run `fn` holding the per-run resume lock, or return null when another
 *  resume for the same run is already in its claim window. */
export async function withResumeLock<T>(
  runId: string,
  fn: () => Promise<T>,
): Promise<T | null> {
  const release = tryAcquireResumeLock(runId);
  if (!release) return null;
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Acquire the per-run resume lock; returns the release function, or
 *  null when another resume for the same run holds it. */
export function tryAcquireResumeLock(runId: string): (() => void) | null {
  if (resumeLocks.has(runId)) return null;
  resumeLocks.add(runId);
  return () => resumeLocks.delete(runId);
}

export function resumeLockHeld(runId: string): boolean {
  return resumeLocks.has(runId);
}

// --- deploy drain -----------------------------------------------------------

type DrainFlush = () => Promise<unknown>;
const activeRuns = new Map<string, DrainFlush>();

/** Register an in-flight run's checkpoint flush. Returns unregister.
 *  Also feeds the chat-activity registry the backfill yield guard
 *  reads, so embedding windows pause while chat owns the host. */
export function registerActiveRun(runId: string, flush: DrainFlush): () => void {
  activeRuns.set(runId, flush);
  const endChatRun = trackChatRun();
  return () => {
    if (activeRuns.get(runId) === flush) activeRuns.delete(runId);
    endChatRun();
  };
}

export function activeRunCount(): number {
  return activeRuns.size;
}

/** Checkpoint every in-flight run, bounded so a wedged store cannot
 *  hold the process past the host's kill grace. Never throws. */
export async function drainActiveRuns(timeoutMs = 10_000): Promise<number> {
  const flushes = [...activeRuns.values()];
  if (!flushes.length) return 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(flushes.map((f) => Promise.resolve().then(f))),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  return flushes.length;
}

let drainInstalled = false;
/** Install SIGTERM/SIGINT drain once. `addSignal`/`exit` are seams for
 *  tests; production uses Deno's. After draining, exit 0 so the host
 *  sees a clean shutdown and the new instance takes over. */
export function installDrainHandlers(opts?: {
  addSignal?: (sig: "SIGTERM" | "SIGINT", fn: () => void) => void;
  exit?: (code: number) => void;
  timeoutMs?: number;
}): boolean {
  if (drainInstalled) return false;
  drainInstalled = true;
  const addSignal = opts?.addSignal ??
    ((sig, fn) => {
      try {
        Deno.addSignalListener(sig, fn);
      } catch { /* signal unsupported on this platform */ }
    });
  const exit = opts?.exit ?? ((code: number) => Deno.exit(code));
  let draining = false;
  const onSignal = () => {
    if (draining) return;
    draining = true;
    void drainActiveRuns(opts?.timeoutMs).finally(() => exit(0));
  };
  addSignal("SIGTERM", onSignal);
  addSignal("SIGINT", onSignal);
  return true;
}
