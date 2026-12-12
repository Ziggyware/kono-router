import { operationalNumber } from "../../engine/operational-settings.ts";
/** Transport liveness never extends the run wall budget. */
import { clamp as clampNum } from "../../math.ts";
import type { ChatLifetime } from "./lifetime.ts";

export const HEARTBEAT_MS = 5_000;
export const routingHeartbeatMs = () => operationalNumber("KONO_ROUTING_HEARTBEAT_MS");
export const idleMs = () => clampNum(Number((Deno.env.get("KONO_IDLE_MS") ?? Deno.env.get("NOKEY_IDLE_MS"))) || 15_000, 50, 60_000);

export function requestError(signal?: AbortSignal) {
  if (!signal?.aborted) return { error: { message: "Chat response failed.", type: "upstream" } };
  const reason = String(signal?.reason);
  // Budget exhaustion is accounting, not a timeout error: the run spent
  // its one shared wall budget. Clients distinguish it from a timeout so
  // they never retry it as a transient failure.
  if (reason.includes("RUN_BUDGET_EXHAUSTED")) return { error: { message: "Run wall-time budget exhausted.", type: "budget" } };
  const timeout = reason.includes("TIMEOUT");
  return { error: { message: timeout ? "Request deadline exceeded." : "Request cancelled.", type: timeout ? "timeout" : "cancelled" } };
}

export async function* keepalive(src: AsyncGenerator<string>, idle: number, lifetime?: ChatLifetime, telemetry?: () => string): AsyncGenerator<string> {
  let next = src.next();
  let nextStatusAt = performance.now() + (telemetry ? operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS") : idle);
  // Attach a rejection handler even if cancellation happens between pulls.
  void next.catch(() => {});
  try {
    for (;;) {
      if (telemetry && performance.now() >= nextStatusAt) {
        lifetime?.signal.throwIfAborted();
        nextStatusAt = performance.now() + operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS");
        yield telemetry();
        continue;
      }
      let quiet: ReturnType<typeof setTimeout> | undefined;
      try {
        const poll = () => Promise.race([next, new Promise<null>((res) => quiet = setTimeout(() => res(null), telemetry ? Math.min(idle, Math.max(1, nextStatusAt - performance.now())) : idle))]);
        const r = lifetime ? await lifetime.wait(poll) : await poll();
        if (r === null) { if (telemetry) nextStatusAt = performance.now() + operationalNumber("KONO_CHAT_STATUS_INTERVAL_MS"); yield ": keepalive\n\n" + (telemetry ? telemetry() : ""); continue; }
        if (r.done) return;
        yield r.value;
        next = src.next();
        void next.catch(() => {});
      } finally { clearTimeout(quiet); }
    }
  } catch (error) {
    if (!lifetime?.signal.aborted) throw error;
    if (!String(lifetime.signal.reason).includes("CLIENT_DISCONNECTED")) {
      yield `data: ${JSON.stringify(requestError(lifetime.signal))}\n\ndata: [DONE]\n\n`;
    }
  } finally {
    lifetime?.abort(new Error("STREAM_CLOSED"));
    lifetime?.dispose();
    // An uncooperative source may not finish return() until its pending read
    // settles. Never block response cancellation on that operation.
    void src.return(undefined).catch(() => {});
  }
}

/** Unlike ReadableStream.from(asyncGenerator), cancel aborts immediately even
 * while pull()/next() is blocked in an uncooperative tool. */
export function chatEventBody(src: AsyncGenerator<string>, lifetime: ChatLifetime): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  return new ReadableStream({
    async pull(controller) {
      try {
        const result = await src.next();
        if (closed) return;
        if (result.done) { closed = true; lifetime.dispose(); controller.close(); }
        else controller.enqueue(encoder.encode(result.value));
      } catch (error) {
        if (!closed) { closed = true; controller.error(error); }
        lifetime.abort(new Error("STREAM_CLOSED")); lifetime.dispose();
      }
    },
    cancel() {
      closed = true;
      lifetime.abort(new Error("CLIENT_DISCONNECTED")); lifetime.dispose();
      void src.return(undefined).catch(() => {});
    },
  });
}

export async function idleBuffered(pending: Promise<Response>, onError: (e: unknown) => Promise<Response>, headers: Record<string, string>, lifetime?: ChatLifetime): Promise<Response> {
  const settled = (lifetime ? lifetime.wait(() => pending) : pending).then((v) => ({ v }), (e: unknown) => ({ e }));
  const idle = idleMs();
  let hold: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([settled, new Promise<undefined>((res) => hold = setTimeout(() => res(undefined), idle))]);
  clearTimeout(hold);
  const response = async (r: Awaited<typeof settled>) => {
    if (lifetime?.signal.aborted) return new Response(JSON.stringify(requestError(lifetime.signal)), { status: 504, headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } });
    return "v" in r ? r.v : lifetime ? lifetime.wait(() => onError(r.e)) : onError(r.e);
  };
  if (early) {
    try { return await response(early); }
    catch { return new Response(JSON.stringify(requestError(lifetime?.signal)), { status: 504, headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } }); }
    finally { lifetime?.dispose(); }
  }
  const encoder = new TextEncoder();
  let tick: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const cleanup = () => { clearInterval(tick); lifetime?.dispose(); };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => { if (!closed) controller.enqueue(encoder.encode(text)); };
      send(" "); tick = setInterval(() => send(" "), idle);
      void (async () => {
        try {
          const res = await response(await settled);
          // Error handlers/custom Response bodies must not hang this transport.
          const text = lifetime && !lifetime.signal.aborted ? await lifetime.wait(() => res.text()) : await res.text();
          send(text);
        } catch {
          send(JSON.stringify(requestError(lifetime?.signal)));
        } finally {
          cleanup();
          if (!closed) { closed = true; controller.close(); }
        }
      })();
    },
    cancel() {
      closed = true; lifetime?.abort(new Error("CLIENT_DISCONNECTED")); cleanup();
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...headers } });
}
