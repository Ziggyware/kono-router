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
  // Chat is the default view: it lives at the bare URL with no hash
  // (loading /#chat strips the hash). Other views keep #<view>.
  const wantHash = v === "chat" ? "" : "#" + v;
  if (location.hash !== wantHash) history.replaceState(history.state, "", location.pathname + location.search + wantHash);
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
let pingInflight = null, pingAt = 0;
async function ping({ strict = false } = {}) {
  // Non-strict pings (boot + 60s interval) share the health cache:
  // deduped in flight, reused for 20s, paused while hidden. Strict
  // (save & test against the just-saved URL) always probes for real.
  if (!strict && health && Date.now() - pingAt < 20000) return health;
  if (!strict && typeof document !== "undefined" && document.hidden && health) return health;
  if (!strict && pingInflight) return pingInflight;
  const run = (async () => {
  try {
    // Non-strict: the shared health client (dedupe/cache/backoff) —
    // boot + 60s interval must not be a second health poller beside
    // it. Strict (save & test) probes the configured URL via req.
    health = strict
      ? await req("/health?lite=1", { strict, purpose: "check router health", retry: false })
      : await globalThis.konoHealth();
    if (!health) throw new Error("health unavailable");
    pingAt = Date.now();
    const cacheOff = health.cache?.env_off ? " · cache off (env)"
      : health.cache?.global_disabled ? " · CACHE DISABLED (systemic)"
      : health.cache?.disabled_routes?.length ? ` · cache disabled: ${health.cache.disabled_routes.map((d) => d.route).join(", ")}` : "";
    const embed = typeof embedHealthText === "function" ? embedHealthText(health) : null;
    connState(true, `${hostOf(apiBase())} · ${health.coverage?.configured_endpoints ?? "?"} endpoints${embed ? ` · ${embed.text}` : ""}${cacheOff}`);
    if (embed) $("#conn").title = embed.title;
    return health;
  } catch (e) { connState(false, hostOf(strict ? creds().url : apiBase())); throw e; }
  })();
  if (!strict) { pingInflight = run; run.catch(() => {}).finally(() => { if (pingInflight === run) pingInflight = null; }); }
  return run;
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
  // The descriptor already names call, status/shape, cause, next step.
  return (err?.message || "test failed") + " — settings saved";
}
async function saveTestRetry(label, st, fn, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  let lastErr;
  for (let attempt = 0; attempt <= KONO_SAVE_TEST_BACKOFF_MS.length; attempt++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      if (!isTransientHostErr(err) || attempt === KONO_SAVE_TEST_BACKOFF_MS.length) throw err;
      const wait = Math.max(KONO_SAVE_TEST_BACKOFF_MS[attempt],
        Math.min(30000, (err.retryAfterSec || 0) * 1000));
      st.textContent = "saved · " + (err.diag
        ? konoDescribeCall({ ...err.diag, attempt: attempt + 1, maxAttempts: KONO_SAVE_TEST_BACKOFF_MS.length + 1, nextInMs: wait }) + "; retrying test"
        : `${label}: ${saveTestCause(err)} — retrying test in ${Math.round(wait / 1000)}s (${attempt + 1}/${KONO_SAVE_TEST_BACKOFF_MS.length})…`);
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
      await saveTestRetry("key", st, () => req("/v1/models", { strict: true, purpose: "test API key", retry: false }), sleep);
      checks.push("key ✓");
    } catch (err) { checks.push("key ✗ " + saveTestCause(err)); }
    if (creds().admin) {
      try {
        await saveTestRetry("admin", st, () => req("/v1/traces?limit=1", { admin: true, strict: true, purpose: "test admin secret", retry: false }), sleep);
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


// Password fields live in real <form>s (Chrome: "Password field is
// not contained in a form"). These forms never navigate: submit is
// prevented and routed to the existing save button (Enter in a key
// field saves, as before) or, for data-submit-only, swallowed so
// Enter in the GitHub token field can never trigger a push/pull.
for (const form of $$("form[data-submit-click], form[data-submit-only]")) {
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const target = form.dataset.submitClick;
    if (target) $(target)?.click();
  });
}
