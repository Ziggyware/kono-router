/**
 * Structured upstream failure classification.
 *
 * Why: anonymous relays, Cloudflare-fronted gateways and OpenRouter all return
 * HTTP 403 (or a 200 SSE `{error: {code: 403}}`) for very different reasons:
 *   - request-local safety/moderation blocks on accumulated multi-turn history
 *   - per-IP anonymous quota exhaustion after several messages
 *   - Cloudflare bot challenges (often triggered by spoofed browser User-Agents)
 *   - genuinely dead / revoked API keys
 *   - an upstream provider's transient 403 wrapped as "Provider returned error"
 * Flattening all of these to `HTTP_403: Blocked` benched healthy models for
 * 15 minutes, tripped provider breakers on normal backpressure, hid 429 walls
 * behind whichever slow endpoint failed last, and retried 5 wire-shape rungs
 * against endpoints that had already understood the request.
 */
import { sanitizeUpstreamError } from "./wire.ts";

export type UpstreamFailureKind =
  | "content_policy"
  | "rate_limit"
  | "context_length"
  | "waf_challenge"
  | "auth"
  | "credits"
  | "bad_request"
  | "not_found"
  | "provider_block"
  | "wrong_shape"
  | "timeout"
  | "upstream"
  | "aborted";

export interface ClassifiedUpstreamFailure {
  kind: UpstreamFailureKind;
  status: number;
  /** Machine-stable message (`HTTP_403: …` / `HTTP_429: …` prefix preserved). */
  message: string;
  /** Sanitized short human explanation (never contains HTML or raw headers). */
  detail: string;
  cooldownSec: number;
  countsTowardBreaker: boolean;
  penalizesModel: boolean;
  retryAfterSec?: number;
}

export class UpstreamFailureError extends Error {
  readonly failure: ClassifiedUpstreamFailure;
  constructor(failure: ClassifiedUpstreamFailure) {
    super(failure.message);
    this.name = "UpstreamFailureError";
    this.failure = failure;
  }
}

