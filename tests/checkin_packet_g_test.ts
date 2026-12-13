/**
 * Packet G acceptance tests: check-in tooling (manifest, validation,
 * blob-SHA verify list, overlap pre-flight), backfill boot-resume sweep,
 * and incremental-vs-full code index identity.
 *
 * Run: deno test --unstable-kv -A tests/checkin_packet_g_test.ts
 */
import { join } from "node:path";
import {
  gitBlobSha,
  parseCheckinArgs,
  runCheckin,
} from "../scripts/checkin.ts";
import {
  claimBackfillRun,
  releaseBackfillRun,
  sweepOrphanedBackfillJobs,
} from "../toolbox/rag-backfill-boot.ts";
import { createBackfillJob } from "../toolbox/rag-backfill.ts";
import {
  BACKFILL_JOB_INDEX_PREFIX,
  type BackfillJobRecord,
} from "../toolbox/rag-backfill-types.ts";
import { store } from "../toolbox/store.ts";
import { buildIndexFromDisk } from "../code-index/build.ts";
import { buildIndexIncremental } from "../code-index/incremental.ts";
import { MAX_SHARD_BYTES, renderIndexShards } from "../code-index/shards.ts";
import { renderComponentMap } from "../code-index/render.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
function assertEquals<T>(actual: T, expected: T, msg = "values differ"): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg}: expected ${e.slice(0, 600)}, got ${a.slice(0, 600)}`);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) {
    throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`);
  }
  return new TextDecoder().decode(out.stdout);
}

async function makeRepo(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "kono-checkin-" });
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  await Deno.writeTextFile(join(dir, "a.ts"), "export const a = 1;\n");
  await Deno.writeTextFile(join(dir, "gone.ts"), "export const gone = true;\n");
  await Deno.mkdir(join(dir, "sub"), { recursive: true });
  await Deno.writeTextFile(join(dir, "sub/b.ts"), "export const b = 2;\n");
  await git(dir, "add", "-A");
  await git(dir, "commit", "-m", "base");
  return dir;
}

function checkinOpts(dir: string, extra: string[] = []) {
  return parseCheckinArgs(["--base", "main", ...extra], dir);
}

