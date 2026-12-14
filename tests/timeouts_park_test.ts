// deno-lint-ignore-file no-explicit-any
/** Regression: "Patch decision timed out — rejected" (2026-12-14 02:29 CST).
 *  The user was reading a +179-line fs_write diff when the 120s patch
 *  decision timeout auto-rejected it, then the stream cut and resume
 *  hammered a restarting host. Rule now: awaiting the human parks
 *  indefinitely by default; proposals persist and resume restores the
 *  exact card; host-down time does not burn the resume park window.
 *  Run: deno test --unstable-kv -A tests/timeouts_park_test.ts */
import { askUserMs, patchDecisionMs } from "../engine/deadline.ts";
import {
  consumePatchProposal,
  decidePatchProposal,
  listRunPatchProposals,
  openPatchProposal,
  publicPatchProposal,
  waitPatchDecision,
} from "../routes/chat/patch-gate.ts";
import { answerQuestion, openQuestion } from "../routes/chat/ask-user-gate.ts";
import { buildResumeMessages } from "../routes/chat/runs.ts";
import type { RunCheckpoint } from "../routes/chat/checkpoint.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const env = (map: Record<string, string>) => (name: string) => map[name];

test("Patch decision timed out — rejected: impossible by default (park = 0)", () => {
  assert(patchDecisionMs(env({})) === 0, "patch decision parks indefinitely by default");
  assert(patchDecisionMs(env({ KONO_PATCH_DECISION_MS: "0" })) === 0, "explicit 0 parks");
  assert(patchDecisionMs(env({ KONO_PATCH_DECISION_MS: "60000" })) === 60000, "positive env opts into a bound");
  assert(patchDecisionMs(env({ KONO_PATCH_DECISION_MS: "99999999999" })) === 7 * 24 * 60 * 60_000, "cap is 7 days");
  assert(askUserMs(env({})) === 0, "ask_user parks indefinitely by default");
  assert(askUserMs(env({ KONO_ASK_USER_MS: "3600000" })) === 3600000, "ask_user cap raised past old 900s");
});

test("Patch decision timed out — rejected: wait parks until the human decides", async () => {
  const runId = `run-${crypto.randomUUID()}`;
  let settled = false;
  const waiting = waitPatchDecision(runId, "call_park", { pollMs: 10 })
    .then((r) => { settled = true; return r; });
  await new Promise((r) => setTimeout(r, 250));
  assert(!settled, "no auto-reject while the user is still reading");
  await decidePatchProposal(runId, "call_park", "apply");
  const got = await waiting;
  assert(got.decision === "apply" && got.timedOut === false, `decision honored, got ${JSON.stringify(got)}`);
});

test("resume restores pending patch card exactly (fs_write new file +179, cut, resume, apply)", async () => {
  const runId = `run-${crypto.randomUUID()}`;
  const diff = [
    "--- /dev/null",
    "+++ b/HolographicSecuritySticker.js",
    "@@ -0,0 +1,179 @@",
    ...Array.from({ length: 179 }, (_, i) => `+line ${i + 1}`),
  ].join("\n");
  const call = {
    id: "call_sticker",
    name: "fs_write",
    arguments: JSON.stringify({ path: "HolographicSecuritySticker.js", content: "x\n".repeat(179) }),
  };
  const proposal = {
    callId: call.id, name: "fs_write", path: "HolographicSecuritySticker.js",
    diff, changed: true, created: true,
  };
  const opened = await openPatchProposal({ runId, owner: "owner-1", round: 3, call, proposal });
  assert(opened.status === "pending", "proposal persisted pending before card shows");
  // Stream cut here. Resume lists the exact card:
  const listed = await listRunPatchProposals(runId);
  assert(listed.length === 1, "one proposal restored");
  const card = publicPatchProposal(listed[0]);
  assert(card.proposal.diff === diff, "diff restored byte-exact");
  assert(card.proposal.created === true && card.status === "pending", "decision state restored");
  // User applies after resume; consume exactly once.
  await decidePatchProposal(runId, call.id, "apply");
  const won = await consumePatchProposal(runId, call.id);
  assert(won?.status === "apply" && won.arguments === call.arguments, "apply claimed with original arguments");
  assert(await consumePatchProposal(runId, call.id) === null, "second consume refused — never double-apply");
  // Resume message injection: dangling call gets its tool result.
  const cp = {
    version: 1, runId, owner: "owner-1", claim: null, status: "checkpointed",
    createdAt: 0, updatedAt: 0, seq: 1, toolRound: 3, streamedText: "",
    streamedTextByteOffset: 0, tried: [], seenCalls: [], pendingToolCalls: [],
    stallRounds: 0, gateRounds: 0, lengthTurns: 0, lastEventSeq: 0, persistent: true,
    messages: [
      { role: "user", content: "make the sticker" },
      { role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: "fs_write", arguments: call.arguments } }] },
    ],
  } as unknown as RunCheckpoint;
  const { messages, pending } = buildResumeMessages(cp, undefined, new Map([
    [call.id, { name: "fs_write", content: JSON.stringify({ ok: true, path: "HolographicSecuritySticker.js" }) }],
  ]));
  const toolMsg = (messages as any[]).find((m) => m.role === "tool" && m.tool_call_id === call.id);
  assert(toolMsg, "applied patch result injected against the dangling call id");
  assert(pending.length === 0, "settled patch is not pending re-decision");
});

