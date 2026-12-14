// ---- resume resilience ----
// Checkpoint resume must survive a host deploy restart: the edge answers
// 502/503 (HTML) while the new instance spins up, then 429 (HTML) when
// retry traffic piles onto the edge. The router itself never 429s chat
// or resume traffic (main.ts exempts both), so an HTML 429/502/503 is
// the host, not the router — classify it, back off on a real schedule,
// gate retries on lite health after a host restart, and after a bounded
// window park the run as "waiting to resume" instead of failing it.
// The checkpoint is durable server-side; parking never discards it.
const KONO_RESUME_BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];
const KONO_RESUME_WINDOW_MS = 5 * 60 * 1000;
const KONO_RESUME_TRANSIENT = [408, 425, 429, 500, 502, 503, 504];

/** Cause class for a failed resume attempt, for honest banner text. */
function konoResumeCause(status, html, code) {
  if (code === "run_claimed" || code === "run_resuming" || status === 409) return "claimed";
  if (status === 429) return "rate-limit";
  if (html && [502, 503, 504].includes(status)) return "host-restart";
  if (!status) return "network";
  if (status >= 500) return "server";
  return "rejected";
}
function konoResumeCauseWords(cause) {
  return {
    "host-restart": "host restarting (deploy)",
    "rate-limit": "rate limited by the host edge",
    network: "network error reaching the router",
    claimed: "run still held by the cut connection",
    server: "router error",
    rejected: "resume rejected",
  }[cause] ?? cause;
}
/** Backoff for retry `attempt` (0-based): schedule + jitter, Retry-After
 *  honored as a floor (capped so a hostile header cannot park forever). */
function konoResumeBackoffMs(attempt, retryAfterSec, rand = Math.random) {
  const base = KONO_RESUME_BACKOFF_MS[Math.min(attempt, KONO_RESUME_BACKOFF_MS.length - 1)];
  const jittered = base + Math.floor(rand() * Math.min(2000, base / 2));
  const floor = Number.isFinite(retryAfterSec) && retryAfterSec > 0
    ? Math.min(retryAfterSec * 1000, 120000)
    : 0;
  return Math.max(jittered, floor);
}
class KonoResumeParked extends Error {
  constructor(runId, cause, attempts) {
    super(`Run ${runId} is parked — waiting to resume (${konoResumeCauseWords(cause)} after ${attempts} attempt${attempts === 1 ? "" : "s"}). The checkpoint is saved; press Resume to continue from the last completed tool round.`);
    this.name = "KonoResumeParked";
    this.parked = true;
    this.runId = runId;
    this.cause = cause;
    this.attempts = attempts;
  }
}
/**
 * Send a resume request, retrying transient failures until it succeeds,
 * is definitively rejected, or the window (~5 min) expires and the run
 * parks. `send()` performs ONE attempt and must build identical auth
 * headers every time (chatRequest/req does). After a host-restart cause
 * the next attempt is gated on `healthProbe()` reporting the router
 * back (lite health 200) — retries never hammer a restarting edge,
 * which is what turned 502/503 into edge 429s. `onState` receives
 * {state:"resuming", attempt, nextInMs, cause} before each wait and
 * {state:"parked", cause, attempts} when the window expires.
 * Non-transient responses (4xx other than 409-claimed/429) are returned
 * to the caller untouched; aborts propagate immediately.
 */
async function konoResumeFetch(opts) {
  const {
    runId, send, healthProbe, onState,
    sleep, now = () => Date.now(), rand = Math.random,
    windowMs = KONO_RESUME_WINDOW_MS, signal,
  } = opts;
  const started = now();
  let attempt = 0;
  let lastCause = "network";
  const wait = async (ms) => {
    if (sleep) return sleep(ms);
    return new Promise((ok, no) => {
      const id = setTimeout(ok, ms);
      signal?.addEventListener("abort", () => { clearTimeout(id); no(signal.reason); }, { once: true });
    });
  };
  for (;;) {
    attempt++;
    let res = null;
    let sendError = null;
    try {
      res = await send();
    } catch (e) {
      if (signal?.aborted || e?.name === "AbortError") throw e;
      sendError = e;
    }
    if (res?.ok) return res;
    let code = "";
    let html = false;
    if (res) {
      html = typeof isHtmlResponse === "function"
        ? isHtmlResponse(res)
        : (res.headers?.get?.("content-type") ?? "").includes("text/html");
      if (!html && res.status === 409) {
        const peek = await res.clone().json().catch(() => ({}));
        code = peek?.error?.code ?? "";
        if (code !== "run_claimed" && code !== "run_resuming") return res;
      } else if (!KONO_RESUME_TRANSIENT.includes(res.status)) {
        return res;
      }
    }
    const cause = sendError ? "network" : konoResumeCause(res.status, html, code);
    lastCause = cause;
    const retryAfterSec = res ? Number(res.headers?.get?.("retry-after")) : NaN;
    if (res) await res.body?.cancel().catch(() => {});
    const elapsed = now() - started;
    const waitMs = cause === "claimed"
      ? Math.max(15000, konoResumeBackoffMs(attempt - 1, retryAfterSec, rand))
      : konoResumeBackoffMs(attempt - 1, retryAfterSec, rand);
    if (elapsed + waitMs > windowMs) {
      onState?.({ state: "parked", runId, cause: lastCause, attempts: attempt });
      throw new KonoResumeParked(runId, lastCause, attempt);
    }
    onState?.({ state: "resuming", runId, attempt, nextInMs: waitMs, cause });
    await wait(waitMs);
    if (signal?.aborted) throw signal.reason;
    // Health gate: after a host restart, do not spend a resume attempt
    // until lite health answers — poll within the remaining window.
    if (cause === "host-restart" && healthProbe) {
      while (!(await healthProbe().catch(() => false))) {
        const left = windowMs - (now() - started);
        if (left <= 0) {
          onState?.({ state: "parked", runId, cause: lastCause, attempts: attempt });
          throw new KonoResumeParked(runId, lastCause, attempt);
        }
        const probeWait = Math.min(5000, left);
        onState?.({ state: "resuming", runId, attempt, nextInMs: probeWait, cause });
        await wait(probeWait);
        if (signal?.aborted) throw signal.reason;
      }
    }
  }
}
// ---- end resume resilience ----
