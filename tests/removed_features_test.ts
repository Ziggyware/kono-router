import { app } from "../main.ts";

Deno.test({
  name: "removed management APIs and browser assets are unreachable",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const routes = [
      ["GET", "/v1/community/messages"], ["POST", "/v1/community/messages"],
      ["GET", "/v1/community/posts"], ["POST", "/v1/community/posts"],
      ["POST", "/v1/community/posts/example/vote"],
      ["POST", "/v1/community/posts/example/comments"],
      ["GET", "/v1/community/stats"], ["GET", "/v1/community/stream"],
      ["GET", "/v1/endpoints"], ["GET", "/v1/source"],
      ["GET", "/v1/source/search?q=test"], ["GET", "/v1/learning"],
      ["POST", "/v1/learning/arms"], ["POST", "/v1/probe"],
      ["POST", "/v1/sync"], ["POST", "/v1/resurrect"],
    ];
    const assets = ["community", "community-tabs", "architect", "plugins", "catalog", "catalog-harvester", "lanes", "lanes-viz", "learning", "learning-view", "ops"];
    for (const asset of assets) routes.push(["GET", `/ui/${asset}.js`]);
    for (const [method, path] of routes) {
      const response = await app.fetch(new Request(`http://router.test${path}`, { method }));
      if (response.status !== 404) throw new Error(`${method} ${path}: expected 404, got ${response.status}`);
      await response.body?.cancel();
    }
    const spec = JSON.parse(await Deno.readTextFile("openapi.json")) as { paths: Record<string, unknown> };
    for (const [, path] of routes) {
      if (Object.hasOwn(spec.paths, path.split("?")[0])) throw new Error(`Removed route still documented: ${path}`);
    }
  },
});

Deno.test({
  name: "retained feedback and compiler reject non-object input",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    for (const path of ["/v1/feedback", "/v1/agent/compile"]) {
      for (const body of ["null", "[]", "1", "{"]) {
        const response = await app.fetch(new Request(`http://router.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body }));
        if (response.status !== 400) throw new Error(`${path}: invalid input returned ${response.status}`);
        await response.body?.cancel();
      }
    }
    const response = await app.fetch(new Request("http://router.test/v1/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ trace_id: "x", signal: "__proto__" }) }));
    if (response.status !== 400) throw new Error("Inherited feedback signal accepted");
    await response.body?.cancel();
  },
});
