// tests/execution_protocol_test.ts — the agent works instead of debating.
//
// The reported failure: a request that needs files is met with several rounds of
// the model weighing whether to use the workspace and describing the writes it
// has not made, before any file exists. The contract locked in here is the
// replacement: the workspace is already decided, the first output is a numbered
// plan, independent steps are assigned through agent_team, and a turn that ends
// by deliberating is treated as a stall and re-driven with tools forced.
//
//   node --experimental-strip-types tests/execution_protocol_test.ts
//   deno run -A tests/execution_protocol_test.ts

import { REQUEST_POLICY } from "../engine/request-policy.ts";
import { NO_NARRATION, PLAN_DISCIPLINE, TEAM_DISCIPLINE, WORKSPACE_DISCIPLINE, toolPreamble } from "../tool-plane/projections.ts";
import { detectStall, nextStallTurn, stallNudge } from "../engine/stall.ts";
import { defaultAutoToolNames } from "../tools.ts";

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

test("policy opens with the execution protocol and gives it precedence", () => {
  const head = REQUEST_POLICY.slice(0, 400);
  expect(head.startsWith("EXECUTION PROTOCOL"), "execution protocol must open the policy");
  expect(/highest precedence/.test(head), "precedence must be stated in the opening");
  expect(/Where the two conflict, this section wins/.test(head), "conflict rule missing");
});

test("policy decides the workspace instead of asking about it", () => {
  expect(
    /The workspace is the working surface, and that is already decided\. Never ask, weigh, hedge or explain whether to use it/.test(REQUEST_POLICY),
    "the policy must settle the workspace question outright",
  );
  expect(/first move is a tool call, not a sentence/.test(REQUEST_POLICY), "action-before-prose rule missing");
  expect(!/decide whether to use the workspace/i.test(REQUEST_POLICY), "policy must not invite the debate");
});

test("policy makes the plan first and the delegation mandatory", () => {
  expect(/X2\. First output is the plan/.test(REQUEST_POLICY), "plan-first rule missing");
  expect(/X3\. Execute the plan in the same reply/.test(REQUEST_POLICY), "same-turn execution rule missing");
  expect(/X4\. Two or more independent steps → assign them/.test(REQUEST_POLICY), "delegation rule missing");
  expect(/Call agent_team in that same reply/.test(REQUEST_POLICY), "agent_team assignment missing");
  expect(/A single-step job is done directly with fs_\* tools/.test(REQUEST_POLICY), "single-step exemption missing");
});

test("policy suspends the process scaffolding that caused the long preambles", () => {
  expect(/no part-count announcement/.test(REQUEST_POLICY), "part-count announcement not retired");
  expect(/no provenance line before content/.test(REQUEST_POLICY), "provenance line not retired");
  expect(/No Δ block/.test(REQUEST_POLICY), "delta opener not retired");
  expect(!/assistant announces part-count, unit, and resume point/.test(REQUEST_POLICY), "old announcement rule still active");
  expect(!/assistant prepends accumulating provenance line/.test(REQUEST_POLICY), "old provenance rule still active");
});

test("policy keeps the standing rules it did not replace", () => {
  expect(REQUEST_POLICY.includes("44. Commitment device"), "rule 44 lost");
  expect(REQUEST_POLICY.includes("read from memory first"), "memory-first instruction lost");
  expect(/correctness/i.test(REQUEST_POLICY), "correctness outrank must survive");
});

// ---------------------------------------------------------------------------
// the tool preamble
// ---------------------------------------------------------------------------

test("preamble teaches the workspace as a convention, not a choice", () => {
  const pre = toolPreamble(["fs_read", "fs_patch", "ws_check", "agent_team"]);
  expect(/fixed convention, never a decision/.test(pre), "workspace must be stated as convention");
  expect(!/whether to use the workspace/i.test(pre), "preamble must not pose the question");
  expect(pre.includes(PLAN_DISCIPLINE), "plan discipline missing from the preamble");
  expect(pre.indexOf(PLAN_DISCIPLINE) < pre.indexOf(WORKSPACE_DISCIPLINE), "plan must come before workspace mechanics");
  expect(pre.includes(TEAM_DISCIPLINE), "team discipline missing when agent_team is declared");
  expect(/Delegation is the default, not a judgement call/.test(pre), "delegation must be a default");
});

test("preamble keeps the mechanics of using the workspace", () => {
  const pre = toolPreamble(["fs_read", "fs_patch", "ws_check"]);
  expect(/fs_patch with `old` copied exactly/.test(pre), "patch mechanics lost");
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

const meta = import.meta as unknown as { main?: boolean };
const argv = (globalThis as { process?: { argv?: string[] } }).process?.argv ?? [];
const isDirect = meta.main === true || argv.some((a) => a.endsWith("execution_protocol_test.ts"));
if (isDirect) {
  const failures = await run();
  if (failures > 0) throw new Error(`${failures} execution protocol test(s) failed`);
}
