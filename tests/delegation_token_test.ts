// tests/delegation_token_test.ts — Scoped delegation (Packet 2).
//
// A sub-agent no longer inherits the caller's credentials. Each delegation
// mints a fresh `kono_del_<tokenId>.<mac>` token (HMAC-SHA256 over a
// server key, scope in a KV row — never in the token), the sub-agent call
// carries that token instead of `authorization` / `x-admin-secret` /
// `x-api-key`, and the token is revoked when the delegation ends.
//
// Run: deno test --unstable-kv -A tests/delegation_token_test.ts
import { app } from "../main.ts";
import { honoApp } from "../state.ts";
import { isAdminContext, toolCaps } from "../engine/dispatch.ts";
import { mintDelegation, revokeDelegation, validateDelegation } from "../engine/mesh/delegation.ts";
import { toolsForRole } from "../toolbox/team.ts";
import { registryResponse } from "./registry_fixture.ts";

const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

const ROUTER_KEY = "del-test-router-key";
const ADMIN_KEY = "del-test-admin-secret";

interface MockState {
  urls: Set<string>;
  calls: number;
  responder: (url: string, init: RequestInit | undefined) => Response;
}

let mock: MockState;

function installMock(responder: MockState["responder"]): MockState {
  mock = { urls: new Set(), calls: 0, responder };
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    mock.calls++;
    mock.urls.add(url);
    return Promise.resolve(mock.responder(url, init));
  }) as typeof globalThis.fetch;
  return mock;
}

function restoreMock() {
  globalThis.fetch = realFetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function scripted(good: string, respond: (payload: any, call: number) => Response, seen?: any[]) {
  return (url: string, init?: RequestInit) => {
    if (!init || init.method !== "POST") return jsonResponse({ data: [] });
    if (url !== good) return jsonResponse({ error: "dead" }, 503);
    const payload = JSON.parse(String(init.body));
    const call = seen?.length ?? 0;
    seen?.push(payload);
    return respond(payload, call);
  };
}

function sseOf(deltas: Array<Record<string, unknown>>, finish = "stop"): Response {
  const lines = [
    ...deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const l of lines) ctrl.enqueue(encoder.encode(l));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolCallCompletion(name: string, args: string, id = "call_del_1"): Response {
  return jsonResponse({
    id: "mock",
    object: "chat.completion",
    created: 1,
    choices: [{
      index: 0,
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
      },
    }],
  });
}

function answerCompletion(content: string): Response {
  return jsonResponse({
    id: "mock",
    object: "chat.completion",
    created: 1,
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
  });
}

const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

function chatRequest(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("https://router.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ROUTER_KEY}`, ...headers },
    body: JSON.stringify(body),
  });
}

async function asJson(res: Response): Promise<any> {
  return await res.json() as any;
}

async function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ROUTER_KEY}`, ...headers },
    body: JSON.stringify(body),
  }));
  if (res.status !== 200) throw new Error(`${path} -> status ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return await asJson(res);
}

/** Set the router/admin keys for the duration of `fn`, restoring afterwards. */
async function withEnv(fn: () => Promise<void>): Promise<void> {
  const prevRouter = Deno.env.get("ROUTER_API_KEY");
  const prevAdmin = Deno.env.get("ADMIN_SECRET");
  Deno.env.set("ROUTER_API_KEY", ROUTER_KEY);
  Deno.env.set("ADMIN_SECRET", ADMIN_KEY);
  try {
    await fn();
  } finally {
    if (prevRouter === undefined) Deno.env.delete("ROUTER_API_KEY"); else Deno.env.set("ROUTER_API_KEY", prevRouter);
    if (prevAdmin === undefined) Deno.env.delete("ADMIN_SECRET"); else Deno.env.set("ADMIN_SECRET", prevAdmin);
  }
}

let healthyUrl: string | null = null;
async function pickHealthyUrl(): Promise<string> {
  if (healthyUrl) return healthyUrl;
  const data = await (await registryResponse()).json();
  const list = data.data as Array<{ url: string }>;
  healthyUrl = list[Math.floor(list.length * 0.63)]?.url ?? list[0].url;
  return healthyUrl!;
}

