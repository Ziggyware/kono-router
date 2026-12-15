// deno-lint-ignore-file no-explicit-any
/** All providers fail -> display every provider tested + status +
 *  test date/time; system update -> overlay instead of response cut,
 *  reload when complete; edge rules cover all views. */
import { formatAttempts, ProvidersExhaustedError } from "../engine/dispatch/exhaustion.ts";
import { degradationMessage } from "../routes/dispatch/degraded.ts";
import { loadJsdom } from "./jsdom_harness.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));
const attempts = [
  { providerId: "alpha", tupleId: "alpha::m1", modelId: "m1", kind: "rate_limit" as const, status: 429, tested_at: "2026-12-15T06:00:00.000Z", detail: "quota" },
  { providerId: "beta", tupleId: "beta::m2", modelId: "m2", kind: "auth" as const, status: 401, tested_at: "2026-12-15T06:00:02.000Z", detail: "key" },
];

Deno.test("formatAttempts lists every provider, status, test date/time", () => {
  const out = formatAttempts(attempts);
  assert(out.includes("- alpha/m1: rate_limit (HTTP 429) — tested 2026-12-15T06:00:00.000Z"), out);
  assert(out.includes("- beta/m2: auth (HTTP 401) — tested 2026-12-15T06:00:02.000Z"), out);
  const err = new ProvidersExhaustedError(attempts);
  assert(err.message.includes("Providers tested:") && err.message.includes("beta/m2"), err.message);
  const degraded = degradationMessage(2, 56, "HTTP_429: quota", attempts);
  assert(degraded.includes("Providers tested (2):") && degraded.includes("alpha/m1"), degraded);
});

Deno.test("ui wiring: error block list, stream rows, overlay, edge rules", async () => {
  const render = await read("ui/chat-render.js");
  assert(render.includes("providers-tested") && render.includes("tested ${esc(fmtWhen(a.tested_at))}"), "error block lists tested providers");
  const rows = await read("ui/chat-stream-rows.js");
  assert(rows.includes("(!signal && failures.length > 0)"), "all-failed auto-expands every row");
  assert(rows.includes("testedAt"), "rows carry test time");
  const complete = await read("ui/chat-complete.js");
  assert(complete.includes("konoSystemUpdate?.responseCut()"), "cut triggers overlay");
  assert(!complete.includes("stream was cut before completion"), "no response-cut text");
  const polish = await read("ui/polish.css");
  for (const v of ["#v-media", "#v-tools", "#v-traces", "dialog", ".sheet", "#pal"]) {
    assert(polish.includes(v), `edge rules cover ${v}`);
  }
  const html = await read("index.html");
  assert(html.includes("/ui/system-update.js") && html.includes("/ui/system-update.css"), "overlay assets loaded");
});

const jsdom = loadJsdom();
Deno.test({
  name: "[ui] update overlay: health fail shows, new boot reloads, same boot hides",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { JSDOM } = jsdom;
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://x/", runScripts: "outside-only" });
    const src = await read("ui/system-update.js");
    dom.window.eval(src);
    const mk = (healthSeq: any[]) => {
      let reloads = 0;
      const timers: Array<() => void> = [];
      const client = dom.window.konoSystemUpdateClient({
        document: dom.window.document,
        fetch: async () => {
          const h = healthSeq.shift();
          if (h instanceof Error) throw h;
          return { ok: true, json: async () => h };
        },
        reload: () => reloads++,
        setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
        clearTimeout: () => {},
      });
      return { client, timers, reloads: () => reloads };
    };
    const flush = async (timers: Array<() => void>) => {
      while (timers.length) { timers.shift()!(); await new Promise((r) => setTimeout(r, 0)); }
    };
    // Health fail after known boot -> overlay; new boot -> reload.
    let t = mk([{ boot_id: "boot2" }]);
    t.client.noteHealth({ boot_id: "boot1" });
    t.client.noteHealthFailure(new Error("health 503"));
    assert(dom.window.document.querySelector("#system-update-overlay"), "overlay shown");
    assert(dom.window.document.body.textContent.includes("System is updating"));
    await flush(t.timers);
    assert(t.reloads() === 1, "reload when update completes");
    dom.window.document.querySelector("#system-update-overlay")?.remove();
    // Same boot returns -> hide, no reload.
    t = mk([{ boot_id: "boot1" }]);
    t.client.noteHealth({ boot_id: "boot1" });
    t.client.noteHealthFailure(new Error("health 502"));
    await flush(t.timers);
    assert(t.reloads() === 0 && !dom.window.document.querySelector("#system-update-overlay"), "blip hides overlay");
    // Response cut -> overlay; health back -> reload.
    t = mk([{ boot_id: "boot1" }]);
    t.client.noteHealth({ boot_id: "boot1" });
    t.client.responseCut();
    assert(dom.window.document.querySelector("#system-update-overlay"), "cut shows overlay");
    await flush(t.timers);
    assert(t.reloads() === 1, "cut reloads when complete");
  },
});

