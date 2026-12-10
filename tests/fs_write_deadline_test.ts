/**
 * Workspace writes must finish inside their own deadline.
 *
 * Chunked KV storage turns one file write into dozens of round trips, so two
 * things are load-bearing: the workspace tools declare a realistic deadline
 * instead of inheriting the 4s generic default, and those round trips overlap
 * instead of serializing. Both regressed into a `tool_timeout` result from
 * `fs_write`. No network: every KV here is an in-process stub with injected
 * latency, so the timing assertions compare round-trip *counts*, not machine
 * speed.
 */
import { executeTool, getTool } from "../tools.ts";
// deno-lint-ignore no-explicit-any
type Any = any;
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}

/** In-process Deno.Kv stand-in that can be slowed down and that counts
 *  concurrent operations, so overlap is observable without wall-clock luck. */
function fakeKv(latencyMs = 0) {
  const map = new Map<string, unknown>();
  const stats = { inFlight: 0, maxInFlight: 0, chunkGets: 0, chunkSets: 0, deletes: 0 };
  const keyOf = (parts: string[]) => JSON.stringify(parts);
  const isChunk = (parts: string[]) => parts.at(-2) === "c";
  const enter = async () => {
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
  };
  const kv = {
    get: async (parts: string[]) => {
      await enter();
      try {
        if (isChunk(parts)) stats.chunkGets++;
        return { value: map.get(keyOf(parts)) ?? null };
      } finally {
        stats.inFlight--;
      }
    },
    set: async (parts: string[], value: unknown) => {
      await enter();
      try {
        if (isChunk(parts)) stats.chunkSets++;
        map.set(keyOf(parts), value);
      } finally {
        stats.inFlight--;
      }
    },
    delete: async (parts: string[]) => {
      await enter();
      try {
        stats.deletes++;
        map.delete(keyOf(parts));
      } finally {
        stats.inFlight--;
      }
    },
    list: async function* ({ prefix }: { prefix: string[] }) {
      await enter();
      try {
        for (const [k, value] of map) {
          const parts = JSON.parse(k) as string[];
          if (parts.length > prefix.length && prefix.every((p, i) => parts[i] === p)) {
            yield { key: parts, value };
          }
        }
      } finally {
        stats.inFlight--;
      }
    },
  };
  return { kv: kv as unknown as Deno.Kv, stats, map };
}

/** Byte store stub whose listing never settles, standing in for a cold checker. */
function stalledStore() {
  const never = () => new Promise<never>(() => {});
  return {
    get: never,
    put: never,
    update: never,
    del: never,
    list: never,
  } as unknown as ReturnType<typeof import("../toolbox/store.ts").store>;
}

Deno.test("workspace file tools declare a storage-sized deadline, not the 4s generic default", () => {
  for (
    const name of [
      "fs_write",
      "fs_patch",
      "fs_list",
      "fs_grep",
      "fs_delete",
      "fs_move",
      "ws_checkpoint_list",
    ]
  ) {
    const tool = getTool(name);
    assert(tool, `${name} is registered`);
    assert(
      (tool.timeoutMs ?? 0) >= 20_000,
      `${name} must declare its own deadline (got ${tool.timeoutMs}); chunked KV round trips do not fit the 4s default`,
    );
  }
  assert(
    getTool("fs_write")?.timeoutMs === 30_000,
    "fs_write allows for a chunked rewrite plus the post-write check",
  );
});

Deno.test("chunked workspace storage overlaps its round trips", async () => {
  const { putFile, removeFile } = await import("../toolbox/files/store.ts");
  const { store } = await import("../toolbox/store.ts");
  const { kv, stats } = fakeKv(120);
  const s = store({ namespace: `write-overlap-,${crypto.randomUUID()}`, kv });
  const bytes = new Uint8Array(1024 * 1024).fill(97); // 32 chunks
  const started = performance.now();
  await putFile(s, "big.js", bytes);
  const elapsed = performance.now() - started;
  assert(
    stats.chunkSets === 32,
    `expected 32 chunk writes, saw ${stats.chunkSets}`,
  );
  assert(
    stats.maxInFlight >= 4,
    `chunk writes must overlap, peak concurrency was ${stats.maxInFlight}`,
  );
  assert(
    elapsed < 32 * 120,
    `serializing 32 round trips of 120ms takes ${32 * 120}ms, which is what pushed writes past a 4s deadline; took ${elapsed.toFixed(0)}ms`,
  );

  stats.maxInFlight = 0;
  await removeFile(s, "big.js");
  assert(
    stats.maxInFlight >= 4,
    `chunk deletes must overlap too, peak concurrency was ${stats.maxInFlight}`,
  );
});

Deno.test("fs_write overwrites without re-reading the old body, and appends with it", async () => {
  const { kv, stats } = fakeKv();
  const caps = { namespace: `write-reads-${crypto.randomUUID()}`, kv };
  const body = (ch: string) => ch.repeat(70_000); // 3 chunks
  const first = await executeTool("fs_write", { path: "src/app.js", content: body("a") }, { caps });
  assert(first.ok, `first write succeeds: ${JSON.stringify(first).slice(0, 300)}`);
  assert(stats.chunkGets === 0, `a create has no previous body to read (${stats.chunkGets} chunk reads)`);

  const overwritten = await executeTool("fs_write", { path: "src/app.js", content: body("b") }, { caps });
  assert(overwritten.ok, `overwrite succeeds: ${JSON.stringify(overwritten).slice(0, 300)}`);
  assert(
    stats.chunkGets === 0,
    `an overwrite must not pay for reading the old bytes: ${stats.chunkGets} chunk reads`,
  );

  const appended = await executeTool("fs_write", { path: "src/app.js", content: "tail\n", mode: "append" }, { caps });
  assert(appended.ok, `append succeeds: ${JSON.stringify(appended).slice(0, 300)}`);
  assert(stats.chunkGets > 0, "append has to read the current body");
  const read = await executeTool("fs_read", { path: "src/app.js", limit: 1 }, { caps });
  assert(read.ok && String((read as Any).result.content).startsWith("b"), "append kept the existing bytes");
});

Deno.test("fs_write reports a diff only when it previews one", async () => {
  const caps = { namespace: `write-diff-${crypto.randomUUID()}` };
  const written = await executeTool("fs_write", { path: "src/a.txt", content: "one\ntwo\n" }, { caps });
  assert(written.ok, "seed write succeeds");
  const dry = await executeTool("fs_write", { path: "src/a.txt", content: "one\nthree\n", dry_run: true }, { caps });
  assert(dry.ok, "dry run succeeds");
  assert(
    String((dry as Any).result.diff).includes("+three"),
    `dry run previews the change: ${JSON.stringify((dry as Any).result).slice(0, 200)}`,
  );
  const real = await executeTool("fs_write", { path: "src/a.txt", content: "one\nthree\n" }, { caps });
  assert(real.ok, "write succeeds");
  assert(
    (real as Any).result.diff === undefined,
    `a real write reports hashes and diagnostics, not a diff: ${JSON.stringify((real as Any).result).slice(0, 200)}`,
  );
});

Deno.test("the post-write check is advisory and cannot consume the write deadline", async () => {
  const { quickCheck } = await import("../toolbox/files/store.ts");
  const started = performance.now();
  const diags = await quickCheck(stalledStore(), "src/app.js", "const a = 1;\n", 40);
  const elapsed = performance.now() - started;
  assert(diags === null, "a stalled checker reports nothing instead of failing the write");
  assert(elapsed < 1_500, `the check must give up on its own budget, took ${elapsed.toFixed(0)}ms`);
});
