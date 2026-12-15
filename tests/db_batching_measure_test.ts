// DB round-trip measurement: counting fake KV with simulated 2ms
// network latency per operation. Old patterns (per-key set/delete/get
// loops) vs batched (atomic commit / getMany / in-flight dedupe).
// Numbers are logged; op counts asserted so regressions fail loudly.
import { systemStore } from "../toolbox/store.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}

function countingKv(latencyMs = 2) {
  const map = new Map<string, { value: unknown; ver: number }>();
  const ops = { get: 0, getMany: 0, set: 0, delete: 0, atomicCommit: 0, list: 0 };
  const sleep = () => new Promise((r) => setTimeout(r, latencyMs));
  const id = (k: readonly unknown[]) => JSON.stringify(k);
  const kv = {
    async get(key: readonly unknown[]) {
      ops.get++; await sleep();
      const e = map.get(id(key));
      return { key: [...key], value: e?.value ?? null, versionstamp: e ? String(e.ver) : null };
    },
    async getMany(keys: readonly (readonly unknown[])[]) {
      ops.getMany++; await sleep();
      return keys.map((key) => {
        const e = map.get(id(key));
        return { key: [...key], value: e?.value ?? null, versionstamp: e ? String(e.ver) : null };
      });
    },
    async set(key: readonly unknown[], value: unknown) {
      ops.set++; await sleep();
      const ver = (map.get(id(key))?.ver ?? 0) + 1;
      map.set(id(key), { value, ver });
      return { ok: true, versionstamp: String(ver) };
    },
    async delete(key: readonly unknown[]) { ops.delete++; await sleep(); map.delete(id(key)); },
    atomic() {
      const checks: Array<{ key: readonly unknown[]; versionstamp: string | null }> = [];
      const sets: Array<[readonly unknown[], unknown]> = [];
      const dels: Array<readonly unknown[]> = [];
      const b = {
        check(e: { key: readonly unknown[]; versionstamp: string | null }) { checks.push(e); return b; },
        set(k: readonly unknown[], v: unknown) { sets.push([k, v]); return b; },
        delete(k: readonly unknown[]) { dels.push(k); return b; },
        async commit() {
          ops.atomicCommit++; await sleep();
          for (const c of checks) {
            const cur = map.get(id(c.key));
            if ((cur ? String(cur.ver) : null) !== c.versionstamp) return { ok: false };
          }
          for (const [k, v] of sets) map.set(id(k), { value: v, ver: (map.get(id(k))?.ver ?? 0) + 1 });
          for (const k of dels) map.delete(id(k));
          return { ok: true, versionstamp: "1" };
        },
      };
      return b;
    },
    list() { ops.list++; return (async function* () {})(); },
    close() {},
  };
  return { kv: kv as unknown as Deno.Kv, ops, map };
}

const total = (ops: Record<string, number>) => Object.values(ops).reduce((a, b) => a + b, 0);

Deno.test("measure: chunk publish/cleanup + reads, old loops vs batched", async () => {
  const N = 50; // typical checkpoint/conversation chunk count
  // OLD: sequential per-key set, Promise.all per-key delete, per-key get
  {
    const { kv, ops } = countingKv();
    const t0 = performance.now();
    for (let i = 0; i < N; i++) await kv.set(["chunks", i], "x".repeat(1000));
    const writeMs = performance.now() - t0;
    const t1 = performance.now();
    await Promise.all(Array.from({ length: N }, (_, i) => kv.delete(["chunks", i])));
    console.log(`[db] OLD publish ${N} chunks: ${ops.set} round trips, ${writeMs.toFixed(0)}ms sequential; cleanup ${ops.delete} round trips, ${(performance.now() - t1).toFixed(0)}ms parallel`);
    assert(ops.set === N && ops.delete === N, "old pattern op count");
  }
  // NEW: Store.putMany/delMany (one atomic commit each)
  {
    const { kv, ops } = countingKv();
    const s = systemStore(kv);
    const t0 = performance.now();
    await s.putMany(Array.from({ length: N }, (_, i) => ({ key: ["chunks", String(i)], value: "x".repeat(1000) })));
    const writeMs = performance.now() - t0;
    const t1 = performance.now();
    const vals = await s.getMany(Array.from({ length: N }, (_, i) => ["chunks", String(i)]));
    const readMs = performance.now() - t1;
    assert(vals.every((v) => typeof v === "string"), "getMany values");
    await s.delMany(Array.from({ length: N }, (_, i) => ["chunks", String(i)]));
    console.log(`[db] NEW publish ${N} chunks: 1 commit, ${writeMs.toFixed(0)}ms; read ${ops.getMany} getMany, ${readMs.toFixed(0)}ms; cleanup 1 commit; total ops ${total(ops)}`);
    assert(ops.atomicCommit === 2, `putMany+delMany = 2 commits, got ${ops.atomicCommit}`);
    assert(ops.getMany === Math.ceil(N / 10), "getMany in 10-key groups");
    assert(ops.set === 0 && ops.delete === 0 && ops.get === 0, "no per-key ops");
  }
  // In-flight dedupe: 20 concurrent identical gets = 1 round trip
  {
    const { kv, ops } = countingKv();
    const s = systemStore(kv);
    await s.put(["k"], { v: 1 });
    const before = ops.get;
    const all = await Promise.all(Array.from({ length: 20 }, () => s.get(["k"])));
    console.log(`[db] dedupe: 20 concurrent gets -> ${ops.get - before} round trip`);
    assert(ops.get - before === 1, "concurrent identical gets dedupe");
    assert(all.every((v) => (v as { v: number }).v === 1), "all callers get value");
    await s.get(["k"]);
    assert(ops.get - before === 2, "later get re-reads (no stale cache)");
  }
});
