// Task modes + behavior choices (§5 behaviors, §6 modes).
//
// ONE module owns it all: the behavior tables, the 16-mode table,
// mergeModes() / deriveSettings() / overridesFromSelections(), the read-only
// tool-list derivation, and the thin DOM wiring (picker, summary, show-me
// sync). The derivation core is PURE — modes + overrides in, derived
// settings out, no DOM, no network — so a later packet (per-component modes)
// can compose it without rewriting it. The DOM touchpoints live at the
// bottom, separate from the pure core, and do not bake in global-only
// assumptions: deriveSettings() takes explicit mode ids + overrides.
//
// Honest limits (recorded, not hidden):
// - Phasing is directive-level only: no mechanism enforces phase boundaries
//   inside one request. The directive says "work in phases in order" and
//   "reuse earlier findings"; the model may or may not obey.
// - "Reviewer pass on" = the build gate (standard = auto+6, strict =
//   always+10). There is NO separate agent reviewer toggle.
// - "Acceptance tests before code" (Build) is directive-level until the
//   server kono_tests gate wiring lands.
// - Refactor = move/restructure only (same behavior, same performance, no
//   quality changes); Improve = make better (faster, clearer, safer, more
//   modern — behavior preserved unless the improvement IS the point). The two
//   modes share ONE enforced profile; they differ only in directive + output
//   shape. Do not present them as mechanically distinct.
// - Document and Design share one enforced profile (full/thorough/light);
//   the distinction is directive + output shape — design doc vs prose docs.
// - Optimize's "measure first" rule is directive-level: the gate verifies
//   tests pass, not that benchmarks ran.
// - Gather requirements' "ask rather than guess" rule is directive-level:
//   no mechanism forces the model to ask instead of guessing.
// - Read-only is a DECLARED tool set (kono_tools). Until the server lands
//   execution-level enforcement, a hallucinating model calling an undeclared
//   write tool would still execute — the client cannot prevent that. The
//   gate is off and the directive says read-only, but the enforcement is
//   Packet B's.

// ---- Behavior tables (§5) ----

const WORK_STYLES = {
  quick: { rounds: 12, autoCap: 8192, continueRounds: 1 },
  thorough: { rounds: 32, autoCap: 32768, continueRounds: 2 },
  deep: { rounds: 64, autoCap: 32768, continueRounds: 4 },
};
const VERIFY_LEVELS = {
  light: { gate: "off", gateRounds: 0 },
  standard: { gate: "auto", gateRounds: 6 },
  strict: { gate: "always", gateRounds: 10 },
};
const SHOW_ME_LEVELS = {
  concise: { toolOutputChars: 1000, toolCallsExpanded: false, toolOutputExpanded: false },
  standard: { toolOutputChars: 4000, toolCallsExpanded: false, toolOutputExpanded: false },
  verbose: { toolOutputChars: 16000, toolCallsExpanded: true, toolOutputExpanded: true },
};

// ---- Mode table (§6 — the confirmed 16) ----
// tools: "full" (router tool plane) or "readonly" (the 42-tool list below).
// workStyle / verify are the ENFORCED values; the directive + output shape
// are what distinguish modes that share an enforced profile.

