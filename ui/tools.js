// =====================================================================
// TOOLS PAGE — one list, no subtabs (2026-12-13 cleanup).
// Answers in seconds: what exists, what's on/off, what actually gets
// used, find one fast. Tap a row for detail: stats, parameters, run it,
// disable/enable. Forge / Evolution / RAG live in collapsed disclosures
// at the bottom of index.html (their own scripts); everything else the
// old page had — dashboard charts, registry table, wire flavors,
// category tabs, form workbench, examples, schema viewer, admin
// defaults, AI code editor — was cut as duplicate or never used.
// Globals kept for other slices: toolList, loadTools, TOOL_EXAMPLES,
// exampleArgs, toolSkills, toolCategoryOf (speciation viz).
// =====================================================================
var toolList = [], toolSkills = {}, toolTotals = {}, toolAgent = {};
var toolEnabled = true;
var tpFilter = "all"; // all | used | unused | off
var tpOpen = null; // expanded tool name
var tpSources = globalThis.tpSources ??= new Map(); // source panel state (ui/tools-source.js)

const TOOL_EXAMPLES = {};
const TOOL_SEEDS = {
  calculate: { expression: "(23*19)+14" },
  time: { op: "now" },
  web_search: { query: "deno kv", limit: 3 },
  web_fetch: { url: "https://example.com" },
  fs_list: { path: "" },
  fs_grep: { pattern: "tool" },
  memory_recall: { query: "what does the user prefer?", k: 3 },
  rag_search: { collection: "default", query: "how are vectors fused?", k: 3 },
  router_health: { section: "tool_plane" },
};

function toolCategoryOf(t) {
  const n = t.name, k = t.kind || "";
  if (["calculate", "crypto", "time"].includes(n) || k.includes("compute")) return "compute";
  if (["data", "text", "embed"].includes(n)) return "data";
  if (n.startsWith("fs_") || ["clipboard", "task"].includes(n)) return "system";
  if (n.startsWith("web_") || n.startsWith("http_")) return "web";
  if (n.startsWith("memory_") || n.startsWith("rag_")) return "memory";
  if (n.startsWith("router_")) return "router";
  return t.dynamic ? "forged" : "compute";
}
const TP_GROUPS = [
  ["compute", "Compute"], ["data", "Data / text"], ["system", "System / files"],
  ["web", "Web"], ["memory", "Memory / RAG"], ["router", "Router"], ["forged", "Forged"],
];

function exampleArgs(name) {
  const t = toolList.find((x) => x.name === name);
  const base = { ...(TOOL_SEEDS[name] ?? {}) };
  if (!Object.keys(base).length) {
    const props = t?.parameters?.properties ?? {};
    const required = t?.parameters?.required ?? [];
    for (const k of (required.length ? required : Object.keys(props).slice(0, 1))) {
      const sch = props[k] ?? {};
      const type = Array.isArray(sch.type) ? sch.type[0] : sch.type;
      base[k] = sch.default !== undefined ? sch.default
        : sch.enum ? sch.enum[0]
        : type === "integer" || type === "number" ? 1
        : type === "boolean" ? false
        : type === "array" ? [] : type === "object" ? {} : "";
    }
  }
  // Admin parameter defaults still seed the run box (the defaults editor
  // UI was cut; the API + stored defaults keep working).
  return { ...base, ...(t?.parameterDefaults ?? {}) };
}

async function loadTools() {
  try {
    // include_disabled is admin-only server-side: without it disabled
    // tools vanish from the listing and could never be re-enabled here.
    const d = await req("/v1/tools?include_disabled=1", { admin: true, purpose: "load tools", expect: "data",
      onRetry: (diag) => { const el = $("#tp-list"); if (el && !toolList.length) el.innerHTML = `<div class="tp-empty">${esc(konoDescribeCall(diag))}</div>`; } });
    toolList = d.data ?? [];
    toolSkills = d.skills ?? {};
    toolTotals = d.totals ?? {};
    toolAgent = d.agent ?? {};
    toolEnabled = d.enabled !== false;
    renderTools();
  } catch (e) {
    toast(e.message, true);
    const el = $("#tp-list");
    if (el && !toolList.length) el.innerHTML = `<div class="tp-empty">${esc(e.message)}${konoDiagHtml(e.diag)}</div>`;
  }
}

