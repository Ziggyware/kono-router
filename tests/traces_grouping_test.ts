// deno-lint-ignore-file no-explicit-any
/**
 * Trace grouping tests (packet T-S): session stamps on spans, session +
 * newestUser on list entries, run.id on chat roots, and session riding the
 * live SSE frames.
 *
 * The session is NEVER stored raw: spans carry only its SHA-256 hex, so
 * every test below asserts the raw session string appears nowhere in any
 * trace payload.
 *
 * Run: deno test --unstable-kv -A tests/traces_grouping_test.ts
 */
import { app } from "../main.ts";
import { registryResponse } from "./registry_fixture.ts";

const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

Deno.env.set("ADMIN_SECRET", "s3cret");
const ADMIN = { "x-admin-secret": "s3cret" };
const AUTH: Record<string, string> = {
  authorization: `Bearer ${Deno.env.get("ROUTER_API_KEY") ?? "testkey"}`,
};

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface MockState {
  responder: (url: string, init: RequestInit | undefined) => Response;
}

let mock: MockState;

function installMock(responder: MockState["responder"]): MockState {
  mock = { responder };
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(mock.responder(url, init));
  }) as typeof globalThis.fetch;
  return mock;
}

function restoreMock() {
  globalThis.fetch = realFetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const LONG_ANSWER =
  "The adaptive stochastic control kernel selected a healthy upstream endpoint and streamed " +
  "a deterministic verification answer across the full keyless relay mesh.";

function completionJson(content = LONG_ANSWER): Response {
  return jsonResponse({
    id: "mock", object: "chat.completion", created: 1,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  });
}

function dead(_url: string, init?: RequestInit): Response {
  if (!init || init.method !== "POST") return jsonResponse({ data: [] });
  return jsonResponse({ error: { message: "upstream unavailable" } }, 503);
}

/** One healthy endpoint; every other POST is refused. */
function healthyOnly(good: string, respond: (payload: any) => Response) {
  return (url: string, init?: RequestInit) => {
    if (!init || init.method !== "POST") return jsonResponse({ data: [] });
    if (url !== good) return jsonResponse({ error: "dead" }, 503);
    return respond(JSON.parse(String(init.body)));
  };
}

let healthyUrl: string | null = null;
async function pickHealthyUrl(): Promise<string> {
  if (healthyUrl) return healthyUrl;
  const res = await registryResponse();
  const data = await res.json() as any;
  const list = data.data as Array<{ url: string }>;
  healthyUrl = list[Math.floor(list.length * 0.63)]?.url ?? list[0].url;
  return healthyUrl!;
}

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const sessionValue = () => `trace-group-${crypto.randomUUID()}`;

async function getTraceJson(id: string): Promise<any> {
  const res = await app.fetch(new Request(`https://router.test/v1/traces/${id}`, { headers: ADMIN }));
  if (res.status !== 200) throw new Error(`trace ${id} -> status ${res.status}`);
  return await res.json() as any;
}

async function listJson(limit = 100): Promise<any[]> {
  const res = await app.fetch(new Request(`https://router.test/v1/traces?limit=${limit}`, { headers: ADMIN }));
  if (res.status !== 200) throw new Error(`list -> status ${res.status}`);
  return ((await res.json()) as any).data as any[];
}

async function chat(messages: unknown[], headers: Record<string, string> = {}): Promise<{ res: Response; data: any; traceId: string }> {
  const res = await app.fetch(new Request("https://router.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...AUTH, ...headers },
    body: JSON.stringify({ model: "free:smart", messages, stream: false }),
  }));
  const data = await res.json().catch(() => ({})) as any;
  const traceId = data.kono?.trace_id ?? res.headers.get("traceparent")?.split("-")[1];
  if (!traceId) throw new Error(`chat gave no trace id: status ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
  return { res, data, traceId };
}

function assertNoRawSession(payload: unknown, raw: string, what: string) {
  if (JSON.stringify(payload).includes(raw)) throw new Error(`${what} leaks the raw session value`);
}

test("chat root and child spans carry the session hash; absent header stamps nothing", async () => {
  const good = await pickHealthyUrl();
  const session = sessionValue();
  const expected = await sha256Hex(session);
  installMock(healthyOnly(good, () => completionJson()));
  try {
    const { traceId } = await chat(
      [{ role: "user", content: "hello grouping world" }],
      { "x-kono-session": session },
    );
    const trace = await getTraceJson(traceId);
    const root = trace.spans[0];
    if (root.name !== "chat.completions") throw new Error(`root ${root.name}`);
    if (root.session !== expected) throw new Error(`root.session ${root.session} !== ${expected}`);
    if ("session" in (root.attrs ?? {})) throw new Error("session hash must be top-level, not in attrs");
    if (trace.spans.length < 2) throw new Error("expected child spans");
    for (const s of trace.spans) {
      if (s.session !== expected) throw new Error(`span ${s.name} session ${s.session} !== ${expected}`);
    }
    assertNoRawSession(trace, session, "chat trace");

    const list = await listJson(1);
    if (list[0].id !== traceId) throw new Error("newest list entry is not the chat trace");
    if (list[0].session !== expected) throw new Error(`list session ${list[0].session} !== ${expected}`);
    if (list[0].newestUser !== "hello grouping world") throw new Error(`newestUser ${JSON.stringify(list[0].newestUser)}`);

    // Same request with no session header: no stamp anywhere.
    const bare = await chat([{ role: "user", content: "no session here" }]);
    const bareTrace = await getTraceJson(bare.traceId);
    if ("session" in bareTrace.spans[0]) throw new Error("unstamped root must have no session field");
    for (const s of bareTrace.spans) {
      if ("session" in s) throw new Error(`span ${s.name} must have no session field`);
    }
    const bareList = await listJson(1);
    if (bareList[0].id !== bare.traceId) throw new Error("newest list entry is not the bare trace");
    if (bareList[0].session !== "") throw new Error(`bare list session must be "", got ${JSON.stringify(bareList[0].session)}`);
    if (bareList[0].newestUser !== "no session here") throw new Error(`bare newestUser ${JSON.stringify(bareList[0].newestUser)}`);
  } finally {
    restoreMock();
  }
});

test("x-nokey-session fallback hashes the same way; list newestUser truncates at 120 chars", async () => {
  const good = await pickHealthyUrl();
  const session = sessionValue();
  const expected = await sha256Hex(session);
  installMock(healthyOnly(good, () => completionJson()));
  try {
    const { traceId } = await chat(
      [
        { role: "user", content: "first question here" },
        { role: "assistant", content: "an answer" },
        { role: "user", content: "newest question here" },
      ],
      { "x-nokey-session": session },
    );
    const trace = await getTraceJson(traceId);
    if (trace.spans[0].session !== expected) throw new Error(`nokey fallback root.session ${trace.spans[0].session}`);
    assertNoRawSession(trace, session, "nokey fallback trace");
    const entry = (await listJson(1))[0];
    if (entry.id !== traceId || entry.session !== expected) throw new Error(`list entry ${JSON.stringify(entry).slice(0, 200)}`);
    if (entry.newestUser !== "newest question here") throw new Error(`newestUser must be the LAST user message, got ${JSON.stringify(entry.newestUser)}`);

    // 200-char user message: 120 chars + ellipsis.
    const long = "L".repeat(200);
    const { traceId: longId } = await chat(
      [{ role: "user", content: long }],
      { "x-kono-session": session },
    );
    const longEntry = (await listJson(1))[0];
    if (longEntry.id !== longId) throw new Error("newest list entry is not the long-message trace");
    const want = "L".repeat(120) + "…";
    if (longEntry.newestUser !== want) throw new Error(`truncated newestUser length ${longEntry.newestUser?.length}, want 121 ending in ellipsis`);
  } finally {
    restoreMock();
  }
});

test("run.id is stamped on chat roots and identical across a resumed run's two traces", async () => {
  const good = await pickHealthyUrl();
  const session = sessionValue();
  const expected = await sha256Hex(session);
  const runId = "run-trace-test-001";
  installMock(healthyOnly(good, () => completionJson()));
  try {
    const first = await chat(
      [{ role: "user", content: "first turn of the run" }],
      { "x-kono-session": session, "x-kono-run-id": runId },
    );
    const second = await chat(
      [{ role: "user", content: "second turn of the same run" }],
      { "x-kono-session": session, "x-kono-run-id": runId },
    );
    if (first.traceId === second.traceId) throw new Error("resumed run must open a NEW trace");
    for (const [label, id] of [["first", first.traceId], ["second", second.traceId]] as const) {
      const trace = await getTraceJson(id);
      const root = trace.spans[0];
      if (root.attrs?.["run.id"] !== runId) throw new Error(`${label} root run.id ${JSON.stringify(root.attrs?.["run.id"])} !== ${runId}`);
      if (root.session !== expected) throw new Error(`${label} root.session ${root.session}`);
      assertNoRawSession(trace, session, `${label} run trace`);
    }
  } finally {
    restoreMock();
  }
});

test("tools.execute traces carry the hash with a session header and nothing without", async () => {
  const session = sessionValue();
  const expected = await sha256Hex(session);
  installMock(dead);
  try {
    const stamped = await app.fetch(new Request("https://router.test/v1/tools/execute", {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH, "x-kono-session": session },
      body: JSON.stringify({ name: "calculate", arguments: { expression: "2^10 + 1" } }),
    }));
    const stampedData = await stamped.json() as any;
    if (stamped.status !== 200 || !stampedData.trace_id) throw new Error(`tools.execute -> ${stamped.status} ${JSON.stringify(stampedData).slice(0, 200)}`);
    const trace = await getTraceJson(stampedData.trace_id);
    if (trace.spans[0].name !== "tools.execute") throw new Error(`root ${trace.spans[0].name}`);
    if (trace.spans[0].session !== expected) throw new Error(`tools root.session ${trace.spans[0].session}`);
    const toolSpan = trace.spans.find((s: any) => s.name === "tool" && s.attrs?.name === "calculate");
    if (!toolSpan) throw new Error("no calculate tool span");
    if (toolSpan.session !== expected) throw new Error(`tool child session ${toolSpan.session} !== ${expected}`);
    assertNoRawSession(trace, session, "tools trace");
    const entry = (await listJson(1))[0];
    if (entry.id !== stampedData.trace_id || entry.session !== expected) throw new Error("tools list entry session mismatch");
    if (entry.newestUser !== "") throw new Error(`tools newestUser must be "", got ${JSON.stringify(entry.newestUser)}`);

    const bare = await app.fetch(new Request("https://router.test/v1/tools/execute", {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH },
      body: JSON.stringify({ name: "calculate", arguments: { expression: "1+1" } }),
    }));
    const bareData = await bare.json() as any;
    const bareTrace = await getTraceJson(bareData.trace_id);
    if ("session" in bareTrace.spans[0]) throw new Error("bare tools root must have no session field");
    if ((await listJson(1))[0].session !== "") throw new Error("bare tools list session must be \"\"");
  } finally {
    restoreMock();
  }
});

test("rag.http traces carry the hash with a session header and nothing without", async () => {
  const session = sessionValue();
  const expected = await sha256Hex(session);
  const postEmbed = (headers: Record<string, string> = {}) =>
    app.fetch(new Request("https://router.test/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH, ...headers },
      body: JSON.stringify({ input: "hello trace grouping" }),
    }));
  const newestRag = async () => {
    const entries = await listJson(25);
    const found = entries.find((e) => e.root?.name === "rag.http");
    if (!found) throw new Error("no rag.http entry in list");
    return found;
  };
  const one = await postEmbed({ "x-kono-session": session });
  if (one.status !== 200) throw new Error(`embeddings -> ${one.status}`);
  await one.json();
  const stamped = await newestRag();
  if (stamped.session !== expected) throw new Error(`rag list session ${stamped.session} !== ${expected}`);
  const stampedTrace = await getTraceJson(stamped.id);
  if (stampedTrace.spans[0].session !== expected) throw new Error(`rag root.session ${stampedTrace.spans[0].session}`);
  assertNoRawSession(stampedTrace, session, "rag trace");

  const two = await postEmbed();
  if (two.status !== 200) throw new Error(`bare embeddings -> ${two.status}`);
  await two.json();
  const bare = await newestRag();
  if (bare.session !== "") throw new Error(`bare rag list session must be "", got ${JSON.stringify(bare.session)}`);
  if ("session" in (await getTraceJson(bare.id)).spans[0]) throw new Error("bare rag root must have no session field");
});

test("images.generations traces carry the hash with a session header and nothing without", async () => {
  const session = sessionValue();
  const expected = await sha256Hex(session);
  installMock((url, init) => {
    if (url.startsWith("https://image.pollinations.ai/prompt/")) {
      return new Response(new Uint8Array(512), { headers: { "content-type": "image/png" } });
    }
    if (!init || init.method !== "POST") return jsonResponse({ data: [] });
    return jsonResponse({ error: "unexpected request" }, 503);
  });
  try {
    const gen = (headers: Record<string, string> = {}) =>
      app.fetch(new Request("https://router.test/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json", ...AUTH, ...headers },
        body: JSON.stringify({ model: "kono-image", prompt: "a green cube", size: "576x1024", seed: 0 }),
      }));
    const one = await gen({ "x-kono-session": session });
    const oneData = await one.json() as any;
    if (one.status !== 200 || !oneData.kono?.trace_id) throw new Error(`images -> ${one.status} ${JSON.stringify(oneData).slice(0, 200)}`);
    const trace = await getTraceJson(oneData.kono.trace_id);
    if (trace.spans[0].name !== "images.generations") throw new Error(`root ${trace.spans[0].name}`);
    if (trace.spans[0].session !== expected) throw new Error(`images root.session ${trace.spans[0].session}`);
    assertNoRawSession(trace, session, "images trace");
    if ((await listJson(1))[0].session !== expected) throw new Error("images list entry session mismatch");

    const two = await gen();
    const twoData = await two.json() as any;
    if (two.status !== 200 || !twoData.kono?.trace_id) throw new Error(`bare images -> ${two.status}`);
    if ("session" in (await getTraceJson(twoData.kono.trace_id)).spans[0]) {
      throw new Error("bare images root must have no session field");
    }
  } finally {
    restoreMock();
  }
});

test("agent.compile traces carry the hash with a session header and nothing without", async () => {
  const session = sessionValue();
  const expected = await sha256Hex(session);
  const reply = (content: string) =>
    new Response(JSON.stringify({ id: "m", object: "chat.completion", created: 1, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] }), { headers: { "content-type": "application/json" } });
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    if (!init || init.method !== "POST") return Promise.resolve(new Response('{"data":[]}', { headers: { "content-type": "application/json" } }));
    const body = JSON.parse(String(init.body));
    const systems = (body.messages ?? []).filter((m: { role: string }) => m.role === "system").map((m: { content: unknown }) => String(m.content));
    if (systems.some((sys: string) => sys.startsWith("You are the joiner"))) return Promise.resolve(reply('{"action":"finish","answer":"451"}'));
    if (systems.some((sys: string) => sys.startsWith("You are a planning compiler"))) return Promise.resolve(reply('{"nodes":[{"id":"n1","tool":"calculate","args":{"expression":"(23*19)+14"}}]}'));
    return Promise.resolve(reply("ok"));
  }) as typeof fetch;
  try {
    const compile = (headers: Record<string, string> = {}) =>
      app.fetch(new Request("https://router.test/v1/agent/compile", {
        method: "POST",
        headers: { "content-type": "application/json", ...AUTH, ...headers },
        body: JSON.stringify({ question: "what is (23*19)+14", samples: 1, rounds: 1 }),
      }));
    const one = await compile({ "x-kono-session": session });
    const oneData = await one.json() as any;
    if (!oneData.trace_id) throw new Error(`compile -> ${one.status} ${JSON.stringify(oneData).slice(0, 300)}`);
    const trace = await getTraceJson(oneData.trace_id);
    if (trace.spans[0].name !== "agent.compile") throw new Error(`root ${trace.spans[0].name}`);
    if (trace.spans[0].session !== expected) throw new Error(`compile root.session ${trace.spans[0].session}`);
    assertNoRawSession(trace, session, "compile trace");

    const two = await compile();
    const twoData = await two.json() as any;
    if (!twoData.trace_id) throw new Error(`bare compile -> ${two.status}`);
    if ("session" in (await getTraceJson(twoData.trace_id)).spans[0]) {
      throw new Error("bare compile root must have no session field");
    }
  } finally {
    restoreMock();
  }
});

test("live SSE frames carry the session on child spans before any root-only view", async () => {
  const good = await pickHealthyUrl();
  const session = sessionValue();
  const expected = await sha256Hex(session);
  installMock(healthyOnly(good, () => completionJson()));
  const live = await app.fetch(new Request("https://router.test/v1/traces/live", { headers: ADMIN }));
  const reader = live.body!.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let sawChild = false;
  try {
    const { traceId } = await chat(
      [{ role: "user", content: "live tail grouping check" }],
      { "x-kono-session": session },
    );
    // Bounded wait: frames arrive within a second or two of the request,
    // but a missing stamp must fail the test, not hang it on heartbeats.
    const deadline = Date.now() + 30_000;
    while (!sawChild && Date.now() < deadline) {
      const r = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))),
      ]);
      if (r === null || r.done) break;
      tail += decoder.decode(r.value, { stream: true });
      for (const line of tail.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        try {
          const frame = JSON.parse(line.slice(6)) as any;
          if (frame.trace === traceId && frame.span?.parent !== null && frame.span?.session === expected) sawChild = true;
        } catch { /* partial line; keep accumulating */ }
      }
    }
    if (!sawChild) throw new Error(`no child span frame carried the session hash in ${tail.length} chars of SSE`);
    assertNoRawSession(tail, session, "live SSE tail");
  } finally {
    await reader.cancel().catch(() => {});
    restoreMock();
  }
});

test("list ordering and limit behavior are unchanged (newest-first, limit respected)", async () => {
  const good = await pickHealthyUrl();
  installMock(healthyOnly(good, () => completionJson()));
  try {
    const a = await chat([{ role: "user", content: "ordering first" }]);
    const b = await chat([{ role: "user", content: "ordering second" }]);
    const one = await listJson(1);
    if (one.length !== 1 || one[0].id !== b.traceId) throw new Error("limit=1 must return exactly the newest trace");
    const two = await listJson(2);
    if (two.length !== 2 || two[0].id !== b.traceId || two[1].id !== a.traceId) {
      throw new Error(`newest-first order broken: ${JSON.stringify(two.map((t) => t.id))}`);
    }
    if (two[0].newestUser !== "ordering second" || two[1].newestUser !== "ordering first") {
      throw new Error("newestUser must follow the entry it belongs to");
    }
  } finally {
    restoreMock();
  }
});