const WAF_RE = /error code:\s*10(?:06|09|10|15|20)\b|cloudflare ray id|just a moment\.\.\.|attention required!\s*\|\s*cloudflare|enable javascript and cookies|cf-chl-|checking your browser|verify you are human|\bcaptcha\b|bot (?:detection|check|mitigation|challenge)|edge waf|waf block|access to this page (?:has been blocked|is restricted)/i;
const POLICY_RE = /content[_ -]?policy|content_filter|moderation|was flagged|prompt[_ -]?blocked|safety (?:filter|system|block|rating)|PROHIBITED_CONTENT|BLOCK_REASON|\bSAFETY\b|recitation|sexually explicit|self-harm|violent content|harmful content|violat(?:es?|ing) (?:our |the |provider )?(?:usage |content )?polic|blocked (?:due to|by) (?:provider |upstream )?(?:safety|moderation|policy)|data (?:policy|privacy) (?:settings|restriction)|guardrail/i;
const RATE_RE = /rate.?limit|too many requests|insufficient_quota|quota (?:exceeded|exhausted)|exceeded your (?:current )?quota|free[- ]tier limit|daily (?:limit|quota)|requests? per (?:day|minute|hour)|\bRPM\b|\bTPM\b|usage limit|throttl|slow down|try again (?:in|later|shortly)|high traffic|temporarily rate/i;
const CREDITS_RE = /insufficient (?:credits?|balance|funds?)|credits? or free allowance exhausted|payment required|out of credit|billing (?:limit|issue|required)|more tokens than you can afford|can only afford|max_tokens.*(?:free|credit|afford)|upgrade your plan|free tier (?:exhausted|limit reached)/i;
const CONTEXT_RE = /context[_ ]?(?:length|window|limit)|maximum context|too many tokens|prompt is too long|input (?:is )?too long|exceeds? (?:the )?(?:maximum |model'?s )?(?:context|token|input)|reduce the (?:length|number of tokens)|tokens? exceed/i;
const AUTH_RE = /invalid (?:api[- ]?)?key|incorrect api key|api key (?:is )?(?:invalid|expired|revoked|disabled|missing|required)|unauthorized|authentication (?:failed|error)|invalid (?:token|credentials)|token (?:expired|revoked)|permission denied|missing (?:scope|permission)|account (?:disabled|suspended|banned)|user not allowed/i;
/** Overall-deadline aborts from an upstream relay/client layer — the
 *  reported "stream exceeded overall deadline 120s". These are timeouts:
 *  retryable against another candidate before commit, and recognised by
 *  the dashboard's text-only continuation after partial output. */
const OVERALL_DEADLINE_RE = /overall deadline|stream exceeded|deadline exceeded|gateway'?s? time limit|exceeded the gateway|response exceeded/i;

function clampSec(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

export function parseRetryAfterSec(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(s)) return clampSec(Number(s), 1, 3600);
  const t = Date.parse(s);
  if (Number.isFinite(t)) return clampSec((t - Date.now()) / 1000, 1, 3600);
  return undefined;
}

/** Extract `{ code, message, type, raw, provider }` from an OpenAI/OpenRouter error envelope or text body. */
export function unwrapUpstreamErrorBody(bodyText: string | null | undefined): {
  code?: number | string;
  message: string;
  type?: string;
  raw?: string;
  provider?: string;
} {
  const trimmed = String(bodyText ?? "").trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const j = JSON.parse(trimmed) as Record<string, unknown>;
      const e = (j?.error ?? j) as Record<string, unknown> | string;
      if (typeof e === "string") return { message: e };
      const meta = (e?.metadata ?? j?.metadata) as Record<string, unknown> | undefined;
      const code = (e?.code ?? j?.code ?? e?.status) as number | string | undefined;
      const message = typeof e?.message === "string" ? e.message : typeof j?.message === "string" ? j.message : "";
      const raw = typeof meta?.raw === "string" ? meta.raw : undefined;
      const provider = typeof meta?.provider_name === "string" ? meta.provider_name : undefined;
      const type = typeof e?.type === "string" ? e.type : undefined;
      if (message || raw) {
        // Nested raw JSON inside OpenRouter metadata.raw (e.g. Gemini / OpenAI / Anthropic error).
        if (raw && raw.trim().startsWith("{")) {
          const inner = unwrapUpstreamErrorBody(raw);
          return {
            code: inner.code ?? code,
            message: inner.message && inner.message !== raw ? inner.message : message,
            type: inner.type ?? type,
            raw: undefined,
            provider: provider ?? inner.provider,
          };
        }
        return { code, message: [message, raw && raw !== message ? raw : ""].filter(Boolean).join(" — "), type, raw, provider };
      }
    } catch { /* non-JSON body (HTML challenge / plain text) */ }
  }
  return { message: trimmed };
}

function statusCodeOf(code: number | string | undefined, fallback: number): number {
  const n = Number(code);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : fallback;
}

function makeFailure(
  kind: UpstreamFailureKind,
  status: number,
  detail: string | null | undefined,
  opts: { cooldownSec?: number; breaker?: boolean; penalize?: boolean; retryAfterSec?: number; prefix?: string } = {},
): ClassifiedUpstreamFailure {
  const redacted = String(detail ?? "")
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-(?:or-v1-)?|sk_|key-|AIza)[A-Za-z0-9._~-]{8,}/g, "[redacted-key]");
  const clean = sanitizeUpstreamError(redacted.replace(/^[\s:—-]+/, ""), 220) || kind.replace(/_/g, " ");
  const cooldownSec = opts.cooldownSec ?? ({
    content_policy: 0,
    context_length: 0,
    bad_request: 20,
    not_found: 120,
    rate_limit: clampSec(opts.retryAfterSec ?? 120, 30, 900), // 30s floor: a tiny Retry-After still paces quota recovery
    waf_challenge: 300,
    auth: 900,
    credits: 600,
    provider_block: 45,
    wrong_shape: 120,
    timeout: 60,
    upstream: 60,
    aborted: 0,
  } as const)[kind];
  const breaker = opts.breaker ?? ["waf_challenge", "auth", "credits", "provider_block", "wrong_shape", "timeout", "upstream", "not_found"].includes(kind);
  const penalize = opts.penalize ?? !["content_policy", "context_length", "aborted"].includes(kind);
  const httpStatus = status || (kind === "rate_limit" ? 429 : kind === "content_policy" ? 403 : kind === "context_length" ? 400 : 0);
  const prefix = opts.prefix ?? (httpStatus >= 400 ? `HTTP_${httpStatus}` : kind === "timeout" ? "TIMEOUT_FIRST_TOKEN" : kind === "aborted" ? "ABORTED" : "UPSTREAM_ERR");
  return {
    kind,
    status: httpStatus,
    detail: clean,
    message: `${prefix}: ${clean}`.slice(0, 280),
    cooldownSec,
    countsTowardBreaker: breaker,
    penalizesModel: penalize,
    ...(opts.retryAfterSec !== undefined ? { retryAfterSec: opts.retryAfterSec } : {}),
  };
}

