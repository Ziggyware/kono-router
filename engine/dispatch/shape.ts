/**
 * Response-shape verification (user directive 2026-12-14): "the system
 * should quickly locate a working provider that is returning the right
 * type of data (json / text / html / etc)".
 *
 * Every upstream attempt is classified by what it ACTUALLY returned vs
 * what was requested (a chat completion). A 200 carrying an HTML page,
 * an empty body, a malformed stream, or a JSON document with no
 * completion in it is failure class `wrong_shape` — it fails over
 * immediately and its bytes are never surfaced as content. The verdict
 * is recorded per endpoint+model on the provider scoreboard
 * (engine/provider-intel.ts) so ordering learns which tuples return
 * the right type of data, not just which ones answer at all.
 */
import type { Delta } from "../../types.ts";

export type ResponseShape =
  | "json_completion" // OpenAI-style JSON with choices/message content
  | "sse_stream" // data: {...} event stream with completion deltas
  | "plain_text" // bare text body (accepted: some relays do this)
  | "tool_call" // completion whose payload is tool calls (any dialect)
  | "html" // HTML document / login page / error page
  | "empty" // zero usable content tokens
  | "malformed_stream" // stream framing that never yields a delta
  | "json_error" // JSON error envelope (classified by its own code)
  | "json_no_completion" // valid JSON, but no completion inside
  | "unknown";

export interface ShapeVerdict {
  shape: ResponseShape;
  /** True when this shape may be surfaced as a completion. */
  ok: boolean;
  detail: string;
}

const HTML_RE = /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<title[\s>])/i;
const TOOL_DIALECT_RE =
  /<\|tool_call\|>|<tool_call>|<function_calls>|"tool_calls"\s*:|```tool[_ ]?call/i;

function hasCompletionFields(obj: Record<string, unknown>): boolean {
  if (Array.isArray(obj.choices) && obj.choices.length > 0) return true;
  for (const k of ["response", "content", "output", "output_text", "answer", "completion", "generated_text", "text"]) {
    if (typeof obj[k] === "string" && (obj[k] as string).trim()) return true;
  }
  const msg = obj.message as Record<string, unknown> | undefined;
  if (msg && typeof msg.content === "string" && msg.content.trim()) return true;
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) return true;
  return false;
}

/**
 * Classify a raw response body (head bytes are enough) against the
 * requested completion shape. `expected` is "completion" for chat;
 * anything that is not a completion shape is `ok:false`.
 */
export function classifyResponseShape(input: {
  status?: number;
  contentType?: string | null;
  bodyText: string;
}): ShapeVerdict {
  const ct = (input.contentType ?? "").split(";")[0].trim().toLowerCase();
  const body = input.bodyText ?? "";
  const head = body.trimStart();
  if (!head) return { shape: "empty", ok: false, detail: "empty body, zero content tokens" };
  if (ct === "text/html" || ct === "application/xhtml+xml" || HTML_RE.test(head)) {
    return { shape: "html", ok: false, detail: `HTML page instead of a completion (HTTP ${input.status ?? 200})` };
  }
  if (/^(?:data:|event:|id:|:)/.test(head)) {
    // SSE framing: ok only if some data: line carries a JSON delta or
    // raw text; pure heartbeats/comments are a malformed stream.
    let sawDelta = false;
    let sawError = false;
    for (const line of body.split("\n").slice(0, 200)) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const slice = t.slice(5).trim();
      if (!slice || slice === "[DONE]") continue;
      try {
        const j = JSON.parse(slice) as Record<string, unknown>;
        if (j.error) sawError = true;
        else if (hasCompletionFields(j)) sawDelta = true;
      } catch {
        if (slice.length > 0 && !HTML_RE.test(slice)) sawDelta = true; // raw-text relay
      }
    }
    if (sawDelta) return { shape: TOOL_DIALECT_RE.test(body) ? "tool_call" : "sse_stream", ok: true, detail: "SSE completion stream" };
    if (sawError) return { shape: "json_error", ok: false, detail: "SSE stream carrying only an error envelope" };
    return { shape: "malformed_stream", ok: false, detail: "SSE framing with no completion delta" };
  }
  if (head.startsWith("{") || head.startsWith("[")) {
    try {
      const j = JSON.parse(head) as Record<string, unknown> | unknown[];
      const obj = (Array.isArray(j) ? j[0] : j) as Record<string, unknown> | undefined;
      if (!obj || typeof obj !== "object") {
        return { shape: "json_no_completion", ok: false, detail: "JSON body with no completion object" };
      }
      if (obj.error) return { shape: "json_error", ok: false, detail: "JSON error envelope" };
      if (hasCompletionFields(obj)) {
        const tools = TOOL_DIALECT_RE.test(body.slice(0, 4000));
        return { shape: tools ? "tool_call" : "json_completion", ok: true, detail: "JSON completion" };
      }
      return { shape: "json_no_completion", ok: false, detail: "valid JSON but no completion fields" };
    } catch {
      // Truncated JSON still often contains usable text (salvage path in
      // parseDeltas); a JSON-looking body with no content field at all
      // is malformed, not text.
      if (/"(?:content|response|text|output|choices)"\s*:/.test(head)) {
        return { shape: "json_completion", ok: true, detail: "truncated JSON with salvageable content" };
      }
      return { shape: "malformed_stream", ok: false, detail: "unparseable JSON body with no content field" };
    }
  }
  if (HTML_RE.test(head) || /<\/(?:html|body|div|p)>/i.test(head.slice(0, 600))) {
    return { shape: "html", ok: false, detail: "HTML fragment instead of a completion" };
  }
  return {
    shape: TOOL_DIALECT_RE.test(head) ? "tool_call" : "plain_text",
    ok: true,
    detail: "plain-text completion",
  };
}

/** Shape verdict for an already-parsed head of deltas (the hedge race
 *  winner): tool calls outrank text; reasoning-only is not an answer. */
export function shapeFromDeltas(head: Delta[]): ShapeVerdict {
  let content = "";
  let tools = false;
  for (const d of head) {
    if (d.toolCalls?.length) tools = true;
    content += d.content ?? "";
  }
  if (tools) return { shape: "tool_call", ok: true, detail: "tool-call completion" };
  if (HTML_RE.test(content)) return { shape: "html", ok: false, detail: "HTML in completion content" };
  if (content.trim()) return { shape: "plain_text", ok: true, detail: "text completion" };
  return { shape: "empty", ok: false, detail: "no content tokens in head" };
}

/** Shape implied by a failure kind, for scoreboard recording when the
 *  raw body is no longer at hand. Null = shape not implicated. */
export function shapeForFailureKind(kind: string, message = ""): ResponseShape | null {
  if (kind === "wrong_shape") {
    if (/empty|zero content/i.test(message)) return "empty";
    if (/malformed|no completion/i.test(message)) return "malformed_stream";
    return "html";
  }
  if (kind === "waf_challenge") return "html";
  return null;
}