const tpCalls = (t) => toolSkills[t.name]?.calls ?? 0;
const tpPct = (n) => Number.isFinite(n) ? (n * 100).toFixed(0) + "%" : "—";

function tpVisible() {
  const q = ($("#tp-q")?.value ?? "").trim().toLowerCase();
  return toolList.filter((t) => {
    if (tpFilter === "used" && !tpCalls(t)) return false;
    if (tpFilter === "unused" && tpCalls(t)) return false;
    if (tpFilter === "off" && !t.disabled) return false;
    if (q && ![t.name, t.kind, t.description, ...(t.aliases ?? [])].join(" ").toLowerCase().includes(q)) return false;
    return true;
  });
}

function tpDetail(t) {
  const s = toolSkills[t.name];
  const props = t.parameters?.properties ?? {};
  const required = new Set(t.parameters?.required ?? []);
  const params = Object.entries(props).map(([name, sch]) => {
    const type = Array.isArray(sch?.type) ? sch.type.join("|") : sch?.type ?? "any";
    return `<div class="tp-param"><code>${esc(name)}${required.has(name) ? "*" : ""}</code><span>${esc(type)}</span><span class="tp-dim">${esc(sch?.description ?? "")}</span></div>`;
  }).join("");
  const errs = (s?.top_errors ?? []).map((e) => `${esc(e.code)} ×${e.count}`).join(" · ");
  const tags = [t.kind, t.admin ? "admin" : "", t.dynamic ? "forged" : "", t.deterministic ? "pure" : ""].filter(Boolean).join(" · ");
  return `<div class="tp-detail" data-detail="${esc(t.name)}">
    <p class="tp-desc">${esc(t.description || "")}</p>
    <div class="tp-stats">${esc(tags)}${s?.calls ? ` — ${s.calls} calls · ${tpPct(s.success_rate)} ok · p50 ${ms(s.p50_ms)} · p95 ${ms(s.p95_ms)}${s.errors ? ` · ${s.errors} errors` : ""}` : " — never called"}${errs ? `<br><span class="tp-err">${errs}</span>` : ""}${s?.last_error ? `<br><span class="tp-err">last: ${esc(s.last_error)}</span>` : ""}</div>
    ${params ? `<div class="tp-params">${params}</div>` : ""}
    ${typeof tpSourceHtml === "function" ? tpSourceHtml(t) : ""}
    <label class="tp-run-lbl">Arguments (JSON)<textarea class="tp-args" rows="3" spellcheck="false" aria-label="Arguments for ${esc(t.name)}">${esc(JSON.stringify(exampleArgs(t.name), null, 2))}</textarea></label>
    <div class="tp-actions">
      <button type="button" class="tp-btn tp-run" data-act="run" ${t.disabled ? "disabled" : ""}>Run</button>
      <button type="button" class="tp-btn" data-act="save-defaults" title="Store the arguments above as this tool's defaults; they seed the run box and fill omitted parameters">Save args as defaults</button>
      ${Object.keys(t.parameterDefaults ?? {}).length ? `<button type="button" class="tp-btn" data-act="clear-defaults">Clear defaults (${Object.keys(t.parameterDefaults).length})</button>` : ""}
      <button type="button" class="tp-btn ${t.disabled ? "tp-on" : "tp-off"}" data-act="toggle">${t.disabled ? "Enable" : "Disable"}</button>
      <span class="tp-stat" role="status"></span>
    </div>
    ${Object.keys(t.parameterDefaults ?? {}).length ? `<div class="tp-stats">defaults: ${esc(JSON.stringify(t.parameterDefaults))}</div>` : ""}
    <pre class="tp-out" hidden></pre>
  </div>`;
}