Deno.test({
  name: "[ui] update overlay polling: backoff, 429 floor, one timer, shared health client",
  ignore: !jsdom,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { JSDOM } = jsdom;
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://x/", runScripts: "outside-only" });
    dom.window.eval(await read("ui/system-update.js"));
    const err = (status: number, ra?: number) => Object.assign(new Error(`health ${status}`), { status, retryAfterSec: ra });
    // Raw-fetch fallback: failures back off 5s -> 10s -> 20s, a 429
    // floors the next poll at 90s (was: flat 3s = 20 req/min forever).
    const delays: number[] = [];
    const timers: Array<() => void> = [];
    let fetches = 0;
    const seq: any[] = [err(503), err(503), err(429), { boot_id: "boot2" }];
    let reloads = 0;
    const client = dom.window.konoSystemUpdateClient({
      document: dom.window.document,
      fetch: async () => {
        fetches++;
        const h: any = seq.shift();
        if (h instanceof Error) {
          return { ok: false, status: (h as any).status, headers: { get: () => (h as any).retryAfterSec ? String((h as any).retryAfterSec) : null } };
        }
        return { ok: true, json: async () => h };
      },
      reload: () => reloads++,
      setTimeout: (fn: () => void, ms: number) => { timers.push(fn); delays.push(ms); return timers.length; },
      clearTimeout: () => {},
    });
    client.noteHealth({ boot_id: "boot1" });
    client.responseCut();
    client.responseCut(); // repeated cuts must not queue extra polls
    client.noteHealthFailure(err(503));
    assert(timers.length === 1, `one pending timer, got ${timers.length}`);
    while (timers.length) { timers.shift()!(); await new Promise((r) => setTimeout(r, 0)); }
    assert(fetches === 4, `4 polls, got ${fetches}`);
    assert(JSON.stringify(delays) === JSON.stringify([2000, 5000, 10000, 90000]), `delays ${delays}`);
    assert(reloads === 1, "reloads on new boot");
    dom.window.document.querySelector("#system-update-overlay")?.remove();
    // Shared health client path: no raw fetch at all; a cached
    // (stale-boot) answer never counts as update-complete.
    let healthCalls = 0, rawFetches = 0;
    reloads = 0;
    const timers2: Array<() => void> = [];
    const client2 = dom.window.konoSystemUpdateClient({
      document: dom.window.document,
      health: async () => { healthCalls++; return { boot_id: "boot1" }; },
      reload: () => reloads++,
      setTimeout: (fn: () => void) => { timers2.push(fn); return timers2.length; },
      clearTimeout: () => {},
    });
    client2.noteHealth({ boot_id: "boot1" });
    client2.responseCut();
    timers2.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    assert(healthCalls === 1 && rawFetches === 0, "shared client only");
    assert(reloads === 0, "cached same-boot payload does not reload");
    assert(dom.window.document.querySelector("#system-update-overlay"), "overlay stays until proven");
  },
});
