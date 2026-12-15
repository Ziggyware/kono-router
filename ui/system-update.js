// System-update overlay: when the server goes away mid-response or
// health starts failing after having succeeded (deploy/restart), show
// "system is updating" instead of a response-cut error, poll lite
// health, and reload once the update completes (new boot_id answers,
// or health returns after a cut). A same-boot health return after a
// health-only blip just hides the overlay — no reload, no lost state.
function konoSystemUpdateClient(deps = {}) {
  const doc = deps.document ?? (typeof document !== "undefined" ? document : null);
  const fetchFn = deps.fetch ?? ((url) => fetch((typeof apiBase === "function" ? apiBase() : "") + url));
  const reload = deps.reload ?? (() => location.reload());
  const setT = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((id) => clearTimeout(id));
  let bootId = null;        // first boot_id seen this page load
  let overlay = null;
  let polling = false;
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
  function hide() { overlay?.remove(); overlay = null; cutTriggered = false; }

  async function poll() {
    if (polling || reloaded) return;
    polling = true;
    try {
      const res = await fetchFn("/health?lite=1");
      if (res && res.ok === false) {
        const e = new Error(`health ${res.status}`); e.status = res.status;
        const ra = Number(res.headers?.get?.("retry-after"));
        if (Number.isFinite(ra) && ra > 0) e.retryAfterSec = ra;
        throw e;
      }
      const data = await res.json();
      polling = false;
      noteHealth(data);
    } catch (e) {
      polling = false;
      const wait = Math.max(3000, Math.min(30000, (e?.retryAfterSec || 0) * 1000));
      if (overlay) setT(poll, wait);
    }
  }
  function startPolling() { show(); setT(poll, 1500); }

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
    if (!overlay) startPolling(); else setT(poll, 1500);
  }
  return { noteHealth, noteHealthFailure, responseCut,
    state: () => ({ bootId, shown: Boolean(overlay), cutTriggered, reloaded }) };
}
globalThis.konoSystemUpdateClient = konoSystemUpdateClient;
globalThis.konoSystemUpdate = konoSystemUpdateClient();
