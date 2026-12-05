/** Keepalive SSE interleaver and idle-bounded buffered response helpers. */
import { sanitizeUpstreamError } from "../../engine/dispatch.ts";
import { clamp as clampNum } from "../../math.ts";
import { errText } from "../../util.ts";

export const HEARTBEAT_MS = 5_000;

export const idleMs = () => clampNum(Number((Deno.env.get("KONO_IDLE_MS") ?? Deno.env.get("NOKEY_IDLE_MS"))) || 15_000, 50, 60_000);

export async function* keepalive(src: AsyncGenerator<string>, idle: number): AsyncGenerator<string> {
  let next = src.next();
  try {
    for (;;) {
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([next, new Promise<null>((res) => quiet = setTimeout(() => res(null), idle))]);
      clearTimeout(quiet);
      if (r === null) {
        yield ": keepalive\n\n";
        continue;
      }
      if (r.done) return;
      next = src.next();
      yield r.value;
    }
  } finally {
    // Client gone: let the source run its own cleanup without blocking on a pending read.
    src.return(undefined).catch(() => {});
  }
}

export async function idleBuffered(pending: Promise<Response>, onError: (e: unknown) => Promise<Response>, headers: Record<string, string>): Promise<Response> {
  const settled = pending.then((v) => ({ v }), (e: unknown) => ({ e }));
  const idle = idleMs();
  let hold: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([settled, new Promise<undefined>((res) => hold = setTimeout(() => res(undefined), idle))]);
  clearTimeout(hold);
  if (early) {
    if ("v" in early) return early.v;
    throw early.e;
  }
  const enc = new TextEncoder();
  let tick: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const send = (s: string) => {
        try {
          ctrl.enqueue(enc.encode(s));
        } catch { /* client gone */ }
      };
      send(" ");
      tick = setInterval(() => send(" "), idle);
      settled
        .then((r) => ("v" in r ? r.v : onError(r.e)))
        .then((res) => res.text(), (e: unknown) => JSON.stringify({ error: { message: sanitizeUpstreamError(errText(e), 500) } }))
        .then((text) => {
          clearInterval(tick);
          send(text);
          try {
            ctrl.close();
          } catch { /* client gone */ }
        });
    },
    cancel: () => clearInterval(tick),
  });
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } });
}
