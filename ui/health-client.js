// Shared /health?lite=1 client: ONE poller for the whole dashboard.
//
// Before this, seven independent intervals fetched lite health on
// their own clocks (operator block 5s, rails/infobar/meta 20s,
// hud/palette 30s, boot ping 60s) — up to ~20 requests/minute for
// the same 177-byte payload. Now every caller shares this client:
//   - dedupe: concurrent callers join the one in-flight request
//   - cache: fresh-enough results (default 60s) are reused, so the
//     network sees at most ~1 lite-health request/minute total
//     (the 5s operator block is the caller that re-triggers at TTL)
//   - backoff: failures back off 10s -> 20s -> 40s -> ... -> 180s cap;
//     callers get the last good payload (or the error if none yet)
//   - hidden: no fetch while the tab is hidden (cached or null);
//     explicit force (save-test / resume gate) probes, but still
//     dedupes in flight, respects a 5s minimum interval between
//     attempts, and honors failure backoff / Retry-After / edge 429
//     (90s floor) — force is not a hammer
//   - breaker: results feed ui/circuit-breaker.js, so a lite-health
//     success reopens traffic and a failure extends the cooldown
// Lite only: this client never requests the full /health payload.
function konoHealthClient(fetchFn, nowFn, isHiddenFn) {
  const doFetch = fetchFn ?? ((url) =>
    fetch((typeof apiBase === "function" ? apiBase() : "") + url));
  const now = nowFn ?? (() => Date.now());
  const isHidden = isHiddenFn ?? (() => typeof document !== "undefined" && document.hidden);
  let cache = null; // { at, data }
  let inflight = null;
  let failures = 0;
  let nextAllowedAt = 0;
  let lastAttemptAt = -Infinity;
  let lastError = null;

  async function konoHealth({ maxAgeMs = 60000, force = false } = {}) {
    const t = now();
    if (!force) {
      if (cache && t - cache.at < maxAgeMs) return cache.data;
      if (isHidden()) return cache?.data ?? null;
    }
    if (inflight) return inflight;
    // Backoff binds force too: during a deploy/429, resume gates and
    // save tests polling force must not become a health hammer.
    // A 5s floor between attempts applies even after success.
    const floorAt = Math.max(nextAllowedAt, lastAttemptAt + 5000);
    if (t < floorAt) {
      if (cache && t - cache.at < Math.max(maxAgeMs, 90000)) return cache.data;
      if (!force && cache) return cache.data;
      if (lastError && t < nextAllowedAt) throw lastError;
      if (cache) return cache.data;
    }
    lastAttemptAt = t;
    inflight = (async () => {
      try {
        const res = await doFetch("/health?lite=1");
        if (res && res.ok === false) {
          const e = new Error(`health ${res.status}`);
          e.status = res.status;
          const ra = Number(res.headers?.get?.("retry-after"));
          if (Number.isFinite(ra) && ra > 0) e.retryAfterSec = ra;
          throw e;
        }
        const data = await res.json();
        cache = { at: now(), data };
        failures = 0;
        nextAllowedAt = 0;
        lastError = null;
        globalThis.konoBreaker?.noteSuccess();
        globalThis.konoSystemUpdate?.noteHealth(data);
        return data;
      } catch (e) {
        failures++;
        lastError = e;
        let backoff = Math.min(180000, 10000 * 2 ** (failures - 1));
        if (e?.status === 429) backoff = Math.max(backoff, 90000);
        if (e?.retryAfterSec) backoff = Math.max(backoff, Math.min(180000, e.retryAfterSec * 1000));
        nextAllowedAt = now() + backoff;
        if (!e?.status || [408, 425, 429, 500, 502, 503, 504].includes(e.status)) {
          globalThis.konoBreaker?.noteFailure({ status: e?.status ?? 0, retryAfterSec: e?.retryAfterSec ?? 0 });
          globalThis.konoSystemUpdate?.noteHealthFailure(e);
        }
        if (cache && !force) return cache.data;
        throw e;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }
  konoHealth.state = () => ({ cachedAt: cache?.at ?? null, failures, nextAllowedAt, inflight: Boolean(inflight) });
  return konoHealth;
}
globalThis.konoHealthClient = konoHealthClient;
globalThis.konoHealth = konoHealthClient();
