// deno-lint-ignore-file no-explicit-any
/**
 * Resume resilience (live 2026-12-13 20:04 CST): a task stream cut off
 * during a deploy, auto-resume hit HTTP 502 → 503 → 429 → 429 and gave
 * up after ~75s while the host was already healthy. Root cause, proven
 * in code: the router never 429s chat/resume traffic (main.ts exempts
 * both, key or not) — the 502/503/429 were the host edge (HTML) during
 * the deploy restart, and the client retried on a short fixed schedule
 * with no health gate, hammering the edge into 429s.
 *
 * Covers: client backoff schedule + Retry-After + health gate + park
 * after the window (ui/chat-resume.js, fake timers), auth headers
 * identical on every attempt (ui/core.js headers()), task-panel
 * resuming/parked truthfulness (jsdom), duplicate concurrent resume =
 * one execution + 409 with state, router 429 shape (reason JSON +
 * Retry-After), and the SIGTERM drain registry.
 *
 * Run: deno test --unstable-kv -A tests/chat_resume_resilience_test.ts
 */
import { app } from "../main.ts";
import { saveRunCheckpoint } from "../routes/chat/checkpoint.ts";
import {
  activeRunCount,
  drainActiveRuns,
  installDrainHandlers,
  registerActiveRun,
  tryAcquireResumeLock,
  withResumeLock,
} from "../routes/chat/resume-guard.ts";
import { checkRateLimit } from "../engine/core.ts";
import { MAX_BURST } from "../constants.ts";
import { ownerKey } from "../routes/protocols/shared.ts";
import { loadJsdom } from "./jsdom_harness.ts";

const jsdom = loadJsdom();
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const assertEq = (a: unknown, b: unknown, msg: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${msg} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
};
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const testUi = (name: string, fn: () => void | Promise<void>) =>
  Deno.test({ name: `[ui] ${name}`, ignore: !jsdom, sanitizeOps: false, sanitizeResources: false, fn });

// --- client helper loading ---------------------------------------------------

async function loadResumeHelper(extra = "") {
  const src = await Deno.readTextFile(new URL("../ui/chat-resume.js", import.meta.url));
  const a = src.indexOf("// ---- resume resilience ----");
  const b = src.indexOf("// ---- end resume resilience ----");
  assert(a >= 0 && b > a, "chat-resume slice markers");
  const isHtmlResponse = (res: any) =>
    (res?.headers?.get?.("content-type") ?? "").includes("text/html");
  const fn = new Function(
    "isHtmlResponse",
    `${extra}\n${src.slice(a, b)}; return { konoResumeFetch, konoResumeBackoffMs, konoResumeCause, KonoResumeParked, KonoResumeCompleted };`,
  );
  return fn(isHtmlResponse) as any;
}

function fakeRes(status: number, opts: { html?: boolean; retryAfter?: string; json?: unknown } = {}) {
  const headers = new Map<string, string>();
  headers.set("content-type", opts.html ? "text/html" : "application/json");
  if (opts.retryAfter) headers.set("retry-after", opts.retryAfter);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n: string) => headers.get(n.toLowerCase()) ?? null },
    body: { cancel: async () => {} },
    clone() {
      return { json: async () => opts.json ?? {} };
    },
    json: async () => opts.json ?? {},
  };
}

/** Fake clock: sleep records the delay and advances now instantly. */
function fakeClock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
  };
}

