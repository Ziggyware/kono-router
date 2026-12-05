import type { CompletionResult, Delta, Json, ToolCallDelta, UpstreamStream } from "../../types.ts";
import { UNIVERSAL_MODEL_ALIAS } from "../../state.ts";
import { normalizeToolName } from "../../tools.ts";
import { currentSpan } from "../../trace.ts";
import { buildRotatedHeaders, errText, mergeToolCalls } from "../../util.ts";
import { detectWireBlob, stripCodeForWireCheck, verifyCleanText } from "./wire.ts";
import { liftTextToolCalls, parseDeltas, refineDeltas } from "./sse.ts";

// Enough text for POISON_REGEX phrases and the 32-char entropy floor to be decidable.
export const COMMIT_CHARS = 64;





// Resolves at the first validated tokens (or a tool call), not at completion: the race is decided
// on time-to-first-token and the winner's remainder is piped, never buffered.
export async function openUpstream(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  stream = true,
): Promise<UpstreamStream> {
  const t0 = performance.now();
  const res = await fetch(url, {
    method: "POST",
    headers: buildRotatedHeaders(headers),
    body: JSON.stringify({ ...payload, stream }),
    signal,
  });

  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 429) throw new Error("HTTP_429: Rate limit");
    if (res.status === 401 || res.status === 403) throw new Error(`HTTP_${res.status}: Blocked`);
    // 4xx/501 here almost always means "this relay does not accept stream:true"
    // or "does not understand one of the optional params". Tagged as negotiable
    // so openUpstreamAdaptive can retry a simpler wire shape.
    if ([400, 404, 405, 415, 422, 501].includes(res.status)) {
      throw new Error(`PROTOCOL_HTTP_${res.status}: retry with a simpler payload`);
    }
    throw new Error(`HTTP_${res.status}: Upstream error`);
  }

  // A proxy login page, WAF challenge, or misconfigured relay often answers
  // 200 text/html. Never let it enter the TTFT race as a model answer.
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (contentType === "text/html" || contentType === "application/xhtml+xml") {
    await res.body.cancel().catch(() => {});
    throw new Error(`POISON_SOFTBLOCK: Upstream returned ${contentType} instead of a completion`);
  }

  const declared = Array.isArray(payload.tools)
    ? new Set((payload.tools as Json[]).map((t) => normalizeToolName(String(((t?.function ?? t) as Json)?.name ?? ""))).filter(Boolean))
    : null;
  const refined = refineDeltas(parseDeltas(res.body));
  const lifted = declared?.size ? liftTextToolCalls(refined, declared) : refined;
  // Guard the tail too: a model that opens with prose and then dumps an
  // unfenced HTML document or raw HTTP header block is cut off before any of
  // that blob is yielded downstream. A trailing line-start document tag (e.g.
  // `<!DOCTYPE html>\n` or `<ht`) is held for one chunk until the following
  // text proves whether it is a page or a one-line snippet.
  let streamed = "";
  let tailChecked = 0;
  let pending: Delta[] = [];
  const checkTail = () => {
    const blob = detectWireBlob(streamed);
    if (blob) {
      throw new Error(`POISON_SOFTBLOCK: Upstream ${blob === "html_document" ? "HTML page" : "raw HTTP headers"} in stream`);
    }
  };
  const unresolvedDocStart = (s: string): boolean => {
    const stripped = stripCodeForWireCheck(s.slice(-2048)).replace(/[\r\n]+$/, "");
    const line = stripped.slice(stripped.lastIndexOf("\n") + 1);
    return /^ {0,3}<(?:!doctype\b[^>]*>?|\/?(?:html|head|body|meta|title|link|style|script|base|header|footer|form|iframe)\b[^>]*)$/i.test(line);
  };
  const tail = (async function* (): AsyncGenerator<Delta> {
    for await (const d of lifted) {
      if (d.content) {
        streamed += d.content;
        if (d.content.includes("<") || streamed.length - tailChecked >= 32 || d.finish) {
          tailChecked = streamed.length;
          checkTail();
        }
        if (!d.finish && d.content.includes("<") && unresolvedDocStart(streamed)) {
          pending.push(d);
          continue;
        }
      }
      if (pending.length) {
        for (const p of pending) yield p;
        pending = [];
      }
      yield d;
    }
    checkTail();
    for (const p of pending) yield p;
  })();
  const head: Delta[] = [];
  let ttftMs = 0;
  let content = "";
  let text = "";
  while (true) {
    const r = await tail.next();
    if (r.done) {
      // Reasoning-only completions are salvaged downstream, so they are judged on their reasoning.
      verifyCleanText(content.trim() ? content : text);
      break;
    }
    const d = r.value;
    if (!ttftMs) ttftMs = Math.max(1, Math.round(performance.now() - t0));
    content += d.content ?? "";
    text += (d.reasoning ?? "") + (d.content ?? "");
    // Validate before buffering into head so a poisoned delta is never queued.
    if (d.content && detectWireBlob(content)) {
      throw new Error("POISON_SOFTBLOCK: Upstream HTML/HTTP body instead of a completion");
    }
    head.push(d);
    if (d.toolCalls) break;
    if (text.length >= COMMIT_CHARS) {
      verifyCleanText(text);
      break;
    }
  }
  return { t0, ttftMs: ttftMs || Math.round(performance.now() - t0), head, tail };
}





