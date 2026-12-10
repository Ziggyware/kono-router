import { operationalNumber } from "../../engine/operational-settings.ts";
import { cacheGet, cachePut, store } from "../store.ts";
import type { ToolContext } from "../types.ts";
import { utf8 } from "../util.ts";
import { guard, MAX_BYTES, UA } from "./ssrf.ts";

// --- fetcher ----------------------------------------------------------------

export interface Fetched {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  contentType: string;
  truncated: boolean;
  cached: boolean;
  ms: number;
}

interface FetchOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  cacheMs?: number;
  follow?: number;
}

function signalFor(ctx: ToolContext, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(250, timeoutMs));
  return ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
}

function headerObject(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of h) {
    if (n++ >= 40) break;
    out[k] = v.slice(0, 400);
  }
  return out;
}

async function readCapped(
  res: Response,
  maxBytes: number,
): Promise<{ body: Uint8Array; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      body: bytes.subarray(0, maxBytes),
      truncated: bytes.length > maxBytes,
    };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    if (size + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const body = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.length;
  }
  void size;
  return { body, truncated };
}

export async function httpFetch(
  raw: string,
  opts: FetchOpts,
  ctx: ToolContext,
): Promise<Fetched> {
  const started = performance.now();
  const timeoutMs = opts.timeoutMs ?? operationalNumber("KONO_WEB_REQUEST_MS");
  const maxBytes = Math.min(opts.maxBytes ?? MAX_BYTES, 8 * 1024 * 1024);
  const doFetch = ctx.caps?.fetch ?? fetch;
  const method = (opts.method ?? "GET").toUpperCase();
  const cacheMs = opts.cacheMs ?? operationalNumber("KONO_WEB_CACHE_MS");
  const cacheKey = [
    "http",
    method,
    raw,
    opts.body ? raw.length + ":" + opts.body.slice(0, 200) : "",
  ];

  if (method === "GET" && cacheMs > 0) {
    const hit = await cacheGet<
      {
        status: number;
        headers: Record<string, string>;
        body: string;
        contentType: string;
      }
    >(
      store(ctx.caps),
      cacheKey,
      cacheMs,
      Math.max(cacheMs, 60_000),
    ).catch(() => null);
    if (hit) {
      ctx.event?.("web.cache_hit", { url: raw });
      return {
        url: raw,
        status: hit.status,
        headers: hit.headers,
        body: utf8(hit.body),
        contentType: hit.contentType,
        truncated: false,
        cached: true,
        ms: Math.max(0, Math.round(performance.now() - started)),
      };
    }
  }

  let url = await guard(raw);
  const signal = signalFor(ctx, timeoutMs);
  let res: Response | undefined;
  const follow = Math.min(opts.follow ?? 5, 8);
  for (let hop = 0; hop <= follow; hop++) {
    res = await doFetch(url, {
      method,
      headers: {
        "user-agent": UA,
        "accept":
          "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5",
        "accept-language": "en-US,en;q=0.8",
        ...(opts.headers ?? {}),
      },
      body: opts.body,
      redirect: "manual",
      signal,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      if (!location) break;
      url = await guard(new URL(location, url).toString());
      continue;
    }
    break;
  }
  if (!res) throw new Error("fetch failed");
  const { body, truncated } = await readCapped(res, maxBytes);
  const contentType = res.headers.get("content-type") ?? "";
  const headers = headerObject(res.headers);

  if (method === "GET" && cacheMs > 0 && res.status === 200 && !truncated) {
    const textish = /json|text|xml|javascript/i.test(contentType);
    if (textish && body.length < 512 * 1024) {
      await cachePut(store(ctx.caps), cacheKey, {
        status: res.status,
        headers,
        contentType,
        body: new TextDecoder().decode(body),
      }, Math.max(cacheMs, 60_000)).catch(() => {});
    }
  }
  return {
    url: url.toString(),
    status: res.status,
    headers,
    body,
    contentType,
    truncated,
    cached: false,
    ms: Math.max(0, Math.round(performance.now() - started)),
  };
}