test("ask_user parks: no expiry by default, late answer still lands", async () => {
  const runId = `run-${crypto.randomUUID()}`;
  const record = await openQuestion({
    runId, owner: "owner-1",
    call: { id: "call_q", name: "ask_user", arguments: JSON.stringify({ question: "Which lane?" }) },
  });
  assert(record.expiresAt === 0, "question parks indefinitely (expiresAt 0 sentinel)");
  const outcome = await answerQuestion({
    runId, callId: "call_q", owner: "owner-1", answer: "fast",
    now: Date.now() + 24 * 60 * 60_000, // a day later: still answerable
  });
  assert(outcome.ok, "answer a day later is accepted, not expired");
});

test("resume health gate: host-down/edge-429 waits do not burn the park window", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-resume.js", import.meta.url));
  const a = src.indexOf("// ---- resume resilience ----");
  const b = src.indexOf("// ---- end resume resilience ----");
  const isHtmlResponse = (res: any) => (res?.headers?.get?.("content-type") ?? "").includes("text/html");
  const fn = new Function("isHtmlResponse",
    `${src.slice(a, b)}; return { konoResumeFetch, KonoResumeWaiting };`);
  const { konoResumeFetch, KonoResumeWaiting } = fn(isHtmlResponse) as any;
  const fakeRes = (status: number, json?: unknown) => ({
    ok: status < 300, status,
    headers: { get: (n: string) => n === "content-type" ? "text/html" : null },
    body: { cancel: async () => {} },
    clone: () => ({ json: async () => json ?? {} }),
    json: async () => json ?? {},
  });
  // Window 10s, but host-down backoff+health polls total >10s wall:
  // must still succeed instead of parking.
  let now = 0;
  const sequence = [fakeRes(503), fakeRes(429), fakeRes(200)];
  let sends = 0;
  const probes = [false, false, true, true];
  const res = await konoResumeFetch({
    runId: "run-park-window",
    send: async () => sequence[sends++],
    healthProbe: async () => probes.shift() ?? true,
    sleep: async (ms: number) => { now += ms; },
    now: () => now,
    rand: () => 0,
    windowMs: 10_000,
  });
  assert(res.status === 200, "resume succeeds despite wall time beyond window");
  assert(now > 10_000, `host-down time really exceeded the window (${now}ms)`);
  // patch_pending parks as waiting, carrying the exact card.
  let waiting: any = null;
  try {
    await konoResumeFetch({
      runId: "run-waiting",
      send: async () => ({
        ok: false, status: 409,
        headers: { get: (n: string) => n === "content-type" ? "application/json" : null },
        body: { cancel: async () => {} },
        clone: () => ({ json: async () => ({ error: { code: "patch_pending" }, patch_proposals: [{ call_id: "c1", proposal: { callId: "c1", diff: "+x" } }] }) }),
        json: async () => ({}),
      }),
      sleep: async () => {}, now: () => 0, rand: () => 0,
    });
  } catch (e) { waiting = e; }
  assert(waiting instanceof KonoResumeWaiting, "patch_pending parks as waiting, not failure");
  assert(waiting.patchProposals[0].proposal.diff === "+x", "exact card carried to the client");
  assert(/waiting for your patch decision/.test(waiting.message), "honest waiting message");
});
