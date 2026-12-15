// System-update overlay: when the server goes away mid-response or
// health starts failing after having succeeded (deploy/restart), show
// "system is updating" instead of a response-cut error, poll lite
// health, and reload once the update completes (new boot_id answers,
// or health returns after a cut). A same-boot health return after a
// health-only blip just hides the overlay — no reload, no lost state.
//
// Polling goes through the SHARED health client (ui/health-client.js)
// whenever it exists: dedupe + cache + failure backoff + 429 floor
// bind this poller too. The first version fetched /health?lite=1
// directly every 3s for the whole outage (20 req/min/tab, no 429
// floor, extra timer per responseCut) — exactly the pile-up that
// turns a deploy restart's 502/503 into edge 429s and keeps the
// limiter hot. Raw fetch remains only as a no-health-client fallback
// (tests / standalone), still on exponential backoff below.
function konoSystemUpdateClient(deps = {}) {
  const doc = deps.document ?? (typeof document !== "undefined" ? document : null);
  const fetchFn = deps.fetch ?? ((url) => fetch((typeof apiBase === "function" ? apiBase() : "") + url));
  const healthFn = deps.health ?? null; // shared client; resolved lazily (load order)
  const reload = deps.reload ?? (() => location.reload());
  const setT = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((id) => clearTimeout(id));
  let bootId = null;        // first boot_id seen this page load
  let overlay = null;
  let polling = false;
  let timer = null;         // ONE pending poll timer, never a queue
  let failures = 0;         // consecutive failed polls (backoff step)
  let cutTriggered = false; // overlay came from a cut response
  let reloaded = false;

  function show() {
    if (!doc || overlay) return;
    overlay = doc.createElement("div");
    overlay.id = "system-update-overlay";
    overlay.setAttribute("role", "alertdialog");
    overlay.setAttribute("aria-live", "assertive");
    overlay.innerHTML = `<div class="su-card"><div class="su-spin" aria-hidden="true"></div>` +
      `<div class="su-title">System is updating</div>` +
      `<div class="su-sub">Reconnecting — this page will reload when the update completes.</div></div>`;
    doc.body.appendChild(overlay);
  }
  function hide() {
    overlay?.remove(); overlay = null; cutTriggered = false; failures = 0;
    if (timer !== null) { clearT(timer); timer = null; }
  }
  // Schedule the next poll: at most one pending timer however many
  // responseCut/noteHealthFailure calls land during the outage.
  function schedule(ms) {
    if (timer !== null || reloaded || !overlay) return;
    timer = setT(() => { timer = null; poll(); }, ms);
  }

  async function poll() {
    if (polling || reloaded || !overlay) return;
    polling = true;
    try {
      const shared = healthFn ?? globalThis.konoHealth;
      if (shared && !deps.fetch) {
        // Force-probe through the shared client. Its backoff may
        // answer from cache or throw the last error without any
        // network request; a genuine fetch success reaches
        // noteHealth via the health client itself, so the possibly
        // stale cached payload returned here must NOT be treated as
        // "update complete" (that would reload into the outage).
        const before = shared.state?.().cachedAt ?? null;
        const data = await shared({ force: true });
        const after = shared.state?.().cachedAt ?? null;
        polling = false;
        failures = 0;
        if (!overlay || reloaded) return; // noteHealth already handled it
        if (after !== null && after !== before) noteHealth(data); // fresh fetch, client without hook
        else schedule(10000); // cached answer: host state unproven, re-probe gently
        return;
      }
      const res = await fetchFn("/health?lite=1");
      if (res && res.ok === false) {
        const e = new Error(`health ${res.status}`); e.status = res.status;
        const ra = Number(res.headers?.get?.("retry-after"));
        if (Number.isFinite(ra) && ra > 0) e.retryAfterSec = ra;
        throw e;
      }
      const data = await res.json();
      polling = false;
      failures = 0;
      noteHealth(data);
    } catch (e) {
      polling = false;
      failures++;
      // Exponential backoff 5s -> 10s -> 20s -> 40s -> 60s cap;
      // edge 429 floors at 90s, Retry-After honored (cap 180s).
      let wait = Math.min(60000, 5000 * 2 ** (failures - 1));
      if (e?.status === 429) wait = Math.max(wait, 90000);
      if (e?.retryAfterSec) wait = Math.max(wait, Math.min(180000, e.retryAfterSec * 1000));
      schedule(wait);
    }
  }
  function startPolling() { show(); failures = 0; schedule(2000); }

  function noteHealth(data) {
    const id = data?.boot_id ?? null;
    if (!overlay) { if (id) bootId ??= id; return; }
    // Update complete: a new process answered, or health is back after
    // a response cut (the cut was the restart). Reload for new assets.
    if (cutTriggered || (id && bootId && id !== bootId)) {
      if (reloaded) return;
      reloaded = true;
      reload();
      return;
    }
    hide(); // same boot: transient blip, nothing updated
    if (id) bootId ??= id;
  }
  function noteHealthFailure(_e) {
    if (!bootId || overlay) return; // only after a known-good boot
    startPolling();
  }
  function responseCut() {
    cutTriggered = true;
    if (!overlay) startPolling(); else schedule(2000);
  }
  return { noteHealth, noteHealthFailure, responseCut,
    state: () => ({ bootId, shown: Boolean(overlay), cutTriggered, reloaded, failures, timerPending: timer !== null }) };
}
globalThis.konoSystemUpdateClient = konoSystemUpdateClient;
globalThis.konoSystemUpdate = konoSystemUpdateClient();
