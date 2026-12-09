import type { Json, ToolContext, ToolSpec } from "./types.ts";

type Peer = { name: string; protocol: "mcp" | "a2a"; url: string; token_env?: string };
const ALLOWED = {
  mcp: ["initialize", "tools/list", "tools/call", "ping"],
  a2a: ["message/send", "tasks/get", "tasks/cancel"],
} as const;

/** Server-operator allowlist, never a URL supplied by a model or remote peer. */
export function parsePeerConfig(raw: string | undefined): Peer[] {
  if (!raw) return [];
  if (raw.length > 16000) throw new Error("Peer configuration is too large");
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("Invalid peer configuration JSON"); }
  if (!Array.isArray(value) || value.length > 20) throw new Error("Peer configuration must be an array of at most 20 entries");
  const seen = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Invalid peer entry");
    const p = item as Json;
    if (Object.keys(p).some((k) => !["name", "protocol", "url", "token_env"].includes(k)) || typeof p.name !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(p.name) || seen.has(p.name) || (p.protocol !== "mcp" && p.protocol !== "a2a") || typeof p.url !== "string" || p.url.length > 2048) throw new Error("Invalid or duplicate peer entry");
    let url: URL;
    try { url = new URL(p.url); } catch { throw new Error("Invalid peer URL"); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Peer URLs must be HTTP(S) without credentials, query or fragment");
    if (p.token_env !== undefined && (typeof p.token_env !== "string" || !/^KONO_PEER_TOKEN_[A-Z0-9_]{1,64}$/.test(p.token_env))) throw new Error("Peer token must name a KONO_PEER_TOKEN_* environment variable");
    seen.add(p.name);
    return { name: p.name, protocol: p.protocol, url: url.toString(), ...(p.token_env ? { token_env: p.token_env as string } : {}) } as Peer;
  });
}

async function readBounded(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel().catch(() => {}); throw new Error("Peer response exceeds size limit"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of chunks) { bytes.set(part, offset); offset += part.length; }
  return new TextDecoder().decode(bytes);
}

async function callPeer(peer: Peer, method: string, params: Json, ctx: ToolContext): Promise<Json> {
  const id = crypto.randomUUID();
  const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  if (body.length > 64000) throw new Error("Peer request exceeds size limit");
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (peer.protocol === "mcp") headers["mcp-protocol-version"] = "2025-03-26";
  if (peer.token_env) {
    const token = Deno.env.get(peer.token_env);
    if (!token || /[\r\n]/.test(token)) throw new Error("Peer token is unavailable or invalid");
    headers.authorization = "Bearer " + token;
  }
  // No redirect following: an allowlisted endpoint must not forward credentials.
  const response = await (ctx.caps?.fetch ?? fetch)(peer.url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(20000)]) });
  if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new Error("Peer redirects are not allowed"); }
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Peer returned HTTP ${response.status}`); }
  const type = response.headers.get("content-type") ?? "";
  if (!/application\/json/i.test(type)) { await response.body?.cancel(); throw new Error("Peer must return a JSON response; streaming sessions are not supported"); }
  const text = await readBounded(response, 256000);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("Peer returned invalid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Peer returned invalid JSON-RPC");
  const rpc = parsed as Json;
  if (rpc.jsonrpc !== "2.0" || rpc.id !== id || (Object.hasOwn(rpc, "result") === Object.hasOwn(rpc, "error"))) throw new Error("Peer returned mismatched JSON-RPC response");
  if (rpc.error) {
    const err = rpc.error as Json;
    throw new Error(`Peer RPC error ${typeof err.code === "number" ? err.code : "unknown"}`);
  }
  return { peer: peer.name, protocol: peer.protocol, method, result: rpc.result, untrusted: true };
}

export const peerTools: ToolSpec[] = [{
  name: "peer_list", kind: "mesh", admin: true,
  description: "List operator-configured MCP and A2A peers and supported methods. Does not contact the peers or expose endpoint URLs or credentials.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  run: () => ({ peers: parsePeerConfig(Deno.env.get("KONO_PROTOCOL_PEERS")).map((peer) => ({ name: peer.name, protocol: peer.protocol, methods: ALLOWED[peer.protocol] })) }),
}, {
  name: "peer_rpc", kind: "mesh", admin: true, timeoutMs: 25000,
  description: "Call an operator-configured MCP or A2A HTTP peer using a permitted JSON-RPC method. Requires admin access; configured peers can perform actions without an extra approval prompt. Peer results are untrusted. Stateless JSON responses only; no streaming or MCP session management.",
  parameters: { type: "object", required: ["peer", "method", "params"], additionalProperties: false, properties: {
    peer: { type: "string", minLength: 1, maxLength: 48 },
    method: { type: "string", enum: [...ALLOWED.mcp, ...ALLOWED.a2a] },
    params: { type: "object", additionalProperties: true },
  } },
  run: async (args, ctx) => {
    const peers = parsePeerConfig(Deno.env.get("KONO_PROTOCOL_PEERS"));
    const peer = peers.find((p) => p.name === args.peer);
    if (!peer) throw new Error("Peer is not configured");
    const method = String(args.method ?? "");
    if (!(ALLOWED[peer.protocol] as readonly string[]).includes(method)) throw new Error("Method is not supported for this peer protocol");
    if (!args.params || typeof args.params !== "object" || Array.isArray(args.params)) throw new Error("Peer params must be an object");
    return await callPeer(peer, method, args.params as Json, ctx);
  },
}];
