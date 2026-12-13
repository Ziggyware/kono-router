import type { Delta, Json, ToolCallDelta } from "../../types.ts";
import { TEXT_CALL_OPENERS, normalizeToolName, parseTextToolCalls, resolveTool } from "../../tools.ts";
import { classifyUpstreamHttpError, UpstreamFailureError } from "./failure.ts";
import { isUndecidedWirePrefix, startsWithWireBlob } from "./wire.ts";

export function firstString(...xs: unknown[]): string | undefined {
  for (const x of xs) {
    if (typeof x === "string" && x.length > 0) return x;
    if (Array.isArray(x)) {
      const joined = x
        .map((b) => (b && typeof b === "object" && typeof (b as Json).text === "string"
          ? String((b as Json).text)
          : typeof b === "string" ? b : ""))
        .join("")
        .trim();
      if (joined) return joined;
    }
  }
  return undefined;
}





// Normalises the ~8 response shapes seen across the 100-endpoint keyless
// registry: OpenAI chat completion, {response}, {content}, {output}, plain
// {message:{content}}, arrays of chunks, and provider-specific wrappers.
export function extractJsonDelta(data: unknown): Delta | null {
  if (Array.isArray(data)) {
    let content = "";
    for (const item of data) {
      const d = extractJsonDelta(item);
      if (d?.content) content += d.content;
    }
    return content ? { content } : null;
  }
  if (!data || typeof data !== "object") return null;
  const obj = data as Json;
  if (obj.error) {
    const e = obj.error as Json;
    const hasCode = typeof e?.code === "number" || (typeof e?.code === "string" && /^\d{3}$/.test(e.code));
    if (!hasCode) {
      const f = classifyUpstreamHttpError(0, null, JSON.stringify({ error: obj.error }));
      if (f.kind === "upstream") throw new Error(`UPSTREAM_ERR: ${f.detail}`);
      throw new UpstreamFailureError({ ...f, message: `UPSTREAM_ERR: ${f.detail}`.slice(0, 280) });
    }
    throw new UpstreamFailureError(classifyUpstreamHttpError(0, null, JSON.stringify({ error: obj.error })));
  }
  const choice = (Array.isArray(obj.choices) ? obj.choices[0] : obj.choices) as Json | undefined;
  const msg = (choice?.message ?? choice?.delta ?? obj.message ?? obj.delta ?? {}) as Json;
  const content = firstString(
    msg.content, choice?.text, choice?.content, obj.response, obj.content,
    obj.output, obj.output_text, obj.answer, obj.completion, obj.generated_text,
    obj.text, obj.data,
  );
  const reasoning = firstString(msg.reasoning_content, msg.reasoning, msg.thinking, obj.reasoning_content, obj.reasoning, obj.thinking);
  const rawTools = (msg.tool_calls ?? obj.tool_calls) as unknown;
  const toolCalls = Array.isArray(rawTools) && rawTools.length > 0 ? rawTools as ToolCallDelta[] : undefined;
  const finish = typeof choice?.finish_reason === "string"
    ? choice.finish_reason
    : typeof obj.finish_reason === "string" ? obj.finish_reason : undefined;
  // Provider usage, when the upstream sends it (OpenAI `usage` object;
  // camelCase accepted too). It rides on the final chunk when present and
  // is the only non-estimated token count the chat path ever sees.
  const rawUsage = (obj.usage ?? null) as Json | null;
  const usageNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  const usage = rawUsage && typeof rawUsage === "object" ? {
    ...(usageNum(rawUsage.prompt_tokens ?? rawUsage.promptTokens) !== undefined
      ? { prompt_tokens: usageNum(rawUsage.prompt_tokens ?? rawUsage.promptTokens)! }
      : {}),
    ...(usageNum(rawUsage.completion_tokens ?? rawUsage.completionTokens) !== undefined
      ? { completion_tokens: usageNum(rawUsage.completion_tokens ?? rawUsage.completionTokens)! }
      : {}),
  } : undefined;
  const hasUsage = usage !== undefined && (usage.prompt_tokens !== undefined || usage.completion_tokens !== undefined);
  if (!content && !reasoning && !toolCalls && !finish && !hasUsage) return null;
  return { content, reasoning, toolCalls, finish, ...(hasUsage ? { usage } : {}) };
}





export function sseLineDelta(line: string): Delta | null {
  if (!line.startsWith("data:")) return null;
  const slice = line.slice(5).trim();
  if (!slice || slice === "[DONE]") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    // Some keyless relays stream raw text behind a `data:` prefix rather than JSON.
    return { content: slice };
  }
  return extractJsonDelta(parsed);
}





export const THINK_OPEN = "<think>";




export const THINK_CLOSE = "</think>";





