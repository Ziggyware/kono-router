import { operationalNumber } from "../../engine/operational-settings.ts";
import { DEFAULT_MODEL_ID } from "../../constants.ts";
import { SSE_HEADERS, honoApp, kv } from "../../state.ts";
import { RESPONSE_KEY, handleAgentCard, internalCall, isDegraded, ownerKey, rpcErr } from "./shared.ts";
import type { Ctx, Json } from "./shared.ts";
import { handleMcp } from "./mcp.ts";
import { handleA2a } from "./a2a.ts";

// ---------------------------------------------------------------------------
// Endpoint 4 — OpenAI Responses adapter over /v1/chat/completions. Plain
// completions only (no tool plane), with the conversation chain persisted in
// KV so previous_response_id can resume it. Under /v1, so the router's own
// middleware auth + free tier already applied before we run.
// ---------------------------------------------------------------------------
function responsesObject(id: string, itemId: string, status: string, model: string | null, text: string | null, prevId: string | null, error?: Json): Json {
  const obj: Json = {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output: text === null ? [] : [{
      type: "message",
      id: itemId,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    }],
    previous_response_id: prevId,
    usage: null,
  };
  if (error) obj.error = error;
  return obj;
}

const DEGRADED_ERROR = { code: "upstream_degraded", message: "No upstream model endpoint returned a valid completion" };

// Converts Responses `input` (+ optional instructions) into chat messages.
function responsesMessages(body: Json): { messages: Json[] } | { error: string } {
  const messages: Json[] = [];
  if (typeof body.instructions === "string" && body.instructions) {
    messages.push({ role: "system", content: body.instructions });
  }
  const input = body.input;
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else if (Array.isArray(input)) {
    for (const item of input as Json[]) {
      if (!item || typeof item !== "object") continue;
      let content = "";
      if (typeof item.content === "string") content = item.content;
      else if (Array.isArray(item.content)) {
        content = (item.content as Json[])
          .filter((p) => p?.type === "input_text" || p?.type === "text")
          .map((p) => (typeof p.text === "string" ? p.text : ""))
          .join("");
      }
      messages.push({ role: typeof item.role === "string" ? item.role : "user", content });
    }
  } else {
    return { error: "input is required (string or message array)" };
  }
  return { messages };
}

async function handleResponses(c: Ctx): Promise<Response> {
  const body = await c.req.json().catch(() => null) as Json | null;
  if (!body) return c.json({ error: { message: "invalid JSON body" } }, 400);
  const owner = await ownerKey(c);
  const prevId = typeof body.previous_response_id === "string" && body.previous_response_id ? body.previous_response_id : null;
  const converted = responsesMessages(body);
  if ("error" in converted) return c.json({ error: { message: converted.error } }, 400);
  let messages = converted.messages;
  if (prevId) {
    const stored = (await kv.get([RESPONSE_KEY, prevId])).value as { owner: string; messages: Json[] } | null;
    if (!stored || stored.owner !== owner) return c.json({ error: { message: "previous_response_id not found" } }, 404);
    messages = [...stored.messages, ...messages];
  }
  const model = typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL_ID;
  const chatBody: Json = { model, messages };
  if (typeof body.temperature === "number") chatBody.temperature = body.temperature;
  if (typeof body.max_output_tokens === "number") chatBody.max_tokens = body.max_output_tokens;

  if (body.stream === true) return responsesStream(c, chatBody, messages, model, prevId, owner);

  const id = "resp_" + crypto.randomUUID();
  const itemId = "msg_" + crypto.randomUUID();
  const res = await internalCall(c, "/v1/chat/completions", chatBody);
  const j = await res.json().catch(() => null) as Json | null;
  if (isDegraded(res, j)) {
    return c.json(responsesObject(id, itemId, "failed", model, null, prevId, DEGRADED_ERROR), 200);
  }
  if (res.status >= 400) {
    return c.json(j ?? { error: { message: `upstream HTTP ${res.status}` } }, res.status);
  }
  const msg = (j?.choices as Json[] | undefined)?.[0]?.message as Json | undefined;
  const text = typeof msg?.content === "string" ? msg.content : null;
  if (text === null) {
    return c.json(responsesObject(id, itemId, "failed", model, null, prevId, DEGRADED_ERROR), 200);
  }
  const actual = typeof j?.model === "string" ? j.model : model;
  const chain = [...messages, { role: "assistant", content: text }];
  await kv.set([RESPONSE_KEY, id], { owner, messages: chain, createdAt: Date.now() }, { expireIn: operationalNumber("KONO_PROTOCOL_RETENTION_MS") });
  return c.json(responsesObject(id, itemId, "completed", actual, text, prevId), 200);
}