const uid = () => crypto.randomUUID().slice(0, 8);

/** Capture every in-process request routed through honoApp.fetch. */
function captureInternalFetch(): { seen: Request[]; restore: () => void } {
  const seen: Request[] = [];
  const orig = honoApp.fetch;
  honoApp.fetch = ((req: Request | string | URL, init?: RequestInit) => {
    if (req instanceof Request) seen.push(req);
    return (orig as (r: Request | string | URL, i?: RequestInit) => Response | Promise<Response>)(req, init);
  }) as typeof honoApp.fetch;
  return { seen, restore: () => { honoApp.fetch = orig; } };
}

function delegationRequests(seen: Request[]): Request[] {
  return seen.filter((r) => (r.headers.get("authorization") ?? "").startsWith("Bearer kono_del_"));
}

/** The agent_team mock from tool_plane_test.ts: lead spawns a builder, the
 *  builder writes notes/plan.md, then answers. */
function teamResponder() {
  return (p: any) => {
    const sub = p.messages.some((m: any) => m.role === "system" && /builder agent on a team/.test(String(m.content)));
    const tools = p.messages.filter((m: any) => m.role === "tool").length;
    if (sub) return tools === 0 ? toolCallCompletion("fs_write", JSON.stringify({ path: "notes/plan.md", content: "# plan\n" }), "call_sub") : answerCompletion("Wrote notes/plan.md.");
    return tools === 0 ? toolCallCompletion("agent_team", JSON.stringify({ agents: [{ role: "builder", task: "Write notes/plan.md with a heading." }] })) : answerCompletion("The team wrote the plan.");
  };
}

// ---------------------------------------------------------------------------
// Unit: mint / validate / tamper / revoke
// ---------------------------------------------------------------------------

