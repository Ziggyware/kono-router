/** Process-wide upstream connection governor ("conn gate").
 *
 * The router's job is to try endpoints — but "try" must never mean "open
 * every socket at once". Exhausting the host's (or the upstream's) connection
 * budget makes even the winning endpoint time out behind queued handshakes,
 * so the whole catalog fails together. The gate is the one authority that
 * bounds how many upstream connections may be live at any moment:
 *
 *   - a global cap on concurrent upstream connections (default 8),
 *   - a per-host cap so one provider is never hammered (default 3),
 *   - priority lanes: chat attempts (interactive) and user probes are
 *     served before background catalog sync, with aging so a busy chat
 *     stream cannot starve sync forever (and vice versa).
 *
 * A slot is held for the whole connection lifetime — from the request
 * until the response body finishes or the attempt aborts — so the caps
 * describe real sockets, not just request starts. Waiting for a slot
 * respects the caller's AbortSignal: a hedged attempt whose kill timer
 * fires while queued just gives up its place, exactly like a pending
 * handshake that never completed.
 */
import { dedupeWarn } from "./log-dedupe.ts";

export type ConnLane = "chat" | "probe" | "sync";

interface Waiter {
  host: string;
  lane: ConnLane;
  enqueuedAt: number;
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
  settled: boolean;
}

const LANE_PRIORITY: Record<ConnLane, number> = { chat: 0, probe: 1, sync: 2 };
/** Waiters older than this jump their lane's queue: a saturated chat storm
 *  may delay sync, but never starve it past this window. */
const AGING_MS = 5_000;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(Deno.env.get(name));
  return Number.isFinite(raw) && raw >= min ? Math.min(max, Math.round(raw)) : fallback;
}

export function connGateLimits(): { global: number; perHost: number } {
  return {
    global: envInt("KONO_MAX_UPSTREAM_CONNS", 8, 1, 256),
    perHost: envInt("KONO_MAX_CONNS_PER_HOST", 3, 1, 64),
  };
}

let globalLive = 0;
const hostLive = new Map<string, number>();
const waiters: Waiter[] = [];

function releaseHost(host: string) {
  const n = (hostLive.get(host) ?? 1) - 1;
  if (n <= 0) hostLive.delete(host);
  else hostLive.set(host, n);
}

/** May a waiter for `host` be granted right now? Global + per-host caps. */
function admits(host: string): boolean {
  const { global, perHost } = connGateLimits();
  return globalLive < global && (hostLive.get(host) ?? 0) < perHost;
}

function grant(w: Waiter) {
  if (w.settled) return;
  w.settled = true;
  w.cleanup();
  globalLive++;
  hostLive.set(w.host, (hostLive.get(w.host) ?? 0) + 1);
  let released = false;
  w.resolve(() => {
    if (released) return;
    released = true;
    globalLive--;
    releaseHost(w.host);
    pump();
  });
}

/** Drain the queue in lane order (chat → probe → sync), with aging:
 *  among admissible waiters the lowest (priority, wait-time) wins, where
 *  a waiter past AGING_MS is promoted to the front of the next lane. */
function pump() {
  for (;;) {
    const eligible = waiters.filter((w) => admits(w.host));
    if (!eligible.length) return;
    eligible.sort((a, b) => {
      const pa = a.enqueuedAt < Date.now() - AGING_MS ? -1 : LANE_PRIORITY[a.lane];
      const pb = b.enqueuedAt < Date.now() - AGING_MS ? -1 : LANE_PRIORITY[b.lane];
      return pa - pb || a.enqueuedAt - b.enqueuedAt;
    });
    const next = eligible[0];
    waiters.splice(waiters.indexOf(next), 1);
    grant(next);
  }
}

/** Acquire an upstream connection slot for `host` on `lane`.
 *  Returns a release function (idempotent). Rejects with the signal's
 *  reason if the caller aborts while queued. */
export function acquireUpstream(host: string, lane: ConnLane, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  if (admits(host)) {
    globalLive++;
    hostLive.set(host, (hostLive.get(host) ?? 0) + 1);
    return Promise.resolve(makeRelease(host));
  }
  return new Promise<() => void>((resolve, reject) => {
    const w: Waiter = {
      host, lane, enqueuedAt: Date.now(), resolve, reject, settled: false,
      cleanup: () => {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      },
    };
    const onAbort = () => {
      if (w.settled) return;
      w.settled = true;
      w.cleanup();
      const i = waiters.indexOf(w);
      if (i >= 0) waiters.splice(i, 1);
      reject(signal?.reason ?? new Error("aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    waiters.push(w);
  });
}

function makeRelease(host: string): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    globalLive--;
    releaseHost(host);
    pump();
  };
}

/** Run `fn` holding a connection slot. The slot covers the whole `fn` —
 *  callers wrap the connection's full lifetime, not just its handshake. */
export async function withUpstreamSlot<T>(host: string, lane: ConnLane, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const release = await acquireUpstream(host, lane, signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

export function connGateStats() {
  return {
    live: globalLive,
    waiting: waiters.length,
    hosts: Object.fromEntries(hostLive),
    limits: connGateLimits(),
  };
}

/** Test seam: drop all bookkeeping. Never called by production paths. */
export function resetConnGateForTest() {
  globalLive = 0;
  hostLive.clear();
  while (waiters.length) {
    const w = waiters.pop()!;
    if (!w.settled) {
      w.settled = true;
      w.cleanup();
      w.reject(new Error("conn gate reset"));
    }
  }
}

/** Best-effort observability when the gate is saturated for too long. */
let lastSaturatedWarn = 0;
export function noteConnSaturation() {
  const now = Date.now();
  if (now - lastSaturatedWarn < 30_000) return;
  lastSaturatedWarn = now;
  dedupeWarn("conn-gate-saturated", `[conn-gate] saturated: ${JSON.stringify(connGateStats())}`);
}
