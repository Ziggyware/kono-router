// deno-lint-ignore-file no-explicit-any
/**
 * Resume-path checkpoint-save timeout tests (fast-fail repair).
 *
 * The silence abort fires in ~150ms, but the resume path used to await
 * its checkpoint save with no timeout: under KV lock contention
 * ("database is locked") the save stalled, the response stayed open past
 * the 10s bound in tests/fastfail_repro_test.ts (e), and would have
 * burned the window to the ~120s gateway kill. The save is now bounded
 * (CHECKPOINT_SAVE_TIMEOUT_MS, default 10000ms — far below the 30s
 * silence budget and the 105s hard bound): on timeout the run ends with
 * the best state available — a resume frame from the last persisted
 * checkpoint, or a clear CHECKPOINT_SAVE_TIMEOUT error when no
 * checkpoint could be saved at all — never a silent hang.
 *
 * The hanging save is faked at the handleTailError sink seam (a
 * never-resolving save promise), the same seam the repro tests use to
 * fake upstreams; no test waits on a real KV lock.
 *
 * Run: deno test --unstable-kv -A tests/chat_resume_save_timeout_test.ts
 */
import { handleTailError } from "../routes/chat/idle.ts";
import type { TailErrorSink } from "../routes/chat/idle.ts";
import { checkpointSaveTimeoutMs } from "../routes/chat/checkpoint-resume.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const SILENCE_ERROR = new Error("TIMEOUT_UPSTREAM_SILENCE: 150ms");
const COMMITTED = {
  streamedText: "Here is a complete introductory explanation that passes the sixty-four character commit threshold cleanly.\n\n",
  reasoning: "",
  streamedToolCalls: 0,
  toolRound: 0,
  seenCalls: 0,
};
const CAND = { providerId: "up.test", tupleId: "free:fast" };

function setEnv(vars: Record<string, string>): Record<string, string | undefined> {
  const before: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { before[k] = Deno.env.get(k); Deno.env.set(k, v); }
  return before;
}
function restoreEnv(before: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(before)) {
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
}

async function raceSettle<T>(p: Promise<T>, ms: number): Promise<{ settled: boolean; value?: T; error?: unknown; ms: number }> {
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      p.then((value) => ({ settled: true as const, value })),
      new Promise<{ settled: false }>((resolve) => { timer = setTimeout(() => resolve({ settled: false as const }), ms); }),
    ]);
    return { ...out, ms: Math.round(performance.now() - t0) };
  } catch (error) {
    return { settled: true, error, ms: Math.round(performance.now() - t0) };
  } finally { clearTimeout(timer); }
}

/** A never-resolving save: the KV-store-stalled case, faked. */
const hangingSave = (): Promise<{ ok: boolean; seq: number }> => new Promise(() => {});

function fakeSink(over: Partial<TailErrorSink> = {}): TailErrorSink {
  return {
    span: { end() {}, event() {} } as any,
    tuple: CAND.tupleId,
    contentChars: COMMITTED.streamedText.length,
    save: hangingSave,
    frame: (type, seq) => `data: ${JSON.stringify({ type, seq })}\n\n`,
    checkpointSeq: 0,
    streamedText: COMMITTED.streamedText,
    ...over,
  };
}

test("resume save timeout defaults to 10000ms, honours env, rejects invalid values", async () => {
  const before = setEnv({ KONO_CHECKPOINT_SAVE_TIMEOUT_MS: "" });
  try {
    Deno.env.delete("KONO_CHECKPOINT_SAVE_TIMEOUT_MS");
    assert(checkpointSaveTimeoutMs() === 10_000, `default must be 10000, got ${checkpointSaveTimeoutMs()}`);
    for (const bad of ["", "0", "-1", "NaN"]) {
      Deno.env.set("KONO_CHECKPOINT_SAVE_TIMEOUT_MS", bad);
      assert(checkpointSaveTimeoutMs() === 10_000, `invalid ${JSON.stringify(bad)} must keep the default`);
    }
    Deno.env.set("KONO_CHECKPOINT_SAVE_TIMEOUT_MS", "100");
    assert(checkpointSaveTimeoutMs() === 100);
  } finally {
    restoreEnv(before);
  }
});

test("hanging resume save with a prior checkpoint ends with a best-effort resume frame, not a hang", async () => {
  const before = setEnv({ KONO_CHECKPOINT_SAVE_TIMEOUT_MS: "100" });
  try {
    const sink = fakeSink({ checkpointSeq: 7 });
    const t0 = performance.now();
    const r = await raceSettle(
      handleTailError(SILENCE_ERROR, COMMITTED, 0, true, CAND, 1, 1, sink),
      2000,
    );
    const ms = Math.round(performance.now() - t0);
    assert(r.settled, `handleTailError hung on a stalled save (still open after ${ms}ms) — the response would hang to the gateway kill`);
    assert(!r.error, `handleTailError threw instead of terminating: ${r.error}`);
    assert(r.value?.done === true, "resume with a prior checkpoint must close the run (done: true)");
    assert(
      r.value?.frames.includes('"type":"resume"') && r.value?.frames.includes('"seq":7') && r.value?.frames.includes("[DONE]"),
      `expected a resume frame at the last persisted seq (7) + [DONE], got ${JSON.stringify(r.value?.frames)} in ${ms}ms`,
    );
    assert(ms < 2000, `resume termination too slow: ${ms}ms (bound 2000ms)`);
  } finally {
    restoreEnv(before);
  }
});

