/**
 * Router-generated errors are ALWAYS JSON with a machine shape:
 *   { error: { message, code, cause, retryable, retry_after? },
 *     code, cause, retryable, retry_after? }
 * so the client can distinguish "the router answered" (this shape)
 * from host-edge HTML (deploy restart / edge 429, never reaches the
 * router) and phrase each correctly (ui/error-diag.js). Handlers keep
 * writing {error:{message,...}}; this middleware enriches any error
 * response lacking the fields and converts plain-text router errors
 * (Hono's default 404, c.text failures) to the same shape. SSE and
 * successful responses are untouched.
 */
import type { Context, Next } from "hono";

export function errorCauseFor(status: number, code = ""): string {
  if (code) return code;
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 413) return "too_large";
  if (status === 429) return "rate-limit";
  if (status >= 500) return "router-error";
  return "rejected";
}
export function errorRetryableFor(status: number, code = ""): boolean {
  // Providers-exhausted 502: resending immediately re-runs full
  // dispatch against the same dead providers — that resend loop was
  // the client-visible 502 storm. Not retryable; retry_after says
  // when a fresh attempt is worthwhile.
  if (code === "PROVIDERS_EXHAUSTED") return false;
  return [408, 425, 429, 500, 502, 503, 504].includes(status);
}
/** Default retry_after (seconds) for router-generated transient
 *  errors, so clients back off on the server's word instead of
 *  guessing — and never hammer during a deploy/rate-limit window. */
export function errorRetryAfterFor(status: number, code = ""): number | undefined {
  if (code === "PROVIDERS_EXHAUSTED") return 30;
  if (status === 429) return 60;
  if (status === 503) return 15;
  if (status === 502 || status === 504) return 10;
  return undefined;
}
export function routerErrorBody(status: number, message: string, code = "", retryAfterSec?: number) {
  const cause = errorCauseFor(status, code);
  const retryable = errorRetryableFor(status, code);
  const retry_after = retryAfterSec && retryAfterSec > 0 ? retryAfterSec : errorRetryAfterFor(status, code);
  return {
    error: { message, code: code || cause, cause, retryable, ...(retry_after ? { retry_after } : {}) },
    code: code || cause, cause, retryable, ...(retry_after ? { retry_after } : {}),
  };
}

export async function routerErrorMiddleware(c: Context, next: Next): Promise<void> {
  await next();
  const res = c.res;
  if (!res || res.status < 400 || c.req.method === "HEAD") return;
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) return;
  const retryAfterHeader = Number(res.headers.get("retry-after"));
  const retryAfterSec = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : undefined;
  let body: Record<string, unknown> | null = null;
  if (ct.includes("application/json")) {
    try { body = await res.clone().json(); } catch { body = null; }
    if (body && typeof body === "object") {
      const err = (body.error && typeof body.error === "object")
        ? body.error as Record<string, unknown> : null;
      if (err && err.code && err.cause && err.retryable !== undefined && body.code) return; // already shaped
      const message = String(err?.message ?? (typeof body.error === "string" ? body.error : `HTTP ${res.status}`));
      const shaped = routerErrorBody(res.status, message, String(err?.code ?? body.code ?? ""),
        retryAfterSec ?? (typeof err?.retry_after === "number" ? err.retry_after : undefined));
      // Preserve every handler field (provider_attempts, exhausted, …);
      // only fill the missing machine fields.
      const merged = { ...body, ...shaped, error: { ...(err ?? {}), ...shaped.error } };
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      if (shaped.retry_after && !headers.has("retry-after")) headers.set("retry-after", String(shaped.retry_after));
      c.res = new Response(JSON.stringify(merged), { status: res.status, headers });
      return;
    }
  }
  // Plain-text / HTML router error (default 404, c.text): convert.
  // Host-edge HTML never passes through here — it is generated in
  // front of the router — so HTML seen here is ours to shape.
  const text = (await res.clone().text().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const message = text && text.length <= 300 ? text : `HTTP ${res.status}`;
  const headers = new Headers(res.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.delete("content-length");
  headers.delete("content-encoding");
  const shaped = routerErrorBody(res.status, message, "", retryAfterSec);
  if (shaped.retry_after && !headers.has("retry-after")) headers.set("retry-after", String(shaped.retry_after));
  c.res = new Response(JSON.stringify(shaped), { status: res.status, headers });
}
