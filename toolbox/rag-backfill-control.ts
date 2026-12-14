// Backfill operator control (Dec 13): pause / cancel / chat priority.
//
// Before this module a running backfill could not be stopped live at
// all — no pause/cancel endpoint existed and the boot sweep
// auto-resumed every "running" record, so on a restart-cycling 512 MB
// host the job kept coming back and competing with chat for the
// embedder's ~190-260 MB. User order: "Pause the backfill so chat
// gets the host."
//
// Three mechanisms, one module:
//   1. In-process control registry: POST .../pause|cancel records the
//      request here AND persists status paused/cancelled immediately
//      (so even a process death before the loop notices cannot
//      resurrect the job via the boot sweep). The runner checks the
//      registry between items (every progress save) and between
//      embedding windows (every emit slice) and stops cleanly with
//      the checkpoint cursor on the unfinished source.
//   2. Terminal cancel: a cancelled record is never auto-resumed and
//      manual resume is refused; the checkpoint stays for inspection.
//   3. Chat-priority yield: embedding windows wait while a chat run
//      is active and until chat has been idle for the idle tail
//      (default 30s), unloading the embedder for the wait. Default
//      on; KONO_BACKFILL_YIELD_TO_CHAT=0 disables.

import { activeChatRunCount, lastChatRunEndedAt } from "./chat-activity.ts";
import {
  BackfillDeadlineError,
  withBackfillDeadline,
} from "./rag-backfill-deadline.ts";
import {
  BACKFILL_JOB_INDEX_PREFIX,
  BACKFILL_JOB_KEY,
  DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  type BackfillJobRecord,
} from "./rag-backfill-types.ts";
import { store } from "./store.ts";
import type { ToolContext } from "./types.ts";

export type BackfillControlKind = "pause" | "cancel";

/** Thrown inside the runner when an operator pause/cancel lands.
 *  Distinct from BackfillDeadlineError: it is a clean stop with the
 *  checkpoint preserved, never a failure and never a watchdog skip. */
export class BackfillControlError extends Error {
  readonly kind: BackfillControlKind;
  constructor(kind: BackfillControlKind, jobId: string) {
    super(`backfill job ${jobId} ${kind === "pause" ? "paused" : "cancelled"} by operator`);
    this.name = "BackfillControlError";
    this.kind = kind;
  }
}

export function isBackfillControlError(
  error: unknown,
): error is BackfillControlError {
  return error instanceof BackfillControlError ||
    (error instanceof Error && error.name === "BackfillControlError");
}

// --- in-process control registry ---------------------------------------------
// One pending request per job; cancel wins over pause (an operator who
// escalates pause -> cancel must not be downgraded by the first click).
const controlRequests = new Map<string, BackfillControlKind>();

export function requestBackfillControl(
  jobId: string,
  kind: BackfillControlKind,
): BackfillControlKind {
  const existing = controlRequests.get(jobId);
  const effective = existing === "cancel" || kind === "cancel"
    ? "cancel"
    : "pause";
  controlRequests.set(jobId, effective);
  return effective;
}

export function backfillControlRequest(
  jobId: string,
): BackfillControlKind | null {
  return controlRequests.get(jobId) ?? null;
}

export function clearBackfillControl(jobId: string): void {
  controlRequests.delete(jobId);
}

/** Runner checkpoint: throw the control error if a stop was requested. */
export function throwIfBackfillControl(jobId: string): void {
  const kind = controlRequests.get(jobId);
  if (kind) throw new BackfillControlError(kind, jobId);
}

// --- persisted pause / cancel --------------------------------------------------

export type BackfillControlResult =
  | { ok: true; record: BackfillJobRecord }
  | { ok: false; status: 404 | 409; message: string };

/** Stamp a record with its operator-stop state. Pause keeps
 *  current_source/progress/checkpoint exactly as they were so resume
 *  continues the unfinished source; cancel is terminal. */
export function applyBackfillControlStop(
  record: BackfillJobRecord,
  kind: BackfillControlKind,
  now = Date.now(),
): void {
  if (kind === "pause") {
    record.status = "paused";
    record.paused_at = now;
    delete record.finished_at;
  } else {
    record.status = "cancelled";
    record.cancelled_at = now;
    record.finished_at = now;
  }
  if (record.progress) delete record.progress.yielding_to_chat;
}

/**
 * Pause or cancel a job, whether or not it is running in this process.
 * The registry flag stops the live loop at its next item/window; the
 * persisted status stops the boot sweep even if this process dies
 * first. Idempotent for the same terminal state; done jobs refuse
 * both, cancelled jobs refuse pause (terminal means terminal).
 */
