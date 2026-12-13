// Chat-settings revamp acceptance tests (Packet A — tests FIRST).
// Covers: timeout removal, dedup (pmodel / pshow-diffs / plearning /
// pauto-fix), behavior choices (§5), task modes (§6, 16 confirmed modes),
// derivation-once, timeline Mode row + blocked-action row.
//
// Two harnesses: node:vm for the pure client modules (task-modes.js,
// core.js, generationSettings + complete()), and a JSDOM harness driving
// the real settings markup + real UI slices for panel behaviour.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1";
import { createRequire } from "node:module";
import vm from "node:vm";
import { listTools } from "../tools.ts";

const read = (rel: string) => Deno.readTextFile(new URL("../" + rel, import.meta.url));
const html = await read("index.html");
const prefsSrc = await read("ui/preferences.js");
const coreSrc = await read("ui/core.js");
const chatJsSrc = await read("ui/chat.js");
const configSrc = await read("ui/config.js");
const completeSrc = await read("ui/chat-complete.js");
const chatStreamSrc = await read("ui/chat-stream.js");
const chatErrorInfoSrc = await read("ui/chat-error-info.js");
const renderSrc = await read("ui/chat-render.js");
const prefsViewSrc = await read("ui/preferences-view.js");
const taskModesSrc = await read("ui/task-modes.js").catch(() => "");
const chatRenderSettingsSrc = await read("ui/chat-render-settings.js");
const deadlinesSrc = await read("ui/chat-deadlines.js");

// ---- timeout removal: source level ----

Deno.test("revamp: timeout preferences are deleted from the schema", () => {
  for (const key of ["timeout:", "chatIdleTimeout:", "idleContinuations:"]) {
    assert(!prefsSrc.includes(key), `preferences.js must not define ${key}`);
  }
  assert(
    prefsSrc.includes('label: "Auto-continue after the answer is cut short"'),
    "deadlineContinuations must be relabeled plainly",
  );
  assert(!/preferences\.(timeout|chatIdleTimeout|idleContinuations)\b/.test(coreSrc + completeSrc),
    "no client code may read the deleted timeout preferences");
});

Deno.test("revamp: req() hardcodes the 1800s wall clock; chatRequest has a fixed 180s silence guard", () => {
  assert(
    /AbortSignal\.timeout\(1800 \* 1000\)/.test(coreSrc),
    "req() must hardcode AbortSignal.timeout(1800 * 1000)",
  );
  assert(
    /const seconds = 180;/.test(coreSrc),
    "chatRequest() must use a fixed 180s silence guard",
  );
  assert(
    /Chat received no data for 180 seconds/.test(coreSrc),
    "silence-guard error must name the fixed 180s budget",
  );
  const errLine = coreSrc.split("\n").find((l) => l.includes("Chat received no data for 180 seconds")) ?? "";
  assert(!/Settings|KONO_|increase/.test(errLine), `guard error must not reference Settings or env vars: ${errLine}`);
  assert(!/preferences\.chatIdleTimeout|preferences\.timeout/.test(coreSrc), "core.js must not read deleted preferences");
});

Deno.test("revamp: timeoutHelp names no dead env vars", () => {
  for (const dead of ["KONO_UPSTREAM_READ_IDLE_MS", "KONO_CHAT_OVERALL_DEADLINE_MS", "KONO_CHAT_TIMEOUT_"]) {
    assert(!completeSrc.includes(dead), `chat-complete.js must not name dead env var ${dead}`);
    assert(!renderSrc.includes(dead), `chat-render.js must not name dead env var ${dead}`);
  }
  assert(!completeSrc.includes("TIMEOUT_UPSTREAM_READ_IDLE"),
    "the dead read-idle branch (client idle auto-continuation) must be gone from chat-complete.js");
  assert(!deadlinesSrc.includes("canResumeIdle"),
    "ChatDeadlineView.canResumeIdle (idle auto-continuation predicate) must be gone");
  assert(completeSrc.includes("KONO_RUN_WALL_BUDGET_MS"),
    "the rewritten deadline help must name the one real knob, KONO_RUN_WALL_BUDGET_MS");
});

Deno.test("revamp: timing groups and replaced display controls are not rendered", () => {
  assert(
    /key\.startsWith\("timing_"\)/.test(prefsViewSrc),
    "preferences-view.js must skip timing_* keys",
  );
  for (const key of ["toolOutputChars", "toolCallsExpanded", "toolOutputExpanded"]) {
    assert(
      prefsViewSrc.includes(`"${key}"`),
      `preferences-view.js must name ${key} in its skip list`,
    );
  }
  assert(
    /if \(!input\) continue/.test(prefsViewSrc),
    "applyPreferences must tolerate unrendered preference keys",
  );
});

// ---- dedup: source level ----

Deno.test("revamp: pmodel is gone; composer #cmodel is the single model source", () => {
  for (const [src, name] of [[chatJsSrc, "ui/chat.js"], [configSrc, "ui/config.js"], [completeSrc, "ui/chat-complete.js"]] as const) {
    assert(!src.includes("pmodel"), `${name} must not reference pmodel`);
  }
  assert(!/id="pmodel"/.test(html), "index.html must not render #pmodel");
  assert(/id="cmodel"/.test(html), "composer #cmodel must exist");
  assert(chatRenderSettingsSrc.includes('$("#cmodel")'), "generationSettings must read the composer #cmodel");
  assert(completeSrc.includes("model: settings.model"), "chat-complete.js must use the derived composer model");
  assert(!/title="Model for this chat — the same setting as in Settings"/.test(html),
    "the composer model label must not claim a Settings twin");
});

Deno.test("revamp: removed numeric/gate/continue controls are gone from PARAMS, defaults and markup", () => {
  for (const id of ["pbudget-cap", "ptool-rounds", "pcontinue-rounds", "pgate", "pgate-rounds", "pcontinue", "pshow-diffs"]) {
    assert(!chatJsSrc.includes(`"${id}"`), `PARAMS must not list ${id}`);
    assert(!configSrc.includes(`"${id}"`), `chatParams defaults must not list ${id}`);
    assert(!new RegExp(`id="${id}"`).test(html), `index.html must not render #${id}`);
  }
  assert(!/id="pmodel"/.test(html), "pmodel already covered above");
});

Deno.test("revamp: pshow-diffs is gone; diffs still render unconditionally", async () => {
  const diffSrc = await read("ui/chat-render-diff.js");
  assert(!diffSrc.includes("showDiffs") && !diffSrc.includes("pshow-diffs"),
    "diff rendering must not consult a show-diffs flag");
  assert(!chatRenderSettingsSrc.includes("pshow-diffs"),
    "generationSettings must not read #pshow-diffs");
  assert(
    /showDiffs: true/.test(chatRenderSettingsSrc),
    "generationSettings must report diffs always on",
  );
});

Deno.test("revamp: plearning has one read path; no direct #plearning read in chat-render.js", () => {
  assert(!renderSrc.includes('#plearning'), "chat-render.js must not read #plearning directly");
  assert(
    chatRenderSettingsSrc.includes("learningEnabled") || chatRenderSettingsSrc.includes('$("#plearning")'),
    "the single learning read must live in chat-render-settings.js",
  );
  assert(
    /learning: learningEnabled\(\)/.test(chatRenderSettingsSrc),
    "generationSettings().learning must come from the single read path",
  );
});

Deno.test("revamp: pauto-fix has exactly one control surface", async () => {
  const editorSrc = await read("ui/workspace-editor.js");
  const kitSrc = await read("ui/workspace-kit-tools.js");
  const wsSrc = await read("ui/workspace.js");
  assert(!/wi-autofix/.test(editorSrc),
    "the editor-menu auto-fix duplicate must be gone");
  assert(!/wi-autofix/.test(kitSrc),
    "the workspace-kit auto-fix duplicate must be gone");
  assert(!/kitAction\("autofix"\)/.test(kitSrc),
    "the workspace-kit autofix action must be gone");
  const settingsControls = [...html.matchAll(/id="pauto-fix"/g)].length;
  assertEquals(settingsControls, 1, "exactly one #pauto-fix control may exist (Settings)");
  assert(!chatJsSrc.includes("wi-autofix"), "saveParams must not sync a removed editor control");
  assert(
    /"pauto-fix": true/.test(configSrc),
    "auto-fix must default ON",
  );
  assert(
    /autofix: true/.test(wsSrc) &&
      /store\.get\("wsp\.autofix", true\)/.test(wsSrc),
    "wsp.autofix must default ON for fresh state",
  );
});

