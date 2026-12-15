// routes/tools.ts — ToolsRoutes route registrations extracted from main.ts.
// main.ts calls registerToolsRoutes() at the position of this area's first route, preserving registration order.

import { bustResponseCache } from "../engine/response-cache.ts";
import { listTools, defaultAutoToolNames, toToolSpecs, isStatefulTool, normalizeToolName } from "../tools.ts";
import type { ToolFlavor } from "../tools.ts";
import { startTrace, sessionHash } from "../trace.ts";
import { clamp as clampNum } from "../math.ts";
import { honoApp, KV_STORAGE_STATUS, kv, kvDeleteMany, kvSetMany } from "../state.ts";
import { hydrateToolSkills, hydrateForgedTools } from "../hydrate.ts";
import type { Json } from "../types.ts";
import { isAdminContext, runTracedTool, toolSkillRecordsFor } from "../engine/dispatch.ts";
import { parseStructuredToolCall } from "../tool-plane/call-parser.ts";
import { requireAdmin } from "../engine/core.ts";
import { forgeTool, retireForgedTool } from "../engine/mesh.ts";
import { registerToolSourceRoutes } from "./tool-source.ts";
import { lineageView, speciationOverview, runEvolutionCycle, promoteVariantManual, retireVariantById, setPin } from "../engine/speciation.ts";
import { toolSkillsSnapshot, toolPlaneEnabled, maxToolRounds, toolNamespace, toolPlaneTotals, logErr, errText } from "../util.ts";
import { refreshDisabledTools, isToolDisabled, setToolDisabledDurable, canonicalDisabledName, listDisabledTools, DISABLED_TOOL_PREFIX } from "../tool-plane/disabled.ts";



// ---------------------------------------------------------------------------
// TOOL PLANE HTTP SURFACE
// GET  /v1/tools          the registry, its learned skill memory, and a
//                         ready-to-paste projection for any vendor wire format
// POST /v1/tools/execute  run tool calls directly (client-side agent loops,
//                         the workspace console, or a model with no tools)
// ---------------------------------------------------------------------------

export const TOOL_FLAVORS = ["openai", "openai-strict", "anthropic", "gemini"] as const;

/** Server-side cap for POST /v1/tools/execute `timeout_ms`: aligned with
 *  the 30,000 ms maximum openapi.json documents for the execute request.
 *  The request is clamped, never rejected; the applied value is reported
 *  in the execute response so a caller can see the cap took effect. */
export const TOOL_TIMEOUT_MAX_MS = 30_000;

// ---------------------------------------------------------------------------
// PER-TOOL DISABLE — the kill switch. A disabled tool is hidden from
// GET /v1/tools (registry + wire projection) and refused by POST
// /v1/tools/execute. State lives in tool-plane/disabled.ts (shared
// in-process set, applied instantly, + KV write-through under
// mesh_tool_disabled_v1, with a lineage mirror for forged tools); this
// file reads that set and filters/refuses.
// ---------------------------------------------------------------------------

/** Strip disabled tools from a vendor wire projection. Gemini nests its tools
 *  inside one functionDeclarations object; the other flavors are flat. */
function filterDisabledWire(tools: unknown[], flavor: ToolFlavor): unknown[] {
  if (flavor === "gemini") {
    return tools.map((entry) => {
      const e = (entry ?? {}) as Json;
      const decls = Array.isArray(e.functionDeclarations) ? e.functionDeclarations : [];
      return {
        ...e,
        functionDeclarations: decls.filter((d) => {
          const n = (d as Json)?.name;
          return typeof n !== "string" || !isToolDisabled(n);
        }),
      };
    });
  }
  return tools.filter((entry) => {
    const e = (entry ?? {}) as Json;
    const fn = e.function as Json | undefined;
    const n = typeof e.name === "string" ? e.name : fn && typeof fn.name === "string" ? fn.name : null;
    return n === null || !isToolDisabled(n);
  });
}

