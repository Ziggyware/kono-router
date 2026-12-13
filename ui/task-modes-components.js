// Per-component mode customization (Packet C).
//
// Components are the app's real features — the 22 code-index features,
// discovered from the generated component-map.json (emitted by
// `deno task index` alongside CODE_INDEX.md, served at
// GET /component-map.json). Nothing here is hand-typed: the panel lists
// the features from the map, and a file path maps to its feature from the
// map's fileFeatures, with directory-prefix fallback for files the index
// has not seen yet (new files, unlisted files).
//
// THE MERGE RULE (written down in exactly one place — here, the panel
// copy, and the turn log):
//   When a turn touches a component that has modes assigned, those
//   component modes REPLACE the global modes for that turn (override,
//   never union). When no component is detected, or the detected
//   component has no assignment, the global modes apply. If several
//   components are in play, the first in detection order wins.
//   Behavior selects (work style / verify / keep working / show me) are
//   a shortcut for customizing the GLOBAL modes only: a component turn
//   applies its modes' merged behavior exactly, with no select overrides.
//   The turn logs the detected component (or "none") and the effective
//   modes, and the timeline Mode row names the component.
//
// Detection order (first mappable path wins):
//   1. file paths mentioned in the latest user message (explicit intent),
//   2. the open workspace file (wsp.editing),
//   3. file paths in recent tool-call arguments in this conversation.
// A path that maps to no feature falls through to the next signal; no
// signal, or no map, means no component — never a guess.
//
// Persistence: assignments live in the same browser store as the global
// modes (store "componentModes": { featureId: [modeIds] }). Like global
// modes, they live in this browser only.
//
// Honest limits (recorded, not hidden):
// - Components are KONO's own code-index features. Workspace files that
//   are not part of this codebase (another project open in the workspace)
//   map to no component, and the turn falls back to the global modes.
// - The map is a snapshot from the last `deno task index` run: a file
//   added since then maps by directory prefix, or not at all.
// - Detection is client-side, from the conversation and the editor state
//   it can see. The server only receives the detected component id
//   (kono_component) for logging; it trusts the client's detection the
//   same way it trusts kono_modes.
// - Parallel model judging (ui/chat-parallel.js) still derives from the
//   global modes; per-component modes apply to the main turn only.

// ---- Pure core (no DOM, no network) ----

function normalizeComponentPath(p) {
  return String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, "");
}

function normalizeComponentModes(raw, featureIds) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const knownFeatures = Array.isArray(featureIds) ? new Set(featureIds) : null;
  for (const [fid, ids] of Object.entries(raw)) {
    if (knownFeatures && !knownFeatures.has(fid)) continue;
    if (!Array.isArray(ids)) continue;
    const clean = [];
    for (const id of ids) {
      if (typeof id === "string" && TASK_MODES[id] && !clean.includes(id)) clean.push(id);
    }
    if (clean.length) out[fid] = clean;
  }
  return out;
}

// Map one repo file path to its feature: exact match first (first feature
// listed wins for multi-feature files), then the longest directory prefix
// that contains an indexed file. Returns null when nothing matches.
function componentForPath(path, map) {
  const p = normalizeComponentPath(path);
  if (!p || !map || typeof map.fileFeatures !== "object") return null;
  const exact = map.fileFeatures[p];
  if (Array.isArray(exact) && exact.length) return exact[0];
  const dirs = [];
  const parts = p.split("/");
  for (let i = parts.length - 1; i >= 1; i--) dirs.push(parts.slice(0, i).join("/"));
  for (const dir of dirs) {
    const prefix = dir + "/";
    for (const [file, features] of Object.entries(map.fileFeatures)) {
      if (file.startsWith(prefix) && Array.isArray(features) && features.length) return features[0];
    }
  }
  return null;
}