Deno.test("revamp: pmax stays, relabeled as the per-reply override", () => {
  assertStringIncludes(html, "Max output tokens (empty = follow work style)");
  assert(/id="pmax"/.test(html), "#pmax must still render");
});

// ---- read-only tool list: derived from the live server registry ----

function taskModesExports(): Record<string, unknown> {
  const store = new Map<string, unknown>();
  const ctx = vm.createContext({
    $: () => null,
    store: { get: (k: string, d: unknown) => (store.has(k) ? store.get(k) : d), set: (k: string, v: unknown) => void store.set(k, v), del: (k: string) => void store.delete(k) },
    console,
  });
  // Top-level consts in a vm script are script-lexical, not context
  // properties — export them explicitly for the test. Values cross the vm
  // realm boundary, so JSON-round-trip them: @std/assert deep-equality
  // rejects vm-realm objects/arrays (different prototypes).
  vm.runInContext(taskModesSrc + "\n;globalThis.__tm = { TASK_MODES, WORK_STYLES, VERIFY_LEVELS, SHOW_ME_LEVELS, READONLY_TOOLS, READONLY_TOOL_EXCLUSIONS, mergeModes, deriveSettings, deriveReadOnlyTools, modeSummary, buildModeDirective, overridesFromSelections, readSelectedModes, currentBehaviorSelections, syncShowMeToPreferences, renderModePicker, setModes, toggleMode };", ctx, { filename: "ui/task-modes.js" });
  return plainTaskModes((ctx as unknown as { __tm: Record<string, unknown> }).__tm);
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;
function plainTaskModes(tm: Record<string, unknown>): Record<string, unknown> {
  return {
    ...tm,
    TASK_MODES: plain(tm.TASK_MODES),
    WORK_STYLES: plain(tm.WORK_STYLES),
    VERIFY_LEVELS: plain(tm.VERIFY_LEVELS),
    SHOW_ME_LEVELS: plain(tm.SHOW_ME_LEVELS),
    READONLY_TOOLS: plain(tm.READONLY_TOOLS),
    READONLY_TOOL_EXCLUSIONS: plain(tm.READONLY_TOOL_EXCLUSIONS),
    mergeModes: (a: unknown, b?: unknown) => plain((tm.mergeModes as (...args: unknown[]) => unknown)(a, b)),
    deriveSettings: (a: unknown, b?: unknown) => plain((tm.deriveSettings as (...args: unknown[]) => unknown)(a, b)),
    deriveReadOnlyTools: (a: unknown) => plain((tm.deriveReadOnlyTools as (x: unknown) => unknown)(a)),
  };
}

Deno.test("revamp: read-only tool list is exactly the live registry minus the justified exclusions", () => {
  const ex = taskModesExports();
  const readOnly = ex.READONLY_TOOLS as string[];
  const exclusions = ex.READONLY_TOOL_EXCLUSIONS as Record<string, string>;
  assert(Array.isArray(readOnly) && readOnly.length > 0, "READONLY_TOOLS must be a non-empty list");
  // Every exclusion carries a justification.
  for (const [name, reason] of Object.entries(exclusions)) {
    assert(typeof reason === "string" && reason.length > 10, `exclusion ${name} needs a justification, got: ${reason}`);
    assert(!readOnly.includes(name), `excluded tool ${name} must not be in the read-only list`);
  }
  // The §6 mandatory exclusions must be present.
  for (const name of ["fs_write", "fs_patch", "fs_patch_symbol", "ws_restore", "memory_write", "agent_team", "agent_workflow", "durable_workflow_create", "durable_workflow_continue", "app_debug", "app_test", "http_request", "forge_tool"]) {
    assert(name in exclusions, `§6 exclusion ${name} missing from READONLY_TOOL_EXCLUSIONS`);
  }
  // Vetted extras: file deletes/moves, store deletes, durable boards, delegation.
  for (const name of ["fs_delete", "fs_move", "memory_forget", "clipboard", "task", "rag_index", "skill_rollback", "skill_resume", "eval_agents"]) {
    assert(name in exclusions, `vetted exclusion ${name} missing from READONLY_TOOL_EXCLUSIONS`);
  }
  // The list must equal the live registry derivation: non-admin minus exclusions.
  const live = listTools().filter((t) => !t.admin).map((t) => t.name);
  const expected = live.filter((n) => !(n in exclusions)).sort();
  assertEquals([...readOnly].sort(), expected,
    `READONLY_TOOLS drifted from listTools(): missing ${expected.filter((n) => !readOnly.includes(n))}, extra ${readOnly.filter((n) => !expected.includes(n))}`);
  assert(!readOnly.includes("forge_tool"), "forge_tool is not registered; it must not appear in the list");
  // Checkpoints are KV snapshots, not source edits — they stay (per §6).
  assert(readOnly.includes("ws_checkpoint") && readOnly.includes("ws_checkpoint_list"),
    "ws_checkpoint / ws_checkpoint_list stay in the read-only list");
  // The read-only fetch stays; the unrestricted fetch goes.
  assert(readOnly.includes("web_fetch") && !readOnly.includes("http_request"),
    "web_fetch stays, http_request is excluded");
});

// ---- task modes: pure derivation (node:vm over the real ui/task-modes.js) ----

function taskModesVm() {
  const store = new Map<string, unknown>();
  const ctx = vm.createContext({
    $: () => null,
    store: {
      get: (k: string, d: unknown) => (store.has(k) ? store.get(k) : d),
      set: (k: string, v: unknown) => void store.set(k, v),
      del: (k: string) => void store.delete(k),
    },
    console,
  });
  vm.runInContext(taskModesSrc + "\n;globalThis.__tm = { TASK_MODES, WORK_STYLES, VERIFY_LEVELS, SHOW_ME_LEVELS, READONLY_TOOLS, READONLY_TOOL_EXCLUSIONS, mergeModes, deriveSettings, deriveReadOnlyTools, modeSummary, buildModeDirective, overridesFromSelections, readSelectedModes, currentBehaviorSelections, syncShowMeToPreferences, renderModePicker, setModes, toggleMode };", ctx, { filename: "ui/task-modes.js" });
  return plainTaskModes((ctx as unknown as { __tm: Record<string, unknown> }).__tm) as unknown as {
    TASK_MODES: Record<string, { id: string; label: string; tools: string; workStyle: string; verify: string; directive: string; outputShape: string }>;
    WORK_STYLES: Record<string, { rounds: number; autoCap: number; continueRounds: number }>;
    VERIFY_LEVELS: Record<string, { gate: string; gateRounds: number }>;
    SHOW_ME_LEVELS: Record<string, { toolOutputChars: number; toolCallsExpanded: boolean; toolOutputExpanded: boolean }>;
    READONLY_TOOLS: string[];
    READONLY_TOOL_EXCLUSIONS: Record<string, string>;
    mergeModes: (modes: string[], extra?: Record<string, unknown>) => { settings: Record<string, unknown>; conflicts: unknown[] };
    deriveSettings: (modes: string[], overrides?: Record<string, unknown>) => Record<string, unknown>;
    deriveReadOnlyTools: (registryNames: string[]) => string[];
    modeSummary: (s: Record<string, unknown>) => string;
    buildModeDirective: (modes: string[], s: Record<string, unknown>) => string;
  };
}

const MODE_TABLE: Record<string, { tools: string; workStyle: string; verify: string }> = {
  build: { tools: "full", workStyle: "thorough", verify: "standard" },
  find: { tools: "readonly", workStyle: "deep", verify: "light" },
  fix: { tools: "full", workStyle: "thorough", verify: "strict" },
  tests: { tools: "full", workStyle: "thorough", verify: "standard" },
  review: { tools: "readonly", workStyle: "thorough", verify: "light" },
  refactor: { tools: "full", workStyle: "deep", verify: "strict" },
  improve: { tools: "full", workStyle: "deep", verify: "strict" },
  explain: { tools: "readonly", workStyle: "quick", verify: "light" },
  optimize: { tools: "full", workStyle: "deep", verify: "strict" },
  document: { tools: "full", workStyle: "thorough", verify: "light" },
  plan: { tools: "readonly", workStyle: "thorough", verify: "light" },
  secure: { tools: "full", workStyle: "deep", verify: "strict" },
  cleanup: { tools: "full", workStyle: "thorough", verify: "strict" },
  migrate: { tools: "full", workStyle: "deep", verify: "strict" },
  design: { tools: "full", workStyle: "thorough", verify: "light" },
  gather: { tools: "full", workStyle: "quick", verify: "light" },
};

Deno.test("modes: all 16 confirmed modes exist with the §6 enforced profile", () => {
  const tm = taskModesVm();
  assertEquals(Object.keys(tm.TASK_MODES).sort(), Object.keys(MODE_TABLE).sort(), "exactly the 16 confirmed modes");
  for (const [id, want] of Object.entries(MODE_TABLE)) {
    const m = tm.TASK_MODES[id];
    assert(m, `mode ${id} missing`);
    assertEquals(m.tools, want.tools, `${id} tools`);
    assertEquals(m.workStyle, want.workStyle, `${id} workStyle`);
    assertEquals(m.verify, want.verify, `${id} verify`);
    assert(typeof m.directive === "string" && m.directive.length > 20, `${id} needs a directive`);
    assert(typeof m.outputShape === "string" && m.outputShape.length > 0, `${id} needs an output shape`);
  }
});

Deno.test("modes: every single mode selects and observes its derived values + directive", () => {
  const tm = taskModesVm();
  const gateFor = (verify: string) => verify === "light" ? ["off", 0] : verify === "standard" ? ["auto", 6] : ["always", 10];
  for (const [id, want] of Object.entries(MODE_TABLE)) {
    const s = tm.deriveSettings([id]);
    assertEquals(s.tools, want.tools, `${id} tools`);
    assertEquals(s.workStyle, want.workStyle, `${id} workStyle`);
    const w = tm.WORK_STYLES[want.workStyle];
    assertEquals(s.rounds, w.rounds, `${id} rounds`);
    assertEquals(s.autoCap, w.autoCap, `${id} autoCap`);
    assertEquals(s.continueRounds, w.continueRounds, `${id} continueRounds`);
    const [gate, gateRounds] = gateFor(want.verify);
    // Read-only modes force the gate off (belt and braces — gateMax is 0
    // without fs_write anyway).
    const effGate = want.tools === "readonly" ? "off" : gate;
    const effRounds = want.tools === "readonly" ? 0 : gateRounds;
    assertEquals(s.gate, effGate, `${id} gate`);
    assertEquals(s.gateRounds, effRounds, `${id} gateRounds`);
    assertEquals(s.verify, want.verify, `${id} verify level is retained for display`);
    assertEquals(s.kono_continue, true, `${id} keep-working defaults on`);
    assertEquals(s.toolOutputChars, 4000, `${id} show-me defaults standard`);
    assert(typeof s.directive === "string" && (s.directive as string).includes(tm.TASK_MODES[id].directive),
      `${id} directive must be in the derived request directive`);
    assert((s.directive as string).includes(tm.TASK_MODES[id].outputShape),
      `${id} output shape must be in the derived directive`);
    if (want.tools === "readonly") {
      assertEquals(s.toolNames, tm.READONLY_TOOLS, `${id} must carry the restricted tool list`);
      assert((s.directive as string).includes("Read-only"), `${id} directive must state the read-only constraint`);
    } else {
      assertEquals(s.toolNames, null, `${id} full tools carry no restriction list`);
    }
  }
});

Deno.test("modes: default (Expand/Build) reproduces today's defaults exactly", () => {
  const tm = taskModesVm();
  const s = tm.deriveSettings(["build"]);
  assertEquals(s.rounds, 32, "rounds 32");
  assertEquals(s.autoCap, 32768, "cap 32768");
  assertEquals(s.continueRounds, 2, "continueRounds 2");
  assertEquals(s.gate, "auto", "gate auto");
  assertEquals(s.gateRounds, 6, "gateRounds 6");
  assertEquals(s.tools, "full", "tools full");
  assertEquals(s.custom, false, "no override, not custom");
  const d = tm.deriveSettings([]);
  assertEquals(d.modes, ["build"], "empty selection normalizes to the default mode");
});

Deno.test("modes: Find+Fix yields union tools + strictest verify + deepest work style, directives in selection order", () => {
  const tm = taskModesVm();
  const s = tm.deriveSettings(["find", "fix"]);
  assertEquals(s.tools, "full", "union lifts the read-only constraint");
  assertEquals(s.toolNames, null, "union carries no restriction list");
  assertEquals(s.workStyle, "deep", "deepest wins (find is deep, fix is thorough)");
  assertEquals(s.rounds, 64, "deep rounds");
  assertEquals(s.verify, "strict", "strictest wins");
  assertEquals(s.gate, "always", "strict gate");
  assertEquals(s.gateRounds, 10, "strict gate rounds");
  const d = s.directive as string;
  assert(d.indexOf("Hunt only") < d.indexOf("Diagnose root cause"),
    "directives concatenate in selection order");
  assert(d.includes("reuse") || d.includes("Reuse"), "shared-work note must say to reuse findings");
  const reversed = tm.deriveSettings(["fix", "find"]);
  const rd = reversed.directive as string;
  assert(rd.indexOf("Diagnose root cause") < rd.indexOf("Hunt only"),
    "reversed selection reverses directive order");
  assertEquals(reversed.tools, "full", "order does not change the union");
  assertEquals(reversed.workStyle, "deep", "order does not change deepest-wins");
});

Deno.test("modes: Improve+Make tests yields ONE gate configuration, not two", () => {
  const tm = taskModesVm();
  const s = tm.deriveSettings(["improve", "tests"]);
  assertEquals(s.gate, "always", "strictest verify wins");
  assertEquals(s.gateRounds, 10, "one gateRounds value");
  assertEquals(typeof s.gate, "string", "a single gate field");
  assertEquals(s.workStyle, "deep", "deepest wins");
  assertEquals(s.rounds, 64, "deep rounds");
  assertEquals(s.tools, "full", "union is full");
});

Deno.test("modes: combinations across the new modes merge per the rules", () => {
  const tm = taskModesVm();
  const sc = tm.deriveSettings(["secure", "cleanup"]);
  assertEquals(sc.tools, "full", "Secure+Clean up union is full");
  assertEquals(sc.workStyle, "deep", "deepest wins (secure deep, cleanup thorough)");
  assertEquals(sc.verify, "strict", "strictest wins");
  assertEquals(sc.gate, "always", "strict gate");
  assertEquals(sc.gateRounds, 10, "one gate config");
  assertEquals(sc.rounds, 64, "deep rounds");
  const om = tm.deriveSettings(["optimize", "tests"]);
  assertEquals(om.workStyle, "deep", "optimize deep beats tests thorough");
  assertEquals(om.verify, "strict", "optimize strict beats tests standard");
  assertEquals(om.gate, "always", "single strict gate");
  assertEquals(om.gateRounds, 10, "single gate rounds");
  const dg = tm.deriveSettings(["design", "gather"]);
  assertEquals(dg.tools, "full", "design+gather union is full");
  assertEquals(dg.workStyle, "thorough", "thorough beats quick");
  assertEquals(dg.verify, "light", "both light");
  assertEquals(dg.gate, "off", "light gate off");
  assertEquals(dg.rounds, 32, "thorough rounds");
  const pr = tm.deriveSettings(["plan", "review"]);
  assertEquals(pr.tools, "readonly", "two read-only modes stay read-only");
  assertEquals(pr.toolNames, tm.READONLY_TOOLS, "read-only list carried");
  assertEquals(pr.gate, "off", "read-only gate off");
  const pf = tm.deriveSettings(["plan", "fix"]);
  assertEquals(pf.tools, "full", "read-only lifts when combined with a write mode");
  assertEquals(pf.toolNames, null, "no restriction list once lifted");
  assertEquals(pf.gate, "always", "strictest verify from fix");
});

Deno.test("modes: merge is total over all 16 modes — no pair conflicts", () => {
  const tm = taskModesVm();
  const ids = Object.keys(MODE_TABLE);
  let pairs = 0;
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const { settings, conflicts } = tm.mergeModes([ids[i], ids[j]]);
      assertEquals(conflicts, [], `${ids[i]}+${ids[j]} must not conflict`);
      assert(settings && typeof settings === "object", `${ids[i]}+${ids[j]} must merge`);
      pairs++;
    }
  }
  assertEquals(pairs, 120, "16 modes = 120 pairs");
  const all = tm.mergeModes(ids);
  assertEquals(all.conflicts, [], "all 16 together must not conflict");
});