test("hanging resume save with no checkpoint at all ends with a clear save-failure error, not a hang", async () => {
  const before = setEnv({ KONO_CHECKPOINT_SAVE_TIMEOUT_MS: "100" });
  try {
    const sink = fakeSink({ checkpointSeq: 0 });
    const t0 = performance.now();
    const r = await raceSettle(
      handleTailError(SILENCE_ERROR, COMMITTED, 0, true, CAND, 1, 1, sink),
      2000,
    );
    const ms = Math.round(performance.now() - t0);
    assert(r.settled, `handleTailError hung on a stalled save with no checkpoint (still open after ${ms}ms)`);
    assert(!r.error, `handleTailError threw instead of terminating: ${r.error}`);
    assert(r.value?.done === false, "save-failure error path must return done: false (the loop yields [DONE] itself)");
    assert(
      r.value?.frames.includes("CHECKPOINT_SAVE_TIMEOUT") && r.value?.frames.includes("TIMEOUT_UPSTREAM_SILENCE"),
      `expected an error naming the save failure and the original silence abort, got ${JSON.stringify(r.value?.frames)} in ${ms}ms`,
    );
    assert(!r.value?.frames.includes('"type":"resume"'), "must not claim a resume point that does not exist");
    assert(ms < 2000, `save-failure termination too slow: ${ms}ms (bound 2000ms)`);
  } finally {
    restoreEnv(before);
  }
});

test("failed (not hung) resume save with no checkpoint names the save reason", async () => {
  const before = setEnv({ KONO_CHECKPOINT_SAVE_TIMEOUT_MS: "1000" });
  try {
    const sink = fakeSink({
      checkpointSeq: 0,
      save: async () => ({ ok: false, seq: 0, reason: "checkpoint save timed out after 1000ms (KV store stalled)" }),
    });
    const r = await raceSettle(
      handleTailError(SILENCE_ERROR, COMMITTED, 0, true, CAND, 1, 1, sink),
      2000,
    );
    assert(r.settled && !r.error, `handleTailError did not terminate on a failed save: ${r.error}`);
    assert(
      r.value?.frames.includes("checkpoint save timed out after 1000ms"),
      `expected the save reason in the error frame, got ${JSON.stringify(r.value?.frames)}`,
    );
  } finally {
    restoreEnv(before);
  }
});

test("slow-but-under-timeout resume save still checkpoints and resumes normally", async () => {
  const before = setEnv({ KONO_CHECKPOINT_SAVE_TIMEOUT_MS: "1000" });
  try {
    const sink = fakeSink({
      checkpointSeq: 4,
      save: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { ok: true, seq: 9 };
      },
    });
    const r = await raceSettle(
      handleTailError(SILENCE_ERROR, COMMITTED, 0, true, CAND, 1, 1, sink),
      2000,
    );
    assert(r.settled && !r.error, `handleTailError did not terminate on a slow save: ${r.error}`);
    assert(r.value?.done === true, "successful save must close the run (done: true)");
    assert(
      r.value?.frames.includes('"type":"checkpoint"') && r.value?.frames.includes('"seq":9') &&
        r.value?.frames.includes('"type":"resume"') && r.value?.frames.includes("[DONE]"),
      `expected checkpoint(9) + resume frames + [DONE], got ${JSON.stringify(r.value?.frames)}`,
    );
  } finally {
    restoreEnv(before);
  }
});

test("terminal tail error marks the checkpoint failed so the run leaves the resumable banner", async () => {
  // Try-all-providers: upstream errors (HTTP_500 included) now resume
  // post-commit; the remaining terminal tail error is a client
  // disconnect. It used to end the stream
  // without any terminal save: the last "running" checkpoint stayed
  // stale-but-resumable in GET /v1/chat/runs for the 7-day KV TTL, so
  // every failed attempt piled up its own "Interrupted run" card.
  const saved: Array<{ status: string; force?: boolean }> = [];
  const sink = fakeSink({
    checkpointSeq: 3,
    save: async (status, snap) => {
      saved.push({ status, force: snap.force });
      return { ok: true, seq: 4 };
    },
  });
  const r = await raceSettle(
    handleTailError(new Error("CLIENT_DISCONNECTED"), COMMITTED, 1, true, CAND, 1, 1, sink),
    2000,
  );
  assert(r.settled && !r.error, `handleTailError did not terminate: ${r.error}`);
  assert(r.value?.done === false, "error outcome keeps done:false (loop yields [DONE] itself)");
  assert(r.value?.frames.includes("CLIENT_DISCONNECTED"), `error frame carries the failure: ${JSON.stringify(r.value?.frames)}`);
  assert(
    saved.some((s) => s.status === "failed" && s.force === true),
    `terminal save must mark the run failed (force), got ${JSON.stringify(saved)}`,
  );

  // No checkpoint ever persisted (checkpointSeq 0): nothing to retire,
  // and no junk manifest should be minted for a pre-first-save failure.
  const saved2: string[] = [];
  const sink2 = fakeSink({
    checkpointSeq: 0,
    save: async (status) => {
      saved2.push(status);
      return { ok: true, seq: 1 };
    },
  });
  await handleTailError(new Error("CLIENT_DISCONNECTED"), COMMITTED, 1, true, CAND, 1, 1, sink2);
  assert(saved2.length === 0, `no terminal save when nothing was ever checkpointed, got ${JSON.stringify(saved2)}`);
});
