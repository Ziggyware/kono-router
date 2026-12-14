// deno-lint-ignore-file no-explicit-any
/** KONO test CLI (cli/kono.ts): parsing, exact stream-row format,
 *  smoke suite against a stub server (503-then-200, HTML-200
 *  wrong_shape), exit codes, secrets never printed. */
import {
  classifyHttp, Client, configFromEnv, formatStreamRow, main,
  parseArgs, percentile, runSmoke,
} from "../cli/kono.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const eq = (a: unknown, b: unknown, msg = "") =>
  assert(JSON.stringify(a) === JSON.stringify(b), `${msg} ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn: async () => { await fn(); }, sanitizeOps: false, sanitizeResources: false });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html503 = () =>
  new Response("<!DOCTYPE html><html><title>503</title></html>",
    { status: 503, headers: { "content-type": "text/html" } });
const sse = (frames: string[]) =>
  new Response(frames.map((f) => `data: ${f}\n\n`).join("") + "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } });
const chatFrames = (answer: string) => [
  JSON.stringify({ kono: { type: "stream_attempt", attempt_id: "p/m#1", provider: "p", model: "m", state: "running", chars: 0, head: "", tail: "", descriptor: "qa" } }),
  JSON.stringify({ model: "m", choices: [{ delta: { content: answer } }] }),
  JSON.stringify({ kono: { type: "stream_attempt", attempt_id: "p/m#1", provider: "p", model: "m", state: "complete", chars: answer.length, head: answer.slice(0, 8), tail: answer.slice(-24), descriptor: "qa" } }),
];

/** Stub KONO server; `flaky` = first N requests get HTML 503. */
function stubFetch(opts: { flaky?: number; htmlChat?: boolean; seen?: any[] } = {}) {
  let count = 0;
  return (url: string, init?: RequestInit): Promise<Response> => {
    count++;
    opts.seen?.push({ url, headers: init?.headers, body: init?.body });
    if (count <= (opts.flaky ?? 0)) return Promise.resolve(html503());
    const path = new URL(url).pathname;
    if (path === "/health") return Promise.resolve(json({ ok: true, engine: "stub", memory_mb: 150, coverage: { configured_endpoints: 103, catalog_tuples: 4607 }, security: { auth_enabled: true, admin_guard_enabled: true }, cache: { hits: 1, misses: 0 } }));
    if (path === "/v1/models") return Promise.resolve(json({ data: [{ id: "free:auto" }] }));
    if (path === "/v1/chat/completions") {
      if (opts.htmlChat) return Promise.resolve(new Response("<html>waf</html>", { status: 200, headers: { "content-type": "text/html" } }));
      const body = JSON.parse(String(init?.body ?? "{}"));
      const answer = String(body.messages?.[0]?.content ?? "").includes("kono-ok") ? "kono-ok" : "1 2 3";
      return Promise.resolve(sse(chatFrames(answer)));
    }
    if (path === "/v1/tools/execute") return Promise.resolve(json({ ok: true, results: [{ name: "calculate", ok: true, result: { value: 4 } }] }));
    if (path === "/v1/admin/password/status") return Promise.resolve(json({ configured: true, source: "environment" }));
    return Promise.resolve(json({ error: { message: "not found" } }, 404));
  };
}
const stubClient = (opts: Parameters<typeof stubFetch>[0] = {}) =>
  new Client({ url: "http://stub", key: "k", admin: "a" },
    { fetchFn: stubFetch(opts), sleepFn: () => Promise.resolve(), retries: 3 });

test("kono cli: argument parsing", () => {
  const p = parseArgs(["chat", "hello", "world", "--lane", "fast", "--json"]);
  eq(p.command, "chat");
  eq(p.positional, ["hello", "world"]);
  eq(p.flags.get("lane"), "fast");
  eq(p.flags.get("json"), true);
  eq(parseArgs(["bench", "--n=7"]).flags.get("n"), "7");
  eq(parseArgs([]).command, "help");
  eq(configFromEnv({}).url, "https://kono-router.onrender.com");
  eq(configFromEnv({ KONO_URL: "http://x:8000/" }).url, "http://x:8000");
});

test("kono cli: stream row format exact (file and non-file)", () => {
  eq(
    formatStreamRow({ head: "import {", tail: "export const answer = 42", chars: 1234, filePath: "ui/chat-stream.js", descriptor: "code" }),
    "import { ... export const answer = 42    ui/chat-stream.js:(1234)",
  );
  eq(
    formatStreamRow({ head: "The answ", tail: "is forty-two, obviously.", chars: 57, descriptor: "qa" }),
    "The answ ... is forty-two, obviously.    qa:(57)",
  );
  // No relative_path leaks for non-file; descriptor is one word.
  assert(!formatStreamRow({ head: "a", tail: "b", chars: 1, descriptor: "two words" }).includes("words"));
});

test("kono cli: error causes are named, never raw HTML", () => {
  eq(classifyHttp(503, "<html>…", "text/html").kind, "host_restarting");
  eq(classifyHttp(401, "{}").kind, "auth");
  assert(classifyHttp(503, "<html>secret-page").message.includes("host restarting"));
  assert(!classifyHttp(503, "<html>secret-page").message.includes("secret-page"));
});

test("kono cli: 503-then-200 retries and succeeds", async () => {
  const client = stubClient({ flaky: 2 });
  const { data } = await client.request("/health?lite=1");
  eq(data.ok, true);
});

test("kono cli: HTML-200 chat is wrong_shape, never content", async () => {
  const client = stubClient({ htmlChat: true });
  let kind = "";
  try { await client.chat("hi"); } catch (e: any) { kind = e.kind; }
  eq(kind, "wrong_shape");
});

test("kono cli: smoke suite passes against stub (with flaky start)", async () => {
  const checks = await runSmoke(stubClient({ flaky: 1 }));
  eq(checks.map((c) => [c.name, c.ok]), checks.map((c) => [c.name, true]));
  eq(checks.length, 6);
});

test("kono cli: smoke suite fails honestly on HTML chat", async () => {
  const checks = await runSmoke(stubClient({ htmlChat: true }));
  assert(checks.some((c) => !c.ok && c.name.includes("chat")), "chat check must fail");
  assert(checks.find((c) => c.name === "health")?.ok, "health still passes");
});

test("kono cli: main exit codes, --json, secrets never printed", async () => {
  const seen: any[] = [];
  const lines: string[] = [];
  const deps = { fetchFn: stubFetch({ seen }), sleepFn: () => Promise.resolve(), out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) };
  const env = { KONO_URL: "http://stub", KONO_KEY: "sekret-key", KONO_ADMIN_SECRET: "sekret-admin" };
  eq(await main(["health", "--json"], env, deps), 0);
  eq(await main(["test"], env, deps), 0);
  eq(await main(["bogus"], env, deps), 2);
  eq(await main(["chat"], env, deps), 2);
  const printed = lines.join("\n");
  assert(!printed.includes("sekret-key") && !printed.includes("sekret-admin"), "secrets leaked to output");
  assert(JSON.stringify(seen).includes("Bearer sekret-key"), "auth header must be sent");
  eq(percentile([10, 20, 30, 40], 50), 20);
  eq(percentile([10, 20, 30, 40], 95), 40);
});
