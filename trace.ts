// Request tracing: one span tree per request, kept in an isolate-local ring
// for the admin panel and mirrored to OpenTelemetry, which Deno Deploy
// collects natively (no-op API when OTel is off, e.g. in tests).
import { context, type Span as OSpan, SpanStatusCode, trace as otel } from "@opentelemetry/api";
import { AsyncLocalStorage } from "node:async_hooks";

export type Attr = string | number | boolean;
export type Attrs = Record<string, Attr | undefined>;
export type SpanStatus = "unset" | "ok" | "error";

export interface SpanRec {
  id: string;
  parent: string | null;
  name: string;
  start: number;
  end: number | null;
  status: SpanStatus;
  attrs: Record<string, Attr>;
  events: Array<{ t: number; name: string; attrs?: Record<string, Attr> }>;
  /** SHA-256 hex of the caller's session header value (never the raw value:
   *  the raw session is bearer-ish and must not land in spans, attrs, or
   *  OTel). Absent on spans that predate stamping and on unstamped traces. */
  session?: string;
  /** Request/response bodies (JSON, capped), for the admin panel only: never exported to OTel. */
  io?: { request?: string; response?: string };
}

export interface TraceRec {
  id: string;
  spans: SpanRec[];
}

export type TraceEvent = { type: "start" | "end" | "event"; trace: string; span: SpanRec };

const RING_MAX = 256;
const IO_MAX = 32_000;
const ring = new Map<string, TraceRec>(); // insertion-ordered: oldest first
const subscribers = new Set<(e: TraceEvent) => void>();
const tracer = otel.getTracer("kono-router");
const als = new AsyncLocalStorage<Span>();
const now = () => performance.timeOrigin + performance.now();
const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const INVALID = /^0+$/;

function clean(a: Attrs): Record<string, Attr> {
  const out: Record<string, Attr> = {};
  for (const [k, v] of Object.entries(a)) if (v !== undefined && !(typeof v === "number" && !Number.isFinite(v))) out[k] = v;
  return out;
}

function publish(type: TraceEvent["type"], trace: string, span: SpanRec) {
  for (const fn of subscribers) {
    try {
      fn({ type, trace, span });
    } catch { /* a broken subscriber must not break the request */ }
  }
}

export class Span {
  readonly rec: SpanRec;
  constructor(readonly traceId: string, readonly otelSpan: OSpan, name: string, parent: string | null, attrs: Attrs, session?: string) {
    const sc = otelSpan.spanContext();
    this.rec = {
      id: INVALID.test(sc.spanId) ? hex(8) : sc.spanId,
      parent,
      name,
      start: now(),
      end: null,
      status: "unset",
      attrs: clean(attrs),
      events: [],
      ...(session !== undefined ? { session } : {}),
    };
    ring.get(traceId)?.spans.push(this.rec);
    publish("start", traceId, this.rec);
  }

  child(name: string, attrs: Attrs = {}): Span {
    const ctx = otel.setSpan(context.active(), this.otelSpan);
    return new Span(this.traceId, tracer.startSpan(name, { attributes: clean(attrs) }, ctx), name, this.rec.id, attrs, this.rec.session);
  }

  set(attrs: Attrs): this {
    const a = clean(attrs);
    Object.assign(this.rec.attrs, a);
    this.otelSpan.setAttributes(a);
    return this;
  }

  /** Keeps a capped JSON copy of the request or response body on this span. */
  io(kind: "request" | "response", value: unknown): void {
    let text: string;
    try { text = typeof value === "string" ? value : JSON.stringify(value, null, 2); } catch { text = String(value); }
    if (text.length > IO_MAX) text = text.slice(0, IO_MAX) + `\n… truncated (${text.length} chars)`;
    (this.rec.io ??= {})[kind] = text;
    publish("event", this.traceId, this.rec);
  }

  event(name: string, attrs: Attrs = {}): void {
    const a = clean(attrs);
    this.rec.events.push({ t: now(), name, attrs: a });
    this.otelSpan.addEvent(name, a);
    publish("event", this.traceId, this.rec);
  }

  end(status: SpanStatus = "ok", attrs: Attrs = {}): void {
    if (this.rec.end !== null) return;
    this.set(attrs);
    this.rec.end = now();
    this.rec.status = status;
    if (status !== "unset") {
      this.otelSpan.setStatus({ code: status === "ok" ? SpanStatusCode.OK : SpanStatusCode.ERROR, message: String(attrs.error ?? "") });
    }
    this.otelSpan.end();
    publish("end", this.traceId, this.rec);
  }

  /** Runs fn with this span active for OTel auto-instrumentation (fetch) and currentSpan(). */
  run<T>(fn: () => T): T {
    return context.with(otel.setSpan(context.active(), this.otelSpan), () => als.run(this, fn));
  }

  get traceparent(): string {
    return `00-${this.traceId}-${this.rec.id}-01`;
  }

