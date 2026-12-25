/**
 * Diagnostic logging for unexpected (programmer) errors in the dispatch
 * path — e.g. `Cannot read properties of undefined (reading 'replace')`
 * surfacing only as `[race] tier 1 exhausted: …` with no stack, no
 * provider, and no model, which made the fault impossible to locate.
 *
 * Ordinary upstream failures (HTTP errors, timeouts, aborts) are NOT
 * logged here: they already have classified, deduped one-line logs.
 * Only TypeError/ReferenceError-class faults — bugs in this codebase,
 * not provider behaviour — get a stack + context dump, deduped by
 * fault signature so a broken code path hit by every provider attempt
 * logs once per window instead of once per attempt.
 */
// Own suppression map: dedupeWarn keys on key+message, but the same
// fault reaches here with different context (hedge vs tier vs breaker),
// and those must collapse to one dump per window.
const seenDiag = new Map<string, { until: number; count: number }>();

const UNEXPECTED_RE =
  /cannot read propert(?:y|ies) of (?:undefined|null)|cannot destructure|is not a function|is not defined|is not iterable|maximum call stack/i;

function redact(s: string): string {
  return s
    .replace(/\bBearer\s+[A-Za-z0-9._~-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-(?:or-v1-)?|sk_|key-|AIza)[A-Za-z0-9._~-]{8,}/g, "[redacted-key]");
}

/** `fetch` reports transport faults (DNS, reset, TLS alerts such as
 *  BadRecordMac, invalid certs, aborted bodies) as `TypeError: fetch failed`
 *  with the real reason in `cause`. Those are upstream failures, not bugs. */
const TRANSPORT_RE =
  /^fetch failed$|error sending request|connection (?:reset|closed|refused|error)|econn(?:reset|refused|aborted)|enotfound|etimedout|epipe|dns error|tls|ssl|certificate|received fatal alert|badrecordmac|unexpected eof|incomplete message|body (?:error|stream)|network error|failed to fetch/i;

function isTransportFault(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur != null && depth < 4; depth++) {
    if (cur instanceof Error && TRANSPORT_RE.test(cur.message)) return true;
    cur = cur instanceof Error ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** True for faults that indicate a bug here, not an upstream failure. */
export function isUnexpectedError(e: unknown): boolean {
  if (e instanceof TypeError && isTransportFault(e)) return false;
  if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError) return true;
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return UNEXPECTED_RE.test(msg);
}

function stackFrames(e: unknown, max = 12): string[] {
  if (!(e instanceof Error) || !e.stack) return [];
  return e.stack.split("\n").slice(1, 1 + max).map((l) => redact(l.trim()));
}

interface TupleFailureLike {
  tupleId?: unknown;
  providerId?: unknown;
  modelId?: unknown;
  cause?: unknown;
}

/**
 * Multi-line diagnostic: context fields, error name/message, stack
 * frames, cause chain, and (for aggregated tier errors) the per-tuple
 * causes — the pieces needed to tell WHICH provider/model/code path
 * produced an undefined-property fault.
 */
export function formatErrorDiag(
  context: string,
  e: unknown,
  extra: Record<string, unknown> = {},
): string {
  const lines: string[] = [`[diag] unexpected error in ${context}`];
  const ctx = Object.entries(extra)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${redact(String(v)).slice(0, 160)}`)
    .join(" ");
  if (ctx) lines.push(`[diag] context: ${ctx}`);

  let cur: unknown = e;
  for (let depth = 0; cur != null && depth < 4; depth++) {
    const name = cur instanceof Error ? cur.name : typeof cur;
    const msg = cur instanceof Error ? cur.message : String(cur);
    lines.push(`[diag] ${depth ? `cause[${depth}]` : "error"}: ${name}: ${redact(msg).slice(0, 300)}`);
    for (const frame of stackFrames(cur)) lines.push(`[diag]   ${frame}`);
    if (!(cur instanceof Error) || !cur.stack) {
      lines.push("[diag]   (no stack — error was flattened to text before reaching here)");
    }
    cur = cur instanceof Error ? (cur as { cause?: unknown }).cause : undefined;
  }

  const tupleFailures = (e as { tupleFailures?: unknown } | null)?.tupleFailures;
  if (Array.isArray(tupleFailures) && tupleFailures.length) {
    lines.push(`[diag] tupleFailures: ${tupleFailures.length} attempt(s)`);
    for (const t of tupleFailures.slice(0, 8) as TupleFailureLike[]) {
      const cause = t?.cause;
      const cName = cause instanceof Error ? cause.name : typeof cause;
      const cMsg = cause instanceof Error ? cause.message : String(cause ?? "");
      const top = stackFrames(cause, 3);
      lines.push(
        `[diag]   tuple=${String(t?.tupleId ?? "?").slice(0, 120)} provider=${String(t?.providerId ?? "?")} model=${String(t?.modelId ?? "?").slice(0, 80)} cause=${cName}: ${redact(cMsg).slice(0, 200)}`,
      );
      for (const frame of top) lines.push(`[diag]     ${frame}`);
    }
    if (tupleFailures.length > 8) lines.push(`[diag]   … ${tupleFailures.length - 8} more attempt(s) omitted`);
  }
  return lines.join("\n");
}

/** Dedupe key: same fault (name + message + top frame) logs once/window. */
export function errorDiagKey(e: unknown): string {
  const name = e instanceof Error ? e.name : typeof e;
  const msg = e instanceof Error ? e.message : String(e ?? "");
  const top = stackFrames(e, 1)[0] ?? "";
  // Aggregated errors lose the original stack; key on the first
  // unexpected tuple cause so tier/hedge logs of one fault collapse.
  const tupleFailures = (e as { tupleFailures?: unknown } | null)?.tupleFailures;
  if (Array.isArray(tupleFailures)) {
    const bad = (tupleFailures as TupleFailureLike[]).find((t) => isUnexpectedError(t?.cause));
    if (bad) return errorDiagKey(bad.cause);
  }
  return `diag:${name}:${msg.slice(0, 120)}:${top.slice(0, 160)}`;
}

/**
 * Log a diagnostic dump iff `e` (or any per-tuple cause riding it) is an
 * unexpected/programmer error. Returns whether it logged. Set
 * KONO_DIAG_LOG=0 to silence.
 */
export function logUnexpectedError(
  context: string,
  e: unknown,
  extra: Record<string, unknown> = {},
  log: (m: string) => void = console.error,
): boolean {
  if (Deno.env.get("KONO_DIAG_LOG") === "0") return false;
  const tupleFailures = (e as { tupleFailures?: unknown } | null)?.tupleFailures;
  const tupleBad = Array.isArray(tupleFailures) &&
    (tupleFailures as TupleFailureLike[]).some((t) => isUnexpectedError(t?.cause));
  if (!isUnexpectedError(e) && !tupleBad) return false;
  const key = errorDiagKey(e);
  const now = Date.now();
  const cur = seenDiag.get(key);
  if (cur && now < cur.until) { cur.count++; return true; }
  if (cur && cur.count > 1) log(`[diag] previous fault repeated ×${cur.count} in the last minute`);
  seenDiag.set(key, { until: now + 60_000, count: 1 });
  if (seenDiag.size > 64) {
    for (const [k, v] of seenDiag) if (now >= v.until) seenDiag.delete(k);
  }
  log(formatErrorDiag(context, e, extra));
  return true;
}

export function errorDiagReset(): void {
  seenDiag.clear();
}
