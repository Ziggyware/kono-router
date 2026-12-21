// tests/execution_protocol_test.ts — the agent works instead of debating.
//
// The reported failure: a request that needs files is met with several rounds of
// the model weighing whether to use the workspace and describing the writes it
// has not made, before any file exists. The contract locked in here is the
// replacement: tool execution is unambiguous, task planning stays on the board
// rather than becoming a preamble, independent steps are assigned through
// agent_team, and private reasoning never becomes user-visible workspace chatter.
//
//   node --experimental-strip-types tests/execution_protocol_test.ts
//   deno run -A tests/execution_protocol_test.ts

import { REQUEST_POLICY } from "../engine/request-policy.ts";
import { NO_NARRATION, PLAN_DISCIPLINE, TEAM_DISCIPLINE, WORKSPACE_DISCIPLINE, toolPreamble } from "../tool-plane/projections.ts";
import { detectStall, nextStallTurn, stallNudge } from "../engine/stall.ts";
import { defaultAutoToolNames } from "../tools.ts";
import { hasUsableCompletion, shouldExposeReasoning, shouldRequireInitialTool, unusableCompletionMessage } from "../engine/dispatch/reasoning.ts";
import { REPORT_CONTRACT, ROLE_MODEL, ROLE_TOOLS, parseAgentReport, reviewBrief, teamTools, toolsForRole } from "../toolbox/team.ts";

// ---------------------------------------------------------------------------
// harness (same shape as tests/stall_test.ts)
// ---------------------------------------------------------------------------

