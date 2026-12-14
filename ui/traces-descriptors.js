// Trace descriptor derivation from stored internal fields (span attrs,
// io request/response, events) — the trace-view counterpart of the chat
// tool labels. Split out of ui/traces.js for the 24 KB cohesive
// ceiling; loaded right after it. Classic script: every function here
// is called at render time, never at load, so order against the list
// slice only matters for the bundle markers. Pure: no DOM access.
function trAssistantFromIo(io) {
  const empty = { content: "", toolNames: [], toolCalls: [], model: "", provider: "", finish: "", reasoning: "", usage: null };
  if (!io?.response) return empty;
  const body = trParseJson(io.response);
  if (!body || typeof body !== "object") return empty;
  // Old persisted shapes: OpenAI choices[] wrapper as well as the flat
  // { content, tool_calls, reasoning_content } the router records now.
  const msg = body.choices?.[0]?.message ?? body;
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  return {
    content: trContentText(msg.content ?? ""),
    toolNames: calls.map((c) => c?.function?.name ?? c?.name ?? "").filter(Boolean),
    toolCalls: calls,
    model: String(body.model ?? msg.model ?? ""),
    provider: String(body.provider ?? ""),
    finish: String(body.finish ?? body.finish_reason ?? body.choices?.[0]?.finish_reason ?? ""),
    reasoning: trContentText(msg.reasoning_content ?? msg.reasoning ?? body.reasoning_content ?? ""),
    usage: body.usage && typeof body.usage === "object" ? body.usage : null,
  };
}
function trRequestFacts(io) {
  const body = trParseJson(io?.request);
  if (!body || typeof body !== "object") return { model: "", messages: 0, toolsOffered: 0 };
  return {
    model: String(body.model ?? ""),
    messages: Array.isArray(body.messages) ? body.messages.length : 0,
    toolsOffered: Array.isArray(body.tools) ? body.tools.length : 0,
  };
}
function trCount(n, word) { return `${n} ${word}${n === 1 ? "" : "s"}`; }
function trJoinMeta(parts) { return parts.filter(Boolean).join(" · "); }
// Tool rows reuse the chat descriptor slice verbatim (ui/chat-render-
// tool-labels.js, loaded before this file): "add 3 pending Run checks
// and tests until clean", "fs_list (src/) 2 folders, 3 files". The
// trace span wraps the result as { ok, result|error, code }; unwrap it
// to the chat row shape { name, request: args, response: result, ok,
// error } so both views describe the same call identically, computed
// at render from stored fields — old persisted spans improve on reload.
function trToolChatRow(sp) {
  const name = sp.attrs?.name ?? (sp.name !== "tool" ? sp.name : "") ?? "";
  const req = trParseJson(sp.io?.request);
  const args = req?.arguments ?? req?.args ?? req?.input ?? null;
  const res = trParseJson(sp.io?.response);
  const wrapped = res && typeof res === "object" && ("result" in res || res.ok === false);
  const result = wrapped ? res.result : res;
  const failed = sp.status === "error" || res?.ok === false;
  return {
    name: name || "tool",
    request: typeof args === "string" ? args : JSON.stringify(args ?? {}),
    response: result == null ? (typeof sp.io?.response === "string" && !wrapped ? sp.io.response : "")
      : typeof result === "string" ? result : JSON.stringify(result),
    ok: sp.end == null && !failed ? undefined : !failed,
    running: sp.end == null && !failed,
    error: failed ? String(res?.error ?? sp.attrs?.error ?? sp.attrs?.code ?? res?.code ?? "failed") : "",
  };
}
function trToolDescriptor(sp) {
  const row = trToolChatRow(sp);
  if (typeof toolDescriptor === "function") return trTrunc(toolDescriptor(row), 160);
  // Labels slice absent (unit harness without it): still say what
  // happened from the stored args/result, never the bare name.
  const args = trParseJson(row.request);
  const key = args?.path ?? args?.query ?? args?.title ?? args?.url ?? "";
  const tail = row.ok === false ? `error: ${trFirstLine(row.error)}`
    : row.response ? trTextDescriptor(row.response) : row.running ? "(running)" : "(done)";
  return trTrunc(`${row.name}${key ? ` (${key})` : ""} ${tail}`, 160);
}
function trToolOp(sp) {
  if (typeof toolDescriptorOp !== "function") return null;
  try { return toolDescriptorOp(trToolChatRow(sp)); } catch { return null; }
}
function trErrorClass(text, code) {
  const s = String(text ?? "");
  const m = s.match(/^([A-Za-z][\w.]*(?:Error|Exception|Timeout|Refused|Denied))\b/)
    ?? s.match(/\b(HTTP|status)\s*([45]\d\d)\b/i) ?? s.match(/^([A-Z][A-Z0-9_]{2,})(?::|\s)/);
  if (m) return m[2] ? `HTTP ${m[2]}` : m[1];
  if (code) return String(code);
  if (/timed?\s*out|timeout/i.test(s)) return "Timeout";
  if (/rate.?limit|429/.test(s)) return "RateLimit";
  return "Error";
}
function trAttrsSummary(attrs, skip = []) {
  const parts = [];
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (skip.includes(k) || v === "" || v == null) continue;
    parts.push(`${k}=${trTrunc(String(v), 48)}`);
    if (parts.length >= 5) break;
  }
  return parts.join(" · ");
}
// Span events worth a row of their own: checkpoint/resume, stalls,
// failovers, retries, verdicts, rejections. Routine markers
// (first_token, rag_context, tool_round_done) stay in the spans tab.
const TR_EVENT_RE = /checkpoint|resume|stall|failover|retry|failed|failure|rejected|verdict|decision|stopped|negotiate|reset|gate|question_|degraded|cutoff|interrupted/i;
function trEventDescriptor(ev) {
  const name = String(ev.name ?? "event").replace(/_/g, " ");
  const a = ev.attrs ?? {};
  const err = a.error ? `error: ${trFirstLine(String(a.error))}` : "";
  const rest = trAttrsSummary(a, ["error"]);
  return trTrunc(trJoinMeta([name, err, rest]), 160);
}
