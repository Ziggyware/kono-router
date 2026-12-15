import { strict as assert } from "node:assert";
import { compileForgedRun, registerForgedTool, retireForgedTool, validateForgedDef } from "../engine/mesh/forged.ts";
import { kv } from "../state.ts";
import { executeTool } from "../tools.ts";
import type { ToolContext } from "../tools.ts";

// Forged-tool sandbox: scoped per-tool KV + SSRF-guarded fetch + hardened api.
// Every tool/namespace below is unique per run so tests never collide with
// each other (or with a previous run) in the shared test KV.
const SUFFIX = crypto.randomUUID().slice(0, 8);
const NS = `sbtest_${SUFFIX}`;
const scope = (tool: string) => `t:${NS}:forged:${tool}`;

function testCtx(fetchImpl?: typeof fetch): ToolContext {
  return {
    signal: AbortSignal.timeout(10_000),
    now: Date.now(),
    deadlineMs: performance.now() + 10_000,
    locals: {},
    caps: { kv, namespace: NS, ...(fetchImpl ? { fetch: fetchImpl } : {}) },
    event: () => {},
  } as ToolContext;
}

function forge(name: string, code: string, parameters: Record<string, unknown> = { type: "object", properties: {} }): void {
  registerForgedTool(validateForgedDef({ name, description: `sandbox test tool ${name}`, code, parameters }));
}

async function call(name: string, args: Record<string, unknown> = {}, fetchImpl?: typeof fetch) {
  const out = await executeTool(name, args, { caps: { kv, namespace: NS, ...(fetchImpl ? { fetch: fetchImpl } : {}) } });
  assert.equal(out.ok, true, `${name} failed: ${JSON.stringify(out)}`);
  return (out as { result: Record<string, unknown> }).result;
}

Deno.test("forged sandbox: per-tool KV persists across calls within its scope", async () => {
  const name = `sb_counter_${SUFFIX}`;
  forge(name, `
    const cur = await api.kv.get(["counter"]);
    const n = (cur?.value ?? 0) + 1;
    await api.kv.set(["counter"], n);
    return { n };
  `);
  try {
    assert.equal((await call(name)).n, 1);
    assert.equal((await call(name)).n, 2);
    // The counter landed under the scoped prefix — never at the top level.
    assert.equal((await kv.get([scope(name), "counter"])).value, 2);
    assert.equal((await kv.get(["counter"])).value, null);
  } finally {
    await retireForgedTool(name);
  }
});

Deno.test("forged sandbox: cross-tool isolation — one tool cannot see another's keys", async () => {
  const a = `sb_writer_${SUFFIX}`;
  const b = `sb_reader_${SUFFIX}`;
  forge(a, `await api.kv.set(["secret"], "a-value"); return { wrote: true };`);
  forge(b, `
    const before = await api.kv.get(["secret"]);
    await api.kv.set(["secret"], "b-value");
    const after = await api.kv.get(["secret"]);
    return { before: before?.value ?? null, after: after?.value ?? null };
  `);
  try {
    await call(a);
    const r = await call(b);
    assert.equal(r.before, null);
    assert.equal(r.after, "b-value");
    // B's write did not clobber A's key.
    assert.equal((await kv.get([scope(a), "secret"])).value, "a-value");
    assert.equal((await kv.get([scope(b), "secret"])).value, "b-value");
  } finally {
    await retireForgedTool(a);
    await retireForgedTool(b);
  }
});

Deno.test("forged sandbox: list/get cannot escape the tool's own scope", async () => {
  const a = `sb_lister_${SUFFIX}`;
  const b = `sb_other_${SUFFIX}`;
  forge(a, `
    const keys = [];
    for await (const e of api.kv.list({ prefix: [] })) keys.push(e.key);
    const direct = await api.kv.get(["other"]);
    const foreignNs = await api.kv.get(["t:shared:forged:${b}", "other"]);
    const foreignTool = await api.kv.get(["t:${NS}:forged:${b}", "other"]);
    return { keys, direct: direct?.value ?? null, foreignNs: foreignNs?.value ?? null, foreignTool: foreignTool?.value ?? null };
  `);
  forge(b, `await api.kv.set(["other"], "b-secret"); return { wrote: true };`);
  try {
    await kv.set([scope(a), "own"], "a-secret");
    await call(b);
    const r = await call(a);
    assert.deepEqual(r.keys, [["own"]]);
    assert.equal(r.direct, null);
    assert.equal(r.foreignNs, null);
    assert.equal(r.foreignTool, null);
  } finally {
    await retireForgedTool(a);
    await retireForgedTool(b);
    await kv.delete([scope(a), "own"]);
  }
});