// Streaming Responses: translate the chat SSE stream into the Responses
// event sequence (created → output_text.delta* → output_text.done →
// completed), or a single response.failed if the upstream degraded.
function responsesStream(c: Ctx, chatBody: Json, messages: Json[], model: string, prevId: string | null, owner: string): Response {
  const id = "resp_" + crypto.randomUUID();
  const itemId = "msg_" + crypto.randomUUID();
  const enc = new TextEncoder();
  const ctrl = new AbortController();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(streamCtrl) {
      const send = (s: string) => {
        try { streamCtrl.enqueue(enc.encode(s)); } catch { /* client gone */ }
      };
      const onAbort = () => ctrl.abort();
      c.req.raw.signal.addEventListener("abort", onAbort, { once: true });
      stop = () => c.req.raw.signal.removeEventListener("abort", onAbort);
      send(`event: response.created\ndata: ${JSON.stringify(responsesObject(id, itemId, "in_progress", model, null, prevId))}\n\n`);
      (async () => {
        let full = "";
        let actual = model;
        let degraded = false;
        try {
          const res = await internalCall(c, "/v1/chat/completions", { ...chatBody, stream: true }, ctrl.signal);
          if (res.headers.get("x-kono-degraded")) degraded = true;
          if (!res.body) {
            degraded = true;
          } else {
            const reader = res.body.getReader();
            const dec = new TextDecoder();
            let buf = "";
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
              let idx;
              while ((idx = buf.indexOf("\n\n")) >= 0) {
                const frame = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                if (frame.startsWith(":")) continue; // comment / heartbeat frame
                for (const line of frame.split("\n")) {
                  if (!line.startsWith("data:")) continue;
                  const payload = line.slice(5).trim();
                  if (!payload || payload === "[DONE]") continue;
                  const j = JSON.parse(payload) as Json;
                  if (j?.kono?.degraded === true) { degraded = true; continue; }
                  if (typeof j?.model === "string") actual = j.model;
                  const choices = j?.choices as Json[] | undefined;
                  if (!choices || choices.length === 0) continue;
                  const delta = (choices[0]?.delta as Json | undefined)?.content;
                  if (typeof delta === "string" && delta) {
                    full += delta;
                    send(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: itemId, output_index: 0, content_index: 0, delta })}\n\n`);
                  }
                }
              }
            }
          }
        } catch {
          if (!ctrl.signal.aborted) degraded = true;
        }
        try {
          if (ctrl.signal.aborted) return;
          if (degraded) {
            const failed = responsesObject(id, itemId, "failed", model, null, prevId, DEGRADED_ERROR);
            send(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: failed })}\n\n`);
          } else {
            send(`event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: itemId, output_index: 0, content_index: 0, text: full })}\n\n`);
            const doneObj = responsesObject(id, itemId, "completed", actual, full, prevId);
            send(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: doneObj })}\n\n`);
            const chain = [...messages, { role: "assistant", content: full }];
            await kv.set([RESPONSE_KEY, id], { owner, messages: chain, createdAt: Date.now() }, { expireIn: operationalNumber("KONO_PROTOCOL_RETENTION_MS") });
          }
        } finally {
          stop();
          try { streamCtrl.close(); } catch { /* already closed */ }
        }
      })();
    },
    cancel: () => {
      ctrl.abort();
      stop();
    },
  });
  return new Response(body, { headers: SSE_HEADERS });
}

export function registerAgentProtocols() {
  honoApp.get("/.well-known/agent-card.json", handleAgentCard);
  honoApp.post("/mcp", handleMcp);
  honoApp.get("/mcp", () =>
    rpcErr(null, -32601, "Method not allowed: this MCP server is stateless and offers no server-initiated stream", 405));
  honoApp.post("/a2a", handleA2a);
  honoApp.post("/v1/responses", handleResponses);
}