const TASK_MODES = {
  build: { id: "build", label: "Expand/Build", tools: "full", workStyle: "thorough", verify: "standard",
    directive: "Acceptance tests first; gate review on; run tests after edits; show diffs.",
    outputShape: "new code + diffs" },
  find: { id: "find", label: "Find bugs", tools: "readonly", workStyle: "deep", verify: "light",
    directive: "Hunt only; report findings with file:line evidence ranked by severity.",
    outputShape: "findings report" },
  fix: { id: "fix", label: "Fix bugs", tools: "full", workStyle: "thorough", verify: "strict",
    directive: "Diagnose root cause; repair; verify with tests; show diff.",
    outputShape: "fix + diff" },
  tests: { id: "tests", label: "Make tests", tools: "full", workStyle: "thorough", verify: "standard",
    directive: "Test files are the work product; run them; report coverage gaps.",
    outputShape: "test files + run report" },
  review: { id: "review", label: "Review", tools: "readonly", workStyle: "thorough", verify: "light",
    directive: "Report issues ranked by severity; no edits.",
    outputShape: "issues report" },
  refactor: { id: "refactor", label: "Refactor", tools: "full", workStyle: "deep", verify: "strict",
    directive: "Restructure without behavior change; verify with tests before and after.",
    outputShape: "restructure + diff" },
  improve: { id: "improve", label: "Improve", tools: "full", workStyle: "deep", verify: "strict",
    directive: "Make existing code better (quality / performance / clarity / hardening); verify before and after, no regressions.",
    outputShape: "improvements + diff" },
  explain: { id: "explain", label: "Explain/Debug", tools: "readonly", workStyle: "quick", verify: "light",
    directive: "Explain what code does or trace a failure; minimal or no edits.",
    outputShape: "explanation / trace" },
  optimize: { id: "optimize", label: "Optimize", tools: "full", workStyle: "deep", verify: "strict",
    directive: "Measure the slow paths FIRST (benchmark before touching code); optimize only what was measured; show before/after numbers; verify no regressions.",
    outputShape: "faster code + before/after numbers" },
  document: { id: "document", label: "Document", tools: "full", workStyle: "thorough", verify: "light",
    directive: "Write docs, comments, READMEs for existing code; prose output; minimal code changes.",
    outputShape: "docs / prose" },
  plan: { id: "plan", label: "Plan", tools: "readonly", workStyle: "thorough", verify: "light",
    directive: "Design a feature, break into tasks; no code; output a plan with files + order.",
    outputShape: "plan" },
  secure: { id: "secure", label: "Secure", tools: "full", workStyle: "deep", verify: "strict",
    directive: "Find + fix security issues (injection, auth, secrets, unsafe handling); report severity + fix + verification.",
    outputShape: "security fix + report" },
  cleanup: { id: "cleanup", label: "Clean up", tools: "full", workStyle: "thorough", verify: "strict",
    directive: "Delete dead code, unused imports/exports, stale comments, duplication; verify suite stays green.",
    outputShape: "deletions + green suite" },
  migrate: { id: "migrate", label: "Migrate", tools: "full", workStyle: "deep", verify: "strict",
    directive: "Move to new versions/frameworks/APIs; find every usage, update, verify with tests.",
    outputShape: "migrated code + diff" },
  design: { id: "design", label: "Design", tools: "full", workStyle: "thorough", verify: "light",
    directive: "Design a feature, component, or system: architecture, component structure, UI layout, data flow, interfaces. Output is a design document. No production code written.",
    outputShape: "design document" },
  gather: { id: "gather", label: "Gather requirements", tools: "full", workStyle: "quick", verify: "light",
    directive: "Elicit and pin down requirements BEFORE design or build: ask clarifying questions — genuinely interactive, multi-turn, ask rather than guess. Record requirements, acceptance criteria, edge cases, open unknowns. Output is a requirements document.",
    outputShape: "requirements document" },
};

// ---- Read-only tool list ----
// All non-admin tools MINUS the exclusions below. Kept tools are read-only
// by construction: pure analysis (code_*, ws_check), reads (fs_read*,
// fs_grep, fs_list, memory_graph/recall, rag_search, workspace_rag_search),
// pure compute (calculate, crypto, embed, text, time, web_fetch/search),
// KV snapshot reads (ws_checkpoint, ws_checkpoint_list — snapshots, not
// source edits), and read-only lookups (skill_catalog/history,
// rag_collections, durable_workflow_list/status, workflow_status,
// ask_specialist — a plain text completion with no tools).
// The static list is verified against the live server registry by
// tests/chat_settings_revamp_test.ts (listTools() minus exclusions); if the
// registry grows a new non-admin tool, that test fails until the list and
// the exclusion table are reconciled.