test("resume client: 502→503→429→success on the backoff schedule, health-gated", async () => {
  const { konoResumeFetch } = await loadResumeHelper();
  const clock = fakeClock();
  const sequence = [
    fakeRes(502, { html: true }),
    fakeRes(503, { html: true }),
    fakeRes(429, { html: true }),
    fakeRes(200),
  ];
  let sends = 0;
  let probes = 0;
  const states: any[] = [];
  const res = await konoResumeFetch({
    runId: "run-1",
    send: async () => sequence[sends++],
    healthProbe: async () => {
      probes++;
      return true;
    },
    onState: (s: any) => states.push(s),
    sleep: clock.sleep,
    now: clock.now,
    rand: () => 0,
  });
  assertEq(res.status, 200, "resume eventually succeeds");
  assertEq(sends, 4, "four attempts");
  assertEq(clock.sleeps, [2000, 5000, 15000], "2s→5s→15s schedule (jitter zeroed)");
  assert(probes >= 2, "health gate probed after host-restart causes");
  assertEq(
    states.map((s) => [s.state, s.cause]),
    [["resuming", "host-restart"], ["resuming", "host-restart"], ["resuming", "rate-limit"]],
    "states name the cause class",
  );
  assertEq(states.map((s) => s.attempt), [1, 2, 3], "attempt numbers reported");
});

test("resume client: health gate waits for lite health before spending an attempt", async () => {
  const { konoResumeFetch } = await loadResumeHelper();
  const clock = fakeClock();
  const sequence = [fakeRes(502, { html: true }), fakeRes(200)];
  let sends = 0;
  const probeAnswers = [false, false, true];
  const res = await konoResumeFetch({
    runId: "run-2",
    send: async () => sequence[sends++],
    healthProbe: async () => probeAnswers.shift() ?? true,
    sleep: clock.sleep,
    now: clock.now,
    rand: () => 0,
  });
  assertEq(res.status, 200, "succeeds once healthy");
  assertEq(sends, 2, "no resume attempt spent while host down");
  assertEq(clock.sleeps, [2000, 5000, 5000], "backoff, then 5s health polls");
});

test("resume client: Retry-After is a floor; claimed waits at least 15s", async () => {
  const { konoResumeFetch, konoResumeBackoffMs } = await loadResumeHelper();
  assertEq(konoResumeBackoffMs(0, 30, () => 0), 30000, "Retry-After 30s beats 2s schedule");
  assertEq(konoResumeBackoffMs(4, 9999, () => 0), 120000, "Retry-After capped at 120s");
  const clock = fakeClock();
  const sequence = [
    fakeRes(409, { json: { error: { code: "run_claimed" } }, retryAfter: "15" }),
    fakeRes(200),
  ];
  let sends = 0;
  const res = await konoResumeFetch({
    runId: "run-3",
    send: async () => sequence[sends++],
    sleep: clock.sleep,
    now: clock.now,
    rand: () => 0,
  });
  assertEq(res.status, 200, "claimed then succeeds");
  assert(clock.sleeps[0] >= 15000, `claimed wait >=15s, got ${clock.sleeps[0]}`);
});

test("resume client: 409 run_completed settles, not a failure", async () => {
  const { konoResumeFetch, KonoResumeCompleted } = await loadResumeHelper();
  const clock = fakeClock();
  const sequence = [
    fakeRes(409, { json: { error: { code: "run_resuming" } }, retryAfter: "5" }),
    fakeRes(409, { json: { error: { code: "run_completed" }, run: { runId: "run-c", status: "completed" } } }),
  ];
  let sends = 0;
  let caught: any = null;
  try {
    await konoResumeFetch({
      runId: "run-c",
      send: async () => sequence[sends++],
      sleep: clock.sleep,
      now: clock.now,
      rand: () => 0,
    });
  } catch (e) {
    caught = e;
  }
  assert(caught instanceof KonoResumeCompleted, "throws completed, not a bare 409 failure");
  assertEq(caught.completed, true, "completed flag");
  assertEq(sends, 2, "resuming retried once, completed not retried");
});