function renderTools() {
  const list = $("#tp-list");
  if (!list) return;
  const off = toolList.filter((t) => t.disabled).length;
  const used = toolList.filter((t) => tpCalls(t)).length;
  $("#tp-sum").textContent =
    `${toolList.length} tools · ${used} used · ${off} off · ${toolTotals.calls ?? 0} calls${toolEnabled ? "" : " · PLANE OFF"}`;
  for (const b of $$("#tp-chips button")) b.setAttribute("aria-pressed", String(b.dataset.f === tpFilter));
  const rows = tpVisible();
  if (!rows.length) {
    list.innerHTML = `<div class="tp-empty">${toolList.length ? "No tools match." : "Loading…"}</div>`;
    return;
  }
  // Most-used first inside each group: what actually gets used floats up.
  list.innerHTML = TP_GROUPS.map(([cat, label]) => {
    const inGroup = rows.filter((t) => toolCategoryOf(t) === cat)
      .sort((a, b) => tpCalls(b) - tpCalls(a) || a.name.localeCompare(b.name));
    if (!inGroup.length) return "";
    return `<div class="tp-group">${label}</div>` + inGroup.map((t) => {
      const open = tpOpen === t.name;
      return `<div class="tp-row${t.disabled ? " is-off" : ""}${open ? " is-open" : ""}" data-tool="${esc(t.name)}">
        <button type="button" class="tp-head" aria-expanded="${open}">
          <span class="tp-name">${esc(t.name)}</span>
          <span class="tp-purpose">${esc(t.description || "")}</span>
          <span class="tp-calls">${tpCalls(t) || ""}</span>
          <span class="tp-state ${t.disabled ? "off" : "on"}">${t.disabled ? "OFF" : "ON"}</span>
        </button>
        ${open ? tpDetail(t) : ""}
      </div>`;
    }).join("");
  }).join("");
  const openTool = toolList.find((t) => t.name === tpOpen);
  if (openTool && typeof tpLoadSource === "function" && !tpSources.get(openTool.name)?.data && !tpSources.get(openTool.name)?.loading) {
    queueMicrotask(() => tpLoadSource(openTool));
  }
}

async function tpRun(row, t) {
  const stat = row.querySelector(".tp-stat");
  const out = row.querySelector(".tp-out");
  let args;
  try { args = JSON.parse(row.querySelector(".tp-args").value || "{}"); }
  catch (e) { stat.textContent = "bad JSON: " + e.message; return; }
  stat.textContent = "running…";
  try {
    const d = await req("/v1/tools/execute", { method: "POST", admin: true, purpose: `run tool ${t.name}`, body: { name: t.name, arguments: args } });
    const r = d.results?.[0] ?? {};
    stat.textContent = r.ok ? `ok · ${ms(r.ms)}` : `run tool ${t.name} POST /v1/tools/execute → 200 JSON (${ms(r.ms)}) — ${r.code ?? "tool-error"}: ${r.error || "tool failed"}`;
    stat.className = "tp-stat " + (r.ok ? "ok" : "bad");
    out.hidden = false;
    out.textContent = (r.ok ? JSON.stringify(r.result, null, 2)
      : konoToolErrorText({ name: t.name, params: args, status: "HTTP 200 (tool result)", code: r.code, error: r.error, raw: d })).slice(0, 40000);
    // Refresh usage counts without wiping the output just shown.
    const shown = { text: out.textContent, stat: stat.textContent, cls: stat.className, args: row.querySelector(".tp-args").value };
    await loadTools();
    const fresh = [...document.querySelectorAll(".tp-row")].find((r) => r.dataset.tool === t.name);
    if (fresh) {
      const fo = fresh.querySelector(".tp-out"), fs = fresh.querySelector(".tp-stat");
      fo.hidden = false; fo.textContent = shown.text;
      fs.textContent = shown.stat; fs.className = shown.cls;
      fresh.querySelector(".tp-args").value = shown.args;
    }
  } catch (e) {
    stat.textContent = e.message;
    stat.className = "tp-stat bad";
    out.hidden = false;
    out.textContent = konoToolErrorText({ name: t.name, params: args,
      status: e.diag ? `HTTP ${e.diag.status} ${e.diag.shape}` : "(no response)",
      code: e.code, error: e.message, raw: e.diag ? konoDiagText(e.diag) : String(e) }).slice(0, 40000);
  }
}

