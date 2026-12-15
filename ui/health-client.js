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

  async function konoHealth({ maxAgeMs = 90000, force = false } = {}) {
    const t = now();
    if (!force) {
      if (cache && t - cache.at < maxAgeMs) return cache.data;
      if (isHidden()) return cache?.data ?? null;
    }
    if (inflight) return inflight;
    // Backoff binds force too: during a deploy/429, resume gates and
    // save tests polling force must not become a health hammer.
    // A 5s floor between attempts applies even after success.
    const floorAt = Math.max(nextAllowedAt, lastAttemptAt + (force ? 10000 : 15000));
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

/** Embedding service health, one line for header/infobar/HUD.
 *  Source: lite health `embeddings` (embedEndpointStatus) — mode
 *  remote / remote-unreachable / local, endpoint, model, dims,
 *  last ok/error. The service name is kono-router-embedding (its
 *  Render URL slug is kono-router-dev); links always use the actual
 *  discovered endpoint, never a guessed service-name hostname. */
function embedHealthText(health) {
  const e = health?.embeddings;
  if (!e) return { text: "embed ?", ok: null, title: "embedding status not reported" };
  const host = (u) => { try { return new URL(u).hostname.split(".")[0]; } catch { return ""; } };
  const label = (u) => host(u) === "kono-router-dev" ? "kono-router-embedding" : host(u);
  const name = e.service_name || label(e.endpoint) || label(e.candidates?.[0]) || "kono-router-embedding";
  const base = e.endpoint || e.root_url || e.candidates?.[0] || "";
  const href = e.endpoint
    ? `${String(e.endpoint).replace(/\/+$/, "")}/health`
    : e.health_url || (base ? `${base.replace(/\/+$/, "")}/health` : "");
  if (e.mode === "remote") {
    const bits = [name, "✓ available", e.model, e.dims ? `${e.dims}d` : ""].filter(Boolean).join(" ");
    return { text: `embed ${bits}`, ok: true, href, rootHref: base, title: `${e.endpoint ?? name} · ${e.source ?? "remote"}${e.last_ok_at ? ` · last ok ${e.last_ok_at}` : ""}` };
  }
  if (e.mode === "remote-unreachable") {
    return { text: `embed ${name} ✗ unavailable (unreachable)`, ok: false, href, rootHref: base, title: [e.last_error, e.next_discovery_at ? `retry ${e.next_discovery_at}` : ""].filter(Boolean).join(" · ") || `${name} not answering` };
  }
  return { text: "embed local ✓ available", ok: true, href: "", rootHref: "", title: "in-process embedder (no remote service configured)" };
}
globalThis.embedHealthText = embedHealthText;