test("resume client: parks after the window — checkpoint kept, state honest", async () => {
  const { konoResumeFetch, KonoResumeParked } = await loadResumeHelper();
  const clock = fakeClock();
  const states: any[] = [];
  let sends = 0;
  let parked: any = null;
  try {
    await konoResumeFetch({
      runId: "run-4",
      send: async () => {
        sends++;
        return fakeRes(503, { html: true });
      },
      healthProbe: async () => true,
      onState: (s: any) => states.push(s),
      sleep: clock.sleep,
      now: clock.now,
      rand: () => 0,
      windowMs: 300000,
    });
  } catch (e) {
    parked = e;
  }
  assert(parked instanceof KonoResumeParked, "throws parked, not a bare failure");
  assertEq(parked.parked, true, "parked flag");
  assertEq(parked.cause, "host-restart", "parked cause named");
  assert(/parked — waiting to resume/.test(parked.message), "message says parked");
  assert(/checkpoint is saved/.test(parked.message), "message says checkpoint saved");
  // Host-down waits are excluded from the park window (capped at one
  // extra window): total wall <= 2x window + one long backoff, then parks.
  assert(clock.now() <= 720000, `window + host-down exclusion respected (${clock.now()}ms)`);
  assert(sends >= 6, `schedule reached the long waits (${sends} attempts)`);
  assertEq(states.at(-1).state, "parked", "final state parked");
});

test("resume client: non-transient rejection returns untouched; abort propagates", async () => {
  const { konoResumeFetch } = await loadResumeHelper();
  const clock = fakeClock();
  const res = await konoResumeFetch({
    runId: "run-5",
    send: async () => fakeRes(404, { json: { error: { code: "run_not_found" } } }),
    sleep: clock.sleep,
    now: clock.now,
    rand: () => 0,
  });
  assertEq(res.status, 404, "404 returned to caller, not retried");
  assertEq(clock.sleeps, [], "no waits for a definitive rejection");

  const ctl = new AbortController();
  ctl.abort(new Error("user stopped"));
  let threw = false;
  try {
    await konoResumeFetch({
      runId: "run-5",
      send: async () => {
        throw ctl.signal.reason;
      },
      signal: ctl.signal,
      sleep: clock.sleep,
      now: clock.now,
    });
  } catch {
    threw = true;
  }
  assert(threw, "abort propagates immediately");
});

testUi("resume client: auth headers identical on every attempt (core.js headers())", async () => {
  const dom = new jsdom.JSDOM("<!doctype html><body></body>", { url: "https://kono-router.onrender.com/" });
  const { window } = dom;
  window.localStorage.setItem("nk.creds", JSON.stringify({ url: "", key: "test-router-key", admin: "test-admin" }));
  const core = await Deno.readTextFile(new URL("../ui/core.js", import.meta.url));
  const a = core.indexOf("const store = {");
  const b = core.indexOf("// ---------- toast ----------");
  assert(a >= 0 && b > a, "core headers slice markers");
  const fn = new Function(
    "document", "localStorage", "location", "parsePreferences",
    `${core.slice(a, b)}; return { headers };`,
  );
  const { headers } = fn(window.document, window.localStorage, window.location, () => ({})) as any;

  const { konoResumeFetch } = await loadResumeHelper();
  const clock = fakeClock();
  const seen: any[] = [];
  const sequence = [fakeRes(502, { html: true }), fakeRes(429, { html: true }), fakeRes(200)];
  let sends = 0;
  await konoResumeFetch({
    runId: "run-6",
    // Exactly what chatRequest→req does per attempt: headers() rebuilt
    // from stored creds, same Authorization + session every time.
    send: async () => {
      seen.push(headers());
      return sequence[sends++];
    },
    healthProbe: async () => true,
    sleep: clock.sleep,
    now: clock.now,
    rand: () => 0,
  });
  assertEq(seen.length, 3, "three attempts captured");
  for (const h of seen) {
    assertEq(h.Authorization, "Bearer test-router-key", "Authorization preserved on retry");
    assertEq(h["x-kono-session"], seen[0]["x-kono-session"], "session preserved on retry");
  }
});

