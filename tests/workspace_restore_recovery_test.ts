import { createSnapshot, restoreSnapshot } from "../toolbox/files/checkpoint.ts";
import { store, type Store } from "../toolbox/store.ts";
import { allManifests, putFile, readAll, workspaceSig, quota } from "../toolbox/files/store.ts";

function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
const currentSig = async (s: Store) => workspaceSig(s, await allManifests(s));

Deno.test("restore creates a discoverable safety checkpoint and can undo a completed restore", async () => {
  const s = store({namespace: crypto.randomUUID()});
  await putFile(s, "a.txt", new TextEncoder().encode("old"));
  const target = await createSnapshot(s, "target", Date.now());
  await putFile(s, "a.txt", new TextEncoder().encode("new"));
  await putFile(s, "extra.bin", new Uint8Array([0, 255]));
  const before = await currentSig(s);
  const result = await restoreSnapshot(s, target.id, before);
  const backup = String(result.safety_checkpoint);
  const meta = await s.get<{sig:string}>(["checkpoint", "meta", backup]);
  assert(meta?.sig === before, "safety snapshot is persisted and has original signature");
  await restoreSnapshot(s, backup, await currentSig(s));
  assert(await currentSig(s) === before, "undo returns the pre-restore workspace");
  const files = await allManifests(s);
  assert(files.length === 2 && (await readAll(s, files.find((m) => m.path === "extra.bin")!))[1] === 255, "binary content retained");
});

Deno.test("partial restore exposes a safety id and a damaged workspace can be recovered", async () => {
  const base = store({namespace: crypto.randomUUID()});
  await putFile(base, "a.txt", new TextEncoder().encode("original"));
  const target = await createSnapshot(base, "target", Date.now());
  await putFile(base, "a.txt", new TextEncoder().encode("changed"));
  const original = await currentSig(base);
  let fail = true;
  const broken: Store = {...base, del: async (key) => {
    if (fail && key[0] === "fs" && key[1] === "m") { fail = false; throw new Error("injected manifest failure"); }
    return base.del(key);
  }};
  let message = "";
  try { await restoreSnapshot(broken, target.id, original); } catch (e) { message = String(e); }
  const backup = /Safety checkpoint ([a-z0-9]+)/.exec(message)?.[1];
  assert(backup && /may be partial/.test(message), message);
  let refused = false;
  try { await restoreSnapshot(base, backup, await currentSig(base)); } catch { refused = true; }
  assert(refused, "damaged file should not be silently snapshotted");
  const recovered = await restoreSnapshot(base, backup, await currentSig(base), true);
  assert(recovered.sig === original && recovered.safety_checkpoint === null, "explicit recovery restores pre-restore bytes");
  const [m] = await allManifests(base);
  assert(new TextDecoder().decode(await readAll(base, m)) === "changed", "pre-restore content recovered");
  const q = await quota(base); assert(q.files === 1 && q.bytes === 7, "quota repaired");
});

Deno.test("stale restore confirmation does not create backup or modify files", async () => {
  const s = store({namespace: crypto.randomUUID()});
  await putFile(s, "a.txt", new TextEncoder().encode("x"));
  const snapshot = await createSnapshot(s, "target", Date.now());
  await putFile(s, "a.txt", new TextEncoder().encode("y"));
  let refused = false;
  try { await restoreSnapshot(s, snapshot.id, snapshot.sig); } catch { refused = true; }
  assert(refused, "stale signature refused");
  assert((await s.list(["checkpoint", "meta"])).length === 1, "no extra checkpoint");
  assert(new TextDecoder().decode(await readAll(s, (await allManifests(s))[0])) === "y", "workspace untouched");
});

Deno.test("backup storage failure leaves the workspace untouched", async () => {
  const base = store({namespace: crypto.randomUUID()});
  await putFile(base, "a.txt", new TextEncoder().encode("old"));
  const target = await createSnapshot(base, "target", Date.now());
  await putFile(base, "a.txt", new TextEncoder().encode("new"));
  const before = await currentSig(base);
  const broken: Store = {...base, put: async (key, value, ttl) => {
    if (key[0] === "checkpoint") throw new Error("backup storage unavailable");
    return base.put(key, value, ttl);
  }};
  let failure = "";
  try { await restoreSnapshot(broken, target.id, before); } catch (e) { failure = String(e); }
  assert(/backup storage unavailable/.test(failure), failure);
  assert(await currentSig(base) === before, "no destructive change before backup succeeds");
  assert(new TextDecoder().decode(await readAll(base, (await allManifests(base))[0])) === "new", "bytes unchanged");
});

Deno.test("restore protects its target checkpoint during retention pruning", async () => {
  const s = store({namespace: crypto.randomUUID()});
  await putFile(s, "a", new TextEncoder().encode("a"));
  const target = await createSnapshot(s, "oldest", Date.now() - 1000);
  for (let i = 0; i < 4; i++) await createSnapshot(s, `later ${i}`, Date.now() - 500 + i);
  await putFile(s, "a", new TextEncoder().encode("changed"));
  const restored = await restoreSnapshot(s, target.id, await currentSig(s));
  assert(await s.get(["checkpoint", "meta", target.id]), "target retained during automatic backup");
  assert(await s.get(["checkpoint", "meta", String(restored.safety_checkpoint)]), "backup retained");
  assert((await s.list(["checkpoint", "meta"])).length === 5, "retention remains bounded");
});

Deno.test("safety checkpoint restore works with Deno KV", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const s = store({kv, namespace: crypto.randomUUID()});
    await putFile(s, "one.txt", new TextEncoder().encode("one"));
    const target = await createSnapshot(s, "one", Date.now());
    await putFile(s, "one.txt", new TextEncoder().encode("two"));
    const before = await currentSig(s);
    const restored = await restoreSnapshot(s, target.id, before);
    await restoreSnapshot(s, String(restored.safety_checkpoint), await currentSig(s));
    assert(await currentSig(s) === before, "KV safety checkpoint restores original signature");
  } finally { kv.close(); }
});

Deno.test("memory and KV listings return the same relative keys", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    for (const s of [store({namespace: crypto.randomUUID()}), store({kv, namespace: crypto.randomUUID()})]) {
      await s.put(["x"], 0);
      await s.put(["x", "a"], 1);
      await s.put(["x", "b", "c"], 2);
      const rows = await s.list<number>(["x"]);
      assert((await s.list<number>(["x"], {limit: 1}))[0]?.value === 1, "prefix value must not consume result limit");
      assert(JSON.stringify(rows) === JSON.stringify([{key:["a"],value:1},{key:["b","c"],value:2}]), JSON.stringify(rows));
    }
  } finally { kv.close(); }
});
