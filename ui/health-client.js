// Shared /health?lite=1 client: ONE poller for the whole dashboard.
//
// Before this, seven independent intervals fetched lite health on
// their own clocks (operator block 5s, rails/infobar/meta 20s,
// hud/palette 30s, boot ping 60s) — up to ~20 requests/minute for
// the same 177-byte payload. Now every caller shares this client:
//   - dedupe: concurrent callers join the one in-flight request
//   - cache: fresh-enough results (default 20s) are reused, so the
//     network sees at most ~3 lite-health requests/minute total
//   - backoff: failures back off 5s -> 10s -> 20s -> ... -> 120s cap;
//     callers get the last good payload (or the error if none yet)
//   - hidden: no fetch while the tab is hidden (cached or null);
//     explicit force (save-test / resume gate) always fetches
// Lite only: this client never requests the full /health payload.
function konoHealthClient(fetchFn, nowFn, isHiddenFn) {
  const doFetch = fetchFn ?? ((url) => fetch(url));
  const now = nowFn ?? (() => Date.now());
  const isHidden = isHiddenFn ?? (() => typeof document !== "undefined" && document.hidden);
  let cache = null; // { at, data }
  let inflight = null;
  let failures = 0;
  let nextAllowedAt = 0;
  let lastError = null;

  async function konoHealth({ maxAgeMs = 20000, force = false } = {}) {
    const t = now();
    if (!force) {
      if (cache && t - cache.at < maxAgeMs) return cache.data;
      if (isHidden()) return cache?.data ?? null;
      if (t < nextAllowedAt) {
        if (cache) return cache.data;
        throw lastError ?? new Error("health backoff");
      }
    }
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const res = await doFetch("/health?lite=1");
        if (res && res.ok === false) throw new Error(`health ${res.status}`);
        const data = await res.json();
        cache = { at: now(), data };
        failures = 0;
        nextAllowedAt = 0;
        lastError = null;
        return data;
      } catch (e) {
        failures++;
        lastError = e;
        nextAllowedAt = now() + Math.min(120000, 5000 * 2 ** (failures - 1));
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
