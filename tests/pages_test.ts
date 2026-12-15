/**
 * Operator surfaces are public static pages; the spec they load must stay in
 * lockstep with the Hono route table.
 */
import { app } from "../main.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};

Deno.test({ name: "admin, docs, openapi are served without auth", sanitizeResources: false, sanitizeOps: false, fn: async () => {
  const legacy = await app.fetch(new Request("http://x/admin"));
  assert(legacy.status === 301 && legacy.headers.get("location") === "/", "/admin must redirect to the chat view (bare URL, no #chat hash)");
  for (const [path, type] of [["/", "text/html"], ["/docs", "text/html"], ["/openapi.json", "application/json"], ["/CHANGES.md", "text/markdown"]]) {
    const res = await app.fetch(new Request("http://x" + path));
    assert(res.status === 200, `${path} -> ${res.status}`);
    assert(res.headers.get("content-type")?.startsWith(type), `${path} content-type`);
    await res.body?.cancel();
  }
} });

Deno.test("GET / serves the index page with a <main> landmark", async () => {
  const res = await app.fetch(new Request("http://x/"));
  assert(res.status === 200, `GET / -> ${res.status}`);
  assert(res.headers.get("content-type")?.startsWith("text/html"), "GET / content-type");
  const body = await res.text();
  assert(body.includes("<main"), "index page must contain a <main> landmark");
});

Deno.test("openapi paths match registered routes", async () => {
  const spec = JSON.parse(await Deno.readTextFile("openapi.json"));
  const registered = new Set(
    (app as unknown as { routes: Array<{ method: string; path: string }> }).routes
      .filter((r) => r.method !== "ALL" && r.path !== "/" && !["/admin", "/docs", "/openapi.json"].includes(r.path))
      .map((r) => `${r.method} ${r.path.replace(/:(\w+)/g, "{$1}")}`),
  );
  const documented = new Set(
    Object.entries(spec.paths as Record<string, Record<string, unknown>>)
      .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)),
  );
  for (const r of registered) assert(documented.has(r), `undocumented route ${r}`);
  for (const d of documented) assert(registered.has(d), `documented route not registered ${d}`);
});

Deno.test("OpenAPI documents bounded chat and image-generation options", async () => {
  const spec = JSON.parse(await Deno.readTextFile("openapi.json"));
  const schemas = spec.components.schemas;
  const chat = schemas.ChatRequest.properties;
  const images = schemas.ImageRequest.properties;
  const imageResponse = schemas.ImageResponse.properties.kono.properties;
  assert(chat.max_tokens.maximum === 32768 && chat.max_completion_tokens.maximum === 32768, "chat token limits match request normalization");
  assert(chat.top_k.minimum === 1 && chat.top_k.maximum === 500, "top_k bounds are documented");
  assert(chat.stop.oneOf[1].maxItems === 4 && chat.logit_bias.maxProperties === 256, "structured chat settings are bounded in the schema");
  assert(images.steps.maximum === 50 && images.cfg_scale.maximum === 30 && images.sampler_name.maxLength === 48, "image quality bounds are documented");
  assert(imageResponse.image_options.properties.seed.type.includes("null"), "image response metadata documents the optional seed");
});