const READONLY_TOOL_EXCLUSIONS = {
  // §6 mandatory — file writes.
  fs_write: "writes files",
  fs_patch: "patches files",
  fs_patch_symbol: "patches a symbol in a file",
  ws_restore: "restores files from a checkpoint (writes)",
  // §6 mandatory — durable state writes.
  memory_write: "writes to memory",
  memory_forget: "deletes memory",
  // §6 mandatory — delegation escapes the declared set: a subagent is a
  // separate request that does not inherit this turn's restriction.
  agent_team: "spawns subagents that do not inherit the restriction",
  agent_workflow: "spawns a workflow that does not inherit the restriction",
  durable_workflow_create: "creates a workflow that can write",
  durable_workflow_continue: "continues a workflow that can write",
  // §6 mandatory — execution, unrestricted network, tool creation.
  app_debug: "executes code (debug runner)",
  app_test: "executes code (test runner)",
  http_request: "unrestricted fetch; web_fetch is the read-only fetch",
  forge_tool: "creates new tools (not registered; excluded defensively)",
  // Vetted extras — mutations and durable writes the §6 list did not name.
  fs_delete: "deletes files",
  fs_move: "moves or renames files",
  ws_replace: "search-and-replace across workspace files (writes)",
  clipboard: "durable clipboard with set/append/clear (writes)",
  task: "durable task board add/update/clear (writes)",
  rag_index: "writes documents and embeddings into a collection",
  skill_rollback: "mutates skill guidance state",
  skill_resume: "mutates skill guidance state",
  eval_agents: "spawns reviewer subagents with normal tools in the shared workspace; may have side effects, not sandboxed",
};

const READONLY_TOOLS = [
  "ask_specialist", "ask_user", "calculate", "code_audit", "code_cycles", "code_dependencies",
  "code_feature", "code_file", "code_overview", "code_query", "code_routes",
  "code_split_plan", "code_symbol", "code_tests", "crypto", "data",
  "durable_workflow_list", "durable_workflow_status", "embed", "eval_cases",
  "fs_find_refs", "fs_grep", "fs_list", "fs_outline", "fs_read", "fs_read_symbol",
  "fs_semantic", "memory_graph", "memory_recall", "rag_collections", "rag_search",
  "skill_catalog", "skill_history", "text", "time", "web_fetch", "web_search",
  "workflow_status", "workspace_context_pack", "workspace_rag_search", "ws_check",
  "ws_checkpoint", "ws_checkpoint_diff", "ws_checkpoint_list",
];

function deriveReadOnlyTools(registryNames) {
  return [...registryNames].filter((n) => !(n in READONLY_TOOL_EXCLUSIONS)).sort();
}

// ---- Pure derivation ----

const WORK_DEPTH = { quick: 0, thorough: 1, deep: 2 };
const VERIFY_STRICTNESS = { light: 0, standard: 1, strict: 2 };

function normalizeModes(modeIds, table = TASK_MODES) {
  const ids = (Array.isArray(modeIds) ? modeIds : []).filter((id) => typeof id === "string" && table[id]);
  const out = [];
  for (const id of ids) if (!out.includes(id)) out.push(id);
  return out.length ? out : ["build"];
}

// Combination semantics (§6): tools = union (read-only lifts when combined
// with a write mode); phasing = selection order; work style = deepest wins;
// verify = strictest wins; exactly ONE gate configuration (never per-mode
// gates). The merge is TOTAL over the 16 modes — no pair genuinely
// conflicts. The conflict path exists for future modes: a mode may declare
// `exclusive: { knob: value }` requirements; two modes requiring opposite
// values for the same knob are recorded in conflicts[] and resolved
// deterministically (first selected wins the knob).
function mergeModes(modeIds, extraModes = {}) {
  const table = { ...TASK_MODES, ...extraModes };
  const ids = normalizeModes(modeIds, table);
  let workStyle = "quick";
  let verify = "light";
  let tools = "readonly";
  for (const id of ids) {
    const m = table[id];
    if (WORK_DEPTH[m.workStyle] > WORK_DEPTH[workStyle]) workStyle = m.workStyle;
    if (VERIFY_STRICTNESS[m.verify] > VERIFY_STRICTNESS[verify]) verify = m.verify;
    if (m.tools === "full") tools = "full";
  }
  const conflicts = [];
  const exclusive = {};
  for (const id of ids) {
    const ex = table[id].exclusive;
    if (!ex) continue;
    for (const [knob, value] of Object.entries(ex)) {
      if (!(knob in exclusive)) exclusive[knob] = { value, mode: id };
      else if (exclusive[knob].value !== value) {
        conflicts.push({ knob, modes: [exclusive[knob].mode, id], values: [exclusive[knob].value, value], resolution: "first-selected wins" });
      }
    }
  }
  const w = WORK_STYLES[workStyle];
  const v = VERIFY_LEVELS[verify];
  const settings = {
    modes: ids,
    modeLabels: ids.map((id) => table[id].label),
    tools,
    toolNames: tools === "readonly" ? READONLY_TOOLS : null,
    workStyle,
    rounds: w.rounds,
    autoCap: w.autoCap,
    continueRounds: w.continueRounds,
    verify,
    gate: v.gate,
    gateRounds: v.gateRounds,
    keepWorking: true,
    kono_continue: true,
    showMe: "standard",
    toolOutputChars: SHOW_ME_LEVELS.standard.toolOutputChars,
    toolCallsExpanded: SHOW_ME_LEVELS.standard.toolCallsExpanded,
    toolOutputExpanded: SHOW_ME_LEVELS.standard.toolOutputExpanded,
  };
  for (const [knob, { value }] of Object.entries(exclusive)) settings[knob] = value;
  if (settings.gate === "off") settings.gateRounds = 0;
  return { settings, conflicts };
}