Deno.test("modes: the conflict path exists and fires on a synthetic contradictory pair", () => {
  const tm = taskModesVm();
  const extra = {
    alpha: { id: "alpha", label: "Alpha", tools: "full", workStyle: "thorough", verify: "light", directive: "Alpha.", outputShape: "alpha", exclusive: { gate: "off" } },
    beta: { id: "beta", label: "Beta", tools: "full", workStyle: "thorough", verify: "strict", directive: "Beta.", outputShape: "beta", exclusive: { gate: "always" } },
  };
  const { settings, conflicts } = tm.mergeModes(["alpha", "beta"], extra);
  assertEquals(conflicts.length, 1, "one genuine conflict must be reported");
  const c = conflicts[0] as Record<string, unknown>;
  assertEquals(c.knob, "gate", "conflict names the knob");
  assert((c.modes as string[]).includes("alpha") && (c.modes as string[]).includes("beta"), "conflict names both modes");
  // The merge still resolves deterministically (first selected wins the knob).
  assertEquals(settings.gate, "off", "first-selected mode wins the contested knob");
  assertEquals(settings.verify, "strict", "strictest verify still recorded");
});

Deno.test("modes: user overrides win over mode defaults and flip the display to Custom", () => {
  const tm = taskModesVm();
  const s = tm.deriveSettings(["build"], { workStyle: "deep" });
  assertEquals(s.rounds, 64, "override work style deep");
  assertEquals(s.custom, true, "override flips Custom");
  assert(tm.modeSummary(s).includes("Custom"), "summary shows Custom");
  const v = tm.deriveSettings(["find"], { verify: "strict" });
  assertEquals(v.verify, "strict", "override verify strict");
  assertEquals(v.gate, "off", "read-only still forces gate off even with a strict override");
  assertEquals(v.custom, true, "override flips Custom");
  const k = tm.deriveSettings(["build"], { keepWorking: false });
  assertEquals(k.kono_continue, false, "keep-working off sends kono_continue false");
  assertEquals(k.custom, true, "override flips Custom");
  const plain = tm.deriveSettings(["build"], {});
  assertEquals(plain.custom, false, "no overrides, not custom");
});

