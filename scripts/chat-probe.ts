// Live in-process probe: drives app.fetch exactly as HTTP would (middleware included).
import { app } from "../main.ts";

const BASE = "https://router.test";
function show(label: string, res: Response, text: string) {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (!/set-cookie|authorization/i.test(k)) headers[k] = v; });
  console.log(`\n=== ${label} ===`);
  console.log(`status=${res.status} type=${res.headers.get("content-type")}`);
  console.log(`headers=${JSON.stringify(headers)}`);
  console.log(text.slice(0, 4000));
}
async function req(label: string, path: string, init: RequestInit = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const res = await app.fetch(new Request(BASE + path, { ...init, signal: ctrl.signal }));
    const text = await res.text();
    show(label, res, text);
    return { res, text };
  } catch (e) {
    console.log(`\n=== ${label} ===\nTHREW: ${(e as Error)?.message ?? e}`);
    return null;
  } finally { clearTimeout(t); }
}
const key = Deno.env.get("ROUTER_API_KEY") ?? "";
const auth = key ? { authorization: `Bearer ${key}` } : {};
const json = (b: unknown) => ({ method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(b) });

await req("GET /health", "/health", { headers: auth });
await req("GET / (dashboard)", "/", { headers: auth });
await req("GET /v1/models", "/v1/models", { headers: auth });
await req("POST buffered simple", "/v1/chat/completions", json({ model: "free:auto", stream: false, messages: [{ role: "user", content: "Reply with exactly: live-ok" }] }));
await req("POST stream simple", "/v1/chat/completions", json({ model: "free:auto", stream: true, messages: [{ role: "user", content: "Reply with exactly: live-ok" }] }));
await req("POST buffered no-auth", "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "free:auto", stream: false, messages: [{ role: "user", content: "hi" }] }) });
await req("POST empty messages", "/v1/chat/completions", json({ model: "free:auto", stream: false, messages: [] }));
await req("POST bad json", "/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...auth }, body: "{not json" });
await req("POST unknown model", "/v1/chat/completions", json({ model: "no-such-model-xyz", stream: false, messages: [{ role: "user", content: "hi" }] }));
console.log("\nDONE");