function buildModeDirective(modeIds, settings) {
  const ids = normalizeModes(modeIds);
  const lines = [`[KONO task modes: ${ids.map((id) => TASK_MODES[id].label).join(" → ")}]`];
  ids.forEach((id, i) => {
    const m = TASK_MODES[id];
    lines.push(`Phase ${i + 1} — ${m.label}: ${m.directive} Output: ${m.outputShape}.`);
  });
  if (settings.tools === "readonly") {
    lines.push("Read-only turn: do not edit files, write memory, run code, or delegate to subagents; report only.");
  }
  if (ids.length > 1) {
    lines.push("Work in phases in order; reuse earlier phases' findings instead of redoing them; a single verification run covers all phases.");
  }
  return lines.join("\n");
}

function modeSummary(s) {
  const labels = (s.modeLabels ?? s.modes ?? ["build"]).join(" → ");
  const tools = s.tools === "readonly" ? "Read-only" : "Full";
  const gate = s.gate === "off" ? "gate off" : `gate ${s.gate}${s.gateRounds ? "+" + s.gateRounds : ""}`;
  return `Mode: ${labels} · tools ${tools} · ${s.rounds} rounds · ${gate}${s.custom ? " · Custom" : ""}`;
}

// Pure: modes + overrides in, derived settings out. Overrides win over mode
// defaults and flip the display to Custom. The read-only gate force is belt
// and braces — the gate already no-ops without fs_write in the declared set.
// Packet C: opts.componentLabel names the active component for the turn
// (per-component modes, ui/task-modes-components.js); the summary carries
// it so the timeline Mode row shows WHY the turn behaved the way it did.
function deriveSettings(modeIds, overrides = {}, extraModes, opts = {}) {
  const { settings, conflicts } = mergeModes(modeIds, extraModes);
  const out = { ...settings, conflicts };
  let custom = false;
  if (overrides.workStyle && WORK_STYLES[overrides.workStyle]) {
    const w = WORK_STYLES[overrides.workStyle];
    out.workStyle = overrides.workStyle;
    out.rounds = w.rounds;
    out.autoCap = w.autoCap;
    out.continueRounds = w.continueRounds;
    custom = true;
  }
  if (overrides.verify && VERIFY_LEVELS[overrides.verify]) {
    const v = VERIFY_LEVELS[overrides.verify];
    out.verify = overrides.verify;
    out.gate = v.gate;
    out.gateRounds = v.gateRounds;
    custom = true;
  }
  if (typeof overrides.keepWorking === "boolean") {
    out.keepWorking = overrides.keepWorking;
    out.kono_continue = overrides.keepWorking;
    custom = true;
  }
  if (overrides.showMe && SHOW_ME_LEVELS[overrides.showMe]) {
    out.showMe = overrides.showMe;
    Object.assign(out, SHOW_ME_LEVELS[overrides.showMe]);
    custom = true;
  }
  if (out.tools === "readonly") {
    out.gate = "off";
    out.gateRounds = 0;
  }
  out.custom = custom;
  out.directive = buildModeDirective(out.modes, out);
  out.summary = modeSummary(out);
  if (opts.componentLabel) {
    out.componentLabel = opts.componentLabel;
    out.summary += ` · Component: ${opts.componentLabel}`;
  }
  return out;
}

// Compare the live behavior selections against the merged mode defaults;
// any difference is an override (and flips the mode display to Custom).
function overridesFromSelections(modeIds, selections) {
  const merged = mergeModes(modeIds).settings;
  const o = {};
  if (selections.workStyle && selections.workStyle !== merged.workStyle) o.workStyle = selections.workStyle;
  if (selections.verify && selections.verify !== merged.verify) o.verify = selections.verify;
  if (typeof selections.keepWorking === "boolean" && selections.keepWorking !== merged.keepWorking) o.keepWorking = selections.keepWorking;
  if (selections.showMe && selections.showMe !== merged.showMe) o.showMe = selections.showMe;
  return o;
}