export function registerToolsRoutes() {
registerToolSourceRoutes();

honoApp.get("/v1/storage/status", (c) => c.json({ storage: KV_STORAGE_STATUS }, 200, { "Cache-Control": "no-store" }));

honoApp.get("/v1/tools", async (c) => {
  const now = Date.now();
  await hydrateToolSkills().catch((err) => console.error("tool skill hydrate:", err));
  await hydrateForgedTools().catch((err) => console.error("forged tool hydrate:", err));
  await refreshDisabledTools().catch(logErr);
  const admin = isAdminContext(c);
  const flavorRaw = (c.req.query("flavor") ?? "openai").toLowerCase();
  const flavor = (TOOL_FLAVORS.includes(flavorRaw as typeof TOOL_FLAVORS[number]) ? flavorRaw : "openai") as ToolFlavor;
  const withSchemas = c.req.query("schemas") !== "0";
  // Namespace-scoped view: built-ins + shared forges + this namespace's
  // own forges. Another namespace's forged tools never appear here.
  const ns = toolNamespace(c);
  const skills = toolSkillsSnapshot(now, true, ns);
  // Admin overrides for per-parameter default values (tool-param-defaults KV).
  let defaultsByTool: Record<string, Record<string, unknown>> = {};
  if (admin) {
    for await (const entry of kv.list<unknown>({ prefix: ["tool-param-defaults"] })) {
      const toolName = String(entry.key[1]);
      const parameter = String(entry.key[2]);
      if (!parameter) continue;
      if (!defaultsByTool[toolName]) defaultsByTool[toolName] = {};
      defaultsByTool[toolName][parameter] = entry.value;
    }
  }
  // Admin-only escape hatch for the Tools page: ?include_disabled=1
  // lists disabled tools too (marked disabled:true) so they stay
  // visible and re-enableable. Default listing and the wire
  // projection keep hiding them, admin included.
  const includeDisabled = admin && c.req.query("include_disabled") === "1";
  const registry = listTools(ns)
    .filter((t) => admin || !t.admin)
    .filter((t) => includeDisabled || !isToolDisabled(t.name))
    .map((t) => ({
      name: t.name,
      kind: t.kind,
      description: t.description,
      aliases: t.aliases ?? [],
      deterministic: t.deterministic ?? false,
      parallelizable: t.parallelizable ?? false,
      admin: t.admin ?? false,
      dynamic: t.dynamic ?? false,
      ...(includeDisabled ? { disabled: isToolDisabled(t.name) } : {}),
      ...(withSchemas ? { parameters: t.parameters } : {}),
      ...(admin ? { parameterDefaults: defaultsByTool[t.name] ?? {} } : {}),
      skill: skills[t.name] ?? null,
    }));
  return c.json({
    object: "list",
    plane: "asck-t-v2",
    enabled: toolPlaneEnabled(),
    agent: { max_rounds: maxToolRounds(), auto_tools: defaultAutoToolNames(ns) },
    session: { namespace: ns, scope_header: "x-kono-session", storage: KV_STORAGE_STATUS.backend, persistent: KV_STORAGE_STATUS.persistent, warning: KV_STORAGE_STATUS.warning },
    count: registry.length,
    totals: toolPlaneTotals(now),
    data: registry,
    skills,
    wire: { flavor, tools: filterDisabledWire(toToolSpecs({ flavor, includeAdmin: admin, names: registry.map((t) => t.name), namespace: ns }), flavor) },
  });
});


// Admin overrides for per-parameter default values on a tool.
// These defaults seed the workbench form and are sent for optional
// parameters the admin has not explicitly overridden at call time.
honoApp.get("/v1/tools/:name/parameter-defaults", requireAdmin, async (c) => {
  const name = c.req.param("name");
  const defaults: Record<string, unknown> = {};
  for await (const entry of kv.list<unknown>({ prefix: ["tool-param-defaults", name] })) {
    const parameter = String(entry.key[2]);
    if (parameter) defaults[parameter] = entry.value;
  }
  return c.json({ tool: name, defaults });
});

honoApp.post("/v1/tools/:name/parameter-defaults", requireAdmin, async (c) => {
  const name = c.req.param("name");
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  // Bulk form {defaults:{param:value,...}} replaces the tool's whole
  // default set in batched commits (Tools UI "save args as defaults");
  // single {parameter,value} keeps working.
  if (body.defaults && typeof body.defaults === "object" && !Array.isArray(body.defaults)) {
    const entries = Object.entries(body.defaults as Record<string, unknown>);
    for (const [parameter] of entries) {
      if (!parameter || parameter.includes("/") || parameter.includes("\\")) {
        return c.json({ error: { message: `invalid parameter name ${JSON.stringify(parameter)}` } }, 400);
      }
    }
    const existing: Deno.KvKey[] = [];
    for await (const entry of kv.list({ prefix: ["tool-param-defaults", name] })) existing.push(entry.key);
    await kvDeleteMany(existing);
    await kvSetMany(entries.map(([parameter, value]) => ({ key: ["tool-param-defaults", name, parameter], value })));
    return c.json({ ok: true, tool: name, defaults: body.defaults });
  }
  const parameter = String(body.parameter ?? "");
  if (!parameter || parameter.includes("/") || parameter.includes("\\")) {
    return c.json({ error: { message: "a parameter name is required" } }, 400);
  }
  await kv.set(["tool-param-defaults", name, parameter], body.value);
  return c.json({ ok: true, tool: name, parameter, value: body.value });
});

honoApp.delete("/v1/tools/:name/parameter-defaults", requireAdmin, async (c) => {
  const name = c.req.param("name");
  const parameter = c.req.query("parameter");
  if (!parameter) {
    // No parameter: clear the tool's whole default set, one commit.
    const existing: Deno.KvKey[] = [];
    for await (const entry of kv.list({ prefix: ["tool-param-defaults", name] })) existing.push(entry.key);
    await kvDeleteMany(existing);
    return c.json({ ok: true, tool: name, cleared: existing.length });
  }
  await kv.delete(["tool-param-defaults", name, parameter]);
  return c.json({ ok: true, tool: name, parameter, existed: true });
});

honoApp.post("/v1/tools/execute", async (c) => {
  const session = await sessionHash(c);
  const root = startTrace("tools.execute", { ...(session ? { session } : {}) }, c.req.header("traceparent"));
  const traceHeaders = { traceparent: root.traceparent };
  try {
    const body = await c.req.json().catch(() => ({} as Json)) as Json;
    root.io("request", body);
    const rawCalls = Array.isArray(body.calls) ? body.calls : [body];
    const calls = rawCalls
      .filter((entry) => entry && typeof entry === "object")
      .slice(0, 16)
      .map((entry, i) => {
        // Canonical native-dialect parse with the direct-execute policy:
        // OpenAI nests name/arguments under `function`; Anthropic and
        // direct callers put them at the top level (name/tool, args).
        // Nameless entries are kept so execution answers UNKNOWN_TOOL.
        const call = parseStructuredToolCall(entry, {
          index: i,
          requirePlainObject: false,
          requireName: false,
          stringifyName: true,
          nameKeys: ["function.name", "name", "tool"],
          argumentKeys: ["function.arguments", "arguments", "args"],
        })!;
        return {
          id: call.id ? call.id : `call_${i}`,
          name: call.name,
          arguments: call.arguments,
        };
      });

    await hydrateToolSkills().catch(logErr);
    await hydrateForgedTools().catch(logErr);
    await refreshDisabledTools().catch(logErr);
    const locals: Json = { tool_skills: toolSkillRecordsFor(toolNamespace(c)) as Json };
    // Clamped, never rejected: the openapi-documented execute max (30,000 ms)
    // is the ceiling. The applied value is reported in the response below.
    const requestedTimeout = body.timeout_ms === undefined ? undefined : Number(body.timeout_ms) || 4000;
    const timeoutMs = requestedTimeout === undefined ? undefined : Math.round(clampNum(requestedTimeout, 50, TOOL_TIMEOUT_MAX_MS));
    const timeoutClamped = requestedTimeout !== undefined && requestedTimeout > TOOL_TIMEOUT_MAX_MS;

    // Stateful calls run in order (write-then-read in one batch), pure ones in
    // parallel. The scheduler lives in the kernel so both entry points agree.
    let batchTail: Promise<unknown> = Promise.resolve();
    const results = await Promise.all(calls.map((call) => {
      // Disabled tools are refused here, before any execution or skill
      // telemetry — the refusal is the whole result for that call.
      if (isToolDisabled(call.name)) {
        return {
          id: call.id,
          name: call.name,
          ok: false,
          ms: 0,
          error: `tool "${call.name}" is disabled`,
          code: "TOOL_DISABLED",
          suggestions: [],
          issues: [],
        };
      }
      const run = async () => {
      const execution = await runTracedTool(c, root, call, { locals, timeoutMs, signal: c.req.raw.signal });
      return {
        id: call.id,
        name: execution.tool ?? call.name,
        ok: execution.ok,
        ms: execution.ms,
        ...(execution.ok
          ? { result: execution.result, strategy: execution.strategy, repairs: execution.repairs, truncated: execution.truncated, bytes: execution.bytes }
          : { error: execution.error, code: execution.code, suggestions: execution.suggestions ?? [], issues: execution.issues ?? [] }),
      };
      };
      if (!isStatefulTool(call.name)) return run();
      const ordered = batchTail.then(run);
      batchTail = ordered.catch(() => undefined);
      return ordered;
    }));

    const ok = results.every((r) => r.ok);
    root.io("response", results);
    root.end(ok ? "ok" : "error", { calls: results.length, failures: results.filter((r) => !r.ok).length });
    return c.json({
      object: "list",
      count: results.length,
      ok,
      results,
      timeout_ms: timeoutMs ?? null,
      timeout_clamped: timeoutClamped,
      totals: toolPlaneTotals(),
      trace_id: root.traceId,
    }, 200, traceHeaders);
  } catch (err) {
    root.end("error", { error: errText(err).slice(0, 200) });
    return c.json({ object: "list", count: 0, ok: false, error: errText(err), results: [] }, 200, traceHeaders);
  }
});



honoApp.post("/v1/tools/forge", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  try {
    // The forging namespace comes from the admin's session header; absent
    // header → the shared fallback, visible to every namespace.
    const ns = toolNamespace(c);
    const def = await forgeTool(body, "human", ns);
    return c.json({ forged: def.name, namespace: def.namespace ?? "shared", kind: def.kind, description: def.description, parameters: def.parameters, admin: def.admin ?? false, dynamic: true, updated_at: def.updated_at, tools_total: listTools(ns).length });
  } catch (err) {
    return c.json({ error: { message: errText(err) } }, 400);
  }
});