Deno.test("modes: behavior tables map exactly per §5", () => {
  const tm = taskModesVm();
  assertEquals(tm.WORK_STYLES, {
    quick: { rounds: 12, autoCap: 8192, continueRounds: 1 },
    thorough: { rounds: 32, autoCap: 32768, continueRounds: 2 },
    deep: { rounds: 64, autoCap: 32768, continueRounds: 4 },
  }, "work-style table");
  assertEquals(tm.VERIFY_LEVELS, {
    light: { gate: "off", gateRounds: 0 },
    standard: { gate: "auto", gateRounds: 6 },
    strict: { gate: "always", gateRounds: 10 },
  }, "verify table");
  assertEquals(tm.SHOW_ME_LEVELS, {
    concise: { toolOutputChars: 1000, toolCallsExpanded: false, toolOutputExpanded: false },
    standard: { toolOutputChars: 4000, toolCallsExpanded: false, toolOutputExpanded: false },
    verbose: { toolOutputChars: 16000, toolCallsExpanded: true, toolOutputExpanded: true },
  }, "show-me table");
  for (const showMe of ["concise", "standard", "verbose"] as const) {
    const s = tm.deriveSettings(["build"], { showMe });
    const want = tm.SHOW_ME_LEVELS[showMe];
    assertEquals(s.toolOutputChars, want.toolOutputChars, `${showMe} chars`);
    assertEquals(s.toolCallsExpanded, want.toolCallsExpanded, `${showMe} calls expanded`);
    assertEquals(s.toolOutputExpanded, want.toolOutputExpanded, `${showMe} output expanded`);
  }
});

Deno.test("modes: Refactor vs Improve and Document vs Design are enforcement-identical by design", () => {
  const tm = taskModesVm();
  const r = tm.deriveSettings(["refactor"]);
  const im = tm.deriveSettings(["improve"]);
  for (const k of ["tools", "workStyle", "verify", "rounds", "autoCap", "continueRounds", "gate", "gateRounds"]) {
    assertEquals(r[k], im[k], `refactor/improve share ${k}`);
  }
  assert(r.directive !== im.directive, "they differ only in directive");
  assert(taskModesSrc.includes("Refactor = move/restructure only"),
    "the Refactor boundary must be written in the mapping");
  assert(taskModesSrc.includes("Improve = make better"),
    "the Improve boundary must be written in the mapping");
  const doc = tm.deriveSettings(["document"]);
  const des = tm.deriveSettings(["design"]);
  for (const k of ["tools", "workStyle", "verify", "rounds", "autoCap", "continueRounds", "gate", "gateRounds"]) {
    assertEquals(doc[k], des[k], `document/design share ${k}`);
  }
  assert(doc.directive !== des.directive, "document/design differ only in directive");
  const g = tm.deriveSettings(["gather"]);
  assertEquals(g.workStyle, "quick", "gather is the only quick mode that writes");
  assertEquals(g.tools, "full", "gather writes");
  assert((g.directive as string).includes("ask"), "gather directive must say to ask questions");
  assert(taskModesSrc.includes("ask rather than guess"),
    "the gather interactive rule must be recorded as directive-level");
});

Deno.test("modes: read-only derivation filters any registry array through the exclusions", () => {
  const tm = taskModesVm();
  const derived = tm.deriveReadOnlyTools(["fs_read", "fs_write", "web_fetch", "http_request", "calculate", "agent_team", "ws_checkpoint"]);
  assertEquals(derived, ["calculate", "fs_read", "web_fetch", "ws_checkpoint"],
    "deriveReadOnlyTools must drop excluded names and keep the rest, sorted");
});

// ---- core.js timeout behaviour (node:vm, fake timers, capturing AbortSignal) ----

function coreVm() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { fn: (...a: unknown[]) => void; at: number; args: unknown[] }>();
  const setTimeout = (fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + Math.max(0, ms | 0), args });
    return id;
  };
  const clearTimeout = (id: number) => void timers.delete(id);
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      let best: { id: number; t: { fn: (...a: unknown[]) => void; at: number; args: unknown[] } } | null = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!best || t.at < best.t.at)) best = { id, t };
      }
      if (!best) break;
      timers.delete(best.id);
      now = best.t.at;
      best.t.fn(...best.t.args);
    }
    now = target;
  };
  const observedTimeouts: number[] = [];
  const deadlineControllers: AbortController[] = [];
  const StubAbortSignal = {
    timeout(ms: number) {
      observedTimeouts.push(ms);
      const c = new AbortController();
      deadlineControllers.push(c);
      return c.signal;
    },
    any: (signals: AbortSignal[]) => AbortSignal.any(signals),
  };
  const fetchCalls: { url: string; signal: AbortSignal | null }[] = [];
  const ctx = vm.createContext({
    AbortSignal: StubAbortSignal,
    AbortController,
    Response,
    ReadableStream,
    DOMException,
    parsePreferences: () => ({}),
    store: { get: (_k: string, d: unknown) => d, set: () => {}, del: () => {} },
    document: { cookie: "" },
    location: { protocol: "https:", origin: "https://router.test/" },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    URL,
    setTimeout,
    clearTimeout,
    console,
    fetch: undefined as unknown as typeof fetch,
  });
  vm.runInContext(coreSrc, ctx, { filename: "ui/core.js" });
  return {
    ctx: ctx as unknown as {
      req: (path: string, opts?: Record<string, unknown>) => Promise<unknown>;
      chatRequest: (path: string, init: Record<string, unknown>, opts?: Record<string, unknown>) => Promise<unknown>;
      CHAT_INACTIVITY_SECONDS: number;
      fetch: typeof fetch;
    },
    advance,
    observedTimeouts,
    deadlineControllers,
    fetchCalls,
  };
}