const REPO_PATH_RE = /(?:^|[\s`"'(\[])([A-Za-z0-9_.-]+(?:[/\\][A-Za-z0-9_.-]+)+\.(?:ts|tsx|js|mjs|css|md|json|html|txt|yml|yaml|toml))(?::\d+(?::\d+)?)?(?=$|[\s`"'.,;:)\]])/g;

function extractPathsFromText(text) {
  const out = [];
  if (typeof text !== "string" || !text) return out;
  REPO_PATH_RE.lastIndex = 0;
  let m;
  while ((m = REPO_PATH_RE.exec(text)) !== null) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function looksLikeRepoPath(s) {
  if (typeof s !== "string") return false;
  const p = normalizeComponentPath(s).replace(/:\d+(?::\d+)?$/, "");
  return /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|js|mjs|css|md|json|html|txt|yml|yaml|toml)$/.test(p);
}

function collectPathsFromArgs(value, out) {
  if (typeof value === "string") {
    if (looksLikeRepoPath(value) && !out.includes(normalizeComponentPath(value).replace(/:\d+(?::\d+)?$/, ""))) {
      out.push(normalizeComponentPath(value).replace(/:\d+(?::\d+)?$/, ""));
    }
    return;
  }
  if (Array.isArray(value)) { for (const v of value) collectPathsFromArgs(v, out); return; }
  if (value && typeof value === "object") { for (const v of Object.values(value)) collectPathsFromArgs(v, out); }
}

// File paths from tool-call arguments, in call order. Malformed JSON and
// non-path values are skipped silently — a tool call is evidence, not a
// promise, and detection must never throw on a bad argument.
function toolCallPaths(toolCalls) {
  const out = [];
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    const raw = call?.function?.arguments;
    if (typeof raw !== "string" || !raw) continue;
    try { collectPathsFromArgs(JSON.parse(raw), out); } catch { /* not JSON — skip */ }
  }
  return out;
}

function detectActiveComponent(input = {}) {
  const map = input.map || getComponentMapSync();
  if (!map) return null;
  const tryPaths = (paths) => {
    for (const p of paths) {
      const c = componentForPath(p, map);
      if (c) return c;
    }
    return null;
  };
  return tryPaths(extractPathsFromText(input.messageText || ""))
    ?? (input.activeFile ? componentForPath(input.activeFile, map) : null)
    ?? tryPaths(toolCallPaths(input.toolCalls || []));
}

function componentTitle(map, featureId) {
  const found = map && Array.isArray(map.features) ? map.features.find((f) => f.id === featureId) : null;
  return (found && found.title) || featureId;
}

function readComponentModes() {
  const map = getComponentMapSync();
  const featureIds = map ? map.features.map((f) => f.id) : null;
  const raw = typeof store !== "undefined" ? store.get("componentModes", {}) : {};
  return normalizeComponentModes(raw, featureIds);
}

function setComponentModes(featureId, modeIds) {
  const all = readComponentModes();
  const clean = normalizeModes(modeIds);
  if (clean.length) all[featureId] = clean;
  else delete all[featureId];
  if (typeof store !== "undefined") store.set("componentModes", all);
  return all;
}

function clearComponentModes(featureId) {
  const all = readComponentModes();
  delete all[featureId];
  if (typeof store !== "undefined") store.set("componentModes", all);
  return all;
}

// The override rule: a component assignment replaces the global modes for
// the turn. No assignment on the detected component (or no component at
// all) means the globals apply — and `component` comes back null so the
// turn logs "none" instead of pretending a component was in play.
function effectiveModesForTurn(input = {}) {
  const componentModes = input.componentModes || {};
  const assignment = input.component ? componentModes[input.component] : null;
  if (Array.isArray(assignment) && assignment.length) {
    return { modes: normalizeModes(assignment), component: input.component };
  }
  return { modes: normalizeModes(input.globalModes), component: null };
}

// ---- Component map: fetch once, cache in memory + store ----

let componentMapCache = null;
let componentMapPromise = null;

function getComponentMapSync() {
  if (componentMapCache) return componentMapCache;
  const cached = typeof store !== "undefined" ? store.get("componentMap", null) : null;
  if (cached && Array.isArray(cached.features) && cached.fileFeatures && typeof cached.fileFeatures === "object") {
    componentMapCache = cached;
    return cached;
  }
  return null;
}

async function loadComponentMap() {
  if (componentMapCache) return componentMapCache;
  if (!componentMapPromise) {
    componentMapPromise = (async () => {
      try {
        const base = typeof apiBase === "function" ? apiBase() : "";
        const res = await fetch(`${base}/component-map.json`, { cache: "no-cache" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const map = await res.json();
        if (!map || !Array.isArray(map.features) || typeof map.fileFeatures !== "object") throw new Error("bad component map");
        componentMapCache = map;
        if (typeof store !== "undefined") store.set("componentMap", map);
        return map;
      } catch {
        componentMapPromise = null;
        return getComponentMapSync();
      }
    })();
  }
  return componentMapPromise;
}

// ---- Conversation signals for detection (defensive reads) ----

function messageTextOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");
  return "";
}

function lastUserText() {
  try {
    const msgs = (typeof conv !== "undefined" && Array.isArray(conv.messages)) ? conv.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "user") return messageTextOf(msgs[i].content);
    }
  } catch { /* no conversation in this context */ }
  return "";
}

function recentToolCalls(limit = 20) {
  const out = [];
  try {
    const msgs = (typeof conv !== "undefined" && Array.isArray(conv.messages)) ? conv.messages : [];
    for (let i = msgs.length - 1; i >= 0 && out.length < limit; i--) {
      const tc = msgs[i].tool_calls;
      if (Array.isArray(tc)) out.push(...tc);
    }
  } catch { /* no conversation in this context */ }
  return out.slice(0, limit);
}

function activeWorkspaceFile() {
  try {
    return (typeof wsp !== "undefined" && wsp && typeof wsp.editing === "string" && wsp.editing) ? wsp.editing : null;
  } catch { return null; }
}

function currentDetectionInput() {
  return {
    map: getComponentMapSync(),
    messageText: lastUserText(),
    activeFile: activeWorkspaceFile(),
    toolCalls: recentToolCalls(),
  };
}