/** Classify an HTTP error response (or in-band error payload with an HTTP-like code). */
export function classifyUpstreamHttpError(
  status: number,
  headers: Headers | null | undefined,
  bodyText: string | null | undefined,
): ClassifiedUpstreamFailure {
  bodyText = String(bodyText ?? "");
  const unwrapped = unwrapUpstreamErrorBody(bodyText);
  const codeStatus = statusCodeOf(unwrapped.code, 0);
  // Relays often wrap a real provider status (e.g. 429 / 403 / 413) in a 400/502 envelope.
  const effStatus = codeStatus && [401, 402, 403, 404, 408, 409, 413, 429, 503].includes(codeStatus) ? codeStatus : (status || codeStatus);
  const cfMitigated = (headers?.get("cf-mitigated") ?? "").toLowerCase();
  const retryAfterSec = parseRetryAfterSec(headers?.get("retry-after")) ??
    (/retry[- ]?after\s*["':\s]+(\d+)/i.exec(bodyText)?.[1] ? clampSec(Number(RegExp.$1), 1, 3600) : undefined);
  const hay = `${unwrapped.type ?? ""} ${unwrapped.message} ${bodyText.slice(0, 1200)}`;
  const prov = unwrapped.provider ? ` [${unwrapped.provider}]` : "";

  // HTML / Cloudflare challenge responses are edge blocks, regardless of 403/503.
  const isHtml = /<\s*(?:!doctype|html|title|body)\b/i.test(bodyText.slice(0, 600));
  if (cfMitigated.includes("challenge") || WAF_RE.test(hay)) {
    return makeFailure("waf_challenge", effStatus || 403, "Edge WAF / bot challenge blocked the request (HTML page instead of completion)", { retryAfterSec, prefix: effStatus === 200 ? "POISON_SOFTBLOCK" : undefined });
  }
  // Right status, wrong type of data: HTML page where a completion was
  // requested = wrong_shape; fail over, never surface it as content.
  // A 200 HTML page is wrong_shape whatever words the page contains
  // (login walls mention quotas, limits, safety...): shape wins.
  if (isHtml && effStatus === 200 && !unwrapped.code) {
    return makeFailure("wrong_shape", 200,
      "Upstream returned an HTML page instead of a completion (HTTP 200)",
      // Legacy POISON_SOFTBLOCK prefix: chat layer/dashboard key on it;
      // the failure CLASS is wrong_shape.
      { prefix: "POISON_SOFTBLOCK" });
  }
  const htmlWrongShape = () => makeFailure(
    "wrong_shape", effStatus || 200,
    `Upstream returned an HTML page instead of a completion (HTTP ${effStatus || 200})`,
    { prefix: "WRONG_SHAPE" },
  );
  if (POLICY_RE.test(hay)) {
    const who = unwrapped.provider ? ` by ${unwrapped.provider}` : "";
    const short = unwrapped.message && unwrapped.message.length <= 140 && !isHtml ? `: ${unwrapped.message}` : "";
    return makeFailure("content_policy", effStatus || 403, `Blocked by upstream safety/moderation filter${who}${short}`.slice(0, 200));
  }
  if (effStatus === 429 || RATE_RE.test(hay) || (retryAfterSec !== undefined && [403, 503].includes(effStatus))) {
    const wait = retryAfterSec ? ` (retry in ~${retryAfterSec}s)` : "";
    return makeFailure("rate_limit", effStatus || 429, `Rate limit / anonymous quota exhausted${wait}${prov}`, { retryAfterSec, breaker: false });
  }
  if (effStatus === 402 || CREDITS_RE.test(hay)) {
    return makeFailure("credits", effStatus || 402, `Upstream credits or free allowance exhausted${prov}`);
  }
  if (CONTEXT_RE.test(hay)) {
    return makeFailure("context_length", effStatus || 400, `Conversation exceeds this model's context window${prov}`);
  }
  if (effStatus === 408 || OVERALL_DEADLINE_RE.test(hay)) {
    return makeFailure("timeout", effStatus || 408, `Upstream overall stream deadline exceeded${prov}`);
  }
  if (effStatus === 401 || (effStatus === 403 && AUTH_RE.test(hay))) {
    return makeFailure("auth", effStatus, `Upstream authentication failed (key invalid, disabled, or missing permission)${prov}`);
  }
  if (isHtml && !unwrapped.code) return htmlWrongShape();
  if (effStatus === 403 || /^upstream refused the request/i.test(unwrapped.message)) {
    // A bare 403 (e.g. OpenRouter wrapping an upstream provider refusal as
    // "Provider returned error" with no auth/quota/WAF signal) is usually a
    // transient upstream-provider refusal, NOT a dead router key: brief cooldown.
    const msg = unwrapped.message && !isHtml && unwrapped.message.length <= 120 && !/^(?:provider returned error|upstream refused the request)/i.test(unwrapped.message)
      ? `: ${unwrapped.message}`
      : "";
    return makeFailure("provider_block", 403, `Upstream refused the request (HTTP 403)${msg}${prov}`, { breaker: false });
  }
  if (effStatus === 404) return makeFailure("not_found", 404, unwrapped.message || "Model or endpoint not found (no allowed providers)", { breaker: false });
  if ([400, 405, 415, 422, 501].includes(effStatus)) {
    return makeFailure("bad_request", effStatus, unwrapped.message || `Upstream rejected payload (HTTP ${effStatus})`, { prefix: `PROTOCOL_HTTP_${effStatus}`, breaker: false });
  }
  if (isHtml) return htmlWrongShape();
  return makeFailure("upstream", effStatus || 502, unwrapped.message || `Upstream error (HTTP ${effStatus || 502})`);
}

/** Classify an already-thrown error (structured error, tagged message, timeout or abort). */
const ALL_KINDS = new Set<UpstreamFailureKind>([
  "content_policy", "rate_limit", "context_length", "waf_challenge", "auth", "credits",
  "bad_request", "not_found", "provider_block", "wrong_shape", "timeout", "upstream", "aborted",
]);

function isClassified(x: unknown): x is ClassifiedUpstreamFailure {
  return Boolean(x && typeof x === "object" && ALL_KINDS.has((x as ClassifiedUpstreamFailure).kind) &&
    typeof (x as ClassifiedUpstreamFailure).message === "string");
}

export function classifyFailure(e: unknown): ClassifiedUpstreamFailure {
  if (e instanceof UpstreamFailureError) return e.failure;
  if (isClassified(e)) return e;
  const withFailure = e as { failure?: ClassifiedUpstreamFailure } | null | undefined;
  if (withFailure?.failure && isClassified(withFailure.failure)) return withFailure.failure;
  const raw = e instanceof Error ? e.message : String(e ?? "");
  if (/HEDGE_LOST|CLIENT_DISCONNECTED|ABORTED_BY_RACE|STREAM_CLOSED/i.test(raw) || (e instanceof Error && e.name === "AbortError")) {
    return makeFailure("aborted", 0, raw || "aborted", { breaker: false, penalize: false });
  }
  const silence = /^TIMEOUT_UPSTREAM_SILENCE:\s*(\d+)ms/.exec(raw);
  if (silence) {
    // Post-commit silence-budget abort (Packet B): a timeout, routed like
    // a gateway cutoff. The classified message keeps the frozen
    // `TIMEOUT_UPSTREAM_SILENCE: <ms>ms` shape the chat layer matches on.
    const f = makeFailure("timeout", 0, `Upstream silent for ${silence[1]}ms after commit`, { prefix: "TIMEOUT_UPSTREAM_SILENCE" });
    return { ...f, message: `TIMEOUT_UPSTREAM_SILENCE: ${silence[1]}ms` };
  }
  if (/^(?:TIMEOUT_FIRST_TOKEN|TIER_BUDGET|TIMEOUT)/.test(raw) || OVERALL_DEADLINE_RE.test(raw) || /aborted/i.test(raw)) {
    return makeFailure("timeout", 0, raw || "first-token timeout");
  }
  const m = /^(HTTP|PROTOCOL_HTTP|UPSTREAM_ERR)_(\d{3}):?\s*(.*)$/s.exec(raw.trim());
  if (m) {
    const f = classifyUpstreamHttpError(Number(m[2]), null, m[3]);
    if (f.kind === "upstream" && m[1] === "UPSTREAM_ERR") return { ...f, message: `UPSTREAM_ERR: ${f.detail}`.slice(0, 280) };
    return f;
  }
  if (/^WRONG_SHAPE:/.test(raw)) {
    const f = makeFailure("wrong_shape", 200, raw.replace(/^WRONG_SHAPE:\s*/, ""), { prefix: "WRONG_SHAPE" });
    return { ...f, message: raw.slice(0, 280) };
  }
  if (/^POISON_SOFTBLOCK:/.test(raw)) {
    // Poisoned 200 = canonical wrong_shape; POISON_SOFTBLOCK prefix kept.
    const detail = raw.replace(/^POISON_SOFTBLOCK:\s*/, "");
    if (WAF_RE.test(detail)) {
      const f = classifyUpstreamHttpError(200, null, detail);
      return { ...f, message: raw.slice(0, 280) };
    }
    const f = makeFailure("wrong_shape", 200, detail, { prefix: "POISON_SOFTBLOCK" });
    return { ...f, message: raw.slice(0, 280) };
  }
  if (/^PROTOCOL_/.test(raw)) return makeFailure("bad_request", 400, raw.replace(/^PROTOCOL_[A-Z0-9_]+:\s*/, ""), { prefix: "PROTOCOL_HTTP_400", breaker: false });
  if (/^UPSTREAM_ERR:\s*/.test(raw)) {
    const f = classifyUpstreamHttpError(0, null, raw.replace(/^UPSTREAM_ERR:\s*/, ""));
    return f.kind === "upstream" ? { ...f, message: raw.slice(0, 280) } : f;
  }
  if (/^POISON_EMPTY/.test(raw)) return makeFailure("wrong_shape", 0, "Upstream returned zero content tokens (empty shape)", { prefix: "POISON_EMPTY", breaker: false });
  const base = makeFailure("upstream", 0, raw || "Unknown upstream failure");
  return { ...base, message: raw ? raw.slice(0, 280) : base.message };
}

/** True only when a simpler wire shape / non-stream / model-alias retry could plausibly succeed. */
export function isNegotiableClassified(f: ClassifiedUpstreamFailure): boolean {
  if (f.kind === "bad_request" || f.kind === "not_found") return !CONTEXT_RE.test(f.detail);
  if (f.kind === "wrong_shape") return /^POISON_EMPTY/i.test(f.message);
  return f.kind === "upstream" && (/^(?:POISON_DEGENERATE|Unexpected|JSON|SyntaxError)/i.test(f.message));
}

const KIND_PRIORITY: Record<UpstreamFailureKind, number> = {
  content_policy: 11,
  rate_limit: 10,
  context_length: 9,
  auth: 8,
  credits: 7,
  waf_challenge: 6,
  provider_block: 5,
  wrong_shape: 6,
  not_found: 4,
  bad_request: 3,
  upstream: 2,
  timeout: 1,
  aborted: 0,
};

/**
 * Pick the error that best explains why a wave/tier failed instead of whichever
 * slow endpoint happened to reject last. Real upstream responses outrank local
 * timeouts/aborts; among them the most frequent actionable class wins (with
 * priority tie-break), annotated with a compact breakdown.
 */
export function preferFailure(errors: unknown[], fallback?: unknown): unknown {
  const classified = errors.map(classifyFailure).filter((f) => f.kind !== "aborted");
  if (!classified.length) return fallback ?? errors[errors.length - 1] ?? new Error("No candidate produced a valid first token");
  const real = classified.filter((f) => f.kind !== "timeout");
  const pool = real.length ? real : classified;
  const groups = new Map<UpstreamFailureKind, ClassifiedUpstreamFailure[]>();
  for (const f of pool) groups.set(f.kind, [...(groups.get(f.kind) ?? []), f]);
  // Content policy on a single provider may be provider-specific; once ≥2
  // distinct failures flag safety (or it is the only real class), it dominates.
  const policyCount = groups.get("content_policy")?.length ?? 0;
  const distinctKinds = groups.size;
  let best: ClassifiedUpstreamFailure[] | undefined;
  if (policyCount >= 2 || (policyCount >= 1 && distinctKinds === 1)) {
    best = groups.get("content_policy");
  } else {
    best = [...groups.values()].sort((a, b) =>
      b.length - a.length || KIND_PRIORITY[b[0].kind] - KIND_PRIORITY[a[0].kind]
    )[0];
  }
  const winner = best![0];
  const stripBreakdown = (s: string) => s.replace(/\s*\(\d+ failed: [^()]*\)/g, "").trim();
  if (classified.length <= 1) return new UpstreamFailureError(winner);
  // Across tiers, an already-summarized error of the winning kind must not nest
  // `(N failed: ...) (2 failed: ...)` until .slice() cuts the message mid-token.
  if (groups.size === 1 && /\(\d+ failed: [^()]*\)/.test(winner.detail)) {
    return new UpstreamFailureError(winner);
  }
  const counts = [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([k, v]) => `${v.length} ${k.replace(/_/g, " ")}`)
    .join(", ");
  const suffix = ` (${classified.length} failed: ${counts})`;
  const prefix = `${winner.message.split(":")[0]}: `;
  const base = stripBreakdown(winner.detail).slice(0, Math.max(40, 280 - prefix.length - suffix.length)).trimEnd();
  const detail = `${base}${suffix}`;
  return new UpstreamFailureError({
    ...winner,
    detail: detail.slice(0, 240),
    message: `${prefix}${detail}`.slice(0, 280),
  });
}

// Per-credential health lives in ./key-health.ts (split out: this file
// must stay under the 24 KB cohesive ceiling enforced by
// tests/code_index_test.ts); re-exported here so every import keeps working.
export {
  clearKeyBenchesForTest,
  extractBearerToken,
  keyDigest,
  noteBearerKeyFailure,
  selectHealthyKey,
} from "./key-health.ts";

/** True when the error is a gateway/overall-deadline cutoff: the upstream
 *  relay killed the stream at its own time limit ("stream exceeded overall
 *  deadline 120s", "the gateway's time limit"). A post-commit
 *  silence-budget abort (TIMEOUT_UPSTREAM_SILENCE, Packet B) is the local
 *  equivalent of a gateway cutoff and routes the same way. */
const SILENCE_CUTOFF_RE = /^TIMEOUT_UPSTREAM_SILENCE:\s*\d+ms/;
export function isGatewayCutoff(e: unknown): boolean {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  if (!OVERALL_DEADLINE_RE.test(raw) && !SILENCE_CUTOFF_RE.test(raw)) return false;
  return classifyFailure(e).kind === "timeout";
}

export type GatewayCutoffDisposition = "failover" | "resume" | "fail";

/**
 * Route a gateway cutoff. Pre-commit (no text committed, no tool
 * executed) it is still failover-eligible: another candidate can retry
 * the whole generation cheaply. Post-commit (any text committed or any
 * tool executed) it must resume from the run checkpoint — never fail
 * over and re-pay the full generation, and never re-execute completed
 * tools. Anything that is not a gateway cutoff is "fail" (unchanged).
 */
export function gatewayCutoffDisposition(
  e: unknown,
  committed: { streamedChars?: number; toolRounds?: number; toolsExecuted?: number } | boolean,
): GatewayCutoffDisposition {
  if (!isGatewayCutoff(e)) return "fail";
  const c = typeof committed === "boolean"
    ? committed
    : (committed.streamedChars ?? 0) > 0 || (committed.toolRounds ?? 0) > 0 || (committed.toolsExecuted ?? 0) > 0;
  return c ? "resume" : "failover";
}

/** Short, user-facing remediation hint shown on degraded / failed chat turns. */
export function failureAdvice(e: unknown): string {
  const f = classifyFailure(e);
  switch (f.kind) {
    case "content_policy": return "This conversation was blocked by an upstream safety filter. Start a new chat or rephrase the recent messages.";
    case "context_length": return "This conversation is longer than the available models' context window. Start a new chat or attach fewer files.";
    case "rate_limit": return "Every configured endpoint was rate-limited on this request; the router already retried across servers and models. Retrying sends the request out again rather than waiting on one host's quota.";
    case "auth": return "An upstream provider rejected its API key. Check provider credentials or remove dead keys from rotation.";
    case "credits": return "An upstream provider is out of credits or free allowance. Check provider billing or rely on free models.";
    case "waf_challenge": return "An upstream edge firewall challenged automated traffic from this server IP; other providers will be preferred.";
    case "wrong_shape": return "An upstream endpoint returned the wrong type of data (HTML/empty/malformed instead of a completion); it was skipped and other providers were tried.";
    default: return "Please retry shortly, or check Traces / Learning to see which endpoints failed.";
  }
}