export async function controlBackfillJob(
  ctx: ToolContext,
  jobId: string,
  kind: BackfillControlKind,
): Promise<BackfillControlResult> {
  let s = store(ctx.caps);
  let record = await withBackfillDeadline(
    ctx.signal,
    "load backfill job",
    () => s.get<BackfillJobRecord>(BACKFILL_JOB_KEY(jobId)),
    DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  );
  if (!record && ctx.caps?.kv) {
    // Operator-stop guarantee: the job may live in another session
    // namespace than the caller's (the Dec 13 live job predates this
    // endpoint). The boot-sweep index knows its namespace; an admin
    // pause/cancel must find it regardless of session.
    const entry = await withBackfillDeadline(
      ctx.signal,
      "look up backfill job namespace",
      () =>
        ctx.caps!.kv!.get<{ namespace?: unknown }>([
          BACKFILL_JOB_INDEX_PREFIX,
          jobId,
        ]),
      DEFAULT_BACKFILL_READ_TIMEOUT_MS,
    ).catch(() => null);
    const namespace = typeof entry?.value?.namespace === "string"
      ? entry.value.namespace
      : null;
    if (namespace && namespace !== ctx.caps.namespace) {
      s = store({ ...ctx.caps, namespace });
      record = await withBackfillDeadline(
        ctx.signal,
        "load backfill job",
        () => s.get<BackfillJobRecord>(BACKFILL_JOB_KEY(jobId)),
        DEFAULT_BACKFILL_READ_TIMEOUT_MS,
      );
    }
  }
  if (!record) {
    return { ok: false, status: 404, message: `unknown backfill job ${jobId}` };
  }
  if (record.status === "done") {
    return { ok: false, status: 409, message: `backfill job ${jobId} is already done` };
  }
  if (record.status === "cancelled") {
    return kind === "cancel"
      ? { ok: true, record }
      : { ok: false, status: 409, message: `backfill job ${jobId} is cancelled (terminal)` };
  }
  if (kind === "pause" && record.status === "paused") {
    return { ok: true, record };
  }
  if (kind === "pause" && record.status === "failed") {
    return { ok: false, status: 409, message: `backfill job ${jobId} already failed; resume it instead of pausing` };
  }
  // Flag first: from here the runner's progress saves throw instead of
  // overwriting the persisted paused/cancelled status with "running".
  requestBackfillControl(jobId, kind);
  applyBackfillControlStop(record, kind);
  await withBackfillDeadline(
    ctx.signal,
    `${kind} backfill job`,
    () => s.put(BACKFILL_JOB_KEY(jobId), record),
    DEFAULT_BACKFILL_READ_TIMEOUT_MS,
  );
  return { ok: true, record };
}

// --- chat-priority yield -------------------------------------------------------

export const DEFAULT_BACKFILL_CHAT_IDLE_MS = 30_000;
export const DEFAULT_BACKFILL_YIELD_POLL_MS = 250;

/** Default on. Only an explicit 0/false/off disables the guard. */
export function backfillYieldToChatEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  const v = (Deno.env.get("KONO_BACKFILL_YIELD_TO_CHAT") ?? "").trim().toLowerCase();
  return v !== "0" && v !== "false" && v !== "off";
}

export function backfillChatIdleMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 0) {
    return Math.floor(override);
  }
  const v = Number(Deno.env.get("KONO_BACKFILL_CHAT_IDLE_MS"));
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_BACKFILL_CHAT_IDLE_MS;
}

export interface ChatYieldOptions {
  jobId: string;
  signal: AbortSignal;
  idleMs: number;
  pollMs?: number;
  /** Test seams; default to the live chat-activity registry. */
  isChatActive?: () => boolean;
  lastChatEndedAt?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called once when a wait actually begins (unload the embedder). */
  onYieldStart?: () => void;
  /** Called every poll while waiting (watchdog-signature heartbeat). */
  onYieldTick?: () => void;
}

/**
 * Wait until no chat run is active and chat has been idle for idleMs.
 * Returns true if it waited. Pause/cancel and the job deadline are
 * honoured while waiting — a yield must never trap an operator stop
 * or outlive the job signal.
 */
export async function waitForChatIdle(
  opts: ChatYieldOptions,
): Promise<boolean> {
  const isActive = opts.isChatActive ?? (() => activeChatRunCount() > 0);
  const lastEnded = opts.lastChatEndedAt ?? lastChatRunEndedAt;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = Math.max(1, Math.floor(opts.pollMs ?? DEFAULT_BACKFILL_YIELD_POLL_MS) || 1);
  const mustWait = () =>
    isActive() || (lastEnded() > 0 && now() - lastEnded() < opts.idleMs);
  if (!mustWait()) return false;
  opts.onYieldStart?.();
  while (mustWait()) {
    throwIfBackfillControl(opts.jobId);
    if (opts.signal.aborted) {
      throw new BackfillDeadlineError("yield backfill to chat");
    }
    opts.onYieldTick?.();
    await sleep(pollMs);
  }
  throwIfBackfillControl(opts.jobId);
  return true;
}
