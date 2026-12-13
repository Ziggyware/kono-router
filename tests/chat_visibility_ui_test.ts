// Acceptance tests — visibility UI pure helpers (chat-deadlines state labels
// + patch-gate card helpers). Loaded the same way as
// tests/chat_deadline_visibility_test.ts: the classic-script source is
// evaluated with `new Function`, no DOM needed for the pure helpers.
//
// Run: deno test --unstable-kv -A tests/chat_visibility_ui_test.ts
function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const deadlinesSrc = await Deno.readTextFile("ui/chat-deadlines.js");
const ChatDeadlineView = new Function(deadlinesSrc + ";return ChatDeadlineView;")() as {
  state: (runState: string | null | undefined, snapshot: unknown, now: number) => string | null;
  text: (snapshot: unknown, now: number, warningSeconds?: number) => string;
};
const patchGateSrc = await Deno.readTextFile("ui/chat-patch-gate.js");
const PatchGate = new Function(patchGateSrc + ";return ChatPatchGate;")() as {
  diffStats: (diff: string) => { additions: number; deletions: number };
  decisionLabel: (state: string) => string;
};

Deno.test("run-state label: every server state has a plain-words label with its cause", () => {
  const snap = { at: 1000, global_remaining_ms: 900000, read_idle: { budget_ms: 30000, remaining_ms: 9000, bytes: 12 }, routing: { phase: "routing", tier: 2, tier_label: "cross-lane-proven", tier_remaining_ms: 8000, last_failure: { kind: "rate_limit", message: "x", elapsed_ago_ms: 100 } } };
  assert(ChatDeadlineView.state("routing", snap, 1000)?.includes("Routing"), "routing labels the tier");
  assert(ChatDeadlineView.state("routing", snap, 1000)?.includes("Tier 2"), "routing names the tier");
  assert(ChatDeadlineView.state("waiting_upstream", snap, 1000)?.toLowerCase().includes("first token"), "waiting names what is waited on");
  assert(ChatDeadlineView.state("streaming", snap, 1000)?.toLowerCase().includes("receiving"), "streaming says receiving");
  const stalled = ChatDeadlineView.state("stalled", snap, 1000) ?? "";
  assert(stalled.toLowerCase().includes("stalled"), "stalled says stalled");
  assert(stalled.includes("9s"), `stalled shows seconds of silence budget left, got: ${stalled}`);
  const retrying = ChatDeadlineView.state("retrying", snap, 1000) ?? "";
  assert(retrying.toLowerCase().includes("retry"), "retrying says retrying");
  assert(retrying.includes("rate_limit"), `retrying names the failure kind, got: ${retrying}`);
  assert(ChatDeadlineView.state("running_tools", snap, 1000)?.toLowerCase().includes("tool"), "tool rounds say tools");
  assert(ChatDeadlineView.state("verifying", snap, 1000)?.toLowerCase().includes("verif"), "verification says verifying");
  assert(ChatDeadlineView.state("done", snap, 1000)?.toLowerCase().includes("done"), "done says done");
  assert(ChatDeadlineView.state(null, snap, 1000) === null, "no server state means no label — never guess");
  assert(ChatDeadlineView.state("bogus-state", snap, 1000) === null, "an unknown state renders nothing, not a made-up label");
});

Deno.test("patch-gate card: diff stats count real +/- lines, not headers", () => {
  const diff = "--- a/x.txt\n+++ b/x.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n+extra\n";
  const stats = PatchGate.diffStats(diff);
  assert(stats.additions === 2, `additions ${stats.additions}`);
  assert(stats.deletions === 1, `deletions ${stats.deletions}`);
  assert(PatchGate.diffStats("").additions === 0 && PatchGate.diffStats("").deletions === 0);
});

Deno.test("patch-gate card: every decision state has an honest label", () => {
  assert(PatchGate.decisionLabel("pending").toLowerCase().includes("waiting") || PatchGate.decisionLabel("pending").toLowerCase().includes("decision"));
  assert(PatchGate.decisionLabel("applied").toLowerCase().includes("applied"));
  assert(PatchGate.decisionLabel("rejected").toLowerCase().includes("rejected"));
  assert(PatchGate.decisionLabel("timed_out").toLowerCase().includes("timed out") || PatchGate.decisionLabel("timed_out").toLowerCase().includes("rejected"));
});
