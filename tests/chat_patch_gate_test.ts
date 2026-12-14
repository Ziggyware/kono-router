// Acceptance tests — chat patch gate (visibility-and-control packet).
//
// A model-proposed patch must be HELD, not executed, until the user applies
// it; a rejected patch must never touch the workspace; a decision timeout
// rejects safely. The gate previews through the tools' own dry_run path,
// so the diff shown is the diff that would land.
//
// Run: deno test --unstable-kv -A tests/chat_patch_gate_test.ts
import {
  isPatchGateTool,
  mergeGatedOutcome,
  partitionPatchCalls,
  patchDecisionKey,
  patchGateEnabled,
  patchRejectionContent,
  previewPatchCalls,
  readPatchDecision,
  recordPatchDecision,
  waitPatchDecision,
  type PatchDecision,
} from "../routes/chat/patch-gate.ts";
import { executeTool, executeToolCalls } from "../tools.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const NS = "patch-gate-test";

async function writeFile(path: string, content: string): Promise<void> {
  const exec = await executeTool("fs_write", { path, content }, { caps: { namespace: NS } });
  assert(exec.ok, `setup write failed: ${exec.ok ? "" : exec.error}`);
}

async function readFile(path: string): Promise<string | null> {
  const exec = await executeTool("fs_read", { path }, { caps: { namespace: NS } });
  if (!exec.ok) return null;
  const result = exec.result as { content?: string; text?: string };
  return typeof result?.content === "string" ? result.content : null;
}

Deno.test("patch gate: only fs_patch/fs_write are held; reads and deletes are not patches", () => {
  assert(isPatchGateTool("fs_patch"));
  assert(isPatchGateTool("fs_write"));
  assert(isPatchGateTool("fs_patch_symbol") === false, "fs_patch_symbol has no dry_run preview — out of gate scope until it does");
  assert(!isPatchGateTool("fs_read"));
  assert(!isPatchGateTool("fs_delete"));
  assert(!isPatchGateTool("fs_move"));
});

Deno.test("patch gate: never asks by default — operator env + caller opt-in both required", () => {
  assert(!patchGateEnabled({ kono_patch_approval: true }), "default: never ask");
  Deno.env.set("KONO_PATCH_APPROVAL", "1");
  try {
    assert(patchGateEnabled({ kono_patch_approval: true }));
  assert(!patchGateEnabled({}));
  assert(!patchGateEnabled({ kono_patch_approval: false }));
    assert(!patchGateEnabled({ kono_patch_approval: "yes" }));
    assert(!patchGateEnabled(null));
  } finally { Deno.env.delete("KONO_PATCH_APPROVAL"); }
});

Deno.test("patch gate: preview is a real dry_run — diff returned, file untouched", async () => {
  const path = `gate/${crypto.randomUUID()}.txt`;
  await writeFile(path, "alpha\nbeta\ngamma\n");
  const calls = [{
    id: "call_preview",
    name: "fs_patch",
    arguments: JSON.stringify({ path, edits: [{ old: "beta", new: "BETA" }] }),
  }];
  const proposals = await previewPatchCalls(calls, { caps: { namespace: NS } });
  const proposal = proposals.get("call_preview");
  assert(proposal, "expected a preview proposal");
  assert(proposal!.path === path, `path mismatch: ${proposal!.path}`);
  assert(proposal!.diff.includes("-beta") && proposal!.diff.includes("+BETA"), `diff missing lines: ${proposal!.diff.slice(0, 300)}`);
  assert(proposal!.changed === true);
  assert(await readFile(path) === "alpha\nbeta\ngamma\n", "preview must not change the file");
});

Deno.test("patch gate: fs_write preview for a new file reports created, writes nothing", async () => {
  const path = `gate/new-${crypto.randomUUID()}.txt`;
  const calls = [{
    id: "call_create",
    name: "fs_write",
    arguments: JSON.stringify({ path, content: "hello\n" }),
  }];
  const proposals = await previewPatchCalls(calls, { caps: { namespace: NS } });
  const proposal = proposals.get("call_create");
  assert(proposal, "expected a preview proposal");
  assert(proposal!.created === true, "new file preview must report created");
  assert(await readFile(path) === null, "preview must not create the file");
});

Deno.test("patch gate: a preview that errors (bad anchor) is omitted so the call runs normally and surfaces its error", async () => {
  const path = `gate/${crypto.randomUUID()}.txt`;
  await writeFile(path, "alpha\nbeta\n");
  const calls = [{
    id: "call_bad",
    name: "fs_patch",
    arguments: JSON.stringify({ path, edits: [{ old: "does-not-exist-anywhere", new: "x" }] }),
  }];
  const proposals = await previewPatchCalls(calls, { caps: { namespace: NS } });
  assert(!proposals.has("call_bad"), "erroring preview must not produce a proposal");
});

