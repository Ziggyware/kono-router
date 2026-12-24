/** Windowed hedged dispatch: bounded concurrency, intelligent picks,
 *  exhaustive attempts preserved. */
import {
  hedgedDispatch, pickNext, HEDGE,
} from "../routes/dispatch/hedge.ts";
import { runBounded, sortSyncTasks, syncConcurrency } from "../engine/providers/sync.ts";

// deno-lint-ignore-file no-explicit-any

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const cand = (provider: string, model = "m"): any => ({
  tupleId: `${provider}::${model}`, providerId: provider, modelId: model,
  iqEffective: 0.7, supportsReasoning: false, supportsVision: false, isCodingSpecialist: false,
  contextWindow: 128000, reliabilityDraw: 0.6, ewmaTtftMs: 2000, ewmaTps: 40,
  logTtftMu: Math.log(2000), logTtftSigma: 0.5, expectedFastMs: 8000, smartScore: 0.7,
  toolCompetence: 0, toolPulls: 0,
});

const span: any = { child: () => span, event: () => {}, end: () => {}, run: (fn: any) => fn() };
const up = (text: string): any => ({
  t0: performance.now(), ttftMs: 5, head: [{ content: text }],
  tail: (async function* () {})(),
});

// The exhaustive-sweep policy shape the phase dispatch uses (bounded deep
// window over the whole catalog) — kept here as the reference shape for
// the sliding-window assertions below.
const SWEEP_POLICY = {
  maxInflight: 10,
  window: 6,
  tailProbability: 0.45,
  hedgeMinMs: 250,
  hedgeMaxMs: 1_000,
  killFloorMs: 6_000,
  killCeilMs: 30_000,
  burst: true,
};

Deno.test("hedge policy: sweep keeps a bounded burst launch window, base policies unchanged", () => {
  assert(SWEEP_POLICY.burst, "sweep burst-fills its window");
  assert(SWEEP_POLICY.window >= 2 && SWEEP_POLICY.window < SWEEP_POLICY.maxInflight,
    `sweep window bounded: ${SWEEP_POLICY.window} < ${SWEEP_POLICY.maxInflight}`);
  for (const mode of ["fast", "smart", "code", "reasoning"] as const) {
    assert(!HEDGE[mode].burst, `${mode} keeps staggered launch`);
  }
});

Deno.test("hedge window: a slow catalog never opens more than `window` sockets at once", async () => {
  const order = Array.from({ length: 24 }, (_, i) => cand(`p${i}`));
  let live = 0;
  let maxLive = 0;
  const started: string[] = [];
  const execute = (c: any, signal: AbortSignal): Promise<any> => {
    started.push(c.providerId);
    live++;
    maxLive = Math.max(maxLive, live);
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        live--;
        reject(signal.reason ?? new Error("aborted"));
      }, { once: true });
      // Never resolves on its own: only the master abort ends this test.
    });
  };
  const master = new AbortController();
  const done = hedgedDispatch(order, "fast", [{ role: "user", content: "hi" }], {},
    master.signal, new Set(), 100, span, SWEEP_POLICY, { execute, onHedgeLoss: () => {} });
  await new Promise((r) => setTimeout(r, 120));
  assert(started.length >= SWEEP_POLICY.window, `window filled: ${started.length}`);
  assert(maxLive <= SWEEP_POLICY.window, `never wider than the window: ${maxLive} > ${SWEEP_POLICY.window}`);
  assert(started.length < order.length, `did NOT open every endpoint at once (${started.length}/${order.length})`);
  master.abort(new Error("test done"));
  await done.catch(() => {});
});

Deno.test("hedge window: fast failures refill the pipe — every candidate is still attempted", async () => {
  const order = Array.from({ length: 30 }, (_, i) => cand(`dead${i}`));
  const started: string[] = [];
  const execute = (c: any): Promise<any> => {
    started.push(c.providerId);
    return Promise.reject(new Error(`connect ECONNREFUSED ${c.providerId}`));
  };
  let err: unknown = null;
  try {
    await hedgedDispatch(order, "fast", [{ role: "user", content: "hi" }], {},
      new AbortController().signal, new Set(), 100, span, SWEEP_POLICY, { execute, onHedgeLoss: () => {} });
  } catch (e) {
    err = e;
  }
  assert(err, "dispatch failed as expected");
  assert(started.length === order.length,
    `exhaustive guarantee kept under windows: ${started.length}/${order.length}`);
  const failures = (err as { tupleFailures?: unknown[] })?.tupleFailures;
  assert(Array.isArray(failures) && failures.length === order.length,
    "every attempt recorded in the failure ledger");
});

