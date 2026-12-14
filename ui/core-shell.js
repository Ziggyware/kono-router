// ---------- views / routing ----------
const VIEWS = $$("nav [data-v]").map((b) => b.dataset.v);
const enter = {}; // view -> hook run on activation
const leave = {}; // view -> cleanup hook run before deactivation
let current = "";
function go(v) {
  if (!VIEWS.includes(v)) v = "chat";
  if (current && current !== v) leave[current]?.();
  current = v;
  for (const b of $$("nav [data-v]")) { const on = b.dataset.v === v; b.setAttribute("aria-selected", on); b.tabIndex = on ? 0 : -1; }
  for (const s of $$("main > .view")) s.hidden = s.id !== "v-" + v;
  if (location.hash !== "#" + v) history.replaceState(history.state, "", "#" + v);
  enter[v]?.();
}
$("nav").onclick = (e) => { const b = e.target.closest("[data-v]"); if (b) go(b.dataset.v); };
addEventListener("hashchange", () => go(location.hash.slice(1)));

// ---------- connection ----------
let health = null;
function connState(ok, text) {
  $("#conn i").className = ok === null ? "" : ok ? "ok" : "no";
  $("#conn span").textContent = text ?? hostOf(apiBase());
}
async function ping({ strict = false } = {}) {
  try {
    health = await req("/health?lite=1", { strict });
    connState(true, `${hostOf(apiBase())} · ${health.coverage?.configured_endpoints ?? "?"} endpoints`);
    return health;
  } catch (e) { connState(false, hostOf(strict ? creds().url : apiBase())); throw e; }
}
$("#conn").onclick = () => {
  const c = creds();
  $("#curl").value = c.url; $("#ckey").value = c.key; $("#cadm").value = c.admin; $("#cstat").textContent = "";
  $("#dconn").showModal();
};
// Save & test (both connection surfaces share this): the save persists
// locally FIRST and unconditionally — a failed test never un-saves.
// The test health-gates on lite health and retries transient host
// states (deploy restart 502/503/HTML, edge 429, network) with backoff
// like resume does, instead of surfacing the first raw edge error.
// Every outcome is phrased by cause class with the next step.
const KONO_SAVE_TEST_BACKOFF_MS = [1000, 2000, 5000, 10000, 15000];
function saveTestCause(err) {
  if (err?.kind === "auth" || [401, 403].includes(err?.status)) return "auth rejected — check the key/secret";
  if (err?.kind === "host-restart") return "host unreachable after retries — settings saved; check the Router URL";
  if (err?.kind === "rate-limit") return "host busy — settings saved; still unreachable after retries, check the Router URL";
  if (err?.kind === "network") return "router unreachable — check the Router URL; settings saved";
  if (err?.kind === "html" || err?.kind === "non-json") return "URL answered with a web page, not the API — check the Router URL; settings saved";
  return err?.message || "test failed — settings saved";
}
async function saveTestRetry(label, st, fn, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  let lastErr;
  for (let attempt = 0; attempt <= KONO_SAVE_TEST_BACKOFF_MS.length; attempt++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      if (!isTransientHostErr(err) || attempt === KONO_SAVE_TEST_BACKOFF_MS.length) throw err;
      const wait = Math.max(KONO_SAVE_TEST_BACKOFF_MS[attempt],
        Math.min(30000, (err.retryAfterSec || 0) * 1000));
      st.textContent = `saved · ${label}: ${saveTestCause(err)} — retrying test in ${Math.round(wait / 1000)}s (${attempt + 1}/${KONO_SAVE_TEST_BACKOFF_MS.length})…`;
      st.className = "dim grow";
      await sleep(wait);
    }
  }
  throw lastErr;
}
async function saveTestConnection(st, fields, sleep) {
  store.set("creds", fields); // save ≠ test: persists even if every probe fails
  st.textContent = "saved · testing…"; st.className = "dim grow";
  try {
    // strict: probe the URL just saved as-is — a save test must not pass
    // by silently falling back to the page origin. Health gate first:
    // lite health is the cheapest proof the host finished restarting.
    await saveTestRetry("health", st, () => ping({ strict: true }), sleep);
    const checks = [];
    try {
      await saveTestRetry("key", st, () => req("/v1/models", { strict: true }), sleep);
      checks.push("key ✓");
    } catch (err) { checks.push("key ✗ " + saveTestCause(err)); }
    if (creds().admin) {
      try {
        await saveTestRetry("admin", st, () => req("/v1/traces?limit=1", { admin: true, strict: true }), sleep);
        checks.push("admin ✓");
      } catch (err) { checks.push("admin ✗ " + saveTestCause(err)); }
    }
    st.textContent = "saved · " + checks.join(" · ");
    st.className = checks.some((c) => c.includes("✗")) ? "no grow" : "ok grow";
    return checks;
  } catch (err) {
    st.textContent = "saved · test failed: " + saveTestCause(err);
    st.className = "no grow";
    return null;
  }
}
$("#csave").onclick = async (e) => {
  e.preventDefault();
  await saveTestConnection($("#cstat"),
    { url: $("#curl").value.trim(), key: $("#ckey").value.trim(), admin: $("#cadm").value.trim() });
};