// ---- Thin DOM wiring (kept separate from the pure core) ----

function currentBehaviorSelections() {
  return {
    workStyle: $("#pwork-style")?.value || "thorough",
    keepWorking: $("#pkeep-working")?.checked ?? true,
    verify: $("#pverify")?.value || "standard",
    showMe: $("#pshow-me")?.value || "standard",
  };
}

function readSelectedModes() {
  return normalizeModes(typeof store !== "undefined" ? store.get("modes", ["build"]) : ["build"]);
}

// Show-me owns the display detail, but the preferences keys remain the
// storage layer the tool renderer reads. Sync the derived display values
// into preferences (persisted) and report whether the value actually
// changed, so the caller repaints tool cards only on a real change.
let lastSyncedShowMe = null;
function syncShowMeToPreferences() {
  const showMe = currentBehaviorSelections().showMe;
  if (showMe === lastSyncedShowMe) return false;
  lastSyncedShowMe = showMe;
  const level = SHOW_ME_LEVELS[showMe] ?? SHOW_ME_LEVELS.standard;
  const prefs = parsePreferences(store.get("preferences"));
  prefs.toolOutputChars = level.toolOutputChars;
  prefs.toolCallsExpanded = level.toolCallsExpanded;
  prefs.toolOutputExpanded = level.toolOutputExpanded;
  store.set("preferences", prefs);
  return true;
}

function renderModePicker(opts = {}) {
  const picker = $("#mode-picker");
  if (!picker) return;
  const modes = readSelectedModes();
  if (opts.resetSelects) {
    // Mode change resets overrides: the selects follow the merged values.
    // (Boot does NOT reset — overrides persist across sessions.)
    const merged = mergeModes(modes).settings;
    const setVal = (id, v) => { const el = $(id); if (el) el.value = v; };
    const setChecked = (id, v) => { const el = $(id); if (el) el.checked = v; };
    setVal("#pwork-style", merged.workStyle);
    setChecked("#pkeep-working", merged.keepWorking);
    setVal("#pverify", merged.verify);
    setVal("#pshow-me", merged.showMe);
    if (typeof saveParams === "function") saveParams();
  }
  const derived = deriveSettings(modes, overridesFromSelections(modes, currentBehaviorSelections()));
  for (const btn of picker.querySelectorAll("button[data-mode]")) {
    const id = btn.dataset.mode;
    if (!TASK_MODES[id]) continue;
    const idx = modes.indexOf(id);
    btn.setAttribute("aria-pressed", idx >= 0 ? "true" : "false");
    btn.classList.toggle("sel", idx >= 0);
    btn.textContent = (idx >= 0 && modes.length > 1 ? `${idx + 1}. ` : "") + TASK_MODES[id].label;
  }
  const summaryEl = $("#mode-summary");
  if (summaryEl) summaryEl.textContent = derived.summary;
  const customEl = $("#mode-custom");
  if (customEl) customEl.hidden = !derived.custom;
}

function setModes(ids) {
  store.set("modes", normalizeModes(ids));
  renderModePicker({ resetSelects: true });
  syncShowMeToPreferences();
}

function toggleMode(id) {
  if (!TASK_MODES[id]) return;
  const modes = readSelectedModes();
  // The default Expand/Build is a placeholder, not a pick: choosing any
  // other mode first replaces it. After that, clicks toggle (multi-select).
  if (modes.length === 1 && modes[0] === "build" && id !== "build") {
    setModes([id]);
    return;
  }
  const i = modes.indexOf(id);
  if (i >= 0) modes.splice(i, 1);
  else modes.push(id);
  setModes(modes.length ? modes : ["build"]);
}

function initTaskModes() {
  const picker = $("#mode-picker");
  if (picker && !picker.dataset.bound) {
    picker.dataset.bound = "1";
    picker.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-mode]");
      if (btn) toggleMode(btn.dataset.mode);
    });
  }
  renderModePicker();
  syncShowMeToPreferences();
}

if (typeof document !== "undefined" && document.querySelector("#mode-picker")) initTaskModes();