async function tpSaveDefaults(row, t) {
  const stat = row.querySelector(".tp-stat");
  let args;
  try { args = JSON.parse(row.querySelector(".tp-args").value || "{}"); }
  catch (e) { stat.textContent = "bad JSON: " + e.message; return; }
  if (!args || typeof args !== "object" || Array.isArray(args)) { stat.textContent = "defaults must be a JSON object"; return; }
  stat.textContent = "saving defaults…";
  try {
    await req(`/v1/tools/${encodeURIComponent(t.name)}/parameter-defaults`,
      { method: "POST", admin: true, body: { defaults: args } });
    toast(`${t.name}: ${Object.keys(args).length} default(s) saved`);
    await loadTools();
    renderToolSettings();
  } catch (e) { stat.textContent = e.message; stat.className = "tp-stat bad"; }
}
async function tpClearDefaults(row, t) {
  const stat = row.querySelector(".tp-stat");
  stat.textContent = "clearing defaults…";
  try {
    await req(`/v1/tools/${encodeURIComponent(t.name)}/parameter-defaults`,
      { method: "DELETE", admin: true });
    toast(`${t.name}: defaults cleared`);
    await loadTools();
    renderToolSettings();
  } catch (e) { stat.textContent = e.message; stat.className = "tp-stat bad"; }
}
// Settings > Tools: every tool with saved parameter defaults, one
// place to review/clear them. Rendered from the loaded tool list;
// loads it on first open.
async function renderToolSettings() {
  const box = $("#tool-defaults-list");
  if (!box) return;
  if (!toolList.length) { box.innerHTML = `<p class="dim">Loading tools…</p>`; await loadTools(); }
  const withDefaults = toolList.filter((t) => Object.keys(t.parameterDefaults ?? {}).length);
  box.innerHTML = withDefaults.length
    ? withDefaults.map((t) => `<div class="setrow"><span><span class="lbl">${esc(t.name)}</span><small class="dim">${esc(JSON.stringify(t.parameterDefaults))}</small></span><button type="button" class="btn q" data-clear-tool-defaults="${esc(t.name)}">Clear</button></div>`).join("")
    : `<p class="dim">No saved tool defaults. Open a tool in the Tools view, set its arguments, and choose “Save args as defaults”.</p>`;
}
document.addEventListener("click", async (e) => {
  if (e.target.closest('[data-settings-target="settings-tools"]')) renderToolSettings();
  const clear = e.target.closest("[data-clear-tool-defaults]");
  if (clear) {
    try {
      await req(`/v1/tools/${encodeURIComponent(clear.dataset.clearToolDefaults)}/parameter-defaults`,
        { method: "DELETE", admin: true });
      await loadTools();
      renderToolSettings();
    } catch (err) { toast(err.message, true); }
  }
});
async function tpToggle(row, t) {
  const stat = row.querySelector(".tp-stat");
  stat.textContent = t.disabled ? "enabling…" : "disabling…";
  try {
    const d = await req(`/v1/tools/${encodeURIComponent(t.name)}/${t.disabled ? "enable" : "disable"}`,
      { method: "POST", admin: true, body: {} });
    toast(`${t.name} ${d.disabled ? "disabled" : "enabled"}${d.durable === false ? " (not durable: " + (d.warning ?? "") + ")" : ""}`, d.durable === false);
    await loadTools();
  } catch (e) {
    stat.textContent = e.message;
    stat.className = "tp-stat bad";
  }
}

$("#tp-q")?.addEventListener("input", renderTools);
$("#tp-reload")?.addEventListener("click", loadTools);
$("#tp-chips")?.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-f]");
  if (b) { tpFilter = b.dataset.f; renderTools(); }
});
$("#tp-list")?.addEventListener("click", (e) => {
  const row = e.target.closest(".tp-row");
  if (!row) return;
  const t = toolList.find((x) => x.name === row.dataset.tool);
  if (!t) return;
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "run") return tpRun(row, t);
  if (act === "toggle") return tpToggle(row, t);
  if (act === "save-defaults") return tpSaveDefaults(row, t);
  if (act === "clear-defaults") return tpClearDefaults(row, t);
  if (e.target.closest(".tp-head")) {
    tpOpen = tpOpen === t.name ? null : t.name;
    renderTools();
  }
});
// Evolution loads lazily, only when its disclosure is opened.
$("#tp-evo")?.addEventListener("toggle", (e) => {
  if (e.target.open && typeof loadSpeciation === "function") loadSpeciation();
});

