// Sharded test runner (60-second rule).
//
// `deno test --parallel` spawns a worker per file: 137+ processes each
// re-importing the module graph, re-loading jsdom, and thrashing a
// small-CPU cell — summed test time balloons and wall time follows.
// This runner balances test FILES across a few processes by measured
// duration (tests/durations.json, LPT scheduling); inside a process
// files run sequentially and share import/jsdom/UI-compile caches.
//
//   deno task test                    sharded run (default shards)
//   deno run -A scripts/test-shards.ts --shards 4
//   deno run -A scripts/test-shards.ts --update-durations <junit.xml>
//
// Exit code is nonzero if any shard fails. Coverage is identical to
// `deno test tests/`: every tests/*_test.ts file runs exactly once.
const SUITE_ENV: Record<string, string> = {
  KONO_KV_PATH: ":memory:",
  // Unit tests must not try to download the ONNX fallback model; the
  // local-fallback path is covered by tests/onnx_fallback_test.ts with an
  // injected generator, and degraded-response tests expect the legacy
  // behavior when the runtime is unavailable.
  KONO_ONNX_ENABLED: "0",
  KONO_EMBED_LOCAL: "0",
  KONO_EMBED_DISCOVERY: "0",
  KONO_CATALOG_DISCOVERY: "0",
  KONO_CHAT_BENCH_WAIT_MS: "1",
  KONO_IMAGE_RETRY_WAIT_MS: "50",
  KONO_IMAGE_SWEEP_WAIT_MS: "50",
  KONO_PROTOCOL_TASK_POLL_MS: "50",
  KONO_TEST_RESULT_POLL_MS: "20",
  KONO_RUNNER_TAKE_POLL_MS: "20",
  KONO_RUNNER_PICKUP_GRACE_MS: "0",
  KONO_PROBE_RESULT_POLL_MS: "20",
  KONO_PROBE_NUDGE_MS: "50",
  KONO_CAS_RETRY_BASE_MS: "1",
  KONO_CAS_RETRY_JITTER_MS: "1",
  KONO_REGISTRY_FETCH_MS: "100",
  KONO_PROVIDER_SYNC_MS: "100",
};

// URL pathname keeps a leading slash on Windows file URLs ("/C:/…");
// strip it so fs paths resolve on win32 as well as POSIX.
const root = decodeURIComponent(new URL("..", import.meta.url).pathname)
  .replace(/^\/([A-Za-z]:)/, "$1")
  .replace(/\/$/, "");

async function listTestFiles(): Promise<string[]> {
  const files: string[] = [];
  for await (const e of Deno.readDir(`${root}/tests`)) {
    if (e.isFile && e.name.endsWith("_test.ts")) files.push(`tests/${e.name}`);
  }
  return files.sort();
}

async function loadDurations(): Promise<Record<string, number>> {
  try {
    return JSON.parse(await Deno.readTextFile(`${root}/tests/durations.json`));
  } catch {
    return {};
  }
}

/** LPT balance: longest files first into the least-loaded shard. */
export function balanceShards(
  files: string[],
  durations: Record<string, number>,
  shardCount: number,
): string[][] {
  const shards: string[][] = Array.from({ length: shardCount }, () => []);
  const load = new Array(shardCount).fill(0);
  const sorted = [...files].sort(
    (a, b) => (durations[b] ?? 1) - (durations[a] ?? 1),
  );
  for (const f of sorted) {
    let i = 0;
    for (let j = 1; j < shardCount; j++) if (load[j] < load[i]) i = j;
    shards[i].push(f);
    load[i] += durations[f] ?? 1;
  }
  return shards.map((s) => s.sort());
}