test("delegation token: mint validates, tampered token rejected, revoked token rejected", async () => {
  await withEnv(async () => {
    const ns = `del-unit-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: toolsForRole("builder"), kind: "subagent", role: "builder" });
    if (!token.startsWith("kono_del_")) throw new Error(`bad token shape: ${token.slice(0, 20)}`);
    const good = await validateDelegation(token);
    if (!good.ok || good.row?.namespace !== ns) throw new Error(`minted token should validate: ${JSON.stringify(good)}`);
    if (good.row?.roleToolList.includes("fs_write") !== true) throw new Error("row should carry the builder tool list");
    // Tamper with the token id.
    const [head, mac] = token.split(".");
    const badId = head.slice(0, -1) + (head.endsWith("A") ? "B" : "A");
    const tamperedId = await validateDelegation(`${badId}.${mac}`);
    if (tamperedId.ok) throw new Error("edited tokenId must be rejected");
    // Tamper with the MAC.
    const badMac = mac.slice(0, -1) + (mac.endsWith("0") ? "1" : "0");
    const tamperedMac = await validateDelegation(`${head}.${badMac}`);
    if (tamperedMac.ok) throw new Error("edited MAC must be rejected");
    // Garbage is rejected, not an exception.
    const garbage = await validateDelegation("kono_del_not-a-token");
    if (garbage.ok) throw new Error("malformed token must be rejected");
    // Revoke, then the same token is dead.
    await revokeDelegation(token);
    const after = await validateDelegation(token);
    if (after.ok) throw new Error("revoked token must be rejected");
  });
});

// ---------------------------------------------------------------------------
// 1. Sub-agent runs in the caller's session/namespace; write visible to caller
// ---------------------------------------------------------------------------

test("1. sub-agent runs in the caller's session: write visible, token (not credentials) forwarded", async () => {
  await withEnv(async () => {
    const good = await pickHealthyUrl();
    const seen: any[] = [];
    const session = `del-team-${uid()}`;
    const cap = captureInternalFetch();
    installMock(scripted(good, teamResponder(), seen));
    try {
      const data = await asJson(await app.fetch(chatRequest({
        model: "free:smart", stream: false, tools: "auto",
        messages: [{ role: "user", content: "plan it with a team" }],
      }, { "x-kono-session": session })));
      if (data.choices?.[0]?.message?.content !== "The team wrote the plan.") throw new Error(`final ${JSON.stringify(data.choices?.[0]?.message)}`);
      const read = await postJson("/v1/tools/execute", { calls: [{ name: "fs_read", arguments: { path: "notes/plan.md" } }] }, { "x-kono-session": session });
      if (read.results?.[0]?.result?.content !== "# plan\n") throw new Error(`shared workspace ${JSON.stringify(read).slice(0, 300)}`);

      const subReqs = delegationRequests(cap.seen);
      if (subReqs.length === 0) throw new Error("no internal request carried a delegation token");
      for (const r of subReqs) {
        const auth = r.headers.get("authorization") ?? "";
        if (auth === `Bearer ${ROUTER_KEY}`) throw new Error("sub-agent request carried the caller's ROUTER_API_KEY");
        if (r.headers.get("x-admin-secret")) throw new Error("sub-agent request forwarded x-admin-secret");
        if (r.headers.get("x-api-key")) throw new Error("sub-agent request forwarded x-api-key");
        if (r.headers.get("x-forwarded-for")) throw new Error("sub-agent request forwarded x-forwarded-for");
        if (r.headers.get("x-kono-session") !== session) throw new Error(`sub-agent session mismatch: ${r.headers.get("x-kono-session")}`);
        if (r.headers.get("x-kono-depth") !== "1") throw new Error(`sub-agent depth header: ${r.headers.get("x-kono-depth")}`);
      }
    } finally {
      restoreMock();
      cap.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Delegated sub-agent cannot call an admin route or an admin tool
// ---------------------------------------------------------------------------

test("2. delegated request cannot use admin routes or admin tools", async () => {
  await withEnv(async () => {
    const ns = `del-admin-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: toolsForRole("builder"), kind: "subagent", role: "builder" });
    try {
      // Admin route: forging a tool requires the admin secret, not the token.
      const forge = await app.fetch(new Request("https://router.test/v1/tools/forge", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: "del_probe", kind: "compute", description: "probe", parameters: { type: "object", properties: {} } }),
      }));
      if (forge.status !== 403) throw new Error(`forge with delegation token -> ${forge.status}, expected 403`);
      // The tool registry hides admin tools from a delegated request.
      const list = await asJson(await app.fetch(new Request("https://router.test/v1/tools", {
        headers: { authorization: `Bearer ${token}` },
      })));
      if ((list.data as any[]).some((t) => t.name === "retire_tool" || t.admin === true)) {
        throw new Error("delegated registry listing exposed admin tools");
      }
      // Admin tool via the chat loop: router_trace is admin:true; the plane
      // must refuse it, never execute it. It is refused at the scope layer
      // (router_trace is in no role's tool list); the admin layer is pinned
      // separately below via isAdminContext.
      const good = await pickHealthyUrl();
      const seen: any[] = [];
      installMock(scripted(good, (p) => {
        const tools = p.messages.filter((m: any) => m.role === "tool").length;
        return tools === 0 ? toolCallCompletion("router_trace", JSON.stringify({}), "call_trace") : answerCompletion("Trace is admin-only.");
      }, seen));
      try {
        const data = await asJson(await app.fetch(chatRequest({
          model: "free:smart", stream: false, tools: "auto",
          messages: [{ role: "user", content: "show me the trace" }],
        }, { authorization: `Bearer ${token}`, "x-kono-session": ns })));
        const traceExec = (data.kono?.tools_executed as any[] ?? []).find((e) => e.tool === "router_trace");
        if (!traceExec || traceExec.ok !== false) throw new Error(`router_trace should fail: ${JSON.stringify(data.kono?.tools_executed)}`);
        const toolMsg = seen[1]?.messages?.at(-1);
        if (!/DELEGATION_SCOPE|requires the admin secret/.test(String(toolMsg?.content ?? ""))) {
          throw new Error(`admin refusal missing: ${JSON.stringify(toolMsg)}`);
        }
      } finally {
        restoreMock();
      }
      // Admin is stripped at the context layer for a token-bearing request,
      // even with ADMIN_SECRET set: no admin:true tool can ever execute.
      const fakeCtx = { req: { header: (h: string) => h === "authorization" ? `Bearer ${token}` : null } } as any;
      if (isAdminContext(fakeCtx) !== false) throw new Error("isAdminContext must be false for a delegation token");
    } finally {
      await revokeDelegation(token).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Delegated sub-agent cannot call a tool outside its role's subset
// ---------------------------------------------------------------------------

test("3. delegated request cannot call a tool outside its role's subset", async () => {
  await withEnv(async () => {
    const ns = `del-scope-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: toolsForRole("researcher"), kind: "subagent", role: "researcher" });
    try {
      const good = await pickHealthyUrl();
      const seen: any[] = [];
      installMock(scripted(good, (p) => {
        const tools = p.messages.filter((m: any) => m.role === "tool").length;
        // Researcher has no fs_write: the model tries it anyway.
        return tools === 0 ? toolCallCompletion("fs_write", JSON.stringify({ path: "notes/scope-probe.md", content: "should not land\n" }), "call_scope") : answerCompletion("Done.");
      }, seen));
      try {
        const data = await asJson(await app.fetch(chatRequest({
          model: "free:smart", stream: false, tools: "auto",
          messages: [{ role: "user", content: "write a probe file" }],
        }, { authorization: `Bearer ${token}`, "x-kono-session": ns })));
        if (data.error) throw new Error(`delegated chat errored: ${JSON.stringify(data.error)}`);
        // The declared tools sent upstream never included the out-of-scope tool.
        const declared = (seen[0]?.tools as any[] ?? []).map((t) => t.function?.name);
        if (declared.includes("fs_write")) throw new Error(`fs_write was declared to a researcher delegation: ${declared.join(",")}`);
        // The execution layer refused the call instead of running it.
        const writeExec = (data.kono?.tools_executed as any[] ?? []).find((e) => e.tool === "fs_write");
        if (!writeExec || writeExec.ok !== false) throw new Error(`fs_write should fail: ${JSON.stringify(data.kono?.tools_executed)}`);
        const toolMsg = seen[1]?.messages?.at(-1);
        if (!/DELEGATION_SCOPE|outside this delegation/.test(String(toolMsg?.content ?? ""))) {
          throw new Error(`scope refusal missing: ${JSON.stringify(toolMsg)}`);
        }
        // The write never landed in the shared workspace.
        const read = await postJson("/v1/tools/execute", { calls: [{ name: "fs_read", arguments: { path: "notes/scope-probe.md" } }] }, { "x-kono-session": ns });
        if (read.results?.[0]?.ok && String(JSON.stringify(read.results[0].result)).includes("should not land")) {
          throw new Error("out-of-scope write landed in the workspace");
        }
      } finally {
        restoreMock();
      }
      // The same refusal applies to direct /v1/tools/execute calls — while an
      // in-scope tool still works on the live token.
      const denied = await postJson("/v1/tools/execute", { calls: [{ name: "fs_write", arguments: { path: "notes/scope-probe.md", content: "x" } }] }, { authorization: `Bearer ${token}`, "x-kono-session": ns });
      if (denied.results?.[0]?.ok !== false || denied.results[0].code !== "DELEGATION_SCOPE") {
        throw new Error(`direct fs_write should be scope-refused: ${JSON.stringify(denied.results)}`);
      }
      const allowed = await postJson("/v1/tools/execute", { calls: [{ name: "task", arguments: { op: "list" } }] }, { authorization: `Bearer ${token}`, "x-kono-session": ns });
      if (allowed.results?.[0]?.code === "DELEGATION_SCOPE") throw new Error("in-scope tool was scope-refused");
    } finally {
      await revokeDelegation(token).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 4. The token stops working after the delegation ends
// ---------------------------------------------------------------------------

test("4. token stops working after the delegation ends", async () => {
  await withEnv(async () => {
    // Direct: mint, revoke, replay -> 401.
    const ns = `del-dead-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: toolsForRole("builder"), kind: "subagent", role: "builder" });
    await revokeDelegation(token);
    const dead = await app.fetch(chatRequest({
      model: "free:smart", stream: false,
      messages: [{ role: "user", content: "hello" }],
    }, { authorization: `Bearer ${token}`, "x-kono-session": ns }));
    if (dead.status !== 401) throw new Error(`revoked token -> ${dead.status}, expected 401: ${(await dead.text()).slice(0, 200)}`);

    // End-to-end: a token minted for a real team run is dead once the run ends.
    const good = await pickHealthyUrl();
    const seen: any[] = [];
    const session = `del-team-dead-${uid()}`;
    const cap = captureInternalFetch();
    installMock(scripted(good, teamResponder(), seen));
    let captured: string | undefined;
    try {
      const data = await asJson(await app.fetch(chatRequest({
        model: "free:smart", stream: false, tools: "auto",
        messages: [{ role: "user", content: "plan it with a team" }],
      }, { "x-kono-session": session })));
      if (data.choices?.[0]?.message?.content !== "The team wrote the plan.") throw new Error(`final ${JSON.stringify(data.choices?.[0]?.message)}`);
      captured = delegationRequests(cap.seen)[0]?.headers.get("authorization")?.replace(/^Bearer /, "");
    } finally {
      restoreMock();
      cap.restore();
    }
    if (!captured) throw new Error("no delegation token was captured from the team run");
    const replay = await app.fetch(chatRequest({
      model: "free:smart", stream: false,
      messages: [{ role: "user", content: "hello again" }],
    }, { authorization: `Bearer ${captured}`, "x-kono-session": session }));
    if (replay.status !== 401) throw new Error(`post-delegation replay -> ${replay.status}, expected 401: ${(await replay.text()).slice(0, 200)}`);
  });
});

