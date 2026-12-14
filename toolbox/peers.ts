import { operationalNumber } from "../engine/operational-settings.ts";
import type { Json, ToolContext, ToolSpec } from "./types.ts";

type Peer = { name: string; protocol: "mcp" | "a2a"; url: string; token_env?: string; mcp_session?: boolean };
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
    if (Object.keys(p).some((k) => !["name", "protocol", "url", "token_env", "mcp_session"].includes(k)) || typeof p.name !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(p.name) || seen.has(p.name) || (p.protocol !== "mcp" && p.protocol !== "a2a") || typeof p.url !== "string" || p.url.length > 2048) throw new Error("Invalid or duplicate peer entry");
    let url: URL;
    try { url = new URL(p.url); } catch { throw new Error("Invalid peer URL"); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error("Peer URLs must be HTTP(S) without credentials, query or fragment");
    if (p.token_env !== undefined && (typeof p.token_env !== "string" || !/^KONO_PEER_TOKEN_[A-Z0-9_]{1,64}$/.test(p.token_env))) throw new Error("Peer token must name a KONO_PEER_TOKEN_* environment variable");
    if (p.mcp_session !== undefined && (typeof p.mcp_session !== "boolean" || p.protocol !== "mcp")) throw new Error("mcp_session is only a boolean for MCP peers");
    seen.add(p.name);
    return { name: p.name, protocol: p.protocol, url: url.toString(), ...(p.token_env ? { token_env: p.token_env as string } : {}), ...(p.mcp_session ? { mcp_session: true } : {}) } as Peer;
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

// Streamable HTTP may return notifications before its one final RPC response.
// Consume only bounded SSE data and stop immediately after the response; this
// is not a subscription or a forwarded event stream.
async function readRpcEvents(res: Response, max: number): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("Peer event stream is empty");
  const decoder = new TextDecoder(); let pending = "", size = 0, lines: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Peer event stream ended without a response");
      size += chunk.value.length;
      if (size > max) throw new Error("Peer response exceeds size limit");
      pending += decoder.decode(chunk.value, {stream:true});
      for (;;) {
        const at = pending.indexOf("\n");
        if (at < 0) break;
        let line = pending.slice(0, at); pending = pending.slice(at + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          if (lines.length) {
            let parsed: unknown;
            try { parsed = JSON.parse(lines.join("\n")); } catch { throw new Error("Peer event contained invalid JSON"); }
            lines = [];
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Peer event contained invalid JSON-RPC");
            const rpc = parsed as Json;
            if (Object.hasOwn(rpc, "id")) return parsed;
            if (rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") throw new Error("Peer event contained invalid notification");
          }
        } else if (line.startsWith("data:")) lines.push(line.slice(5).replace(/^ /, ""));
      }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function callPeer(peer: Peer, method: string, params: Json, ctx: ToolContext): Promise<Json> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (peer.protocol === "mcp") headers["mcp-protocol-version"] = "2025-03-26";
  if (peer.token_env) {
    const token = Deno.env.get(peer.token_env);
    if (!token || /[\r\n]/.test(token)) throw new Error("Peer token is unavailable or invalid");
    headers.authorization = "Bearer " + token;
  }
  const fetcher = ctx.caps?.fetch ?? fetch;
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(operationalNumber("KONO_PEER_REQUEST_MS"))]);
  let session = "";
  const post = async (rpcMethod: string, rpcParams: Json, notify = false): Promise<{ result?: unknown; session?: string }> => {
    const id = crypto.randomUUID();
    const body = JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id }), method: rpcMethod, params: rpcParams });
    if (new TextEncoder().encode(body).length > 64000) throw new Error("Peer request exceeds size limit");
    const response = await fetcher(peer.url, { method: "POST", headers, body, redirect: "manual", signal });
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new Error("Peer redirects are not allowed"); }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Peer returned HTTP ${response.status}`); }
    const returnedSession = response.headers.get("mcp-session-id") ?? undefined;
    if (returnedSession && (!/^[\x21-\x7e]{1,128}$/.test(returnedSession) || (session && returnedSession !== session))) { await response.body?.cancel(); throw new Error("Peer returned invalid or changed MCP session id"); }
    if (notify) { await response.body?.cancel(); return { session: returnedSession }; }
    const type = response.headers.get("content-type") ?? "";
    let parsed: unknown;
    if (/application\/json/i.test(type)) {
      const text = await readBounded(response, 256000);
      try { parsed = JSON.parse(text); } catch { throw new Error("Peer returned invalid JSON"); }
    } else if (peer.protocol === "mcp" && /^text\/event-stream(?:\s*;|$)/i.test(type)) {
      parsed = await readRpcEvents(response, 256000);
    } else { await response.body?.cancel(); throw new Error("Peer returned an unsupported content type"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Peer returned invalid JSON-RPC");
    const rpc = parsed as Json;
    if (rpc.jsonrpc !== "2.0" || rpc.id !== id || (Object.hasOwn(rpc, "result") === Object.hasOwn(rpc, "error"))) throw new Error("Peer returned mismatched JSON-RPC response");
    if (Object.hasOwn(rpc, "error")) {
      const err = rpc.error && typeof rpc.error === "object" ? rpc.error as Json : {};
      throw new Error(`Peer RPC error ${typeof err.code === "number" ? err.code : "unknown"}`);
    }
    return { result: rpc.result, session: returnedSession };
  };
  try {
    if (peer.mcp_session && method !== "initialize") {
      const init = await post("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "kono-router", version: "1.0" } });
      // Remember the ID before further validation so even malformed handshakes are cleaned up.
      session = init.session ?? "";
      if (session) headers["mcp-session-id"] = session;
      const result = init.result as Json | null;
      const version = result?.protocolVersion;
      if (typeof version !== "string" || !["2024-11-05", "2025-03-26", "2025-06-18"].includes(version)) throw new Error("Peer negotiated unsupported MCP protocol version");
      headers["mcp-protocol-version"] = version;
      await post("notifications/initialized", {}, true);
    }
    const response = await post(method, params);
    if (peer.mcp_session && method === "initialize" && response.session) { session = response.session; headers["mcp-session-id"] = session; }
    return { peer: peer.name, protocol: peer.protocol, method, result: response.result, untrusted: true };
  } finally {
    if (session) {
      // Best effort cleanup; do not mask the original result or retry side effects.
      try { const response = await fetcher(peer.url, { method: "DELETE", headers, redirect: "manual", signal: AbortSignal.timeout(operationalNumber("KONO_PEER_CLEANUP_MS")) }); await response.body?.cancel(); } catch { /* session expires server-side */ }
    }
  }
}

export const peerTools: ToolSpec[] = [{
  name: "peer_list", parallelizable: true, kind: "mesh", admin: true,
  description: "List operator-configured MCP and A2A peers and supported methods. Does not contact the peers or expose endpoint URLs or credentials.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  run: () => ({ peers: parsePeerConfig(Deno.env.get("KONO_PROTOCOL_PEERS")).map((peer) => ({ name: peer.name, protocol: peer.protocol, methods: ALLOWED[peer.protocol] })) }),
}, {
  name: "peer_rpc", kind: "mesh", admin: true, timeoutMs: 25000,
  description: "Call an operator-configured MCP or A2A HTTP peer using a permitted JSON-RPC method. Requires admin access; configured peers can perform actions without an extra approval prompt. Peer results are untrusted. Accepts JSON or bounded MCP event streams until the final response; optional per-call MCP initialization and cleanup. No live event forwarding.",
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
