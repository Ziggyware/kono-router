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
    health = await req("/health", { strict });
    connState(true, `${hostOf(apiBase())} · ${health.coverage?.configured_endpoints ?? "?"} endpoints`);
    return health;
  } catch (e) { connState(false, hostOf(strict ? creds().url : apiBase())); throw e; }
}
$("#conn").onclick = () => {
  const c = creds();
  $("#curl").value = c.url; $("#ckey").value = c.key; $("#cadm").value = c.admin; $("#cstat").textContent = "";
  $("#dconn").showModal();
};
$("#csave").onclick = async (e) => {
  e.preventDefault();
  store.set("creds", { url: $("#curl").value.trim(), key: $("#ckey").value.trim(), admin: $("#cadm").value.trim() });
  $("#cstat").textContent = "testing…"; $("#cstat").className = "dim grow";
  try {
    // strict: probe the URL just saved as-is — a save test must not pass
    // by silently falling back to the page origin.
    await ping({ strict: true });
    const checks = [];
    try { await req("/v1/models", { strict: true }); checks.push("key ✓"); } catch (err) { checks.push("key ✗ " + err.message); }
    if (creds().admin) { try { await req("/v1/traces?limit=1", { admin: true, strict: true }); checks.push("admin ✓"); } catch (err) { checks.push("admin ✗ " + err.message); } }
    $("#cstat").textContent = checks.join(" · ");
    $("#cstat").className = checks.some((c) => c.includes("✗")) ? "no grow" : "ok grow";
    armArchitect();
  } catch (err) { $("#cstat").textContent = err.message; $("#cstat").className = "no grow"; }
};