// ---------------------------------------------------------------------------
// 5. A tampered token is rejected
// ---------------------------------------------------------------------------

test("5. tampered token is rejected at the gate", async () => {
  await withEnv(async () => {
    const ns = `del-tamper-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: toolsForRole("builder"), kind: "subagent", role: "builder" });
    try {
      const [head, mac] = token.split(".");
      const badId = head.slice(0, -1) + (head.endsWith("A") ? "B" : "A");
      const badMac = mac.slice(0, -1) + (mac.endsWith("0") ? "1" : "0");
      for (const bad of [`${badId}.${mac}`, `${head}.${badMac}`, "kono_del_AAAAAAAAAAAAAAAAAAAAAA.0000000000000000000000000000000000000000000000000000000000000000"]) {
        const res = await app.fetch(chatRequest({
          model: "free:smart", stream: false,
          messages: [{ role: "user", content: "hello" }],
        }, { authorization: `Bearer ${bad}`, "x-kono-session": ns }));
        if (res.status !== 401) throw new Error(`tampered token ${bad.slice(0, 24)}... -> ${res.status}, expected 401`);
      }
    } finally {
      await revokeDelegation(token).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Depth-1 enforced: a sub-agent cannot spawn its own sub-agent
// ---------------------------------------------------------------------------

test("6. depth-1 enforced: delegated request cannot spawn sub-agents, even with a spoofed depth header", async () => {
  await withEnv(async () => {
    const ns = `del-depth-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: toolsForRole("builder"), kind: "subagent", role: "builder" });
    try {
      const good = await pickHealthyUrl();
      // (a) Spoofed x-kono-depth: 0 must not restore agent_team/agent_workflow.
      const seenA: any[] = [];
      installMock(scripted(good, () => answerCompletion("No nesting here."), seenA));
      try {
        await app.fetch(chatRequest({
          model: "free:smart", stream: false, tools: "auto",
          messages: [{ role: "user", content: "do it with a team" }],
        }, { authorization: `Bearer ${token}`, "x-kono-session": ns, "x-kono-depth": "0" }));
      } finally {
        restoreMock();
      }
      const declaredA = (seenA[0]?.tools as any[] ?? []).map((t) => t.function?.name);
      if (declaredA.includes("agent_team") || declaredA.includes("agent_workflow")) {
        throw new Error(`delegation declared nesting tools despite spoofed depth: ${declaredA.join(",")}`);
      }
      // (b) The model tries agent_team anyway: the tool itself refuses. It is
      // refused at the scope layer (agent_team is in no role's tool list);
      // the caps layer (no runner injected for a delegated request) is
      // pinned separately below.
      const seenB: any[] = [];
      installMock(scripted(good, (p) => {
        const tools = p.messages.filter((m: any) => m.role === "tool").length;
        return tools === 0 ? toolCallCompletion("agent_team", JSON.stringify({ agents: [{ role: "builder", task: "Do a nested piece of work." }] }), "call_nest") : answerCompletion("Cannot nest.");
      }, seenB));
      try {
        const data = await asJson(await app.fetch(chatRequest({
          model: "free:smart", stream: false, tools: "auto",
          messages: [{ role: "user", content: "do it with a team" }],
        }, { authorization: `Bearer ${token}`, "x-kono-session": ns })));
        const nestExec = (data.kono?.tools_executed as any[] ?? []).find((e) => e.tool === "agent_team");
        if (!nestExec || nestExec.ok !== false) throw new Error(`nested agent_team should fail: ${JSON.stringify(data.kono?.tools_executed)}`);
        const toolMsg = seenB[1]?.messages?.at(-1);
        if (!/DELEGATION_SCOPE|cannot start their own teams/.test(String(toolMsg?.content ?? ""))) {
          throw new Error(`nesting refusal missing: ${JSON.stringify(toolMsg)}`);
        }
      } finally {
        restoreMock();
      }
      // Caps layer: a token-bearing request never gets a sub-agent runner,
      // even with a spoofed x-kono-depth: 0 header.
      const fakeCtx = {
        req: {
          header: (h: string) =>
            h === "authorization" ? `Bearer ${token}` : h === "x-kono-depth" ? "0" : h === "x-kono-session" ? ns : null,
        },
      } as any;
      const caps = toolCaps(fakeCtx);
      if (caps.subagent !== undefined || caps.specialist !== undefined) {
        throw new Error("delegated toolCaps must not inject subagent/specialist");
      }
    } finally {
      await revokeDelegation(token).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Specialist delegation: admitted (streaming chat), no tools, no admin
// ---------------------------------------------------------------------------

test("8. specialist delegation token is admitted for streaming chat", async () => {
  await withEnv(async () => {
    const ns = `del-spec-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: [], kind: "specialist", role: "reviewer" });
    try {
      const good = await pickHealthyUrl();
      installMock((url: string, init?: RequestInit) => {
        if (!init || init.method !== "POST") return jsonResponse({ data: [] });
        if (url !== good) return jsonResponse({ error: "dead" }, 503);
        return sseOf([{ content: "Specialist answer." }]);
      });
      try {
        const res = await app.fetch(chatRequest({
          model: "free:smart", stream: true,
          messages: [{ role: "user", content: "specialist question" }],
        }, { authorization: `Bearer ${token}`, "x-kono-session": ns }));
        if (res.status !== 200) throw new Error(`specialist stream -> ${res.status}`);
        const text = await res.text();
        if (!text.includes("Specialist answer.")) throw new Error(`specialist stream missing answer: ${text.slice(0, 300)}`);
      } finally {
        restoreMock();
      }
    } finally {
      await revokeDelegation(token).catch(() => {});
    }
  });
});

// ---------------------------------------------------------------------------
// 9. /v1/tools/execute with a revoked token is refused
// ---------------------------------------------------------------------------

test("9. tools/execute with a revoked token is refused", async () => {
  await withEnv(async () => {
    const ns = `del-exec-${uid()}`;
    const { token } = await mintDelegation({ namespace: ns, roleToolList: toolsForRole("builder"), kind: "subagent", role: "builder" });
    await revokeDelegation(token);
    const res = await postJson("/v1/tools/execute", { calls: [{ name: "fs_read", arguments: { path: "notes/plan.md" } }] }, { authorization: `Bearer ${token}`, "x-kono-session": ns });
    if (res.results?.[0]?.ok !== false || res.results[0].code !== "DELEGATION_REVOKED") {
      throw new Error(`revoked token execute should be refused: ${JSON.stringify(res.results)}`);
    }
  });
});
