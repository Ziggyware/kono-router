// Shared host circuit breaker: ONE backoff clock for every request.
//
// During a deploy restart / spin-down the host edge answers 502/503
// (HTML), then 429 (HTML) when retry traffic piles up. Before this,
// every caller retried on its own clock: boot GETs each ran 6
// attempts, chat send ran 8, resume ran its schedule, save PUTs had
// no backoff at all, and pollers kept firing — the pile-up is what
// turned 502/503 into edge 429s and kept the limiter hot.
//
// Now ui/core.js req() consults this breaker before sending:
//   - a host-down failure (network, HTML 502/503/504, any 429) opens
//     the breaker; cooldown grows 5s -> 10s -> 20s -> 40s -> 60s ->
//     90s cap, Retry-After honored as a floor (cap 180s), edge 429
//     floors at 90s;
//   - while open, requests fail fast LOCALLY (no network) carrying
//     retryAfterSec, so caller retry loops wait instead of hammering;
//   - after cooldown exactly ONE half-open probe goes out; success
//     (any answer from the router itself) closes the breaker, a
//     host-down failure re-opens it with the next cooldown;
//   - router-JSON errors (500, providers-exhausted 502, 401, 404…)
//     prove the host is up and close the breaker — they never open it.
// Lite health is exempt from the gate (it is the recovery probe) but
// its result feeds the breaker like any other request.
function konoBreakerFactory(nowFn) {
  const now = nowFn ?? (() => Date.now());
  const COOLDOWN_MS = [5000, 10000, 20000, 40000, 60000, 90000];
  const PROBE_LEASE_MS = 20000;
  let failures = 0;        // consecutive host-down failures
  let openUntil = 0;       // cooldown end (ms epoch)
  let probeUntil = 0;      // half-open probe lease end
  let lastStatus = 0;      // status that opened the breaker (0 = network)
  let lastCause = "";      // "rate-limit" | "host-restart" | "network"

  function noteFailure({ status = 0, retryAfterSec = 0 } = {}) {
    failures++;
    lastStatus = status;
    lastCause = status === 429 ? "rate-limit" : status === 0 ? "network" : "host-restart";
    let cooldown = COOLDOWN_MS[Math.min(failures - 1, COOLDOWN_MS.length - 1)];
    if (status === 429) cooldown = Math.max(cooldown, 90000);
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0)
      cooldown = Math.max(cooldown, Math.min(180000, retryAfterSec * 1000));
    openUntil = Math.max(openUntil, now() + cooldown);
    probeUntil = 0;
    return cooldown;
  }
  function noteSuccess() {
    failures = 0;
    openUntil = 0;
    probeUntil = 0;
    lastStatus = 0;
    lastCause = "";
  }
  // Gate one request. {ok:true, probe} = send it (probe = this is the
  // single half-open test). {ok:false, waitMs, status, cause} = fail
  // fast locally; waitMs is how long until a probe may go out.
  function acquire() {
    const t = now();
    if (t >= openUntil && failures === 0) return { ok: true, probe: false };
    if (t < openUntil) return { ok: false, waitMs: openUntil - t, status: lastStatus, cause: lastCause };
    // Cooldown elapsed but breaker not yet proven closed: one probe.
    if (t < probeUntil) return { ok: false, waitMs: probeUntil - t, status: lastStatus, cause: lastCause };
    probeUntil = t + PROBE_LEASE_MS;
    return { ok: true, probe: true };
  }
  // A probe that settled without a verdict (caller abort): release
  // the lease so the next request can probe instead of waiting it out.
  function releaseProbe() { probeUntil = 0; }
  const waitMs = () => Math.max(0, openUntil - now());
  const state = () => ({ failures, open: waitMs() > 0, waitMs: waitMs(), lastStatus, lastCause });
  return { noteFailure, noteSuccess, acquire, releaseProbe, waitMs, state };
}
globalThis.konoBreakerFactory = konoBreakerFactory;
globalThis.konoBreaker = konoBreakerFactory();
globalThis.konoBreakerState = () => globalThis.konoBreaker.state();
