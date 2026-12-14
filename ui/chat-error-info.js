// Structured error info and checkpoint/resume frame helpers for the chat
// completion flow (ui/chat-complete.js). Pure functions over SSE error
// frames: no DOM, no network. Loaded before ui/chat-complete.js.
// errorFrameInfo reads cleanErrorText from ui/core.js at call time.
// First non-empty value ("" / null / undefined do not count).
function firstStr(...values) { for (const v of values) if (v !== undefined && v !== null && v !== "") return v; return ""; }
// Machine error codes the router embeds in failure text (Packet C also
// ships them as structured fields; the text match is the fallback).
const ERROR_CODE_RE = /\b(PROVIDERS_EXHAUSTED|POISON_[A-Z_]+|UPSTREAM_ERR|TIMEOUT_[A-Z_]+|HTTP_\d{3}|PROTOCOL_[A-Z0-9_]+|STREAM_CLOSED|EMPTY_COMPLETION_EXHAUSTED)\b/;
// Packet C embeds the same routing facts in the message text:
// "[provider X | tuple Y | tier Z | attempts N | kind K]".
const ERROR_BRACKET_RE = /\[provider ([^\]|]+) \| tuple ([^\]|]+) \| tier ([^\]|?]+) \| attempts (\d+) \| kind ([^\]]+)\]/;
// Failure kind guessed from free text only — structured fields win whenever
// the frame carries them (see errorFrameInfo).
function kindFromErrorMessage(message) {
  const s = message || "";
  if (/safety|moderation|content policy/i.test(s)) return "content_policy";
  if (/context (window|length)/i.test(s)) return "context_length";
  if (/rate limit|quota|\b429\b/i.test(s)) return "rate_limit";
  if (/api key|unauthori[sz]ed|\b401\b|authentication/i.test(s)) return "auth";
  if (/out of credits|insufficient.*credit|\b402\b/i.test(s)) return "credits";
  if (/deadline|timeout|timed out|time limit|went silent|silence|hard bound|no usable output/i.test(s)) return "timeout";
  if (/abort|cancel/i.test(s)) return "aborted";
  if (/^POISON_|UPSTREAM_ERR/i.test(s)) return "upstream";
  return "";
}
// Structured error info from an SSE error frame or a JSON error body.
// Packet C (routes/chat/idle.ts enrichedErrorFrame) puts provider/tuple/
// tier/attempts/kind on j.error and mirrors the same facts in the message
// text brackets; degraded frames mirror them in j.kono. Older frames carry
// only j.error.message, so the machine code and failure kind are recovered
// from the message text. Nothing is invented: absent fields stay empty.
function errorFrameInfo(j) {
  const err = j && typeof j.error === "object" && j.error ? j.error : {};
  const kono = j && typeof j.kono === "object" && j.kono ? j.kono : {};
  const message = cleanErrorText(err.message ?? (typeof j?.message === "string" ? j.message : "")) || "";
  const bracket = ERROR_BRACKET_RE.exec(message);
  const bv = (i) => (bracket ? bracket[i].trim() : "");
  const un = (v) => (v === "unknown" ? "" : v);
  const tierRaw = firstStr(err.tier, kono.tier, kono.tier_label, bracket ? bv(3) : "");
  const attemptsRaw = err.attempts ?? kono.attempts ?? kono.endpoints_attempted ?? (bracket ? Number(bv(4)) : null);
  const endpointsRaw = err.endpoints ?? kono.endpoints_available ?? null;
  return {
    message,
    code: firstStr(err.code, kono.code, ERROR_CODE_RE.exec(message)?.[1] ?? ""),
    kind: firstStr(err.kind, kono.failure_kind, kono.kind, err.type, bracket ? bv(5) : "", kindFromErrorMessage(message)),
    provider: un(firstStr(err.provider, kono.provider, typeof j?.provider === "string" ? j.provider : "", bracket ? bv(1) : "")),
    tuple: un(firstStr(err.tuple, kono.tuple_id, kono.tuple, bracket ? bv(2) : "")),
    tier: tierRaw === "?" || tierRaw === "unknown" ? "" : tierRaw,
    attempts: typeof attemptsRaw === "number" && Number.isFinite(attemptsRaw) ? attemptsRaw : null,
    endpoints: typeof endpointsRaw === "number" && Number.isFinite(endpointsRaw) ? endpointsRaw : null,
    exhausted: err.exhausted === true || kono.exhausted === true,
    providerAttempts: Array.isArray(err.provider_attempts) ? err.provider_attempts
      : Array.isArray(kono.provider_attempts) ? kono.provider_attempts : [],
    providersTried: Array.isArray(err.providers_tried) ? err.providers_tried
      : Array.isArray(kono.providers_tried) ? kono.providers_tried : [],
  };
}
// Checkpoint/resume bookkeeping frames (routes/chat/checkpoint.ts): the run
// id the client needs to resume a cut-off turn, plus the byte offset the
// resume continues from. Returns null for any other frame — and never a
// fabricated run id when the frame carries none.
function konoRunFrame(j) {
  const kono = j?.kono ?? {};
  if (kono.type !== "checkpoint" && kono.type !== "resume") return null;
  return {
    type: kono.type,
    runId: kono.runId ?? kono.run_id ?? "",
    seq: kono.seq ?? 0,
    byteOffset: kono.streamed_text_byte_offset ?? 0,
  };
}
