/**
 * Regression test — the runs list must find the caller's runs no matter how
 * large the checkpoint store grows. The endpoint used to fetch one bounded
 * page (500 rows) and filter in memory; with ~1,300 rows in a shared test
 * store the caller's fresh runs fell outside the fetched page and the list
 * came back without them. listOwnedRunManifests paginates to exhaustion.
 *
 * Runs against an in-memory KV so it never touches (or pollutes) the shared
 * default store.
 */
import { listOwnedRunManifests } from "../routes/chat/runs.ts";
import { runKey } from "../routes/chat/checkpoint-store.ts";
import type { Manifest } from "../routes/chat/checkpoint-store.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const assertEq = (a: unknown, b: unknown, msg: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
};

function manifest(runId: string, owner: string, updatedAt: number, status: Manifest["status"]): Manifest {
  return {
    chunkedRun: true,
    version: 1,
    runId,
    owner,
    claim: `claim-${runId}`,
    status,
    createdAt: updatedAt - 1000,
    updatedAt,
    generation: "g1",
    chunks: 0,
    seq: 1,
    lastEventSeq: 1,
    model: "free:auto",
    toolRound: 1,
    messageCount: 1,
    streamedTextBytes: 0,
    pendingToolCalls: [],
    triedCount: 0,
    seenCallCount: 0,
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    persistent: true,
  };
}

Deno.test({
  name: "runs list finds the caller's newest runs past a 500-row store",
  sanitizeResources: false,
  sanitizeOps: false,
  fn: async () => {
    const mem = await Deno.openKv(":memory:");
    try {
      // 600 runs for the caller (newest = run-0599) + 50 for a stranger.
      for (let i = 0; i < 600; i++) {
        const id = `run-${String(i).padStart(4, "0")}`;
        await mem.set(
          runKey(id),
          manifest(id, "owner-a", 1_000_000 + i, i % 10 === 0 ? "running" : "checkpointed"),
        );
      }
      for (let i = 0; i < 50; i++) {
        const id = `other-${String(i).padStart(4, "0")}`;
        await mem.set(runKey(id), manifest(id, "owner-b", 2_000_000 + i, "checkpointed"));
      }
      const runs = await listOwnedRunManifests(mem, "owner-a", [], 50);
      assertEq(runs.length, 50, "limit honored");
      assertEq(runs[0].runId, "run-0599", "newest first");
      assert(runs.every((r) => r.owner === "owner-a"), "only the caller's runs");
      const running = await listOwnedRunManifests(mem, "owner-a", ["running"], 50);
      assertEq(running.length, 50, "status filter caps at the limit");
      assert(running.every((r) => r.status === "running"), "status filter keeps only running");
      assertEq(running[0].runId, "run-0590", "newest running run first");
      const five = await listOwnedRunManifests(mem, "owner-a", [], 5);
      assertEq(
        five.map((r) => r.runId),
        ["run-0599", "run-0598", "run-0597", "run-0596", "run-0595"],
        "small limit takes the newest five",
      );
    } finally {
      mem.close();
    }
  },
});