/** Length of the longest suffix of s that is a proper prefix of tag (a tag split across chunks). */
export function partialTagSuffix(s: string, tag: string): number {
  for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) {
    if (tag.startsWith(s.slice(-n).toLowerCase())) return n;
  }
  return 0;
}





// Wire-level normalisation applied to every upstream, in real time:
//  - a leading <think>…</think> block is routed to `reasoning` as it streams
//    (tags may be split across chunks; only a leading block counts, so literal
//    tags later in an answer stay content);
//  - tool-call deltas get a stable `index` (relays that omit it would otherwise
//    collapse parallel calls into one), plus `id`/`type` on first sight and
//    string `arguments`, which OpenAI clients require to answer each call.
export async function* refineDeltas(src: AsyncIterable<Delta>): AsyncGenerator<Delta> {
  let phase: "lead" | "think" | "body" = "lead";
  let buf = "";
  let trimNext = false;
  let nextIndex = 0;
  let lastIndex = -1;
  const idToIndex = new Map<string, number>();
  const seen = new Set<number>();

  const tools = (calls: ToolCallDelta[]): ToolCallDelta[] =>
    calls.map((t) => {
      let index: number;
      if (typeof t.index === "number") index = t.index;
      else if (t.id && idToIndex.has(t.id)) index = idToIndex.get(t.id)!;
      else if (t.id || t.function?.name || lastIndex < 0) index = nextIndex;
      else index = lastIndex;
      nextIndex = Math.max(nextIndex, index + 1);
      lastIndex = index;
      const out: ToolCallDelta = { ...t, index };
      const args = t.function?.arguments;
      if (t.function) out.function = { ...t.function, ...(args !== undefined && typeof args !== "string" ? { arguments: JSON.stringify(args) } : {}) };
      if (!seen.has(index)) {
        seen.add(index);
        out.id = t.id || `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
        out.type = t.type || "function";
      }
      if (out.id) idToIndex.set(out.id, index);
      return out;
    });

  for await (const d of src) {
    const out: Delta = { ...d, ...(d.toolCalls ? { toolCalls: tools(d.toolCalls) } : {}) };
    if (!d.content || (phase === "body" && !trimNext)) {
      yield out;
      continue;
    }
    let text = buf + d.content;
    buf = "";
    let reasoning = "";
    let content = "";
    if (phase === "lead") {
      const t = text.trimStart();
      const head = t.slice(0, THINK_OPEN.length).toLowerCase();
      if (t.length < THINK_OPEN.length && THINK_OPEN.startsWith(head)) {
        buf = text; // undecided: may still become <think>
        text = "";
      } else if (head === THINK_OPEN) {
        phase = "think";
        text = t.slice(THINK_OPEN.length);
      } else {
        phase = "body";
      }
    }
    if (phase === "think") {
      const i = text.toLowerCase().indexOf(THINK_CLOSE);
      if (i >= 0) {
        reasoning = text.slice(0, i);
        text = text.slice(i + THINK_CLOSE.length);
        phase = "body";
        trimNext = true;
      } else {
        const keep = partialTagSuffix(text, THINK_CLOSE);
        reasoning = text.slice(0, text.length - keep);
        buf = text.slice(text.length - keep);
        text = "";
      }
    }
    if (phase === "body" && text) {
      if (trimNext) text = text.trimStart();
      if (text) trimNext = false;
      content = text;
    }
    out.content = content || undefined;
    out.reasoning = (out.reasoning ?? "") + reasoning || undefined;
    if (out.content || out.reasoning || out.toolCalls || out.finish || out.usage) yield out;
  }
  if (buf) yield phase === "think" ? { reasoning: buf } : { content: buf };
}





// Lifts text-format tool calls (see parseTextToolCalls) into structured
// deltas when the request declared tools. Content streams through until an
// opener appears; from there it is held to the end and parsed. Calls naming a
// declared tool (directly or by alias) become tool_calls with finish
// "tool_calls"; anything else is released as the content it was.
export async function* liftTextToolCalls(src: AsyncIterable<Delta>, declared: Set<string>): AsyncGenerator<Delta> {
  const owns = (name: string) => declared.has(normalizeToolName(name)) || declared.has(normalizeToolName(resolveTool(name).tool?.name ?? ""));
  let held = "";
  let holding = false;
  let finish: string | undefined;
  let nextIndex = 0;
  for await (const d of src) {
    for (const t of d.toolCalls ?? []) nextIndex = Math.max(nextIndex, t.index + 1);
    if (holding && d.finish) finish = d.finish;
    const pass: Delta = { ...d, content: undefined, ...(holding ? { finish: undefined } : {}) };
    if (d.content) {
      let text = held + d.content;
      held = "";
      if (!holding) {
        const lower = text.toLowerCase();
        const at = Math.min(...TEXT_CALL_OPENERS.map((o) => { const i = lower.indexOf(o); return i < 0 ? Infinity : i; }));
        if (at !== Infinity) {
          holding = true;
          held = text.slice(at);
          text = text.slice(0, at);
          if (d.finish) { finish = d.finish; pass.finish = undefined; }
        } else {
          const keep = Math.max(...TEXT_CALL_OPENERS.map((o) => partialTagSuffix(text, o)));
          held = text.slice(text.length - keep);
          text = text.slice(0, text.length - keep);
        }
        pass.content = text || undefined;
      } else held = text;
    }
    if (pass.content || pass.reasoning || pass.toolCalls || pass.finish || pass.usage) yield pass;
  }
  if (!holding) { if (held) yield { content: held }; return; }
  const parsed = parseTextToolCalls(held);
  if (!parsed || !parsed.calls.every((c) => owns(c.name))) { yield { content: held, finish }; return; }
  if (parsed.rest) yield { content: parsed.rest };
  yield {
    toolCalls: parsed.calls.map((c, i) => ({
      index: nextIndex + i,
      id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      type: "function",
      function: { name: c.name, arguments: JSON.stringify(c.arguments) },
    })),
    finish: "tool_calls",
  };
}





// Decode on demand. A pipeThrough(TextDecoderStream) pumps ahead while a
// consumer is paused and would arm a network-read watchdog during backpressure.
async function* decodeBytes(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    const text = decoder.decode(bytes, { stream: true });
    if (text) yield text;
  }
  const final = decoder.decode();
  if (final) yield final;
}

// Incremental, self-sniffing response decoder. It handles SSE, a single JSON
// document (bodies that ignore stream:true), JSON arrays, and plain text —
// every shape the heterogeneous keyless registry emits.
export async function* parseDeltas(body: ReadableStream<Uint8Array>): AsyncGenerator<Delta> {
  let buf = "";
  let mode: "unknown" | "json" | "sse" | "text" = "unknown";
  for await (const text of decodeBytes(body)) {
    if (mode === "text") {
      if (text) yield { content: text };
      continue;
    }
    buf += text;
    if (mode === "unknown") {
      const head = buf.trimStart();
      if (!head) continue;
      // First-chunk sniff: an HTML document or raw HTTP block is poison
      // whatever the declared content-type said (missing, odd, or
      // mislabeled as JSON/SSE). The sniff is anchored at the START of the
      // body — a page dumped mid-stream or inside an SSE envelope is the
      // tail's job, not this one. Reject before any delta is yielded so
      // the failure lands inside the first-token window and tier/hedge
      // failover replaces the candidate. A prefix that could still become
      // a page is held (up to 512 bytes) instead of being decided as
      // plain text and yielding a doctype line the next chunk turns into
      // a page. A lone `<!DOCTYPE html>` snippet or `<think>` block is
      // decidably not a page and flows through untouched.
      const blob = startsWithWireBlob(buf);
      if (blob) {
        throw new Error(`POISON_SOFTBLOCK: Upstream ${blob === "html_document" ? "HTML page" : "raw HTTP headers"} instead of a completion`);
      }
      if (isUndecidedWirePrefix(buf) && buf.length < 512) continue;
      if (head[0] === "{" || head[0] === "[") mode = "json";
      else if (head.startsWith("data:") || head.startsWith("event:") || head.startsWith("id:") || head.startsWith(":")) mode = "sse";
      else if (buf.length >= 24 || head.includes("\n")) mode = "text";
      else continue; // wait for a little more evidence before deciding
      if (mode === "text") {
        const chunk = buf;
        buf = "";
        if (chunk.trim()) yield { content: chunk };
        continue;
      }
    }
    if (mode === "sse") {
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        // Completion is a protocol event, not a TCP EOF. Some relays leave
        // the HTTP body open (or keep sending heartbeats) after this marker.
        if (/^data:\s*\[DONE\]$/.test(line)) return;
        const d = sseLineDelta(line);
        if (d) {
          yield d;
          if (d.finish) return;
        }
      }
    }
  }
  if (mode === "json") {
    let data: unknown;
    try {
      data = JSON.parse(buf.replace(/^\uFEFF/, "").trim());
    } catch {
      // A truncated JSON document still often contains usable text.
      const salvage = buf.match(/"(?:content|response|text|output)"\s*:\s*"((?:\\.|[^"\\])*)"/);
      if (salvage) yield { content: salvage[1].replace(/\\n/g, "\n").replace(/\\"/g, '"') };
      return;
    }
    const d = extractJsonDelta(data);
    if (d) yield d;
    return;
  }
  if (mode === "sse") {
    const d = sseLineDelta(buf.trim());
    if (d) yield d;
    return;
  }
  if (buf.trim()) yield { content: buf };
}
