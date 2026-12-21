/** Conn gate: the process-wide upstream connection governor. */
import {
  acquireUpstream, connGateStats, resetConnGateForTest, withUpstreamSlot,
} from "../engine/conn-gate.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const tick = () => new Promise((r) => setTimeout(r, 5));

function withEnv(overrides: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, Deno.env.get(k));
    Deno.env.set(k, v);
  }
  return fn().finally(() => {
    for (const [k, v] of prev) {
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    }
    resetConnGateForTest();
  });
}

Deno.test("conn gate: global cap holds; release frees the oldest waiter", async () => {
  await withEnv({ KONO_MAX_UPSTREAM_CONNS: "2", KONO_MAX_CONNS_PER_HOST: "2" }, async () => {
    resetConnGateForTest();
    const r1 = await acquireUpstream("a.example", "chat");
    const r2 = await acquireUpstream("b.example", "chat");
    assert(connGateStats().live === 2, "two live");
    let third = false;
    const p3 = acquireUpstream("c.example", "chat").then((r) => {
      third = true;
      return r;
    });
    await tick();
    assert(!third, "third waits at the global cap");
    r1();
    const r3 = await p3;
    assert(third && connGateStats().live === 2, "release granted the waiter");
    r2();
    r3();
    assert(connGateStats().live === 0, "all released");
  });
});

Deno.test("conn gate: per-host cap independent of global headroom", async () => {
  await withEnv({ KONO_MAX_UPSTREAM_CONNS: "4", KONO_MAX_CONNS_PER_HOST: "1" }, async () => {
    resetConnGateForTest();
    const a1 = await acquireUpstream("a.example", "chat");
    let a2Done = false;
    const pa2 = acquireUpstream("a.example", "chat").then((r) => {
      a2Done = true;
      return r;
    });
    // Different host still admitted while a.example is at its per-host cap.
    const b1 = await acquireUpstream("b.example", "chat");
    await tick();
    assert(!a2Done, "same host waits at per-host cap");
    a1();
    const a2 = await pa2;
    assert(a2Done, "same host waiter admitted after release");
    b1();
    a2();
    assert(connGateStats().live === 0, "drained");
  });
});

Deno.test("conn gate: interactive lanes outrank background sync", async () => {
  await withEnv({ KONO_MAX_UPSTREAM_CONNS: "1", KONO_MAX_CONNS_PER_HOST: "1" }, async () => {
    resetConnGateForTest();
    const held = await acquireUpstream("a.example", "chat");
    const order: string[] = [];
    const syncP = acquireUpstream("s1.example", "sync").then((r) => {
      order.push("sync");
      return r;
    });
    const chatP = acquireUpstream("c1.example", "chat").then((r) => {
      order.push("chat");
      return r;
    });
    await tick();
    assert(order.length === 0, "both queued while the slot is held");
    held();
    const chatRel = await chatP;
    assert(order.join(",") === "chat", `chat queued later but ran first: ${order}`);
    chatRel();
    const syncRel = await syncP;
    assert(order.join(",") === "chat,sync", "sync ran after chat released");
    syncRel();
    assert(connGateStats().live === 0, "drained");
  });
});

Deno.test("conn gate: abort while queued rejects and loses the place", async () => {
  await withEnv({ KONO_MAX_UPSTREAM_CONNS: "1", KONO_MAX_CONNS_PER_HOST: "1" }, async () => {
    resetConnGateForTest();
    const held = await acquireUpstream("a.example", "chat");
    const ctrl = new AbortController();
    const queued = acquireUpstream("b.example", "chat", ctrl.signal);
    ctrl.abort(new Error("KILLED_BY_TIMER"));
    let err: unknown = null;
    try {
      await queued;
    } catch (e) {
      err = e;
    }
    assert(err instanceof Error && err.message === "KILLED_BY_TIMER", `abort reason preserved: ${err}`);
    assert(connGateStats().waiting === 0, "aborted waiter dequeued");
    held();
    // The freed slot goes to fresh callers, not the aborted waiter.
    const fresh = await acquireUpstream("c.example", "chat");
    fresh();
    assert(connGateStats().live === 0, "drained");
  });
});

Deno.test("conn gate: withUpstreamSlot releases on throw and is idempotent", async () => {
  await withEnv({ KONO_MAX_UPSTREAM_CONNS: "1", KONO_MAX_CONNS_PER_HOST: "1" }, async () => {
    resetConnGateForTest();
    let threw = false;
    try {
      await withUpstreamSlot("a.example", "sync", () => Promise.reject(new Error("boom")));
    } catch {
      threw = true;
    }
    assert(threw, "error propagated");
    assert(connGateStats().live === 0, "slot released after throw");
    const release = await acquireUpstream("a.example", "chat");
    release();
    release();
    assert(connGateStats().live === 0, "double release is a no-op");
  });
});

Deno.test("conn gate: capacity is fully usable (no leak under churn)", async () => {
  await withEnv({ KONO_MAX_UPSTREAM_CONNS: "3", KONO_MAX_CONNS_PER_HOST: "2" }, async () => {
    resetConnGateForTest();
    for (let i = 0; i < 25; i++) {
      const r = await acquireUpstream(`h${i % 5}.example`, i % 2 ? "chat" : "sync");
      r();
    }
    const s = connGateStats();
    assert(s.live === 0 && s.waiting === 0, `churn drained: ${JSON.stringify(s)}`);
  });
});
