// Health polling dedupe/cache/backoff/hidden + execute batching/pacing.
// Before: 7 health pollers (5s/20s/20s/20s/30s/30s/60s) ≈ 20 req/min;
// wsExec loops = 1 POST per call. After: ≤1 health req/min total;
// wsExec coalesce into {calls} batches (cap 16) paced 2s apart.
function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const eq = (a: unknown, b: unknown, m = "") => assert(a === b, `${m} expected ${b}, got ${a}`);

async function loadHealth() {
  const src = await Deno.readTextFile(new URL("../ui/health-client.js", import.meta.url));
  return new Function(`${src}; return konoHealthClient;`)() as (
    fetchFn: (url: string) => Promise<unknown>,
    nowFn: () => number,
    isHiddenFn: () => boolean,
  ) => ((opts?: { maxAgeMs?: number; force?: boolean }) => Promise<any>) & { state: () => any };
}

Deno.test("health: concurrent + repeat pollers share one lite request per TTL", async () => {
  const make = await loadHealth();
  let t = 0, fetches = 0;
  const urls: string[] = [];
  const health = make(async (url: string) => {
    fetches++; urls.push(url);
    return { ok: true, json: async () => ({ memory_mb: 100 }) };
  }, () => t, () => false);
  // 7 pollers firing together (the old operator/rails/infobar/meta/
  // hud/palette/boot set) -> 1 request, not 7.
  const all = await Promise.all(Array.from({ length: 7 }, () => health()));
  eq(fetches, 1, "concurrent dedupe");
  assert(all.every((h) => h.memory_mb === 100), "all callers get payload");
  assert(urls.every((u) => u === "/health?lite=1"), "lite only");
  // Pollers keep firing inside the 60s TTL -> still 1.
  t = 5000; await health();
  t = 59000; await health();
  eq(fetches, 1, "cache within TTL");
  t = 61000; await health();
  eq(fetches, 2, "refetch after TTL (<=1/min ceiling)");
});

Deno.test("health: hidden tab fetches nothing; force still probes", async () => {
  const make = await loadHealth();
  let t = 0, fetches = 0, hidden = false;
  const health = make(async () => { fetches++; return { ok: true, json: async () => ({ n: fetches }) }; }, () => t, () => hidden);
  eq((await health()).n, 1);
  hidden = true; t = 120000;
  eq((await health()).n, 1, "hidden returns cache, no fetch");
  eq(fetches, 1);
  eq((await health({ force: true })).n, 2, "force probes even hidden");
});

Deno.test("health: failures back off exponentially, cache served meanwhile", async () => {
  const make = await loadHealth();
  let t = 0, fetches = 0, fail = false;
  const health = make(async () => {
    fetches++;
    if (fail) throw new Error("down");
    return { ok: true, json: async () => ({ ok: true }) };
  }, () => t, () => false);
  await health();
  fail = true; t = 61000;
  await health(); // fetch fails, stale cache returned
  eq(fetches, 2);
  t = 65000; await health();
  eq(fetches, 2, "backoff window: no fetch");
  t = 72000; await health(); // 10s backoff elapsed -> retry, fails
  eq(fetches, 3);
  t = 80000; await health();
  eq(fetches, 3, "second backoff is 20s");
  assert(health.state().failures === 2, "failure count tracked");
});

async function loadWsExec(paceMs = 0) {
  (globalThis as any).konoTiming = () => paceMs;
  const src = await Deno.readTextFile(new URL("../ui/workspace.js", import.meta.url));
  const start = src.indexOf("// Execute batching/coalescing");
  const end = src.indexOf("// ---- file & folder tree");
  assert(start > 0 && end > start, "wsExec slice present");
  const requests: Array<Record<string, any>> = [];
  const req = async (_path: string, opts: Record<string, any>) => {
    requests.push(opts.body);
    const calls = opts.body.calls ?? [{ name: opts.body.name, arguments: opts.body.arguments }];
    return {
      results: calls.map((c: any) => c.arguments?.path === "bad"
        ? { ok: false, error: "nope", code: "X" }
        : { ok: true, result: { name: c.name, path: c.arguments?.path ?? null, sha256: "s" } }),
    };
  };
  const fn = new Function("req", `${src.slice(start, end)}; return { wsExec, wsExecMany, wsExecStats };`);
  return { ...fn(req), requests };
}