async function updateDurations(junitPath: string): Promise<void> {
  const xml = await Deno.readTextFile(junitPath);
  const durations: Record<string, number> = {};
  const re = /<testcase[^>]*classname="([^"]*)"[^>]*time="([0-9.]+)"/g;
  const re2 = /<testcase[^>]*time="([0-9.]+)"[^>]*classname="([^"]*)"/g;
  for (const m of xml.matchAll(re)) {
    const f = m[1].replace(/^\.\//, "");
    durations[f] = (durations[f] ?? 0) + Number(m[2]);
  }
  for (const m of xml.matchAll(re2)) {
    const f = m[2].replace(/^\.\//, "");
    if (!(f in durations)) durations[f] = Number(m[1]);
  }
  const rounded = Object.fromEntries(
    Object.entries(durations).sort().map(([k, v]) => [k, Math.round(v * 100) / 100]),
  );
  await Deno.writeTextFile(
    `${root}/tests/durations.json`,
    JSON.stringify(rounded, null, 1) + "\n",
  );
  console.log(`durations updated for ${Object.keys(rounded).length} files`);
}

async function main(): Promise<void> {
  const args = Deno.args;
  const upd = args.indexOf("--update-durations");
  if (upd >= 0) {
    await updateDurations(args[upd + 1]);
    return;
  }
  const shardArg = args.indexOf("--shards");
  const shardCount = shardArg >= 0
    ? Math.max(1, Number(args[shardArg + 1]) || 4)
    : Math.min(4, Math.max(2, navigator.hardwareConcurrency || 4));
  let files = await listTestFiles();
  // --changed: only tests whose imports reach a changed file (vs
  // origin/main + working tree). Full suite stays the nightly gate;
  // check-in verification should take seconds, not minutes.
  if (args.includes("--changed")) {
    const git = async (a: string[]) => new TextDecoder().decode(
      (await new Deno.Command("git", { args: a, cwd: root, stdout: "piped" }).output()).stdout);
    const changed = new Set((await git(["diff", "--name-only", "origin/main"]) +
      await git(["diff", "--name-only", "HEAD"])).split("\n").filter(Boolean));
    const affected: string[] = [];
    for (const f of files) {
      const text = await Deno.readTextFile(`${root}/${f}`).catch(() => "");
      const imports = [...text.matchAll(/from\s+"\.\.\/([^"]+)"/g)].map((m) => m[1]);
      if (changed.has(f) || imports.some((i) => changed.has(i))) affected.push(f);
    }
    console.log(`--changed: ${changed.size} changed files -> ${affected.length} affected tests`);
    files = affected;
    if (!files.length) { console.log("suite wall: 0.0s (nothing affected)"); return; }
  }
  const durations = await loadDurations();
  const shards = balanceShards(files, durations, shardCount);
  console.log(
    `test shards: ${files.length} files across ${shardCount} processes ` +
      `(loads: ${shards.map((s) => s.reduce((a, f) => a + (durations[f] ?? 1), 0).toFixed(0) + "s").join(" / ")})`,
  );
  const started = performance.now();
  const runs = shards.map(async (shard, i) => {
    const cmd = new Deno.Command(Deno.execPath(), {
      // --no-check: deno test type-checks by default; 137 workers re-checking
      // overlapping graphs was the dominant suite tax (7.5s -> 0.67s per file).
      // Types are covered by `deno task check` in the check-in flow.
      args: ["test", "--unstable-kv", "-A", "--no-check", ...shard],
      cwd: root,
      env: { ...Deno.env.toObject(), ...SUITE_ENV },
      stdout: "piped",
      stderr: "piped",
    });
    const out = await cmd.output();
    const text = new TextDecoder().decode(out.stdout) +
      new TextDecoder().decode(out.stderr);
    const summary = text.split("\n").filter((l) =>
      /passed|FAILED|error:/.test(l)
    ).slice(-3).join("\n");
    console.log(`--- shard ${i} (${shard.length} files) exit ${out.code}\n${summary}`);
    if (out.code !== 0) {
      const failLines = text.split("\n").filter((l) =>
        l.includes("FAILED") || l.trimStart().startsWith("failures:")
      );
      if (failLines.length) console.log(failLines.join("\n"));
      const logPath = `${root}/.cache/kono-shard-${i}.log`;
      await Deno.mkdir(`${root}/.cache`, { recursive: true }).catch(() => {});
      await Deno.writeTextFile(logPath, text);
      console.log(`full shard log: ${logPath}`);
    }
    return out.code;
  });
  const codes = await Promise.all(runs);
  const wall = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`suite wall: ${wall}s (60-second rule: ${Number(wall) <= 60 ? "OK" : "OVER"})`);
  if (codes.some((c) => c !== 0)) Deno.exit(1);
}

if (import.meta.main) await main();