Deno.test("checkin: manifest + verify list from worktree diff, blob SHAs match git hash-object", async () => {
  const dir = await makeRepo();
  try {
    await Deno.writeTextFile(join(dir, "a.ts"), "export const a = 10;\n");
    await Deno.writeTextFile(join(dir, "new.ts"), "export const n = 3;\n");
    const report = await runCheckin(checkinOpts(dir));
    assert(report.ok, `expected ok, problems: ${report.problems.join("; ")}`);
    assertEquals(report.files.map((f) => f.path), ["a.ts", "new.ts"]);
    assertEquals(report.totals.fileCount, 2);
    assert(report.totals.totalBytes > 0);
    assertEquals(report.totals.estimatedPushSeconds, 72);
    // Manifest is NUL-delimited and NUL-terminated (push-files requires it).
    const manifest = await Deno.readFile(join(dir, "checkin-manifest.bin"));
    assertEquals(new TextDecoder().decode(manifest), "a.ts\0new.ts\0");
    // Blob SHAs match git's own hashing.
    for (const f of report.files) {
      const expected = (await git(dir, "hash-object", f.path)).trim();
      assertEquals(f.blobSha, expected, `blob sha for ${f.path}`);
      assertEquals(f.blobSha, await gitBlobSha(await Deno.readFile(join(dir, f.path))));
    }
    const verify = JSON.parse(await Deno.readTextFile(join(dir, "checkin-verify.json")));
    assertEquals(verify.files.map((f: { path: string }) => f.path), ["a.ts", "new.ts"]);
    // Second run: outputs must not include themselves.
    const again = await runCheckin(checkinOpts(dir));
    assertEquals(again.files.map((f) => f.path), ["a.ts", "new.ts"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("checkin: validation reports binary, workflow, oversize and deletion all at once", async () => {
  const dir = await makeRepo();
  try {
    await Deno.writeFile(join(dir, "blob.bin"), new Uint8Array([1, 0, 2, 3]));
    await Deno.mkdir(join(dir, ".github/workflows"), { recursive: true });
    await Deno.writeTextFile(join(dir, ".github/workflows/ci.yml"), "name: ci\n");
    await Deno.writeTextFile(join(dir, "big.txt"), "x".repeat(5000));
    await Deno.remove(join(dir, "gone.ts"));
    await Deno.writeTextFile(join(dir, "a.ts"), "export const a = 99;\n");
    const report = await runCheckin(checkinOpts(dir, ["--max-file-bytes", "1000"]));
    assert(!report.ok, "must block");
    const all = report.problems.join("\n");
    assert(all.includes("blob.bin") && all.includes("binary"), `binary problem: ${all}`);
    assert(all.includes(".github/workflows/ci.yml"), `workflow problem: ${all}`);
    assert(all.includes("big.txt") && all.includes("per-file cap"), `oversize problem: ${all}`);
    assert(all.includes("gone.ts") && all.includes("deletion"), `deletion problem: ${all}`);
    assertEquals(report.deletions.map((d) => d.path), ["gone.ts"]);
    assertEquals(report.manifestPath, null, "no manifest when blocked");

    // --allow-deletions acknowledges the deletion; other problems remain.
    const acked = await runCheckin(checkinOpts(dir, ["--max-file-bytes", "1000", "--allow-deletions"]));
    assert(!acked.problems.some((p) => p.includes("deletion")), "deletion acknowledged");
    assert(acked.warnings.some((w) => w.includes("gone.ts")), "deletion warning kept");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("checkin: invalid UTF-8 and .code-index paths are blocked", async () => {
  const dir = await makeRepo();
  try {
    await Deno.writeFile(join(dir, "latin.txt"), new Uint8Array([0x63, 0x61, 0x66, 0xe9])); // café in latin-1
    await Deno.mkdir(join(dir, ".code-index"), { recursive: true });
    await Deno.writeTextFile(join(dir, ".code-index/index.json"), "{}");
    await git(dir, "add", "-f", ".code-index/index.json");
    await git(dir, "commit", "-m", "force-add cache");
    // Now diff vs the parent commit so the cache file is in the diff.
    const report = await runCheckin(parseCheckinArgs(["--base", "HEAD~1"], dir));
    assert(!report.ok);
    const all = report.problems.join("\n");
    assert(all.includes("latin.txt") && all.includes("UTF-8"), `utf8 problem: ${all}`);
    assert(all.includes(".code-index/index.json"), `cache problem: ${all}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("checkin: branch union pre-flights overlaps, dedupes identical changes", async () => {
  const dir = await makeRepo();
  try {
    await git(dir, "checkout", "-b", "packet-a");
    await Deno.writeTextFile(join(dir, "a.ts"), "export const a = 'A';\n");
    await Deno.writeTextFile(join(dir, "sub/b.ts"), "export const b = 22;\n");
    await git(dir, "commit", "-am", "packet a");
    await git(dir, "checkout", "main");
    await git(dir, "checkout", "-b", "packet-b");
    await Deno.writeTextFile(join(dir, "a.ts"), "export const a = 'B';\n");
    await Deno.writeTextFile(join(dir, "sub/b.ts"), "export const b = 22;\n");
    await Deno.writeTextFile(join(dir, "only-b.ts"), "export const ob = 1;\n");
    await git(dir, "add", "-A");
    await git(dir, "commit", "-m", "packet b");
    await git(dir, "checkout", "main");

    const report = await runCheckin(checkinOpts(dir, ["--branch", "packet-a", "--branch", "packet-b"]));
    assert(!report.ok, "conflict must block");
    assertEquals(report.conflicts.map((c) => c.path), ["a.ts"]);
    assertEquals(
      report.conflicts[0].variants.map((v) => v.source).sort(),
      ["branch:packet-a", "branch:packet-b"],
    );
    // Identical change deduped into one file entry with both sources.
    const b = report.files.find((f) => f.path === "sub/b.ts");
    assert(b, "sub/b.ts present");
    assertEquals(b.sources, ["branch:packet-a", "branch:packet-b"]);
    assert(report.files.some((f) => f.path === "only-b.ts"), "only-b.ts present");
    assert(report.warnings.some((w) => w.includes("sub/b.ts")), "dedupe warning");

    // Single branch: clean union of one.
    const single = await runCheckin(checkinOpts(dir, ["--branch", "packet-a"]));
    assert(single.ok, single.problems.join("; "));
    assertEquals(single.files.map((f) => f.path), ["a.ts", "sub/b.ts"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- boot sweep ---------------------------------------------------------------

function jobRecord(patch: Partial<BackfillJobRecord>): BackfillJobRecord {
  const now = Date.now();
  return {
    job_id: crypto.randomUUID(),
    status: "running",
    namespace: "shared",
    sources: ["eval"],
    created_at: now - 3_600_000,
    started_at: now - 3_600_000,
    embed_model: "pending",
    files_scanned: 0,
    files_indexed: 0,
    chunks_added: 0,
    dupes_skipped: 0,
    errors: [],
    per_source: {},
    checkpoint: { next_source: 0 },
    progress: { source: "eval", scanned: 0, indexed: 0, chunks: 0, dupes: 0, updated_at: now - 3_600_000 },
    ...patch,
  };
}

async function seedJob(kv: Deno.Kv, record: BackfillJobRecord): Promise<void> {
  await store({ kv, namespace: record.namespace }).put(["rag", "jobs", record.job_id], record);
  await kv.set([BACKFILL_JOB_INDEX_PREFIX, record.job_id], { namespace: record.namespace });
}

Deno.test("boot sweep: stale running resumes, fresh/active untouched, corrupt/done/missing pruned", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const stale = jobRecord({});
    const fresh = jobRecord({
      progress: { source: "eval", scanned: 1, indexed: 0, chunks: 0, dupes: 0, updated_at: Date.now() },
    });
    const active = jobRecord({});
    const done = jobRecord({ status: "done" });
    const corrupt = jobRecord({ sources: ["nope" as never] });
    for (const r of [stale, fresh, active, done, corrupt]) await seedJob(kv, r);
    const missingId = crypto.randomUUID();
    await kv.set([BACKFILL_JOB_INDEX_PREFIX, missingId], { namespace: "shared" });

    assert(claimBackfillRun(active.job_id), "claim active job");
    const resumed: string[] = [];
    try {
      const result = await sweepOrphanedBackfillJobs({
        kv,
        log: () => {},
        resume: (r) => {
          resumed.push(r.job_id);
          return Promise.resolve();
        },
      });
      assertEquals(result.resumed, [stale.job_id]);
      assertEquals(resumed, [stale.job_id]);
      assert(result.fresh.includes(fresh.job_id), "fresh job left alone");
      assert(result.fresh.includes(active.job_id), "active job not double-started");
      assert(result.nextRecheckAt !== null, "recheck scheduled for fresh job");
      assert(result.pruned.includes(done.job_id), "done pruned");
      assert(result.pruned.includes(missingId), "missing pruned");
      assert(result.corrupt.includes(corrupt.job_id), "corrupt reported");
      // Corrupt record marked failed, index entries pruned.
      const marked = await store({ kv, namespace: "shared" })
        .get<BackfillJobRecord>(["rag", "jobs", corrupt.job_id]);
      assertEquals(marked?.status, "failed");
      for (const id of [done.job_id, missingId, corrupt.job_id]) {
        assertEquals((await kv.get([BACKFILL_JOB_INDEX_PREFIX, id])).value, null, `index pruned ${id}`);
      }
      // Fresh + stale stay indexed (stale until it finishes and a later sweep prunes).
      assert((await kv.get([BACKFILL_JOB_INDEX_PREFIX, fresh.job_id])).value !== null);
    } finally {
      releaseBackfillRun(active.job_id);
    }
  } finally {
    kv.close();
  }
});

Deno.test("boot sweep: real resume runs an orphaned job to done from its cursor", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const orphan = jobRecord({ sources: ["eval", "eval"], checkpoint: { next_source: 1 } });
    await seedJob(kv, orphan);
    const result = await sweepOrphanedBackfillJobs({ kv, log: () => {} });
    assertEquals(result.resumed, [orphan.job_id]);
    // Background resume: poll the record until it lands done.
    const deadline = Date.now() + 10_000;
    let record: BackfillJobRecord | null = null;
    while (Date.now() < deadline) {
      record = await store({ kv, namespace: "shared" })
        .get<BackfillJobRecord>(["rag", "jobs", orphan.job_id]);
      if (record?.status === "done") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assertEquals(record?.status, "done");
    assertEquals(record?.checkpoint.next_source, 2);
  } finally {
    kv.close();
  }
});

Deno.test("createBackfillJob writes the boot-sweep index entry", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const ctx: ToolContext = {
      signal: AbortSignal.timeout(10_000),
      now: Date.now(),
      deadlineMs: 10_000,
      locals: {},
      caps: { kv, namespace: "shared" },
    };
    const job = await createBackfillJob(ctx, { namespace: "shared", sources: ["eval"] });
    const entry = await kv.get<{ namespace: string }>([BACKFILL_JOB_INDEX_PREFIX, job.job_id]);
    assertEquals(entry.value?.namespace, "shared");
  } finally {
    kv.close();
  }
});

// --- incremental index identity ----------------------------------------------

Deno.test("index: incremental shards are byte-identical to full regen", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kono-idx-inc-" });
  try {
    await Deno.mkdir(join(dir, "engine"), { recursive: true });
    await Deno.mkdir(join(dir, "ui"), { recursive: true });
    await Deno.mkdir(join(dir, "tests"), { recursive: true });
    await Deno.writeTextFile(join(dir, "index.html"), '<script src="ui/app.js"></script>');
    await Deno.writeTextFile(join(dir, "openapi.json"), JSON.stringify({ paths: { "/x": { get: {} } } }));
    await Deno.writeTextFile(
      join(dir, "engine/core.ts"),
      "/** Core helper. */\nexport function coreHelper(n: number): number { return n + 1; }\nexport const ROUTE = 1;\n",
    );
    await Deno.writeTextFile(
      join(dir, "main.ts"),
      'import { coreHelper } from "./engine/core.ts";\nhonoApp.get("/x", () => coreHelper(1));\n',
    );
    await Deno.writeTextFile(join(dir, "ui/app.js"), "function renderApp() { return 1; }\n");
    await Deno.writeTextFile(
      join(dir, "tests/core_test.ts"),
      'import { coreHelper } from "../engine/core.ts";\nDeno.test("core", () => { coreHelper(2); });\n',
    );

    const shardMap = (data: Parameters<typeof renderIndexShards>[0]) =>
      Object.fromEntries(renderIndexShards(data).map((s) => [s.path, s.content]));

    // Cold incremental (no cache) == full.
    const full1 = await buildIndexFromDisk(dir);
    const cold = await buildIndexIncremental(dir);
    assertEquals(cold.stats.cacheHits, 0);
    assertEquals(shardMap(cold.build.data), shardMap(full1.data), "cold incremental == full");
    assertEquals(renderComponentMap(cold.build.data), renderComponentMap(full1.data));

    // Warm incremental (all cache hits) == full.
    const warm = await buildIndexIncremental(dir);
    assertEquals(warm.stats.cacheHits, warm.stats.files, "all files from AST cache");
    assertEquals(warm.stats.extracted, 0);
    assertEquals(shardMap(warm.build.data), shardMap(full1.data), "warm incremental == full");

    // One file changed: only it re-extracts; output still == full regen.
    await Deno.writeTextFile(
      join(dir, "engine/core.ts"),
      "/** Core helper v2. */\nexport function coreHelper(n: number): number { return n + 2; }\nexport function extra(): string { return 'x'; }\n",
    );
    const inc = await buildIndexIncremental(dir);
    assertEquals(inc.stats.extracted, 1, "only the changed file re-extracted");
    const full2 = await buildIndexFromDisk(dir);
    assertEquals(shardMap(inc.build.data), shardMap(full2.data), "post-edit incremental == full");
    assertEquals(inc.build.data.fingerprint, full2.data.fingerprint);

    // Shard shape: root carries fingerprint, shards do not (no churn).
    const shards = renderIndexShards(full2.data);
    const root = shards.find((s) => s.path === "CODE_INDEX.md")!;
    assert(root.content.includes(`fingerprint: ${full2.data.fingerprint}`), "root fingerprint");
    for (const shard of shards.slice(1)) {
      assert(!shard.content.includes(full2.data.fingerprint), `${shard.path} must not carry global fingerprint`);
    }
    assert(shards.some((s) => s.path === "CODE_INDEX/engine.md" || s.path.startsWith("CODE_INDEX/engine/")), "engine shard");
    // Fine-grained shards: nothing over the cap, so a few-file change
    // regenerates only small shards (was 954 KB for a 5-file touch).
    for (const shard of shards.slice(1)) {
      assert(new TextEncoder().encode(shard.content).length <= MAX_SHARD_BYTES,
        `${shard.path} exceeds shard cap`);
    }
    assert(shards.some((s) => s.path === "CODE_INDEX/ui.md" || s.path.startsWith("CODE_INDEX/ui/")), "ui shard");
    assert(shards.some((s) => s.path.startsWith("CODE_INDEX/features/")), "feature shards");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