Deno.test("execute: 32 same-tick wsExec coalesce to 2 requests (was 32)", async () => {
  const { wsExec, wsExecStats, requests } = await loadWsExec();
  const out = await Promise.all(Array.from({ length: 32 }, (_, i) => wsExec("fs_write", { path: `f${i}` })));
  eq(out.length, 32);
  eq(requests.length, 2, "chunked at server cap 16");
  eq(requests[0].calls.length, 16);
  eq(wsExecStats.calls, 32);
  eq(wsExecStats.requests, 2);
});

Deno.test("execute: identical reads dedupe; single call keeps single shape; errors per call", async () => {
  const { wsExec, wsExecStats, requests } = await loadWsExec();
  const [a, b] = await Promise.all([wsExec("fs_list", { limit: 1000 }), wsExec("fs_list", { limit: 1000 })]);
  eq(a, b, "deduped callers share result");
  eq(requests.length, 1, "one request for two identical reads");
  eq(wsExecStats.deduped, 1);
  await wsExec("fs_read", { path: "x" });
  eq(requests[1].name, "fs_read", "lone call uses single-call body");
  const settled = await Promise.allSettled([wsExec("fs_write", { path: "good" }), wsExec("fs_write", { path: "bad" })]);
  eq(settled[0].status, "fulfilled");
  eq(settled[1].status, "rejected", "error lands on its own call only");
});

Deno.test("execute: wsExecMany batches sequential loops, settled mode", async () => {
  const { wsExecMany, requests } = await loadWsExec();
  // Delete-20-files loop: was 20 POSTs, now 2.
  const out = await wsExecMany(Array.from({ length: 20 }, (_, i) => ({ name: "fs_delete", args: { path: `f${i}` } })));
  eq(out.length, 20);
  eq(requests.length, 2);
  const settled = await wsExecMany(
    [{ name: "fs_write", args: { path: "a" } }, { name: "fs_write", args: { path: "bad" } }],
    { settled: true },
  );
  eq(settled[0].ok, true);
  eq(settled[1].ok, false);
});


Deno.test("execute: batches paced 2s apart, calls during wait batch together", async () => {
  const { wsExec, requests } = await loadWsExec(2000);
  const t0 = Date.now();
  await wsExec("fs_write", { path: "a" }); // first after idle: immediate
  assert(Date.now() - t0 < 1000, "isolated first batch not delayed");
  const both = Promise.all([wsExec("fs_write", { path: "b" }), wsExec("fs_read", { path: "c" })]);
  await new Promise((r) => setTimeout(r, 300));
  eq(requests.length, 1, "second batch held during pacing wait");
  const out = await both;
  eq(out.length, 2);
  eq(requests.length, 2, "calls during wait went as ONE batch");
  eq(requests[1].calls.length, 2);
  assert(Date.now() - t0 >= 1900, `batch spacing ~2s, got ${Date.now() - t0}ms`);
  (globalThis as any).konoTiming = () => 0;
});

Deno.test("health/execute: no direct health fetches remain in ui pollers", async () => {
  for (const f of ["cli-hud.js", "cli-rails.js", "cli-infobar.js", "cli-meta.js", "cli-palette.js", "system-update.js"]) {
    const src = await Deno.readTextFile(new URL(`../ui/${f}`, import.meta.url));
    assert(!src.includes('fetch("/health'), `${f} must use shared konoHealth`);
    assert(src.includes("konoHealth"), `${f} uses shared client`);
    // system-update polls through the shared client even hidden, so
    // the post-deploy reload lands before the tab is refocused.
    if (f !== "system-update.js") assert(src.includes("document.hidden"), `${f} pauses when hidden`);
  }
  const html = await Deno.readTextFile(new URL("../index.html", import.meta.url));
  assert(html.indexOf("health-client.js") < html.indexOf("core-shell.js"), "health client loads before callers");
});

Deno.test("execute: read-only direct batches retry transient 502", async () => {
  const preview = await Deno.readTextFile(new URL("../ui/workspace-preview.js", import.meta.url));
  assert(preview.includes("ride out a host-restart 502/503"), "wspFetch fs_read batch retries transient gateway failures");
  const workspace = await Deno.readTextFile(new URL("../ui/workspace.js", import.meta.url));
  assert(workspace.includes("Read-only chunks retry transient gateway failures"), "wsExecMany read-only chunks retry transient gateway failures");
});