Deno.test("forged sandbox: SSRF guard refuses private addresses and non-HTTP schemes", async () => {
  const name = `sb_fetch_guard_${SUFFIX}`;
  let stubCalls = 0;
  const stubFetch = (async () => {
    stubCalls++;
    throw new Error("stub fetch must not be reached for a refused URL");
  }) as typeof fetch;
  forge(name, `
    try {
      const res = await api.fetch(args.url);
      return { ok: true, status: res.status };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  `, { type: "object", properties: { url: { type: "string" } } });
  try {
    for (const url of ["http://127.0.0.1:9/", "http://169.254.169.254/", "http://localhost/", "ftp://example.com/x"]) {
      const r = await call(name, { url }, stubFetch);
      assert.equal(r.ok, false, `${url} was not refused`);
      assert.match(String(r.error), /refusing/, `${url} error should name the refusal: ${r.error}`);
    }
    assert.equal(stubCalls, 0, "guard must refuse before any fetch happens");
  } finally {
    await retireForgedTool(name);
  }
});

Deno.test("forged sandbox: a 302 redirect to a private address is refused at the redirect hop", async () => {
  const name = `sb_fetch_redirect_${SUFFIX}`;
  const stubFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://example.test/start") {
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9/evil" } });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  forge(name, `
    try {
      const res = await api.fetch(args.url);
      return { ok: true, status: res.status };
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) };
    }
  `, { type: "object", properties: { url: { type: "string" } } });
  try {
    const r = await call(name, { url: "https://example.test/start" }, stubFetch);
    assert.equal(r.ok, false, "redirect to a private address must be refused");
    assert.match(String(r.error), /refusing private/, String(r.error));
  } finally {
    await retireForgedTool(name);
  }
});

Deno.test("forged sandbox: a public fetch still works, returns a Response, and caches inside the scope", async () => {
  const name = `sb_fetch_ok_${SUFFIX}`;
  let stubCalls = 0;
  const stubFetch = (async () => {
    stubCalls++;
    return new Response(JSON.stringify({ hello: "world" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  forge(name, `
    const res = await api.fetch(args.url);
    return { status: res.status, text: await res.text() };
  `, { type: "object", properties: { url: { type: "string" } } });
  try {
    const r1 = await call(name, { url: "https://example.test/ok" }, stubFetch);
    assert.equal(r1.status, 200);
    assert.equal(r1.text, '{"hello":"world"}');
    // Second call is served from the scoped fetch cache — the stub is not hit again.
    const r2 = await call(name, { url: "https://example.test/ok" }, stubFetch);
    assert.equal(r2.text, '{"hello":"world"}');
    assert.equal(stubCalls, 1);
    // The cache entry lives under the tool's own scope, not the shared store.
    const cached: Array<unknown> = [];
    for await (const e of kv.list({ prefix: [scope(name), "http"] })) cached.push(e.key);
    assert.ok(cached.length >= 1, "fetch cache must land in the scoped store");
  } finally {
    await retireForgedTool(name);
  }
});

Deno.test("forged sandbox: atomic + check/CAS + getMany + list cursor/limit/reverse work inside the scope", async () => {
  const name = `sb_atomic_${SUFFIX}`;
  forge(name, `
    const a = await api.kv.atomic().set(["a"], 1).set(["b"], 2).commit();
    if (!a.ok) return { ok: false, stage: "atomic" };
    const cur = await api.kv.get(["a"]);
    const cas = await api.kv.atomic().check(cur).set(["a"], 10).commit();
    if (!cas.ok) return { ok: false, stage: "cas" };
    const stale = await api.kv.atomic().check(cur).set(["a"], 99).commit();
    if (stale.ok) return { ok: false, stage: "stale-cas-should-fail" };
    const many = await api.kv.getMany([["a"], ["b"], ["missing"]]);
    const fwd = [];
    for await (const e of api.kv.list({ prefix: [] })) fwd.push(e.key[0]);
    const rev = [];
    for await (const e of api.kv.list({ prefix: [] }, { reverse: true })) rev.push(e.key[0]);
    const it = api.kv.list({ prefix: [] }, { limit: 1 });
    let first = null;
    for await (const e of it) { first = e.key[0]; break; }
    const cursor = it.cursor ?? null;
    const rest = [];
    if (cursor) {
      for await (const e of api.kv.list({ prefix: [] }, { cursor })) rest.push(e.key[0]);
    }
    return {
      ok: true,
      many: many.map((m) => m.value),
      fwd, rev, first,
      hasCursor: typeof cursor === "string" && cursor.length > 0,
      rest,
    };
  `);
  try {
    const r = await call(name);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.many, [10, 2, null]);
    assert.deepEqual(r.fwd, ["a", "b"]);
    assert.deepEqual(r.rev, ["b", "a"]);
    assert.equal(r.first, "a");
    assert.equal(r.hasCursor, true, "list cursor must survive the scoped wrapper");
    assert.deepEqual(r.rest, ["b"]);
  } finally {
    await retireForgedTool(name);
  }
});

Deno.test("forged sandbox: api function-surface hardening — .constructor cannot reach Function/Deno/process", async () => {
  const name = `sb_harden_${SUFFIX}`;
  forge(name, `
    const out = {
      apiFrozen: Object.isFrozen(api),
      apiCtor: api.constructor === undefined,
      fetchCtor: api.fetch.constructor === undefined,
      kvCtor: api.kv.constructor === undefined,
      getCtor: api.kv.get.constructor === undefined,
      setCtor: api.kv.set.constructor === undefined,
      listCtor: api.kv.list.constructor === undefined,
      atomicCtor: api.kv.atomic.constructor === undefined,
      atomicSetCtor: api.kv.atomic().set.constructor === undefined,
    };
    for (const [label, fn, code] of [
      ["fetch", api.fetch, "return Deno"],
      ["get", api.kv.get, "return process"],
      ["set", api.kv.set, "return Function"],
    ]) {
      try {
        const v = fn.constructor(code)();
        out[label + "Escape"] = typeof v;
      } catch (e) {
        out[label + "Escape"] = "threw";
      }
    }
    try { api.kv.watch({ prefix: [] }); out.watch = "no-throw"; }
    catch (e) { out.watch = String(e?.message ?? e); }
    try { await api.kv.enqueue(1); out.enqueue = "no-throw"; }
    catch (e) { out.enqueue = String(e?.message ?? e); }
    return out;
  `);
  try {
    const r = await call(name);
    for (const k of ["apiFrozen", "apiCtor", "fetchCtor", "kvCtor", "getCtor", "setCtor", "listCtor", "atomicCtor", "atomicSetCtor"]) {
      assert.equal(r[k], true, `${k} must be true: ${JSON.stringify(r)}`);
    }
    for (const k of ["fetchEscape", "getEscape", "setEscape"]) {
      assert.equal(r[k], "threw", `${k} must throw, got ${r[k]}: ${JSON.stringify(r)}`);
    }
    assert.match(String(r.watch), /unsupported in the forged sandbox/, String(r.watch));
    assert.match(String(r.enqueue), /unsupported in the forged sandbox/, String(r.enqueue));
  } finally {
    await retireForgedTool(name);
  }
});

Deno.test("forged sandbox: compileForgedRun scopes by tool name and namespace", async () => {
  const tool = `sb_direct_${SUFFIX}`;
  const run = compileForgedRun(`await api.kv.set(["x"], 42); return await api.kv.get(["x"]);`, tool);
  const out = await run({}, testCtx()) as { value: number };
  assert.equal(out.value, 42);
  assert.equal((await kv.get([scope(tool), "x"])).value, 42);
  // A gauntlet-style probe context gets its own scope, never the live tool's.
  const probeRun = compileForgedRun(`await api.kv.set(["x"], 7); return await api.kv.get(["x"]);`, tool);
  const probeCtx: ToolContext = { ...testCtx(), caps: { kv, namespace: "speciation-probe" } };
  const probeOut = await probeRun({}, probeCtx) as { value: number };
  assert.equal(probeOut.value, 7);
  assert.equal((await kv.get(["t:speciation-probe:forged:" + tool, "x"])).value, 7);
  assert.equal((await kv.get([scope(tool), "x"])).value, 42, "probe must not touch the live scope");
});

Deno.test("forged sandbox: simple_summarizer t.split survives non-string text args", async () => {
  const name = `simple_summarizer_${SUFFIX}`;
  // The exact crash shape: body assumes args.text is a string.
  forge(name, `
    const t = args.text;
    const sentences = t.split(/(?<=[.!?])\\s+/).filter(Boolean);
    return { count: sentences.length, first: sentences[0] ?? "" };
  `, { type: "object", properties: { text: { type: "string" } } });
  try {
    assert.equal((await call(name, { text: "One here. Two here." })).count, 2);
    // Array of lines, wrapper object, and bare number all coerce.
    assert.equal((await call(name, { text: ["One here.", "Two here."] })).count, 2);
    assert.equal((await call(name, { text: { content: "One here. Two here." } })).count, 2);
    assert.equal((await call(name, { text: 42 })).first, "42");
  } finally {
    await retireForgedTool(name);
  }
});
