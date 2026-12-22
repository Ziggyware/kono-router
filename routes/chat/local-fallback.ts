/**
 * The last-resort answer: when every provider failed (or "Only use ONNX"
 * is set), generate the completion locally with the ONNX fallback model
 * instead of returning the all-providers-failed error. Any local failure
 * (disabled, unloaded runtime, download failure, inference timeout)
 * preserves the legacy degraded response.
 */
import type { Context } from "hono";
import { errText } from "../../util.ts";
import {
  onnxGenerate,
  onnxFallbackMeta,
  onnxSse,
  type FallbackOpts,
} from "../../engine/onnx-chat.ts";
import { onnxFallbackEnabled } from "../../engine/onnx-config.ts";
import { degradedCompletion, degradedSse } from "../chat-dispatch.ts";

export type FallbackRequestOpts = FallbackOpts;

function wants(opts: FallbackOpts, messages: unknown): boolean {
  if (!onnxFallbackEnabled()) return false;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return true;
}

/** SSE payload for the in-band (stream) degraded branch. */
export async function localFallbackSse(opts: FallbackOpts, messages: unknown): Promise<string> {
  if (!wants(opts, messages)) return degradedSse(opts);
  try {
    const reply = await onnxGenerate(messages);
    return onnxSse(opts, reply);
  } catch (error) {
    if (error instanceof Error && error.name === "OnnxAborted") throw error;
    console.warn("[onnx-fallback] local generation failed; serving the degraded response:", errText(error));
    return degradedSse(opts);
  }
}

/** Buffered completion response — OpenAI-shaped either way. */
export async function localFallbackCompletion(c: Context, opts: FallbackOpts, headers: Record<string, string>, messages: unknown): Promise<Response> {
  if (!wants(opts, messages)) return degradedCompletion(c, opts, headers);
  try {
    const reply = await onnxGenerate(messages);
    const meta = onnxFallbackMeta(opts, reply);
    if (opts.stream) {
      return c.body(onnxSse(opts, reply), 200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        ...headers,
        "X-Kono-Local-Fallback": "1",
      });
    }
    return c.json({
      id: opts.id,
      object: "chat.completion",
      created: opts.created,
      model: reply.model,
      provider: "kono-onnx",
      kono: meta,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: reply.text },
          finish_reason: "stop",
        },
      ],
    }, 200, { ...headers, "X-Kono-Local-Fallback": "1" });
  } catch (error) {
    if (error instanceof Error && error.name === "OnnxAborted") throw error;
    console.warn("[onnx-fallback] local generation failed; serving the degraded response:", errText(error));
    return degradedCompletion(c, opts, headers);
  }
}