  get ms(): number {
    return (this.rec.end ?? now()) - this.rec.start;
  }
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** Session header names, in priority order — the same chain toolNamespace() reads. */
export const SESSION_HEADERS = ["x-kono-session", "x-nokey-session", "x-session-id"] as const;

/**
 * SHA-256 hex of the session header value, session-only (never auth — the
 * auth-first ownerKey must NOT be used as the grouping key: one key plus two
 * sessions would merge). Empty/missing session → undefined (no stamp).
 * The RAW header value is hashed, exactly as sent: no normalisation or
 * truncation, so distinct sessions can never collide into one group. The
 * hash — never the raw value — is what reaches spans, attrs, and OTel.
 */
export async function sessionHash(
  c: { req: { header(name: string): string | undefined } },
): Promise<string | undefined> {
  let raw = "";
  for (const h of SESSION_HEADERS) {
    const v = c.req.header(h);
    if (v !== undefined && v !== "") {
      raw = v;
      break;
    }
  }
  if (!raw) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Opens a root span. Joins the caller's W3C trace when OTel is off; OTel's own context wins otherwise.
 * A `session` attr carries the session hash (see sessionHash): it is consumed
 * here into the span's top-level `session` field and never forwarded to the
 * OTel span or kept in `attrs`, so no session material — raw or hashed —
 * leaks into the OTel attribute stream.
 */
export function startTrace(name: string, attrs: Attrs = {}, traceparent?: string | null): Span {
  const { session, ...rest } = attrs;
  const stamp = typeof session === "string" && session !== "" ? session : undefined;
  const o = tracer.startSpan(name, { attributes: clean(rest) }, context.active());
  const sc = o.spanContext();
  const inbound = traceparent ? TRACEPARENT.exec(traceparent.trim().toLowerCase()) : null;
  const traceId = !INVALID.test(sc.traceId) ? sc.traceId : inbound && !INVALID.test(inbound[1]) ? inbound[1] : hex(16);
  // A joined trace already in the ring keeps its spans (in-process sub-requests nest under their parent).
  if (!ring.has(traceId)) ring.set(traceId, { id: traceId, spans: [] });
  while (ring.size > RING_MAX) ring.delete(ring.keys().next().value!);
  const span = new Span(traceId, o, name, inbound?.[2] ?? null, rest, stamp);
  return span;
}

export const currentSpan = (): Span | undefined => als.getStore();

export function getTrace(id: string): TraceRec | undefined {
  return ring.get(id);
}

const NEWEST_USER_MAX = 120;

/** Text of one message's content: a plain string, or OpenAI content parts joined. */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")
      .join("");
  }
  return "";
}

/**
 * Newest user-message text for a trace, read off the root's stored request
 * body (the ring holds full TraceRecs, so this costs no extra fetch).
 * "" when the root has no request io, no messages, or no usable user text.
 * Longer than 120 chars → first 120 chars + "…".
 */
export function newestUserOf(root: SpanRec): string {
  try {
    const req = root.io?.request;
    if (!req) return "";
    const parsed: unknown = JSON.parse(req);
    const messages = (parsed as { messages?: unknown })?.messages;
    if (!Array.isArray(messages)) return "";
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as { role?: unknown; content?: unknown };
      if (m && typeof m === "object" && m.role === "user") {
        const text = messageText(m.content).trim();
        if (text) return text.length > NEWEST_USER_MAX ? text.slice(0, NEWEST_USER_MAX) + "…" : text;
      }
    }
  } catch { /* unparsable io is not a user message */ }
  return "";
}

export interface TraceListEntry {
  id: string;
  root: SpanRec;
  spans: number;
  errors: number;
  /** Session hash of the trace's root ("" when the trace is unstamped). */
  session: string;
  /** Newest user-message text for the trace ("" when unavailable). */
  newestUser: string;
}

// List entries are summaries: the root copy drops io (request/response
// bodies up to 32k chars each — limit=256 serialized to ~15MB and
// +40MB transient RSS, measured 2026-12-14) and caps events. Full
// bodies stay available per-trace via getTrace(). newestUser is
// computed once per trace and cached on the record, so listing never
// re-parses 32k request bodies.
const newestUserCache = new WeakMap<TraceRec, string>();

export interface TraceListResult {
  entries: TraceListEntry[];
  /** True when the time budget cut the scan short. */
  partial: boolean;
  total: number;
}

export function listTracesBounded(limit = 100, budgetMs = 250): TraceListResult {
  const out: TraceListEntry[] = [];
  const started = performance.now();
  let partial = false;
  let scanned = 0;
  for (const t of [...ring.values()].reverse()) {
    if (out.length >= limit) break;
    if ((++scanned & 15) === 0 && performance.now() - started > budgetMs) { partial = true; break; }
    const root = t.spans[0];
    if (!root) continue;
    let newestUser = newestUserCache.get(t);
    if (newestUser === undefined) {
      newestUser = newestUserOf(root);
      // Only cache once the root ended; a live root may gain io later.
      if (root.end !== null) newestUserCache.set(t, newestUser);
    }
    const { io: _io, events, ...rootSummary } = root;
    out.push({
      id: t.id,
      root: { ...rootSummary, events: events.slice(-20) },
      spans: t.spans.length,
      errors: t.spans.filter((s) => s.status === "error").length,
      session: root.session ?? "",
      newestUser,
    });
  }
  return { entries: out, partial, total: ring.size };
}

export function listTraces(limit = 100): TraceListEntry[] {
  return listTracesBounded(limit).entries;
}

export function subscribe(fn: (e: TraceEvent) => void): () => void {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}
