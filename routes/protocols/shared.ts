/** Agent protocol adapters (MCP / A2A / OpenAI Responses) — see routes/protocols/*.ts. */

import { honoApp } from "../../state.ts";
import { isDelegationTokenFormat, parseDelegationToken, verifyDelegationMacSync } from "../../engine/mesh/delegation.ts";

// deno-lint-ignore no-explicit-any
export type Ctx = any;
// deno-lint-ignore no-explicit-any
export type Json = Record<string, any>;

export const DAY_MS = 86_400_000;
export const TASK_KEY = "kono_agent_task_v1";
export const RESPONSE_KEY = "kono_response_v1";
export const TERMINAL_STATES = new Set(["completed", "failed", "canceled"]);
const JSON_HEADERS = { "Content-Type": "application/json" };

// ---------------------------------------------------------------------------
// Internal dispatch — the canonical way this router calls itself. Forwards
// ONLY the caller's identity headers (never server-side credentials), pins
// x-forwarded-for to the real caller IP so free-tier/rate limits bill the
// caller, and bumps x-kono-depth so nested dispatch can bound recursion.
// ---------------------------------------------------------------------------
export async function internalCall(c: Ctx, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  for (const h of ["authorization", "x-admin-secret", "x-kono-session", "x-session-id", "traceparent"]) {
    const v = c.req.header(h);
    if (v) headers[h] = v;
  }
  headers["x-forwarded-for"] = c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0].trim() || "127.0.0.1";
  headers["x-kono-depth"] = String((parseInt(c.req.header("x-kono-depth") || c.req.header("x-nokey-depth") || "0", 10) || 0) + 1);
  return await honoApp.request(path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

// A degraded dispatch produced NO model answer — its body is a status notice,
// never content. Detected via header or the body's kono.degraded flag.
export function isDegraded(res: Response, body: Json | null): boolean {
  return res.headers.get("x-kono-degraded") !== null || body?.kono?.degraded === true;
}

// Constant-time compare for the shared router key (length folded into the diff).
function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length, 1);
  for (let i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i % Math.max(a.length, 1)) || 0) ^ (b.charCodeAt(i % Math.max(b.length, 1)) || 0);
  }
  return diff === 0;
}

// Auth for /mcp and /a2a only, and only when ROUTER_API_KEY is configured:
// no token at all → proceed anonymously (the forwarded IP's free tier pays
// for internal /v1 calls); a token that is present but wrong → 401.
//
// Scoped delegation (Packet 2): a delegation token is an alternative bearer,
// admitted on a sync MAC check against the cached server key. A token that
// fails the MAC — or arrives before the server key has been loaded into
// memory (no mint has happened yet in this process) — is a 401, like a wrong
// API key. The KV row check happens downstream: chat setup, or the
// tool-execute path.
export function authGate(c: Ctx): Response | null {
  const key = Deno.env.get("ROUTER_API_KEY");
  if (!key) return null;
  const auth = c.req.header("authorization");
  if (!auth) return null;
  const token = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : auth;
  if (timingSafeEqual(token, key)) return null;
  if (isDelegationTokenFormat(token)) {
    if (verifyDelegationMacSync(token)) return null;
    return new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401, headers: JSON_HEADERS });
  }
  return new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401, headers: JSON_HEADERS });
}

async function shaHex(src: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(src));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Caller identity for task/response ownership: sha256 of the strongest
// identity header present. Foreign-owned ids are indistinguishable from
// unknown ids — no existence leak across callers.
//
// Delegated requests are owned by the shared session, not by the token: a
// token is minted fresh per delegation, so hashing it would orphan every
// task the sub-agent creates from its caller. The session header is the
// workspace identity the delegation was scoped to; without one, the token
// id itself is the owner (still deterministic per delegation).
export async function ownerKey(c: Ctx): Promise<string> {
  const auth = c.req.header("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : auth.trim();
  if (bearer && isDelegationTokenFormat(bearer)) {
    const session = c.req.header("x-kono-session") || c.req.header("x-nokey-session") || c.req.header("x-session-id");
    return await shaHex(session
      ? `kono-delegation-session:${session}`
      : `kono-delegation-token:${parseDelegationToken(bearer)?.tokenId ?? "unknown"}`);
  }
  // Session first: the dashboard sends both the router key and its
  // per-browser session id, and runs/questions must be owned by the
  // session — otherwise every browser holding the shared key hashes to
  // one owner and can answer/resume another browser's runs. Clients
  // without a session header (plain API-key callers) keep bearer ownership.
  const session = c.req.header("x-kono-session") || c.req.header("x-nokey-session") || c.req.header("x-session-id");
  if (session) return await shaHex(`kono-session:${session}`);
  const src = c.req.header("authorization") || "anon";
  return await shaHex(src);
}

// ---------------------------------------------------------------------------
// JSON-RPC plumbing shared by /mcp and /a2a.
// ---------------------------------------------------------------------------
export function rpcOk(id: unknown, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, result }), { status: 200, headers: JSON_HEADERS });
}
export function rpcErr(id: unknown, code: number, message: string, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), { status, headers: JSON_HEADERS });
}

// Parses the request body as a single JSON-RPC object, or returns the error
// response to send. Batches are rejected: this server is deliberately simple.
export async function parseRpc(c: Ctx): Promise<{ rpc: Json } | { error: Response }> {
  const raw = await c.req.raw.text().catch(() => "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: rpcErr(null, -32700, "Parse error", 400) };
  }
  if (Array.isArray(parsed)) return { error: rpcErr(null, -32600, "JSON-RPC batching is not supported", 400) };
  if (!parsed || typeof parsed !== "object") return { error: rpcErr(null, -32600, "Invalid Request", 400) };
  return { rpc: parsed as Json };
}

// Notifications (no id) are acknowledged with 202 and NEVER executed — the
// only ones with meaning here are notifications/initialized and
// notifications/cancelled, and both are no-ops on a stateless server.
export function isNotification(rpc: Json): boolean {
  return !("id" in rpc) || rpc.id === undefined;
}

// ---------------------------------------------------------------------------
// Endpoint 1 — A2A agent card. Generated, public, no auth.
// ---------------------------------------------------------------------------
export function handleAgentCard(c: Ctx): Response {
  return c.json({
    name: "KONO",
    description: "Keyless orchestration router: one endpoint, every model, no keys. Speaks OpenAI chat, MCP, A2A, AG-UI and the Responses API.",
    url: "/",
    version: "1.0.0",
    protocolVersion: "0.2.5",
    capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: true },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      { id: "chat", name: "Keyless multi-model chat", description: "Lane-routed chat across free providers", tags: ["chat", "llm"] },
      { id: "tools", name: "Tool plane", description: "Built-in and runtime-forged tools via MCP or /v1/tools", tags: ["tools", "mcp"] },
      { id: "agent-run", name: "Multi-agent run", description: "Plan, parallel workers, verify, synthesize — AG-UI events at POST /v1/agent/run", tags: ["agents", "orchestration"] },
      { id: "images", name: "Image generation", description: "POST /v1/images/generations", tags: ["images"] },
    ],
    authentication: { schemes: ["bearer"] },
  });
}