Deno.test("patch gate: decision round-trip through KV, keyed by run and call", async () => {
  const runId = `run-${crypto.randomUUID()}`;
  const key = patchDecisionKey(runId, "call_1");
  assert(Array.isArray(key) && key.includes(runId), "decision key must scope to the run");
  assert((await readPatchDecision(runId, "call_1")) === null);
  await recordPatchDecision(runId, "call_1", "apply");
  assert((await readPatchDecision(runId, "call_1")) === "apply");
  await recordPatchDecision(runId, "call_1", "reject");
  assert((await readPatchDecision(runId, "call_1")) === "reject");
});

Deno.test("patch gate: wait returns a recorded decision; no decision times out as reject", async () => {
  const runId = `run-${crypto.randomUUID()}`;
  await recordPatchDecision(runId, "call_apply", "apply");
  const got = await waitPatchDecision(runId, "call_apply", { timeoutMs: 5_000 });
  assert(got.decision === "apply" && got.timedOut === false, `expected apply, got ${JSON.stringify(got)}`);
  const missed = await waitPatchDecision(runId, "call_never", { timeoutMs: 30, pollMs: 5 });
  assert(missed.decision === "reject" && missed.timedOut === true, `timeout must reject safely, got ${JSON.stringify(missed)}`);
});

Deno.test("patch gate: full flow — reject leaves the file untouched, apply lands the change", async () => {
  const path = `gate/${crypto.randomUUID()}.txt`;
  await writeFile(path, "one\ntwo\nthree\n");
  const runId = `run-${crypto.randomUUID()}`;
  const call = {
    id: "call_flow",
    name: "fs_patch",
    arguments: JSON.stringify({ path, edits: [{ old: "two", new: "TWO" }] }),
  };
  // Reject branch: preview, decide reject, never execute — file unchanged.
  const proposals = await previewPatchCalls([call], { caps: { namespace: NS } });
  assert(proposals.has("call_flow"), "expected a proposal");
  await recordPatchDecision(runId, "call_flow", "reject");
  const rejected = await waitPatchDecision(runId, "call_flow", { timeoutMs: 5_000 });
  assert(rejected.decision === "reject");
  assert(await readFile(path) === "one\ntwo\nthree\n", "rejected patch must not change the file");
  assert(patchRejectionContent("fs_patch", path).toLowerCase().includes("reject"), "rejection note must tell the model it was rejected");

  // Apply branch: same patch, decision apply, then execute for real.
  const call2 = { ...call, id: "call_flow2" };
  await previewPatchCalls([call2], { caps: { namespace: NS } });
  await recordPatchDecision(runId, "call_flow2", "apply");
  const approved = await waitPatchDecision(runId, "call_flow2", { timeoutMs: 5_000 });
  assert(approved.decision === "apply");
  const results = await executeToolCalls([call2], { caps: { namespace: NS } });
  assert(results[0].execution.ok, `apply execution failed: ${JSON.stringify(results[0].execution).slice(0, 300)}`);
  assert(await readFile(path) === "one\nTWO\nthree\n", "applied patch must land");
});

Deno.test("patch gate: partition separates patch calls from other calls, in order", () => {
  const calls = [
    { id: "a", name: "fs_read", arguments: "{}" },
    { id: "b", name: "fs_patch", arguments: "{}" },
    { id: "c", name: "fs_write", arguments: "{}" },
    { id: "d", name: "calc", arguments: "{}" },
  ];
  const { patch, other } = partitionPatchCalls(calls);
  assert(patch.map((c) => c.id).join(",") === "b,c");
  assert(other.map((c) => c.id).join(",") === "a,d");
});

Deno.test("patch gate: merge splices rejections back in call order with PATCH_REJECTED", () => {
  const roundCalls = [
    { id: "c1", name: "fs_read", arguments: "{}" },
    { id: "c2", name: "fs_patch", arguments: "{}" },
    { id: "c3", name: "fs_write", arguments: "{}" },
  ];
  const outcome = {
    loop: true,
    messages: [
      { role: "tool", tool_call_id: "c1", name: "fs_read", content: "ok-read" },
      { role: "tool", tool_call_id: "c3", name: "fs_write", content: "ok-write" },
    ],
    executed: [
      { id: "c1", name: "fs_read", ok: true, ms: 2, repaired: false },
      { id: "c3", name: "fs_write", ok: true, ms: 3, repaired: false },
    ],
  };
  const decisions = new Map<string, PatchDecision>([["c2", "reject"], ["c3", "apply"]]);
  const merged = mergeGatedOutcome(outcome, roundCalls, decisions);
  assert(merged.loop === true);
  assert(merged.messages.map((m) => String(m.tool_call_id)).join(",") === "c1,c2,c3", "messages must stay in call order");
  const rej = merged.messages[1];
  assert(String(rej.content).toLowerCase().includes("reject"), "rejection message must say rejected");
  assert(String(rej.name) === "fs_patch");
  const execRej = merged.executed.find((e) => e.id === "c2");
  assert(execRej && execRej.ok === false && execRej.code === "PATCH_REJECTED", `rejected execution entry wrong: ${JSON.stringify(execRej)}`);
  assert(merged.executed.find((e) => e.id === "c3")?.ok === true, "applied call keeps its real outcome");
});