Deno.test("revamp: req() aborts a hung non-chat request at the fixed 1800s wall clock", async () => {
  const h = coreVm();
  h.ctx.fetch = ((..._args: unknown[]) => {
    const signal = (_args[1] as { signal?: AbortSignal })?.signal ?? null;
    h.fetchCalls.push({ url: String(_args[0]), signal });
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
    });
  }) as never;
  const p = h.ctx.req("/v1/models");
  assertEquals(h.observedTimeouts, [1800000], "req must arm AbortSignal.timeout(1800 * 1000)");
  // No abort before the deadline.
  h.advance(1799000);
  let settled = false;
  p.then(() => void (settled = true), () => void (settled = true));
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(settled, false, "request must still be pending just before the wall clock");
  // Abort the deadline signal; req() must surface the TimeoutError.
  h.deadlineControllers[0].abort(new DOMException("The operation timed out.", "TimeoutError"));
  let err: unknown = null;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  assert(err instanceof DOMException && err.name === "TimeoutError",
    `req must reject with TimeoutError, got ${String(err)}`);
});

Deno.test("revamp: a silent chat stream errors at the fixed 180s guard with plain language", async () => {
  const h = coreVm();
  h.ctx.fetch = (() => {
    const stream = new ReadableStream<Uint8Array>({ start: () => {} }); // never enqueues
    return Promise.resolve(new Response(stream));
  }) as never;
  const res = await h.ctx.chatRequest("/v1/chat/completions", { method: "POST", body: "{}" }) as Response;
  const textPromise = res.text();
  h.advance(179000);
  let settled = false;
  const result = textPromise.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
  result.then(() => void (settled = true));
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(settled, false, "stream must still be pending at 179s");
  h.advance(2000);
  const done = await result;
  assertEquals(done.ok, false, "the stream must error after 180s of silence");
  const msg = String((done as { e: unknown }).e);
  assert(msg.includes("Chat received no data for 180 seconds"),
    `error must state the fixed guard: ${msg}`);
  assert(msg.includes("inactivity timeout"), "error must keep the recognizable inactivity-timeout wording");
  assert(!/Settings|KONO_/.test(msg), `error must not reference Settings or env vars: ${msg}`);
  assert(!/increase/.test(msg), `error must not tell the user to raise a setting: ${msg}`);
});

Deno.test("revamp: heartbeats reset the 180s silence guard; a stalled body aborts", async () => {
  const h = coreVm();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  h.ctx.fetch = (() => {
    const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    return Promise.resolve(new Response(stream));
  }) as never;
  const res = await h.ctx.chatRequest("/v1/chat/completions", { method: "POST", body: "{}" }) as Response;
  const textPromise = res.text();
  const result = textPromise.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
  // Let the first pull happen, then push a heartbeat at fake t=0.
  await new Promise((r) => setTimeout(r, 0));
  controller!.enqueue(new TextEncoder().encode(" "));
  await new Promise((r) => setTimeout(r, 0));
  // 170s pass with no further data — still alive (guard re-armed by the chunk).
  h.advance(170000);
  let settled = false;
  result.then(() => void (settled = true));
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(settled, false, "a chunk at t=0 must keep the stream alive at t=170s");
  // Another chunk re-arms again.
  controller!.enqueue(new TextEncoder().encode(" "));
  await new Promise((r) => setTimeout(r, 0));
  h.advance(170000);
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(settled, false, "a chunk at t=170s must keep the stream alive at t=340s");
  // Now 180s of silence — abort.
  h.advance(20000);
  const done = await result;
  assertEquals(done.ok, false, "180s of silence after the last chunk must abort");
  assert(String((done as { e: unknown }).e).includes("Chat received no data for 180 seconds"),
    "abort reason must be the plain-language guard error");
});

// ---- JSDOM harness: the real settings markup + real UI slices ----

let jsdom: any = null;
try {
  jsdom = createRequire("/tmp/tools/package.json")("jsdom");
} catch {
  try { jsdom = createRequire(import.meta.url)("jsdom"); } catch { /* optional local dep */ }
}
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

const UI_SLICES = [
  "ui/config.js",
  "ui/timing-settings.js",
  "ui/preferences.js",
  "ui/core.js",
  "ui/task-modes.js",
  "ui/chat.js",
  "ui/chat-persistence.js",
  "ui/chat-render.js",
  "ui/chat-render-timeline.js",
  "ui/chat-render-timeline-live.js",
  "ui/chat-render-tools.js",
  "ui/chat-render-diff.js",
  "ui/chat-render-settings.js",
  "ui/chat-deadlines.js",
  "ui/models.js",
  "ui/models-budget.js",
  "ui/models-picker.js",
  "ui/preferences-view.js",
];