Deno.test("pickNext: endpoint-cooled providers are deferred, never dropped", () => {
  const queue = [cand("cooled"), cand("fresh1"), cand("fresh2"), cand("busyprov"), cand("cooled2")];
  const busy = new Set(["busyprov"]);
  const cooled = new Map([["cooled", Date.now() + 60_000], ["cooled2", Date.now() + 60_000]]);
  const i1 = pickNext(queue, busy, cooled);
  assert(i1 === 1, `first fresh pick wins over cooled/busy: ${i1}`);
  queue.splice(i1, 1); // launch() removes the picked candidate
  const i2 = pickNext(queue, busy, cooled);
  assert(i2 === 1, `second pick is the other fresh candidate: ${i2}`);
  // Only cooled candidates remain available → fallback reaches them.
  const cooledQueue = [cand("cooled"), cand("busyprov")];
  assert(pickNext(cooledQueue, busy, cooled) === 0, "cooled reached when nothing fresh remains");
  // A cooled-until in the past is fresh again.
  assert(pickNext([cand("old")], new Set(), new Map([["old", Date.now() - 1]])) === 0, "cool-down expiry restores picks");
});

Deno.test("hedge window: provider cool-down skips a dead endpoint's siblings while others live", async () => {
  Deno.env.set("KONO_PROVIDER_COOL_MS", "60000");
  try {
    // Window 6: the dead host's first model fails fast and cools the host
    // while several live candidates are still free behind it — the refill
    // must take a live one, not the dead host's next model.
    const order = [
      cand("deadhost", "m1"),
      cand("live1"), cand("live2"), cand("live3"), cand("live4"), cand("live5"), cand("live6"),
      cand("deadhost", "m2"), cand("deadhost", "m3"),
    ];
    const started: string[] = [];
    const execute = (c: any, signal: AbortSignal): Promise<any> => {
      started.push(`${c.providerId}:${c.modelId}`);
      if (c.providerId === "deadhost") {
        return Promise.reject(new Error("connect ETIMEDOUT deadhost"));
      }
      return new Promise((resolve) => setTimeout(() => resolve(up("correct answer")), 60));
    };
    const won = await hedgedDispatch(order, "fast", [{ role: "user", content: "hi" }], {},
      new AbortController().signal, new Set(), 100, span, SWEEP_POLICY,
      { execute, onHedgeLoss: () => {} });
    assert(won.cand.providerId.startsWith("live"), `winner from a live provider: ${won.cand.providerId}`);
    const deadStarts = started.filter((s) => s.startsWith("deadhost"));
    assert(deadStarts.length === 1,
      `dead host's remaining models deferred while live ones were free: ${deadStarts.join(",")}`);
  } finally {
    Deno.env.delete("KONO_PROVIDER_COOL_MS");
  }
});

Deno.test("sync scheduling: bounded runner never exceeds its limit and survives throws", async () => {
  let live = 0;
  let maxLive = 0;
  const items = Array.from({ length: 12 }, (_, i) => i);
  await runBounded(items, 3, async (i) => {
    live++;
    maxLive = Math.max(maxLive, live);
    await new Promise((r) => setTimeout(r, 5 + (i % 3)));
    live--;
    if (i % 4 === 0) throw new Error(`task ${i} boom`);
  });
  assert(maxLive <= 3, `concurrency capped: ${maxLive}`);
  assert(live === 0, "all tasks settled");
});

Deno.test("sync scheduling: keyed providers sync before the rest, stable order", () => {
  const tasks = [
    { provider: { id: "zeta" } }, { provider: { id: "alpha" } },
    { provider: { id: "keyed-b" } }, { provider: { id: "keyed-a" } },
  ];
  const keyed = new Set(["keyed-a", "keyed-b"]);
  const sorted = sortSyncTasks(tasks as never, keyed).map((t) => t.provider.id);
  assert(sorted.join(",") === "keyed-a,keyed-b,alpha,zeta", `order: ${sorted}`);
  assert(syncConcurrency() >= 1, "sync concurrency floor");
});