honoApp.delete("/v1/tools/forge/:name", requireAdmin, async (c) => {
  // Admin forged-def management: the session namespace first, then the
  // shared fallback. Pass the forging session header to retire a
  // namespaced def.
  const gone = await retireForgedTool(c.req.param("name"), toolNamespace(c));
  return gone
    ? c.json({ retired: normalizeToolName(c.req.param("name")) })
    : c.json({ error: { message: "not a forged tool" } }, 404);
});


// ---------------------------------------------------------------------------
// TOOL SPECIATION — populations of forged-tool variants under one name.
// All admin: evolution changes what production traffic executes.
// ---------------------------------------------------------------------------

honoApp.get("/v1/tools/speciation", requireAdmin, async (c) => {
  return c.json(await speciationOverview());
});


honoApp.get("/v1/tools/:name/lineage", requireAdmin, async (c) => {
  const view = await lineageView(c.req.param("name"), true);
  return view ? c.json(view) : c.json({ error: { message: "no lineage for that tool" } }, 404);
});


honoApp.post("/v1/tools/:name/evolve", requireAdmin, async (c) => {
  const report = await runEvolutionCycle({ toolName: c.req.param("name") });
  return c.json(report);
});


honoApp.post("/v1/tools/:name/variants/:variant_id/promote", requireAdmin, async (c) => {
  const result = await promoteVariantManual(c.req.param("name"), c.req.param("variant_id"));
  return c.json(result, result.ok ? 200 : 400);
});


