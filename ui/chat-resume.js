// ---- resume resilience ----
// Checkpoint resume must survive a host deploy restart: the edge answers
// 502/503 (HTML) while the new instance spins up, then 429 (HTML) when
// retry traffic piles onto the edge. The router itself never 429s chat
// or resume traffic (main.ts exempts both), so an HTML 429/502/503 is
// the host, not the router — classify it, back off on a real schedule,
// gate retries on lite health after a host restart, and after a bounded
// window park the run as "waiting to resume" instead of failing it.
// The checkpoint is durable server-side; parking never discards it.
const KONO_RESUME_BACKOFF_MS = [0, 500, 1000, 2000, 5000];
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
/** Run is parked awaiting the human (patch decision / answer): resume
 *  returned 409 patch_pending|question_pending carrying the exact card.
 *  Not a failure — restore the card, park, decide, then resume. */
class KonoResumeWaiting extends Error {
  constructor(runId, code, payload) {
    super(code === "patch_pending"
      ? `Run ${runId} is waiting for your patch decision — the patch is parked, never auto-rejected. Decide on the card, then press Resume.`
      : `Run ${runId} is waiting for your answer — the question is parked. Answer on the card, then press Resume.`);
    this.name = "KonoResumeWaiting";
    this.parked = true;
    this.waiting = code;
    this.runId = runId;
    this.cause = code;
    this.attempts = 0;
    this.patchProposals = payload?.patch_proposals ?? [];
    this.questions = payload?.questions ?? [];
  }
}
/** Another resume (duplicate attempt / second tab) already finished the
 *  run: 409 run_completed is a settled outcome, not a failure. */
class KonoResumeCompleted extends Error {
  constructor(runId, payload) {
    super(`Run ${runId} already completed`);
    this.name = "KonoResumeCompleted";
    this.completed = true;
    this.runId = runId;
    this.run = payload?.run ?? null;
  }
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
    purpose = "resume run", path = `/v1/chat/runs/${runId}/resume`,
  } = opts;
  const started = now();
  // Time spent waiting on a known-down host / edge 429 does not burn
  // the park window: the window bounds OUR retrying, not the host's
  // downtime. excludedMs accumulates those waits + health-gate polls.
  let excludedMs = 0;
  // Backstop: exclusion is capped at one extra window, so a host that
  // flaps forever still parks (checkpoint intact) instead of looping.
  const exclude = (ms) => { excludedMs = Math.min(windowMs, excludedMs + ms); };
  const elapsed = () => now() - started - excludedMs;
  let attempt = 0;
  let lastCause = "network";
  const history = [];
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
    const attemptT0 = (typeof performance !== "undefined" ? performance.now() : now());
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
        if (code === "patch_pending" || code === "question_pending") {
          onState?.({ state: "parked", runId, cause: code, attempts: attempt });
          throw new KonoResumeWaiting(runId, code, peek);
        }
        if (code === "run_completed") throw new KonoResumeCompleted(runId, peek);
        if (code !== "run_claimed" && code !== "run_resuming") return res;
      } else if (!KONO_RESUME_TRANSIENT.includes(res.status)) {
        return res;
      }
    }
    const cause = sendError ? "network" : konoResumeCause(res.status, html, code);
    lastCause = cause;
    // Call descriptor facts for the progress line: what call, what
    // came back (status/shape), how long it took (ui/error-diag.js).
    const latencyMs = (typeof performance !== "undefined" ? performance.now() : now()) - attemptT0;
    const shape = sendError ? "none" : html ? "html" : (typeof konoShapeFromHeaders === "function" ? konoShapeFromHeaders(res) : "json");
    const diag = { purpose, method: "POST", path, status: res?.status ?? 0, shape,
      bytes: Number(res?.headers?.get?.("content-length")) || undefined,
      latencyMs, attempt, cause, explanation: konoResumeCauseWords(cause) };
    history.push({ attempt, status: diag.status, shape, latencyMs, cause });
    diag.history = [...history];
    const retryAfterSec = res ? Number(res.headers?.get?.("retry-after")) : NaN;
    if (res) await res.body?.cancel().catch(() => {});
    // Claimed (409 run_claimed): first retry immediate (the cut
    // connection usually releases at once), then growing — a flat
    // 0ms wait spun hot against a run that stayed claimed.
    const claimedWait = Math.max(
      [0, 1000, 2000, 5000, 10000][Math.min(attempt - 1, 4)],
      Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.min(120000, retryAfterSec * 1000) : 0);
    const sendFloor = sendError?.retryAfterSec ? Math.min(120000, sendError.retryAfterSec * 1000) : 0;
    const waitMs = Math.max(sendFloor, cause === "claimed"
      ? claimedWait
      : cause === "rate-limit"
      ? Math.max(60000, konoResumeBackoffMs(attempt - 1, retryAfterSec, rand)) // edge 429: hard backoff
      : konoResumeBackoffMs(attempt - 1, retryAfterSec, rand));
    const hostDown = cause === "host-restart" || cause === "rate-limit";
    // Park check uses effective elapsed (host-down waits excluded,
    // capped): a flapping host gets up to 2x window, never infinity.
    if (elapsed() + (hostDown ? 0 : waitMs) > windowMs) {
      onState?.({ state: "parked", runId, cause: lastCause, attempts: attempt, diag });
      const parkedErr = new KonoResumeParked(runId, lastCause, attempt);
      parkedErr.diag = diag;
      throw parkedErr;
    }
    onState?.({ state: "resuming", runId, attempt, nextInMs: waitMs, cause, diag: { ...diag, nextInMs: waitMs } });
    await wait(waitMs);
    if (hostDown) exclude(waitMs);
    if (signal?.aborted) throw signal.reason;
    // Health gate: after a host restart, do not spend a resume attempt
    // until lite health answers — poll within the remaining window.
    if ((cause === "host-restart" || cause === "rate-limit" || cause === "server") && healthProbe) {
      let probeWaitMs = 5000; // health-gate backoff: 5s -> 30s cap
      while (!(await healthProbe().catch(() => false))) {
        // The gate is bounded by the same window (exclusion capped):
        // a host that never comes back parks, never loops forever.
        if (elapsed() > windowMs) {
          onState?.({ state: "parked", runId, cause: lastCause, attempts: attempt, diag });
          const parkedErr = new KonoResumeParked(runId, lastCause, attempt);
          parkedErr.diag = diag;
          throw parkedErr;
        }
        // Host still down: polling does not burn the park window.
        const probeWait = probeWaitMs;
        probeWaitMs = Math.min(30000, probeWaitMs * 2);
        onState?.({ state: "resuming", runId, attempt, nextInMs: probeWait, cause, diag: { ...diag, nextInMs: probeWait } });
        await wait(probeWait);
        exclude(probeWait);
        if (signal?.aborted) throw signal.reason;
      }
    }
  }
}
// ---- end resume resilience ----