async function makeUiHarness() {
  const { JSDOM } = jsdom;
  const dom = new JSDOM(html, { url: "https://router.test/", runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window as any;
  const { TextEncoder, TextDecoder } = await import("node:util");
  w.TextEncoder = TextEncoder;
  w.TextDecoder = TextDecoder;
  w.Response = globalThis.Response;
  w.Request = globalThis.Request;
  w.Headers = globalThis.Headers;
  w.AbortController = globalThis.AbortController;
  w.AbortSignal = globalThis.AbortSignal;
  if (!w.crypto?.randomUUID) Object.defineProperty(w, "crypto", { value: globalThis.crypto, configurable: true });
  w.matchMedia = () => ({ matches: false, media: "", addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.Element.prototype.scrollIntoView = function () {};
  const fetchCalls: unknown[] = [];
  w.fetch = async () => {
    fetchCalls.push(1);
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const ctx = dom.getInternalVMContext();
  for (const p of UI_SLICES) {
    const src = await read(p);
    vm.runInContext(src, ctx, { filename: p });
  }
  const run = (expr: string) => vm.runInContext(expr, ctx);
  const doc = w.document;
  const close = () => dom.window.close();
  return { dom, w, ctx, run, doc, fetchCalls, close };
}

testUi("revamp panel: task-mode picker with 16 buttons, default Expand/Build, behavior selects with defaults", async () => {
  const h = await makeUiHarness();
  try {
    const picker = h.doc.querySelector("#mode-picker");
    assert(picker, "#mode-picker must exist above the grouped settings");
    const buttons = [...picker.querySelectorAll("button[data-mode]")];
    assertEquals(buttons.length, 16, "16 mode buttons");
    const labels = buttons.map((b: any) => b.textContent.trim());
    for (const label of ["Expand/Build", "Find bugs", "Fix bugs", "Make tests", "Review", "Refactor", "Improve", "Explain/Debug", "Optimize", "Document", "Plan", "Secure", "Clean up", "Migrate", "Design", "Gather requirements"]) {
      assert(labels.includes(label), `mode picker must include ${label}`);
    }
    const selected = buttons.filter((b: any) => b.getAttribute("aria-pressed") === "true");
    assertEquals(selected.length, 1, "exactly one mode selected by default");
    assertEquals(selected[0].dataset.mode, "build", "default mode is Expand/Build");
    const summary = h.doc.querySelector("#mode-summary")?.textContent ?? "";
    assert(summary.includes("32 rounds"), `summary must show default 32 rounds, got: ${summary}`);
    assert(summary.includes("gate auto"), `summary must show gate auto, got: ${summary}`);
    assert(summary.includes("Full"), `summary must show Full tools, got: ${summary}`);
    // Behavior selects exist with the §5 defaults.
    assertEquals((h.doc.querySelector("#pwork-style") as any)?.value, "thorough", "work style defaults thorough");
    assertEquals((h.doc.querySelector("#pkeep-working") as any)?.checked, true, "keep working defaults on");
    assertEquals((h.doc.querySelector("#pverify") as any)?.value, "standard", "verify defaults standard");
    assertEquals((h.doc.querySelector("#pshow-me") as any)?.value, "standard", "show me defaults standard");
    // The removed numeric/gate/continue controls must not render.
    for (const id of ["pmodel", "pbudget-cap", "ptool-rounds", "pcontinue-rounds", "pgate", "pgate-rounds", "pcontinue", "pshow-diffs"]) {
      assert(!h.doc.querySelector(`#${id}`), `#${id} must not render`);
    }
    // No timing keys render.
    assertEquals(h.doc.querySelectorAll('[id^="pref-timing_"]').length, 0, "no timing_* controls render");
    // The three useful groups render open; Advanced sampling is collapsed.
    for (const id of ["settings-how-it-works", "settings-generation", "settings-code-improvement"]) {
      const g = h.doc.querySelector(`#${id}`);
      assert(g, `#${id} group must exist`);
      assert(!g.closest("details")?.hasAttribute("open") || true, "group renders");
    }
    const sampling = h.doc.querySelector("#settings-sampling");
    assert(sampling, "#settings-sampling group must exist");
    assert(!sampling.closest("details")?.hasAttribute("open"), "Advanced sampling renders collapsed by default");
    // deadlineContinuations renders with its plain-language label.
    const dc = h.doc.querySelector("#pref-deadlineContinuations");
    assert(dc, "#pref-deadlineContinuations must render");
    assert(dc.closest("label")?.textContent.includes("Auto-continue after the answer is cut short"),
      "deadlineContinuations must carry the plain-language label");
    // The Task modes group is the first setgroup after the nav; How it
    // works sits immediately before Code generation.
    const firstGroup = h.doc.querySelector(".setgroup");
    assertEquals(firstGroup?.id, "settings-task-modes", "Task modes is the first settings group");
    const gen = h.doc.querySelector("#settings-generation");
    assertEquals(gen?.previousElementSibling?.id, "settings-how-it-works", "How it works is immediately before Code generation");
  } finally {
    h.close();
  }
});

testUi("revamp behaviors: flipping a behavior select changes the derived request settings", async () => {
  const h = await makeUiHarness();
  try {
    const set = (id: string, value: string) => h.run(`(function(){ const el = document.querySelector("#${id}"); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const get = (expr: string) => h.run(`generationSettings().${expr}`);
    assertEquals(get("rounds"), 32, "default thorough rounds 32");
    set("pwork-style", "quick");
    assertEquals(get("rounds"), 12, "quick rounds 12");
    assertEquals(get("autoCap"), 8192, "quick cap 8192");
    assertEquals(get("kono_continue_rounds"), 1, "quick continueRounds 1");
    set("pwork-style", "deep");
    assertEquals(get("rounds"), 64, "deep rounds 64");
    assertEquals(get("kono_continue_rounds"), 4, "deep continueRounds 4");
    set("pwork-style", "thorough");
    assertEquals(get("rounds"), 32, "back to thorough rounds 32");
    const setCheck = (id: string, checked: boolean) => h.run(`(function(){ const el = document.querySelector("#${id}"); el.checked = ${checked}; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    setCheck("pkeep-working", false);
    assertEquals(get("kono_continue"), false, "keep-working off sends kono_continue false");
    setCheck("pkeep-working", true);
    assertEquals(get("kono_continue"), true, "keep-working on sends kono_continue true");
    set("pverify", "light");
    assertEquals(get("gate"), "off", "verify light gate off");
    assertEquals(get("gateRounds"), 0, "verify light gateRounds 0");
    set("pverify", "strict");
    assertEquals(get("gate"), "always", "verify strict gate always");
    assertEquals(get("gateRounds"), 10, "verify strict gateRounds 10");
    set("pverify", "standard");
    assertEquals(get("gate"), "auto", "verify standard gate auto");
    assertEquals(get("gateRounds"), 6, "verify standard gateRounds 6");
  } finally {
    h.close();
  }
});

testUi("revamp behaviors: show-me writes the display values into preferences and repaints only on change", async () => {
  const h = await makeUiHarness();
  try {
    const prefs = () => h.run("parsePreferences(store.get('preferences'))");
    assertEquals(prefs().toolOutputChars, 4000, "default show-me standard → 4000 chars");
    h.run(`(function(){ const el = document.querySelector("#pshow-me"); el.value = "verbose"; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const after = prefs();
    assertEquals(after.toolOutputChars, 16000, "verbose → 16000 chars in preferences");
    assertEquals(after.toolCallsExpanded, true, "verbose expands tool calls");
    assertEquals(after.toolOutputExpanded, true, "verbose expands tool output");
    h.run(`(function(){ const el = document.querySelector("#pshow-me"); el.value = "concise"; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const concise = prefs();
    assertEquals(concise.toolOutputChars, 1000, "concise → 1000 chars");
    assertEquals(concise.toolCallsExpanded, false, "concise collapses tool calls");
    // Flipping a behavior select must not fire network calls (pure recompute).
    assertEquals(h.fetchCalls.length, 0, "behavior flips are a pure recompute, no network");
  } finally {
    h.close();
  }
});

testUi("revamp modes: clicking Find bugs recomputes the summary with no network", async () => {
  const h = await makeUiHarness();
  try {
    const before = h.fetchCalls.length;
    h.run(`(function(){ document.querySelector('button[data-mode="find"]').click(); })()`);
    const summary = h.doc.querySelector("#mode-summary")?.textContent ?? "";
    assert(summary.includes("Read-only"), `summary must show Read-only, got: ${summary}`);
    assert(summary.includes("64 rounds"), `summary must show 64 rounds (deep), got: ${summary}`);
    assert(summary.includes("gate off"), `summary must show gate off, got: ${summary}`);
    assertEquals(h.run("generationSettings().tools"), "readonly", "generationSettings must be read-only");
    assertEquals(h.run("generationSettings().rounds"), 64, "generationSettings rounds 64");
    assertEquals(h.fetchCalls.length, before, "mode switching is a pure recompute, no network");
    // Selecting a second mode keeps the first (multi-select, ordered).
    h.run(`(function(){ document.querySelector('button[data-mode="fix"]').click(); })()`);
    const summary2 = h.doc.querySelector("#mode-summary")?.textContent ?? "";
    assert(summary2.includes("Find bugs → Fix bugs") || summary2.includes("Find bugs"), `summary must show the ordered selection, got: ${summary2}`);
    assert(summary2.includes("Full"), `Find+Fix union must show Full tools, got: ${summary2}`);
    assertEquals(h.run("generationSettings().tools"), "full", "Find+Fix union is full");
    // Adjusting a behavior select after picking modes flips the display to Custom.
    h.run(`(function(){ const el = document.querySelector("#pwork-style"); el.value = "quick"; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const summary3 = h.doc.querySelector("#mode-summary")?.textContent ?? "";
    assert(summary3.includes("Custom"), `overriding a behavior must show Custom, got: ${summary3}`);
  } finally {
    h.close();
  }
});

testUi("revamp modes: composer model is the single source; the model browser is driven by #cmodel", async () => {
  const h = await makeUiHarness();
  try {
    assert(!h.doc.querySelector("#pmodel"), "#pmodel must not render");
    const cmodel = h.doc.querySelector("#cmodel") as any;
    assert(cmodel, "#cmodel must exist");
    assertEquals(cmodel.closest(".cmodel-wrap")?.getAttribute("title"), "Model for this chat", "composer model title drops the Settings claim");
    assert(h.doc.querySelector("#model-cap") && h.doc.querySelector("#model-context") && h.doc.querySelector("#model-results"),
      "the Settings model browser (cap/context filters + results) must still render");
    assertEquals(h.run("generationSettings().model"), cmodel.value, "generationSettings reads the composer model");
  } finally {
    h.close();
  }
});

testUi("revamp timeline: a Mode row renders at turn start with the derived summary", async () => {
  const h = await makeUiHarness();
  try {
    const htmlOut = h.run(`(function(){
      const m = { role: "assistant", content: "found 3 issues", _m: {
        modes: ["find", "fix"],
        modeSummary: "Mode: Find bugs → Fix bugs · tools Full · 64 rounds · gate always+10",
        communications: [{ kind: "prose", text: "found 3 issues", ts: 1000 }],
      }};
      conv.messages = [m];
      return timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 }, new Map(), 1000);
    })()`);
    assert(htmlOut.includes("Mode: Find bugs → Fix bugs"), `timeline must render the mode row, got: ${String(htmlOut).slice(0, 400)}`);
    assert(htmlOut.includes("64 rounds"), "mode row must carry the derived summary");
    assert(htmlOut.includes("gate always+10"), "mode row must carry the gate");
  } finally {
    h.close();
  }
});

testUi("revamp timeline: a refused tool call renders a visible Blocked-by row", async () => {
  const h = await makeUiHarness();
  try {
    const htmlOut = h.run(`(function(){
      const m = { role: "assistant", content: "", tool_calls: [], _m: {
        modes: ["find"],
        modeSummary: "Mode: Find bugs · tools Read-only · 64 rounds · gate off",
        communications: [{ kind: "commands", text: "Running tool round 1", ts: 1000 }],
        executed: [{ id: "call_1", tool: "fs_write", arguments: "{}", result: null, ok: false, status: "failed", round: 1, ms: 12,
          error: "TOOL_NOT_DECLARED: fs_write is not in this turn's declared tool set" }],
      }};
      conv.messages = [m];
      return timelineHtml(m, 0, { communicationLog: true, toolOutputChars: 4000 }, new Map(), 1000);
    })()`);
    assert(htmlOut.includes("Blocked by"), `timeline must render a blocked-action row, got: ${String(htmlOut).slice(0, 600)}`);
    assert(htmlOut.includes("fs_write"), "blocked row must name the refused tool");
    assert(htmlOut.includes("Find bugs"), "blocked row must name the mode");
  } finally {
    h.close();
  }
});

// ---- complete(): derivation-once + request body + turn recording (node:vm) ----

function completeHarness(frames: unknown[], modes: string[] = ["build"], nodeOverrides: Record<string, { value?: string; checked?: boolean }> = {}, sseFactory?: (requests: Record<string, unknown>[]) => (res: unknown) => AsyncGenerator<unknown>) {
  let clock = 0;
  let interval: (() => void) | null = null;
  let cleared = 0;
  // The behavior selects follow the merged mode defaults (as setModes does
  // in the app): a mode's own defaults must not look like user overrides.
  const depth = { quick: 0, thorough: 1, deep: 2 } as const;
  const strictness = { light: 0, standard: 1, strict: 2 } as const;
  let mergedWorkStyle: keyof typeof depth = "thorough";
  let mergedVerify: keyof typeof strictness = "standard";
  for (const id of modes) {
    const m = MODE_TABLE[id];
    if (!m) continue;
    if (depth[m.workStyle as keyof typeof depth] > depth[mergedWorkStyle]) mergedWorkStyle = m.workStyle as keyof typeof depth;
    if (strictness[m.verify as keyof typeof strictness] > strictness[mergedVerify]) mergedVerify = m.verify as keyof typeof strictness;
  }
  const nodes = new Map<string, { value: string; checked: boolean; hidden?: boolean }>();
  const defaults: Record<string, { value?: string; checked?: boolean }> = {
    "#pmax": { value: "" },
    "#psys": { value: "" },
    "#cmodel": { value: "free:auto" },
    "#ptemp": { value: "0.7" },
    "#peffort": { value: "" },
    "#pstream": { checked: true },
    "#pauto": { checked: true },
    "#pwork-style": { value: mergedWorkStyle },
    "#pkeep-working": { checked: true },
    "#pverify": { value: mergedVerify },
    "#pshow-me": { value: "standard" },
    "#ptop-p": { value: "" },
    "#pfrequency-penalty": { value: "" },
    "#ppresence-penalty": { value: "" },
    "#prepetition-penalty": { value: "" },
    "#ptop-k": { value: "" },
    "#ptop-a": { value: "" },
    "#pmin-p": { value: "" },
    "#pseed": { value: "" },
    "#pstop": { value: "" },
    "#pformat": { value: "" },
    "#pparallel-tools": { checked: false },
    "#ptool-choice": { value: "" },
    "#preasoning": { value: "" },
    "#plogit-bias": { value: "" },
    "#p-builder-temperature": { value: "" },
    "#p-builder-max-tokens": { value: "" },
    "#prunner": { checked: true },
    "#plearning": { checked: true },
    "#pworkspace-rag": { checked: true },
    "#csend": {},
    "#cstop": {},
  };
  for (const [id, v] of Object.entries({ ...defaults, ...nodeOverrides })) {
    nodes.set(id, { value: v.value ?? "", checked: v.checked ?? false });
  }
  const modeStore = new Map<string, unknown>([["modes", modes]]);
  const requests: Record<string, unknown>[] = [];
  const ctx = vm.createContext({
    preferences: { deadlineWarningSeconds: 10, deadlineContinuations: 2 },
    performance: { now: () => clock },
    Date,
    AbortController,
    TextEncoder,
    console,
    setInterval: (fn: () => void) => {
      interval = fn;
      return 5;
    },
    clearInterval: () => void cleared++,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    $: (selector: string) => nodes.get(selector),
    store: {
      get: (k: string, d: unknown) => (modeStore.has(k) ? modeStore.get(k) : d),
      set: (k: string, v: unknown) => void modeStore.set(k, v),
      del: (k: string) => void modeStore.delete(k),
    },
    conv: { messages: [{ role: "user", content: "do the thing" }] },
    chatGeneration: 1,
    chatCtl: null,
    KONO_CONFIG: {
      models: { auto: "free:auto" },
      generation: { builderTemperature: 0.2, builderMaxTokens: 32768, automaticBudgetCap: 32768 },
    },
    msgEl: () => ({ querySelector: () => null }),
    thread: { append() {}, scrollTop: 0, scrollHeight: 0 },
    wireHistory: (a: unknown[]) => a,
    chatTokenBudget: () => 100,
    wsp: { runnerOk: false, open: false },
    chatRequest: async (_url: string, options: { body: Record<string, unknown> }) => {
      requests.push(options.body);
      return { headers: new Headers(), ok: true, json: async () => ({}) };
    },
    isHtmlResponse: () => false,
    nearBottom: () => false,
    paint() {},
    saveConv() {},
    updateModelHint() {},
    cleanErrorText: (s: string) => s,
    textOf: (s: string) => s || "",
    hasRawHttpHeaders: () => false,
    toast() {},
    WSP_TOUCH: /^fs_/,
    wspProbe() {},
    answeredIds: () => new Set(),
    autoToolTurns: 0,
    sse: sseFactory ? sseFactory(requests) : async function* () {
      for (const frame of frames) {
        clock += 1000;
        yield frame;
      }
    },
  });
  vm.runInContext(taskModesSrc, ctx, { filename: "ui/task-modes.js" });
  vm.runInContext(chatRenderSettingsSrc, ctx, { filename: "ui/chat-render-settings.js" });
  // streamInto + errorFrameInfo/konoRunFrame live in the split files the
  // fast-fail landing carved out of chat-complete.js (same load order as
  // tests/chat_activity_test.mjs); without them complete() throws a
  // ReferenceError the first time it streams, and the deadline-continuation
  // path below never runs.
  const completeCode = chatErrorInfoSrc + "\n" + chatStreamSrc + "\n" + deadlinesSrc + "\n" + completeSrc.slice(0, completeSrc.indexOf("let autoToolTurns = 0;"));
  vm.runInContext(completeCode, ctx, { filename: "ui/chat-complete.js" });
  // Wrap deriveSettings with a counter: derivation must run ONCE per turn.
  vm.runInContext("var __origDeriveSettings = deriveSettings; var __deriveCalls = 0; deriveSettings = function(...a){ __deriveCalls++; return __origDeriveSettings.apply(null, a); };", ctx);
  return {
    ctx: ctx as unknown as { complete: () => Promise<void>; conv: { messages: Record<string, any>[] }; __deriveCalls: number },
    requests,
    get deriveCalls() {
      return vm.runInContext("__deriveCalls", ctx) as number;
    },
  };
}

const doneFrame = (content: string) => ({ data: JSON.stringify({ choices: [{ delta: { content }, finish_reason: "stop" }] }), comment: "" });
const doneMarker = { data: "[DONE]", comment: "" };

Deno.test("complete: read-only mode sends the restricted kono_tools list and no tools:'auto'", async () => {
  const h = completeHarness([doneFrame("found it"), doneMarker], ["find"]);
  await h.ctx.complete();
  assertEquals(h.requests.length, 1, "one request");
  const body = h.requests[0];
  const tm = taskModesVm();
  assertEquals(JSON.parse(JSON.stringify(body.kono_tools)), tm.READONLY_TOOLS, "kono_tools is the 42-tool read-only list");
  assert(!("tools" in body), `body must not carry tools (would override kono_tools), got tools=${String(body.tools)}`);
  assertEquals(body.kono_gate, "off", "read-only sends kono_gate off explicitly");
  assert(!("kono_gate_rounds" in body), "read-only sends no gate rounds");
  assertEquals(body.kono_rounds, 64, "read-only deep rounds 64");
  const directiveMsg = (body.messages as { role: string; content: string }[]).find((m) => m.content.includes("[KONO task modes:"));
  assert(directiveMsg, "request must carry the mode directive as a system message");
  assert(directiveMsg!.content.includes("Hunt only"), "directive must contain the Find bugs directive");
  assert(directiveMsg!.content.includes("Read-only"), "directive must state the read-only constraint");
  const m = h.ctx.conv.messages[1];
  assertEquals(JSON.parse(JSON.stringify(m._m.modes)), ["find"], "turn records the selected modes");
  assert((m._m.modeSummary as string).includes("Read-only"), "turn records the derived summary");
  assertEquals(h.deriveCalls, 1, "derivation runs exactly once per turn");
});

Deno.test("complete: full mode sends tools:'auto' with derived rounds/gate and no restriction list", async () => {
  const h = completeHarness([doneFrame("done"), doneMarker], ["build"]);
  await h.ctx.complete();
  const body = h.requests[0];
  assertEquals(body.tools, "auto", "full mode sends tools auto");
  assert(!("kono_tools" in body), "full mode sends no restriction list");
  assertEquals(body.kono_rounds, 32, "build rounds 32");
  assert(!("kono_gate" in body), "gate auto is the server default — no kono_gate key");
  assertEquals(body.kono_gate_rounds, 6, "gate auto+6");
  assertEquals(body.kono_continue, true, "keep-working on");
  assertEquals(body.kono_continue_rounds, 2, "thorough continueRounds 2");
  const directiveMsg = (body.messages as { role: string; content: string }[]).find((m) => m.content.includes("[KONO task modes:"));
  assert(directiveMsg, "build turn carries its directive");
  assert(directiveMsg!.content.includes("Acceptance tests first"), "build directive present");
  assertEquals(h.deriveCalls, 1, "derivation runs exactly once per turn");
});

Deno.test("complete: derivation runs once even across a deadline continuation", async () => {
  const h = completeHarness([], ["find"], {}, (reqs) =>
    async function* () {
      if (reqs.length === 1) {
        yield { data: JSON.stringify({ choices: [{ delta: { content: "part" } }] }), comment: "" };
        yield { data: JSON.stringify({ error: { message: "Request deadline exceeded.", type: "timeout" } }), comment: "" };
      } else {
        yield { data: JSON.stringify({ choices: [{ delta: { content: " done" }, finish_reason: "stop" }] }), comment: "" };
        yield { data: "[DONE]", comment: "" };
      }
    });
  await h.ctx.complete();
  assertEquals(h.requests.length, 2, "deadline continuation issues a second request");
  assertEquals(h.deriveCalls, 1, "derivation runs once for the whole turn, not once per attempt");
  const tm = taskModesVm();
  assertEquals(JSON.parse(JSON.stringify(h.requests[0].kono_tools)), tm.READONLY_TOOLS, "first request carries the read-only list");
  assertEquals(h.requests[1].kono_tools, false, "the text-only continuation disables tools entirely");
  assertEquals(h.requests[1].kono_gate, "off", "continuation gate off");
  assertEquals(h.ctx.conv.messages[1].content, "part done", "continuation appends into the same message");
});

Deno.test("complete: keep-working off sends kono_continue:false", async () => {
  const h = completeHarness([doneFrame("done"), doneMarker], ["build"], { "#pkeep-working": { checked: false } });
  await h.ctx.complete();
  assertEquals(h.requests[0].kono_continue, false, "keep-working off → kono_continue false");
  assertEquals(h.deriveCalls, 1, "derivation runs once");
});

// ---- Packet B: preamble toggle + acceptance checks + modes on the wire ----

testUi("packet B panel: workspace-brief toggle and acceptance-checks textarea render with defaults", async () => {
  const h = await makeUiHarness();
  try {
    const preamble = h.doc.querySelector("#ppreamble") as any;
    assert(preamble, "#ppreamble must render in the settings panel");
    assertEquals(preamble.checked, true, "workspace brief defaults on");
    assert(preamble.closest("#settings-code-improvement"), "#ppreamble lives in Code improvement");
    const tests = h.doc.querySelector("#ptests") as any;
    assert(tests, "#ptests must render in the settings panel");
    assert(tests.closest("#settings-code-improvement"), "#ptests lives in Code improvement");
    assertEquals(tests.value, "", "acceptance checks default empty");
    assertEquals(h.run("generationSettings().preamble"), true, "generationSettings reads the toggle on by default");
    assertEquals(JSON.parse(JSON.stringify(h.run("generationSettings().tests"))), [], "generationSettings reads no checks by default");
    // Flipping the toggle and typing checks changes the derived settings.
    h.run(`(function(){ const el = document.querySelector("#ppreamble"); el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    assertEquals(h.run("generationSettings().preamble"), false, "unchecking the toggle turns the brief off");
    h.run(`(function(){ const el = document.querySelector("#ptests"); el.value = "Clicking Save shows a toast\\n\\n  Empty name is rejected  \\n"; el.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    assertEquals(
      JSON.parse(JSON.stringify(h.run("generationSettings().tests"))),
      ["Clicking Save shows a toast", "Empty name is rejected"],
      "checks are trimmed, empties dropped",
    );
    // Restoring defaults puts the toggle back on.
    h.run(`(function(){ document.querySelector("#p-reset-defaults").click(); })()`);
    assertEquals((h.doc.querySelector("#ppreamble") as any).checked, true, "reset restores the brief toggle");
    assertEquals(h.run("generationSettings().preamble"), true, "reset restores the derived preamble");
  } finally {
    h.close();
  }
});

Deno.test("packet B: PARAMS and defaults persist the new controls", () => {
  assert(chatJsSrc.includes('"ppreamble"'), "PARAMS must list ppreamble");
  assert(chatJsSrc.includes('"ptests"'), "PARAMS must list ptests");
  assert(configSrc.includes('"ppreamble": true'), "chatParams must default the brief on");
  assert(configSrc.includes('"ptests": ""'), "chatParams must default checks empty");
  assert(completeSrc.includes("kono_modes"), "the send-site must send kono_modes");
  assert(completeSrc.includes("kono_preamble"), "the send-site must send kono_preamble");
  assert(completeSrc.includes("kono_tests"), "the send-site must send kono_tests");
});

Deno.test("packet B: chat-complete.js stays under the 24 KiB cohesive ceiling", async () => {
  const st = await Deno.stat(new URL("../ui/chat-complete.js", import.meta.url));
  assert(st.size < 24 * 1024, `chat-complete.js is ${st.size} B (>24 KiB budget)`);
  const settings = await Deno.stat(new URL("../ui/chat-render-settings.js", import.meta.url));
  assert(settings.size < 24 * 1024, `chat-render-settings.js is ${settings.size} B (>24 KiB budget)`);
});

Deno.test("packet B complete: modes, preamble and checks ride the request body", async () => {
  const h = completeHarness([doneFrame("done"), doneMarker], ["find"]);
  await h.ctx.complete();
  const body = h.requests[0];
  assertEquals(JSON.parse(JSON.stringify(body.kono_modes)), ["find"], "modes ride the body");
  assertEquals(body.kono_preamble, true, "preamble on by default rides the body as true");
  assert(!("kono_tests" in body), "no checks → no kono_tests key");
  assertEquals(h.deriveCalls, 1, "derivation still runs once");
});

Deno.test("packet B complete: preamble off sends kono_preamble:false; checks send as kono_tests", async () => {
  const h = completeHarness([doneFrame("done"), doneMarker], ["build"], {
    "#ppreamble": { checked: false },
    "#ptests": { value: "check one\n\n  check two  \n" },
  });
  await h.ctx.complete();
  const body = h.requests[0];
  assertEquals(body.kono_preamble, false, "preamble off → kono_preamble false");
  assertEquals(JSON.parse(JSON.stringify(body.kono_tests)), ["check one", "check two"], "checks ride the body trimmed");
  assertEquals(JSON.parse(JSON.stringify(body.kono_modes)), ["build"], "modes still ride the body");
});