testUi("task panel: resuming/parked states replace the running claim", async () => {
  const document = new jsdom.JSDOM("<!doctype html><body></body>").window.document;
  const esc = (v: unknown) =>
    String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const slice = async (file: string, start: string, end: string) => {
    const src = await Deno.readTextFile(new URL(`../ui/${file}`, import.meta.url));
    const a = src.indexOf(start);
    const b = src.indexOf(end, a);
    assert(a >= 0 && b > a, `${file} markers`);
    return src.slice(a, b);
  };
  const combined = [
    await slice("chat-render-tasks.js", "// ---- chat tasks (per-turn task snapshot) ----", "// ---- end chat tasks ----"),
    await slice("chat-render-tasks-live.js", "// ---- incremental tasks rendering", "// ---- end incremental tasks rendering ----"),
  ].join("\n");
  const fn = new Function(
    "document", "esc", "TASK_STATUSES",
    `${combined}; return { taskEntryHtml, tlCreateTasksNode, tlUpdateTasks };`,
  );
  const api = fn(document, esc, new Set(["pending", "active", "blocked", "done"])) as any;
  const tasks = [
    { id: "1", title: "Create Bayes' theorem interactive 3D app", status: "active", seq: 1 },
    { id: "2", title: "Verify", status: "pending", seq: 2 },
  ];
  const m: any = { _m: {} };

  const resuming = api.taskEntryHtml(tasks, m, {
    messageIndex: 0,
    resumeState: { state: "resuming", attempt: 3, nextInMs: 15000, cause: "rate-limit" },
  });
  assert(resuming.includes("◌ resuming"), "active row says resuming, not running");
  assert(!resuming.includes("● running"), "no running claim while resuming");
  assert(resuming.includes("resuming (attempt 3, next try in 15s)"), "counts name attempt + next try");

  const parked = api.taskEntryHtml(tasks, m, {
    messageIndex: 0,
    resumeState: { state: "parked", cause: "host-restart" },
  });
  assert(parked.includes("◌ parked"), "active row says parked");
  assert(parked.includes("parked — waiting to resume"), "counts say waiting to resume");
  assert(!parked.includes("tl-running"), "no running styling while parked");

  // Live update path: node created running, then resume state arrives.
  const node = api.tlCreateTasksNode(tasks, m, { messageIndex: 0 });
  document.body.append(node.root);
  assert(node.root.textContent.includes("● running"), "starts honestly running");
  api.tlUpdateTasks(node, {
    type: "tasks",
    tasks,
    resumeState: { state: "resuming", attempt: 1, nextInMs: 2000, cause: "host-restart" },
  }, m);
  assert(node.root.textContent.includes("◌ resuming"), "live row flips to resuming");
  assert(!node.root.textContent.includes("● running"), "live row drops running claim");
});

// --- server ------------------------------------------------------------------

let seq = 0;
const session = () => `resume-resilience-${Date.now()}-${seq++}`;
async function ownerFor(sess: string): Promise<string> {
  const key = Deno.env.get("ROUTER_API_KEY");
  return await ownerKey({
    req: {
      header: (n: string) =>
        n === "authorization" && key ? `Bearer ${key}` : n === "x-kono-session" ? sess : undefined,
    },
  } as any);
}
async function seedRun(sess: string): Promise<string> {
  const id = `test-run-${crypto.randomUUID()}`;
  const saved = await saveRunCheckpoint({
    runId: id,
    owner: await ownerFor(sess),
    claim: crypto.randomUUID(),
    status: "checkpointed",
    model: "free:auto",
    messages: [{ role: "user", content: "build the app" }],
    toolRound: 1,
    streamedText: "half",
    tried: [],
    seenCalls: [],
    pendingToolCalls: [],
    stallRounds: 0,
    gateRounds: 0,
    lengthTurns: 0,
    lastEventSeq: 3,
  });
  assert(saved.ok, `seed ok: ${saved.reason ?? ""}`);
  return id;
}
function resumeReq(id: string, sess: string): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-kono-session": sess,
  };
  const key = Deno.env.get("ROUTER_API_KEY");
  if (key) headers.authorization = `Bearer ${key}`;
  return new Request(`https://router.test/v1/chat/runs/${id}/resume`, {
    method: "POST",
    headers,
    body: JSON.stringify({ stream: true }),
  });
}

