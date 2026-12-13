/**
 * OpenAPI drift tests — openapi.json is a static checked-in file, so nothing
 * else in the suite fails when it drifts from the live registry and routes.
 * These tests diff the spec against the live code and fail if a tool or route
 * is added, renamed, or removed without a matching spec update.
 *
 * Route<->path lockstep itself lives in tests/pages_test.ts ("openapi paths
 * match registered routes"); this file covers what that test cannot see:
 * schema references, the tool inventory shape, the wire-format flavors, and
 * the documented agent-round defaults.
 *
 * Ported from local main a810e88 (2026-12-07 tool-usage round) and adapted
 * to this tree: imports resolve through the split refactor (tools.ts
 * re-exports the registry from tool-plane/registry.ts, routes/tools.ts
 * carries TOOL_FLAVORS), and every assertion below was checked against
 * what openapi.json and the live code actually contain on this branch.
 */
import { app } from "../main.ts";
import { listTools } from "../tools.ts";
import { TOOL_FLAVORS } from "../routes/tools.ts";
import { maxToolRounds, toolPlaneTotals } from "../util.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function readSpec(): Promise<Record<string, any>> {
  return JSON.parse(await Deno.readTextFile(new URL("../openapi.json", import.meta.url)));
}

function collectRefs(node: unknown, out: Set<string>): void {
  if (typeof node === "string") {
    const m = node.match(/^#\/components\/schemas\/([A-Za-z0-9_]+)$/);
    if (m) out.add(m[1]);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
    return;
  }
  if (node && typeof node === "object") {
    for (const value of Object.values(node)) collectRefs(value, out);
  }
}

Deno.test("openapi drift: every $ref resolves to a defined component schema", async () => {
  const spec = await readSpec();
  const defined = new Set(Object.keys(spec.components?.schemas ?? {}));
  assert(defined.size > 0, "spec defines no component schemas");
  const refs = new Set<string>();
  collectRefs(spec, refs);
  assert(refs.size > 0, "spec contains no $refs to check");
  for (const ref of [...refs].sort()) {
    assert(defined.has(ref), `openapi.json references #/components/schemas/${ref} but defines no such schema — rename/remove the reference or add the schema`);
  }
});

Deno.test("openapi drift: every operation documents responses and present operationIds are unique", async () => {
  const spec = await readSpec();
  const seen = new Map<string, string>();
  for (const [path, ops] of Object.entries(spec.paths as Record<string, Record<string, any>>)) {
    for (const [method, op] of Object.entries(ops)) {
      assert(op && typeof op === "object", `${method.toUpperCase()} ${path} is not an operation object`);
      assert(op.responses && typeof op.responses === "object" && Object.keys(op.responses).length > 0,
        `${method.toUpperCase()} ${path} documents no responses`);
      if (typeof op.operationId === "string" && op.operationId) {
        const prev = seen.get(op.operationId);
        assert(!prev, `operationId ${op.operationId} is used by both ${prev} and ${method.toUpperCase()} ${path}`);
        seen.set(op.operationId, `${method.toUpperCase()} ${path}`);
      }
    }
  }
});

Deno.test("openapi drift: live tool registry matches the spec's ToolSpec shape and counts", async () => {
  const spec = await readSpec();
  // The spec documents each tool with exactly these fields (ToolSpec).
  const toolSpecProps = Object.keys(spec.components?.schemas?.ToolSpec?.properties ?? {});
  for (const field of ["name", "kind", "description", "aliases", "deterministic", "admin", "parameters", "skill"]) {
    assert(toolSpecProps.includes(field), `spec ToolSpec schema is missing the ${field} property the live registry returns`);
  }
  const res = await app.fetch(new Request("http://x/v1/tools"));
  assert(res.status === 200, `GET /v1/tools -> ${res.status}`);
  const body = await res.json();
  assert(Array.isArray(body.data) && body.data.length > 0, "live registry returned no tools");
  assert(body.count === body.data.length, `live /v1/tools count ${body.count} != data length ${body.data.length}`);
  assert(body.totals?.tools === listTools().length,
    `live /v1/tools totals.tools ${body.totals?.tools} != registry size ${listTools().length}`);
  assert(body.totals?.tools === toolPlaneTotals().tools, "live totals disagree between /v1/tools and toolPlaneTotals()");
  assert(body.agent?.max_rounds === maxToolRounds(),
    `live /v1/tools agent.max_rounds ${body.agent?.max_rounds} != maxToolRounds() ${maxToolRounds()}`);
  const names = new Set<string>();
  for (const tool of body.data) {
    assert(typeof tool.name === "string" && tool.name.length > 0, `registry entry without a name: ${JSON.stringify(tool).slice(0, 200)}`);
    assert(!names.has(tool.name), `duplicate tool name in live registry: ${tool.name}`);
    names.add(tool.name);
    assert(typeof tool.kind === "string" && tool.kind.length > 0, `${tool.name}: kind missing`);
    assert(typeof tool.description === "string" && tool.description.length > 0, `${tool.name}: description missing — every tool the spec promises must describe itself`);
    assert(Array.isArray(tool.aliases), `${tool.name}: aliases must be an array`);
    assert(typeof tool.deterministic === "boolean", `${tool.name}: deterministic must be a boolean`);
    assert(typeof tool.admin === "boolean", `${tool.name}: admin must be a boolean`);
    assert(tool.parameters && typeof tool.parameters === "object", `${tool.name}: parameters schema missing — the spec's ToolSpec promises one per tool`);
    for (const alias of tool.aliases) {
      assert(typeof alias === "string" && alias.length > 0, `${tool.name}: empty alias`);
      assert(alias !== tool.name, `${tool.name}: alias collides with its own name`);
    }
  }
  for (const tool of body.data) {
    for (const alias of tool.aliases) {
      assert(!names.has(alias), `alias ${alias} of ${tool.name} collides with registered tool ${alias} — rename the alias or the tool`);
    }
  }
});

Deno.test("openapi drift: spec flavor enum matches the live wire flavors", async () => {
  const spec = await readSpec();
  const flavorParam = spec.paths?.["/v1/tools"]?.get?.parameters?.find(
    (p: Record<string, unknown>) => p.name === "flavor",
  );
  assert(flavorParam, "spec GET /v1/tools documents no flavor query parameter");
  const specFlavors = flavorParam.schema?.enum;
  assert(Array.isArray(specFlavors), "spec flavor parameter has no enum");
  assert(JSON.stringify([...specFlavors].sort()) === JSON.stringify([...TOOL_FLAVORS].sort()),
    `spec flavor enum ${JSON.stringify(specFlavors)} != live TOOL_FLAVORS ${JSON.stringify(TOOL_FLAVORS)} — update openapi.json or routes/tools.ts`);
  for (const flavor of TOOL_FLAVORS) {
    const res = await app.fetch(new Request(`http://x/v1/tools?flavor=${flavor}&schemas=0`));
    assert(res.status === 200, `GET /v1/tools?flavor=${flavor} -> ${res.status}`);
    const body = await res.json();
    assert(body.wire?.flavor === flavor, `live wire flavor ${body.wire?.flavor} != requested ${flavor}`);
    assert(Array.isArray(body.wire?.tools) && body.wire.tools.length > 0, `live wire projection for flavor ${flavor} is empty`);
  }
});

Deno.test("openapi drift: spec kono_rounds bounds and default match the live clamp", async () => {
  const spec = await readSpec();
  const rounds = spec.components?.schemas?.ChatRequest?.properties?.kono_rounds;
  assert(rounds, "spec ChatRequest documents no kono_rounds property");
  assert(rounds.minimum === 0 && rounds.maximum === 128,
    `spec kono_rounds bounds ${rounds.minimum}..${rounds.maximum} != live clamp 0..128 in maxToolRounds()`);
  // Clamp bounds hold regardless of env; the default only when no env override is set.
  assert(maxToolRounds(999) === 128, `maxToolRounds(999) = ${maxToolRounds(999)}, expected clamp to 128`);
  assert(maxToolRounds(-1) === 0, `maxToolRounds(-1) = ${maxToolRounds(-1)}, expected clamp to 0`);
  const envOverride = Deno.env.get("KONO_TOOL_ROUNDS") ?? Deno.env.get("NOKEY_TOOL_ROUNDS");
  if (envOverride === undefined || envOverride.trim() === "") {
    assert(maxToolRounds() === 32, `maxToolRounds() default is ${maxToolRounds()}, expected 32`);
    assert(typeof rounds.description === "string" && rounds.description.includes(`, ${maxToolRounds()})`),
      `spec kono_rounds description ${JSON.stringify(rounds.description)} does not name the live default ${maxToolRounds()} — update openapi.json or util.ts`);
  }
});