// ---- Thin DOM wiring (kept separate from the pure core) ----

let componentSelectChoice = null;

function selectedComponentId() {
  const select = $("#component-select");
  return select ? select.value : "";
}

function renderComponentSection() {
  const select = $("#component-select");
  if (!select) return;
  const map = getComponentMapSync();
  const picker = $("#component-mode-picker");
  const summaryEl = $("#component-mode-summary");
  const listEl = $("#component-assignments");
  const hintEl = $("#component-active-hint");
  if (!map) {
    select.innerHTML = `<option value="">Loading components…</option>`;
    if (picker) picker.innerHTML = "";
    if (summaryEl) summaryEl.textContent = "Component list unavailable — check the router connection. Global modes apply.";
    if (listEl) listEl.innerHTML = "";
    if (hintEl) hintEl.textContent = "";
    return;
  }
  const detected = detectActiveComponent(currentDetectionInput());
  const assignments = readComponentModes();
  if (!componentSelectChoice || !map.features.some((f) => f.id === componentSelectChoice)) {
    componentSelectChoice = detected && map.features.some((f) => f.id === detected) ? detected : map.features[0]?.id ?? "";
  }
  const selected = componentSelectChoice;
  select.innerHTML = map.features.map((f) =>
    `<option value="${f.id}"${f.id === selected ? " selected" : ""}>${f.title}</option>`).join("");
  if (picker) {
    const modes = assignments[selected] || [];
    picker.innerHTML = Object.values(TASK_MODES).map((m) => {
      const idx = modes.indexOf(m.id);
      return `<button type="button" class="chip${idx >= 0 ? " sel" : ""}" data-component-mode="${m.id}" aria-pressed="${idx >= 0 ? "true" : "false"}">${idx >= 0 && modes.length > 1 ? `${idx + 1}. ` : ""}${m.label}</button>`;
    }).join("");
  }
  if (summaryEl) {
    const modes = assignments[selected] || [];
    if (!modes.length) {
      summaryEl.textContent = "Uses global modes — no assignment for this component.";
    } else {
      const derived = deriveSettings(modes, {});
      summaryEl.textContent = `${derived.modeLabels.join(" → ")} · tools ${derived.tools === "readonly" ? "Read-only" : "Full"} · ${derived.rounds} rounds · ${derived.gate === "off" ? "gate off" : `gate ${derived.gate}${derived.gateRounds ? "+" + derived.gateRounds : ""}`}`;
    }
  }
  if (listEl) {
    const rows = Object.entries(assignments).map(([fid, modes]) => {
      const title = componentTitle(map, fid);
      const labels = modes.map((id) => TASK_MODES[id]?.label ?? id).join(" → ");
      return `<div class="component-row"><b>${title}</b><span>${labels}</span><button type="button" data-clear-component="${fid}">Clear</button></div>`;
    });
    listEl.innerHTML = rows.length ? rows.join("") : `<div class="dim">No per-component assignments yet — every component uses the global modes above.</div>`;
  }
  if (hintEl) {
    if (!detected) {
      hintEl.textContent = "No component detected for the next reply — global modes apply.";
    } else if (assignments[detected]) {
      const labels = assignments[detected].map((id) => TASK_MODES[id]?.label ?? id).join(" → ");
      hintEl.textContent = `Next reply works on ${componentTitle(map, detected)} — its modes apply (${labels}).`;
    } else {
      hintEl.textContent = `Next reply works on ${componentTitle(map, detected)}, which has no assignment — global modes apply.`;
    }
  }
}

function toggleComponentMode(id) {
  const fid = selectedComponentId();
  if (!fid || !TASK_MODES[id]) return;
  const all = readComponentModes();
  const cur = all[fid] || [];
  const i = cur.indexOf(id);
  if (i >= 0) cur.splice(i, 1);
  else cur.push(id);
  if (cur.length) all[fid] = cur;
  else delete all[fid];
  if (typeof store !== "undefined") store.set("componentModes", all);
  renderComponentSection();
}

function initComponentModes() {
  const select = $("#component-select");
  if (!select || select.dataset.bound) return;
  select.dataset.bound = "1";
  select.addEventListener("change", () => {
    componentSelectChoice = select.value;
    renderComponentSection();
  });
  const picker = $("#component-mode-picker");
  if (picker && !picker.dataset.bound) {
    picker.dataset.bound = "1";
    picker.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-component-mode]");
      if (btn) toggleComponentMode(btn.dataset.componentMode);
    });
  }
  const list = $("#component-assignments");
  if (list && !list.dataset.bound) {
    list.dataset.bound = "1";
    list.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-clear-component]");
      if (btn) {
        clearComponentModes(btn.dataset.clearComponent);
        renderComponentSection();
      }
    });
  }
  renderComponentSection();
  loadComponentMap().then(() => renderComponentSection());
}

if (typeof document !== "undefined" && document.querySelector("#component-select")) initComponentModes();