type TestFn = () => Promise<void> | void;
interface Case {
  name: string;
  fn: TestFn;
}
const cases: Case[] = [];
const test = (name: string, fn: TestFn): void => {
  cases.push({ name, fn });
};
function expect(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}
async function run(): Promise<number> {
  let passed = 0;
  const failed: string[] = [];
  for (const c of cases) {
    try {
      await c.fn();
      passed++;
      console.log(`ok   ${c.name}`);
    } catch (e) {
      failed.push(c.name);
      console.log(`FAIL ${c.name}\n     ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.log(`\n${passed} passed, ${failed.length} failed`);
  return failed.length;
}

// ---------------------------------------------------------------------------
// the policy
// ---------------------------------------------------------------------------

test("policy gives one consistent tool-first execution order", () => {
  expect(REQUEST_POLICY.includes("First action: call a tool"), "tool-first rule missing");
  expect(REQUEST_POLICY.includes("record one concise task-board item per step"), "task-board planning missing");
  expect(REQUEST_POLICY.toLowerCase().includes("do not print a planning preamble"), "visible plan preamble must be removed");
  expect(REQUEST_POLICY.includes("call agent_team once"), "multi-step delegation missing");
  expect(REQUEST_POLICY.includes("Execute in this request"), "same-request execution missing");
  expect(!/first output is the plan/i.test(REQUEST_POLICY), "old contradictory output-first rule remains");
  expect(!/first move is a tool call, not a sentence/i.test(REQUEST_POLICY), "old contradictory tool-first rule remains");
});

test("policy forbids private reasoning and false completion claims", () => {
  expect(REQUEST_POLICY.includes("do not reveal private deliberation"), "reasoning boundary missing");
  expect(REQUEST_POLICY.toLowerCase().includes("never claim files, tests, or agents succeeded unless the tool result confirms it"), "verified-result requirement missing");
  expect(REQUEST_POLICY.includes("If upstreams fail, report the failure"), "upstream failure behavior missing");
  // Budget is a tripwire against runaway growth, not a freeze: the contract
  // gained the modern-standards and section-review bullets over time (~3.6k).
  expect(REQUEST_POLICY.length < 4_000, `execution policy should stay compact (${REQUEST_POLICY.length} chars)`);
});

// ---------------------------------------------------------------------------
// the tool preamble
// ---------------------------------------------------------------------------

test("preamble teaches the workspace as a convention, not a choice", () => {
  const pre = toolPreamble(["fs_read", "fs_patch", "ws_check", "agent_team"]);
  expect(/fixed convention, never a decision/.test(pre), "workspace must be stated as convention");
  expect(!/whether to use the workspace/i.test(pre), "preamble must not pose the question");
  expect(pre.includes(PLAN_DISCIPLINE), "task-board discipline missing from the preamble");
  expect(/do not print a plan preamble/.test(PLAN_DISCIPLINE), "plan must not cause visible process narration");
  expect(pre.includes(TEAM_DISCIPLINE), "team discipline missing when agent_team is declared");
  expect(/call agent_team after recording their task-board items/.test(pre), "delegation must follow recorded tasks");
});

test("reasoning-only provider output is rejected for failover", () => {
  expect(!hasUsableCompletion("", []), "reasoning is not answer text or a tool call");
  expect(unusableCompletionMessage("", [], "internal thought")?.startsWith("EMPTY_COMPLETION_REASONING_ONLY"), "reasoning-only must fail over");
  expect(unusableCompletionMessage("", [], "")?.startsWith("EMPTY_COMPLETION:"), "empty output must fail over");
  expect(unusableCompletionMessage("Done.", [], "internal thought") === null, "visible answer should be usable");
  expect(unusableCompletionMessage("", [{ id: "call-1" }], "internal thought") === null, "tool call should be usable");
});

test("reasoning stays hidden during workspace artifact work", () => {
  expect(!shouldExposeReasoning(true, true), "workspace build reasoning must not be shown");
  expect(shouldExposeReasoning(false, true), "ordinary artifact requests retain legacy behavior");
  expect(shouldExposeReasoning(false, false), "non-artifact reasoning behavior changed");
  expect(shouldRequireInitialTool(true, true, [], undefined), "workspace artifact must start with a real tool call");
  expect(!shouldRequireInitialTool(true, true, [], "none"), "explicit caller tool choice must be preserved");
  expect(!shouldRequireInitialTool(true, false, [], undefined), "non-artifact request must not be forced");
  expect(!shouldRequireInitialTool(true, true, ["client_tool"], undefined), "client-owned tools must not be overridden");
});

test("preamble keeps the mechanics of using the workspace", () => {
  const pre = toolPreamble(["fs_read", "fs_patch", "ws_check"]);
  expect(/fs_patch/.test(pre) && /unified diff/.test(pre), "diffpatch option lost from workspace protocol");
  expect(/edits.*array of objects only/.test(pre), "fs_patch edit shape is not explicit");
  expect(/never retry the same stale anchor/i.test(pre), "stale anchors must trigger a fresh read");
  expect(/expect_sha256/.test(pre), "sha anchor lost");
  expect(/ws_check/.test(pre), "verification step lost");
  expect(pre.includes(NO_NARRATION), "anti-narration rule lost");
});

test("agent_team is reachable from the default auto tool set", () => {
  expect(defaultAutoToolNames().includes("agent_team"), "delegation tool missing from the auto set");
});

// ---------------------------------------------------------------------------
// the stall turn
// ---------------------------------------------------------------------------

const DELIBERATIONS = [
  "Sure. Should I use the workspace for this, or just paste the code in the reply?",
  "Before I write any files, I need to decide whether the workspace is the right place.",
  "I'm weighing whether to put this in the workspace or answer inline.",
  "So the question is whether to write this into the workspace at all.",
];

test("a turn that ends deliberating is a stall with tools forced", () => {
  for (const text of DELIBERATIONS) {
    const v = detectStall(text, { hasTools: true, wantsArtifact: true });
    expect(v.stalled, `not detected: ${text}`);
    expect(v.kind === "deliberation", `wrong kind (${v.kind}) for: ${text}`);
    const turn = nextStallTurn(v, { continuations: 0 }, { hasTools: true, wantsArtifact: true });
    expect(turn?.toolChoice === "required", `tool choice not forced for: ${text}`);
    expect(/workspace is not a question/i.test(turn?.nudge ?? ""), `nudge does not settle the workspace: ${text}`);
  }
});

test("finished work and real questions do not stall", () => {
  const safe = [
    "Done. index.html and app.js are written, ws_check is clean.",
    "What does the preview entry point do in this workspace?",
    "Which file should the parser live in: src/parse.js or src/index.js?",
  ];
  for (const text of safe) {
    const v = detectStall(text, { hasTools: true, wantsArtifact: true });
    expect(!v.stalled, `false positive on: ${text} (${v.kind}@${v.confidence})`);
  }
});

test("deliberation nudge names the action and forbids narration", () => {
  const v = detectStall(DELIBERATIONS[1], { hasTools: true, wantsArtifact: true });
  const nudge = stallNudge(v, { hasTools: true, wantsArtifact: true });
  expect(/call the fs_\* tools or agent_team now/.test(nudge), "nudge must name the action");
  expect(/do not narrate/i.test(nudge), "nudge must forbid narration");
});

// ---------------------------------------------------------------------------
// the team: capability-scoped, reported, self-verifying
// ---------------------------------------------------------------------------

test("roles are capability-scoped: declaration is the permission", () => {
  const writes = (role: string) => toolsForRole(role).some((t) => t === "fs_write" || t === "fs_patch");
  expect(writes("builder"), "builder must be able to write");
  expect(writes("debugger"), "debugger must be able to write");
  expect(writes("tester"), "tester must be able to write tests");
  expect(!writes("reviewer"), "reviewer must not hold a write tool");
  expect(!writes("researcher"), "researcher must not hold a write tool");
  expect(toolsForRole("reviewer").includes("ws_check"), "reviewer needs the checker");
  expect(!toolsForRole("researcher").includes("fs_read"), "researcher reads the web, not the workspace");
  expect(toolsForRole("researcher").every((t) => ["eval_cases", "web_search", "web_fetch", "http_request", "rag_search", "memory_recall", "task"].includes(t)), "researcher tool set leaked a non-research tool");
  expect(JSON.stringify(toolsForRole("nonexistent")) === JSON.stringify(ROLE_TOOLS.builder), "unknown role must fall back to builder");
});

test("slim default toolset: the code_* navigation layer is gone from auto exposure", () => {
  // User 2026-12-21: the eleven code_* tools duplicated fs_outline /
  // fs_read_symbol / fs_find_refs / fs_semantic and were removed from the
  // model's default toolset (implementations stay registered for explicit
  // requests). Navigation is the fs_* intelligence family; roles never
  // declare a name the default set does not carry.
  const retired = ["code_overview", "code_feature", "code_file", "code_query", "code_symbol", "code_routes", "code_split_plan", "code_dependencies", "code_tests", "code_audit", "code_cycles", "eval_cases", "agent_workflow", "workflow_status", "durable_workflow_create", "durable_workflow_status", "durable_workflow_list", "durable_workflow_continue", "clipboard", "crypto", "data", "embed", "eval_agents", "memory_forget", "memory_graph", "rag_index", "text", "time"];
  const known = new Set(defaultAutoToolNames());
  for (const name of retired) {
    expect(!known.has(name), `${name} must no longer ride along on every request`);
    for (const role of ["builder", "debugger", "reviewer", "tester", "researcher"]) {
      expect(!toolsForRole(role).includes(name), `${role} must not declare removed tool ${name}`);
    }
  }
  for (const name of ["fs_outline", "fs_read_symbol", "fs_find_refs", "fs_semantic"]) {
    expect(known.has(name), `${name} navigation tool missing from auto tools`);
    for (const role of ["builder", "debugger", "reviewer", "tester"]) {
      expect(toolsForRole(role).includes(name), `${role} must navigate with ${name}`);
    }
  }
  expect(!toolsForRole("researcher").some((name) => name.startsWith("fs_")), "researcher must not gain repository tools");
});

test("every role tool name is a real builtin the plane can declare", () => {
  const known = new Set(defaultAutoToolNames());
  for (const [role, names] of Object.entries(ROLE_TOOLS)) {
    for (const name of names) expect(known.has(name), `${role} declares unknown tool ${name}`);
  }
});

test("each role has a lane, and a caller model still wins", () => {
  for (const role of ["builder", "tester", "reviewer", "researcher", "debugger"]) {
    expect(typeof ROLE_MODEL[role] === "string" && ROLE_MODEL[role].length > 0, `no default lane for ${role}`);
  }
  expect(ROLE_MODEL.reviewer !== ROLE_MODEL.researcher, "review and research should not share a lane");
});

test("the report block is parsed, never read as prose", () => {
  const fenced = parseAgentReport('work done\n```report\n{"files":["a.js"],"checks":["ws_check clean"],"open":[],"done":true}\n```');
  expect(fenced?.files?.[0] === "a.js" && fenced?.done === true, "fenced report not parsed");
  const jsonFence = parseAgentReport('```json\n{"files":["b.js"],"done":false}\n```');
  expect(jsonFence?.files?.[0] === "b.js" && jsonFence?.done === false, "json fence not parsed");
  const bare = parseAgentReport('all good {"files":["c.js"],"checks":["app_test 4/4"]}');
  expect(bare?.checks?.[0] === "app_test 4/4", "bare trailing object not parsed");
  expect(parseAgentReport("I reviewed the files and found nothing.") === null, "prose must not be guessed into a report");
  expect(REPORT_CONTRACT.includes("```report"), "the contract must name the fence it parses");
  const capped = parseAgentReport(JSON.stringify({ files: Array.from({ length: 90 }, (_, i) => `f${i}.js`), done: true }));
  expect((capped?.files?.length ?? 0) === 40, "report lists must be capped");
});

test("the verification brief carries what the builders reported", () => {
  const brief = reviewBrief([
    { role: "builder", ok: true, content: "", ms: 1, report: { files: ["ui/a.js"], checks: ["ws_check clean"], open: ["no test for empty input"] } },
    { role: "builder", ok: true, content: "", ms: 1, report: { files: ["ui/b.js"], checks: [] } },
  ]);
  expect(/ui\/a\.js, ui\/b\.js/.test(brief), "files not pooled");
  expect(/ws_check clean/.test(brief), "checks not carried");
  expect(/no test for empty input/.test(brief), "open items not carried");
  expect(/do not edit/i.test(brief), "the verifier must be read-only");
});

test("the tool exposes task binding and verification", () => {
  const spec = teamTools.find((t) => t.name === "agent_team");
  expect(spec, "agent_team missing");
  const props = (spec!.parameters as Record<string, any>).properties;
  expect(props.verify?.default === true, "verification must default on");
  expect(props.agents.items.properties.task_id, "task binding missing");
  expect(/capability-scoped/.test(spec!.description), "the description must state the permission model");
});

// ---------------------------------------------------------------------------

const meta = import.meta as unknown as { main?: boolean };
const argv = (globalThis as { process?: { argv?: string[] } }).process?.argv ?? [];
const isDirect = meta.main === true || argv.some((a) => a.endsWith("execution_protocol_test.ts"));
if (isDirect) {
  const failures = await run();
  if (failures > 0) throw new Error(`${failures} execution protocol test(s) failed`);
}