// ---------- Admin password (save/change, server-side hashed) ----------
// Status names where the credential lives so the form asks for the
// current password only when one exists; bootstrap (none anywhere)
// needs the router API key saved under Connection instead.
async function tpAdminStatus() {
  const note = $("#tp-admin-note"), curRow = $("#tp-admin-current-row");
  if (!note) return;
  try {
    const d = await req("/v1/admin/password/status");
    if (curRow) curRow.hidden = !d.configured;
    note.textContent = d.source === "environment"
      ? "Admin is configured by the server's ADMIN_SECRET environment variable. Set a saved password here too, or change ADMIN_SECRET in your hosting environment."
      : d.source === "both"
      ? "Admin password saved on the server; the environment ADMIN_SECRET also works and takes precedence for recovery."
      : d.source === "saved"
      ? "Admin password saved on the server."
      : "No admin password is set anywhere yet — admin actions are disabled. Set the first one here (your saved router API key authorizes it).";
  } catch (e) {
    note.textContent = e.message;
  }
}
$("#tp-admin")?.addEventListener("toggle", (e) => { if (e.target.open) tpAdminStatus(); });
$("#tp-admin-save")?.addEventListener("click", async () => {
  const stat = $("#tp-admin-stat");
  const next = $("#tp-admin-next")?.value ?? "";
  const current = $("#tp-admin-current")?.value ?? "";
  const curRow = $("#tp-admin-current-row");
  if (!next) { stat.textContent = "Enter a new admin password."; stat.className = "no grow"; return; }
  if (next.length < 8) { stat.textContent = "Admin password is too short: use at least 8 characters."; stat.className = "no grow"; return; }
  if (curRow && !curRow.hidden && !current) { stat.textContent = "Enter the current admin password to change it."; stat.className = "no grow"; return; }
  stat.textContent = "saving…"; stat.className = "dim grow";
  // Ride out host cold starts (empty 502/503 from the proxy while the
  // instance wakes, CF 429 pages): those never reached the app, so the
  // same body is safe to resend. After a network-level failure the save
  // may have landed with its response lost — then current=next verifies
  // against the just-saved password and re-setting it is a no-op.
  let saved = false, lastErr = null, maybeLanded = false;
  for (let saveTry = 0; saveTry < 6 && !saved; saveTry++) {
    try {
      await req("/v1/admin/password", { method: "POST", body: { current: maybeLanded ? next : current, next } });
      saved = true;
    } catch (e) {
      lastErr = e;
      const msg = e?.message ?? "";
      const netFail = e?.kind === "network" || /^Cannot reach/.test(msg);
      const transient = netFail || (typeof isTransientHostErr === "function" && isTransientHostErr(e)) || /^(408|425|429|500|502|503|504)\b/.test(msg);
      if (!transient || saveTry >= 5) break;
      if (netFail) maybeLanded = true;
      const waitMs = [2000, 4000, 8000, 15000, 25000][saveTry];
      stat.textContent = e.diag ? konoDescribeCall({ ...e.diag, attempt: saveTry + 1, maxAttempts: 6, nextInMs: waitMs }) + "; retrying save"
        : `Host unreachable/waking — retrying save (${saveTry + 1}/5)…`;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  if (!saved) {
    stat.textContent = lastErr?.message ?? "Save failed.";
    stat.className = "no grow";
    return;
  }
  try {
    // Keep this browser's connection settings in step, then prove the
    // new password against an admin route before claiming success.
    const c = creds();
    store.set("creds", { url: c.url, key: c.key, admin: next });
    if ($("#set-cadm")) $("#set-cadm").value = next;
    if ($("#cadm")) $("#cadm").value = next;
    $("#tp-admin-next").value = "";
    if ($("#tp-admin-current")) $("#tp-admin-current").value = "";
    try {
      await req("/v1/traces?limit=1", { admin: true, purpose: "verify admin password" });
      stat.textContent = "Admin password saved and verified ✓";
      stat.className = "ok grow";
    } catch (e) {
      stat.textContent = "Saved, but verification failed: " + e.message;
      stat.className = "no grow";
    }
    tpAdminStatus();
    loadTools();
  } catch (e) {
    stat.textContent = e.message;
    stat.className = "no grow";
  }
});

enter.tools = () => { if (!toolList.length) loadTools(); else renderTools(); };