export function isNegotiableFailure(e: unknown): boolean {
  if (e instanceof Error && /abort/i.test(e.name) && /HEDGE_LOST|CLIENT_DISCONNECTED|TIMEOUT/.test(e.message)) return false;
  const m = e instanceof Error ? e.message : String(e);
  return /^(PROTOCOL_|HTTP_400|HTTP_404|HTTP_405|HTTP_415|HTTP_422|HTTP_501|POISON_EMPTY|POISON_DEGENERATE|UPSTREAM_ERR)/.test(m) ||
    /^Unexpected|JSON|SyntaxError/i.test(m);
}





// Adaptive wire-protocol negotiation. A keyless relay that rejects streaming,
// optional params, or the requested model name is retried with progressively
// simpler payloads instead of being written off as dead. This is what lets the
// exhaustive sweep actually use heterogeneous endpoints.
export async function openUpstreamAdaptive(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<UpstreamStream> {
  const model = String(payload.model ?? "");
  const messages = payload.messages;
  // Tool fields are semantic, not optional tuning: simpler rungs keep them.
  const toolFields = Object.fromEntries(
    ["tools", "tool_choice", "parallel_tool_calls"].filter((k) => payload[k] !== undefined).map((k) => [k, payload[k]]),
  );
  const minimal: Record<string, unknown> = { model, messages, ...toolFields };
  const alias: Record<string, unknown> = { model: UNIVERSAL_MODEL_ALIAS, messages, ...toolFields };
  const rungs: Array<{ p: Record<string, unknown>; stream: boolean }> = [
    { p: payload, stream: true },
    { p: minimal, stream: true },
  ];
  if (model.toLowerCase() !== UNIVERSAL_MODEL_ALIAS) rungs.push({ p: alias, stream: true });
  rungs.push({ p: minimal, stream: false }, { p: alias, stream: false });

  let lastErr: unknown = null;
  for (let i = 0; i < rungs.length; i++) {
    if (signal.aborted) throw signal.reason ?? new Error("ABORTED_BY_RACE");
    try {
      return await openUpstream(url, headers, rungs[i].p, signal, rungs[i].stream);
    } catch (e) {
      lastErr = e;
      if (!isNegotiableFailure(e) || signal.aborted || i === rungs.length - 1) throw e;
      currentSpan()?.event("negotiate", { rung: i, stream: rungs[i].stream, error: errText(e).slice(0, 200) });
    }
  }
  throw lastErr ?? new Error("Upstream protocol negotiation exhausted");
}





// Drains a committed upstream into the buffered (non-stream) completion shape.
export async function collectUpstream(up: UpstreamStream): Promise<CompletionResult & { finish?: string }> {
  let content = "";
  let rawReasoning = "";
  let finish: string | undefined;
  const tools = new Map<number, ToolCallDelta>();
  const take = (d: Delta) => {
    content += d.content ?? "";
    rawReasoning += d.reasoning ?? "";
    if (d.toolCalls) mergeToolCalls(tools, d.toolCalls);
    finish = d.finish ?? finish;
  };
  up.head.forEach(take);
  for await (const d of up.tail) take(d);

  content = content.trim();
  const reasoningContent = rawReasoning.trim() || null;
  const toolCalls = tools.size > 0 ? [...tools.values()].sort((a, b) => a.index - b.index) : undefined;
  // Salvage: a reasoning model that spent its whole budget thinking still answered.
  let finalContent = content;
  if (!toolCalls && !content.trim() && reasoningContent) {
    console.log(`[salvage] reasoning-only completion accepted (${reasoningContent.length} reasoning chars)`);
    finalContent = reasoningContent;
  } else if (!toolCalls) {
    verifyCleanText(content);
  }
  return {
    content: finalContent,
    reasoningContent,
    toolCalls,
    finish,
    ttftMs: up.ttftMs,
    totalMs: Math.max(up.ttftMs + 1, Math.round(performance.now() - up.t0)),
    estTokens: Math.max(1, Math.ceil((content.length + (reasoningContent?.length ?? 0)) / 4)),
  };
}