honoApp.post("/v1/tools/:name/variants/:variant_id/retire", requireAdmin, async (c) => {
  const gone = await retireVariantById(c.req.param("name"), c.req.param("variant_id"));
  return gone ? c.json({ retired: c.req.param("variant_id") }) : c.json({ error: { message: "variant not found or is champion" } }, 404);
});


honoApp.post("/v1/tools/:name/pin", requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  const pinned = body.pinned !== false;
  const ok = await setPin(c.req.param("name"), pinned);
  return ok ? c.json({ pinned }) : c.json({ error: { message: "no lineage for that tool" } }, 404);
});


// ---------------------------------------------------------------------------
// PER-TOOL DISABLE — the kill switch. Admin only. A disabled tool is hidden
// from GET /v1/tools and refused by POST /v1/tools/execute until enabled.
// Idempotent: disabling an already-disabled tool (or enabling an enabled
// one) still returns 200 with the resulting state. The change applies to
// the shared in-process set synchronously (instant for this instance's
// agent loop) and writes through to KV; `durable: false` in the response
// means the KV write failed and the change is in-process only. Peer
// instances converge on their next KV refresh (≤30 s), not instantly.
// ---------------------------------------------------------------------------

// Enumerate the disabled set. Without this a disabled tool vanished
// from GET /v1/tools with no way to discover it again — the dashboard
// had to remember names itself to offer re-enable. Admin only (the
// list reveals admin/forged tool metadata GET /v1/tools hides from
// non-admins). A name whose tool no longer exists (forged tool retired
// while disabled) is still listed with `known: false` so the stale row
// is visible — and POST /v1/tools/:name/enable clears it.
honoApp.get("/v1/tools/disabled", requireAdmin, async (c) => {
  await hydrateForgedTools().catch(logErr);
  await refreshDisabledTools().catch(logErr);
  const disabledAt = new Map<string, number>();
  try {
    for await (const entry of kv.list<{ name?: unknown; disabled_at?: unknown }>({ prefix: [DISABLED_TOOL_PREFIX] })) {
      if (typeof entry.value?.name === "string" && typeof entry.value.disabled_at === "number") {
        disabledAt.set(canonicalDisabledName(entry.value.name), entry.value.disabled_at);
      }
    }
  } catch (err) {
    // disabled_at is metadata, not enforcement: a KV read failure still
    // lists the in-process set, just without timestamps.
    console.error("disabled tool list KV read:", err);
  }
  const byName = new Map(listTools().map((t) => [t.name, t]));
  const data = listDisabledTools().map((name) => {
    const t = byName.get(name);
    return {
      name,
      disabled: true,
      known: Boolean(t),
      kind: t?.kind ?? null,
      description: t?.description ?? null,
      aliases: t?.aliases ?? [],
      deterministic: t?.deterministic ?? false,
      parallelizable: t?.parallelizable ?? false,
      admin: t?.admin ?? false,
      dynamic: t?.dynamic ?? false,
      disabled_at: disabledAt.get(name) ?? null,
    };
  });
  return c.json({ object: "list", count: data.length, names: data.map((t) => t.name), data });
});

honoApp.post("/v1/tools/:name/disable", requireAdmin, async (c) => {
  const result = await setToolDisabledDurable(c.req.param("name"), true);
  bustResponseCache("/v1/tools");
  return result.ok
    ? c.json({ name: canonicalDisabledName(c.req.param("name")), disabled: true, durable: result.durable ?? true, ...(result.durable === false ? { warning: result.message } : {}) })
    : c.json({ error: { message: result.message ?? "unknown tool" } }, 404);
});


honoApp.post("/v1/tools/:name/enable", requireAdmin, async (c) => {
  const result = await setToolDisabledDurable(c.req.param("name"), false);
  bustResponseCache("/v1/tools");
  return result.ok
    ? c.json({ name: canonicalDisabledName(c.req.param("name")), disabled: false, durable: result.durable ?? true, ...(result.durable === false ? { warning: result.message } : {}) })
    : c.json({ error: { message: result.message ?? "unknown tool" } }, 404);
});
}
