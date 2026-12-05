import { authGate, internalCall, isNotification, parseRpc, rpcErr, rpcOk } from "./shared.ts";
import type { Ctx, Json } from "./shared.ts";

// ---------------------------------------------------------------------------
// Endpoint 2 — MCP Streamable HTTP (stateless: no server-initiated stream,
// no session). Tool failures are tool results with isError, never transport
// errors — that distinction is what lets MCP clients recover.
// ---------------------------------------------------------------------------
export async function handleMcp(c: Ctx): Promise<Response> {
  const parsed = await parseRpc(c);
  if ("error" in parsed) return parsed.error;
  const rpc = parsed.rpc;
  if (isNotification(rpc)) return new Response(null, { status: 202 });
  const gate = authGate(c);
  if (gate) return gate;
  const id = rpc.id;
  const params = (rpc.params ?? {}) as Json;
  switch (rpc.method) {
    case "initialize":
      return rpcOk(id, {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "kono", version: "1.0.0" },
      });
    case "ping":
      return rpcOk(id, {});
    case "tools/list": {
      // /v1/tools already admin-filters the list for this caller — relay as-is.
      const res = await internalCall(c, "/v1/tools");
      const j = await res.json().catch(() => null) as Json | null;
      const data = Array.isArray(j?.data) ? j.data as Json[] : [];
      return rpcOk(id, {
        tools: data.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.parameters ?? { type: "object", properties: {} },
        })),
      });
    }
    case "tools/call": {
      if (typeof params.name !== "string" || !params.name) return rpcErr(id, -32602, "params.name is required");
      const args = params.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return rpcErr(id, -32602, "params.arguments must be an object");
      const res = await internalCall(c, "/v1/tools/execute", { name: params.name, arguments: args });
      const j = await res.json().catch(() => null) as Json | null;
      const first = Array.isArray(j?.results) ? j.results[0] as Json | undefined : undefined;
      if (!first) return rpcOk(id, { content: [{ type: "text", text: "tool execution failed" }], isError: true });
      if (first.ok) {
        const text = typeof first.result === "string" ? first.result : JSON.stringify(first.result ?? null);
        return rpcOk(id, { content: [{ type: "text", text }], isError: false });
      }
      return rpcOk(id, { content: [{ type: "text", text: JSON.stringify(first.error ?? first) }], isError: true });
    }
    default:
      return rpcErr(id, -32601, "Method not found");
  }
}