test("server: duplicate concurrent resume = one execution, second 409 with state", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
    Promise.resolve(new Response(
      JSON.stringify(init?.method === "POST" ? { error: { message: "upstream unavailable" } } : { data: [] }),
      { status: init?.method === "POST" ? 503 : 200, headers: { "content-type": "application/json" } },
    ))) as typeof fetch;
  try {
    const sess = session();
    const id = await seedRun(sess);
    const [r1, r2] = await Promise.all([
      app.fetch(resumeReq(id, sess)),
      app.fetch(resumeReq(id, sess)),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assertEq(statuses, [200, 409], `one execution wins, duplicate refused (got ${statuses})`);
    const loser = r1.status === 409 ? r1 : r2;
    const winner = r1.status === 200 ? r1 : r2;
    const body = await loser.json();
    assert(
      body.error?.code === "run_resuming" || body.error?.code === "run_claimed",
      `409 code names the duplicate (${body.error?.code})`,
    );
    assert(body.run?.status, "409 carries run state");
    assert(loser.headers.get("retry-after"), "409 carries Retry-After");
    await winner.text();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("server: router 429 carries reason JSON + Retry-After (never bare)", async () => {
  const before = Deno.env.get("ROUTER_API_KEY");
  Deno.env.set("ROUTER_API_KEY", "resume-resilience-test-key");
  try {
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    for (let i = 0; i < MAX_BURST + 5; i++) checkRateLimit(ip);
    assert(checkRateLimit(ip) === false, "bucket exhausted");
    const res = await app.fetch(new Request("https://router.test/v1/chat/runs", {
      headers: { "cf-connecting-ip": ip },
    }));
    assertEq(res.status, 429, "anonymous non-chat route still limited");
    assert(res.headers.get("retry-after"), "Retry-After header present");
    const body = await res.json();
    assertEq(body.error?.code, "rate_limited", "reason code present");
    assertEq(body.error?.retryable, true, "retryable flagged");
    assert(typeof body.error?.retry_after_sec === "number", "retry_after_sec present");
  } finally {
    if (before === undefined) Deno.env.delete("ROUTER_API_KEY");
    else Deno.env.set("ROUTER_API_KEY", before);
  }
});

test("server: resume lock is exclusive per run and releases", async () => {
  const release = tryAcquireResumeLock("lock-run");
  assert(release, "first acquire wins");
  assertEq(tryAcquireResumeLock("lock-run"), null, "second acquire refused");
  assert(tryAcquireResumeLock("other-run"), "other runs unaffected");
  release!();
  const again = tryAcquireResumeLock("lock-run");
  assert(again, "reacquire after release");
  again!();
  let ran = 0;
  const out = await withResumeLock("lock-run", async () => ++ran);
  assertEq(out, 1, "withResumeLock runs fn");
});

test("server: SIGTERM drain checkpoints every in-flight run, then exits", async () => {
  const flushed: string[] = [];
  const un1 = registerActiveRun("drain-1", async () => {
    flushed.push("drain-1");
  });
  const un2 = registerActiveRun("drain-2", async () => {
    flushed.push("drain-2");
    throw new Error("store wedged");
  });
  assert(activeRunCount() >= 2, "runs registered");
  const drained = await drainActiveRuns(1000);
  assert(drained >= 2, "drain attempted all runs");
  assert(flushed.includes("drain-1") && flushed.includes("drain-2"), "both flushed despite one throwing");
  un1();
  un2();

  // Handler wiring with injected seams: signal → drain → exit(0).
  const handlers = new Map<string, () => void>();
  let exitCode: number | null = null;
  let handlerFlushed = false;
  const un3 = registerActiveRun("drain-3", async () => {
    handlerFlushed = true;
  });
  const installed = installDrainHandlers({
    addSignal: (sig, fn) => handlers.set(sig, fn),
    exit: (code) => {
      exitCode = code;
    },
    timeoutMs: 1000,
  });
  assert(installed, "handlers installed");
  assert(handlers.has("SIGTERM") && handlers.has("SIGINT"), "both signals wired");
  handlers.get("SIGTERM")!();
  for (let i = 0; i < 50 && exitCode === null; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert(handlerFlushed, "SIGTERM flushed the in-flight run");
  assertEq(exitCode, 0, "clean exit after drain");
  un3();
});
