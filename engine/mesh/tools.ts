import { MODEL_LANES } from "../../constants.ts";
import type { Json, RoutingMode } from "../../types.ts";
import { clamp as clampNum } from "../../math.ts";
import { defaultAutoToolNames, listTools, normalizeToolName, registerTool, skillSummary, toToolSpecs } from "../../tools.ts";
import type { ToolFlavor, ToolSkillRecord } from "../../tools.ts";
import { getTrace, listTraces } from "../../trace.ts";
import { classifyPromptIntent, extractMessageText } from "../../util.ts";
import { normalizeMessages } from "../dispatch.ts";
import { endpointCoverage, getRankedCandidates } from "../providers.ts";
import { lineageView } from "../speciation.ts";
import { forgeTool, retireForgedTool } from "./forged.ts";
import { buildHealthPayload, buildModelList } from "./status.ts";

// ---------------------------------------------------------------------------
// MESH TOOLS — the router's own capabilities, exposed to every model
// ---------------------------------------------------------------------------

export function registerMeshTools(): void {
  registerTool({
    name: "router_catalog",
    aliases: ["router.catalog", "catalog", "mesh_catalog"],
    kind: "mesh",
    description:
      "Rank the kono-router mesh right now: the live (provider, model) tuples the dispatcher would actually try, with their learned telemetry — effective IQ, reliability draw, EWMA TTFT, expected completion time, and tool-call competence. Use it to answer \"which model should I use?\" with evidence instead of guessing.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["fast", "smart", "code", "reasoning", "tools"], default: "smart", description: "Which lane to rank. `tools` ranks by learned tool-call competence." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        provider: { type: "string", description: "Only tuples from this provider id." },
        min_iq: { type: "number", minimum: 0, maximum: 1, description: "Drop tuples below this effective IQ." },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const modeRaw = String(args.mode ?? "smart").toLowerCase();
      const mode: RoutingMode = (["fast", "smart", "code", "reasoning"].includes(modeRaw) ? modeRaw : "smart") as RoutingMode;
      const toolAware = modeRaw === "tools";
      const limit = Math.round(clampNum(Number(args.limit ?? 10), 1, 50));
      const minIq = Number(args.min_iq ?? 0);
      const provider = typeof args.provider === "string" ? args.provider.toLowerCase() : undefined;
      const ranked = await getRankedCandidates(mode, true, false, { toolAware });
      const rows = ranked
        .filter((c) => (!provider || c.providerId.toLowerCase().includes(provider)) && c.iqEffective >= minIq)
        .slice(0, limit)
        .map((c, i) => ({
          rank: i + 1,
          tuple_id: c.tupleId,
          provider: c.providerId,
          model: c.modelId,
          iq_effective: c.iqEffective,
          reliability_draw: c.reliabilityDraw,
          ewma_ttft_ms: c.ewmaTtftMs,
          ewma_tps: c.ewmaTps,
          expected_ms: c.expectedFastMs,
          smart_score: c.smartScore,
          supports_reasoning: c.supportsReasoning,
          supports_vision: c.supportsVision,
          is_coding_specialist: c.isCodingSpecialist,
          context_window: c.contextWindow,
          tool_competence: c.toolCompetence,
          tool_pulls: c.toolPulls,
        }));
      return { mode: toolAware ? "tools" : mode, lane: toolAware ? MODEL_LANES.tools : `free:${mode}`, count: rows.length, ranked_from: ranked.length, candidates: rows };
    },
  });

  registerTool({
    name: "router_health",
    aliases: ["router.health", "health"],
    kind: "mesh",
    description:
      "Live health of this router deployment: control-kernel configuration, endpoint coverage, auth posture, tool-plane telemetry and the current best tuple per lane. Cheaper and more accurate than asking an operator.",
    parameters: { type: "object", properties: { section: { type: "string", enum: ["all", "coverage", "control_kernel", "tool_plane", "security", "best"], default: "all" } }, additionalProperties: false },
    run: async (args) => {
      const health = await buildHealthPayload();
      const section = String(args.section ?? "all");
      if (section === "all") return health;
      if (section === "best") {
        return Object.fromEntries(Object.entries(health).filter(([k]) => k.startsWith("current_best_")));
      }
      return { [section]: health[section] ?? null };
    },
  });

  registerTool({
    name: "router_models",
    aliases: ["router.models", "models", "list_models"],
    kind: "mesh",
    description:
      `Every model id this router will accept, including virtual lanes (${Object.values(MODEL_LANES).join(", ")}) and image models. Optionally filter by substring.`,
    parameters: {
      type: "object",
      properties: { filter: { type: "string", description: "Case-insensitive substring, e.g. \"claude\" or \"free:\"." }, limit: { type: "integer", minimum: 1, maximum: 500, default: 200 } },
      additionalProperties: false,
    },
    run: async (args) => {
      const list = await buildModelList();
      const data = Array.isArray(list.data) ? (list.data as Json[]) : [];
      const filter = typeof args.filter === "string" ? args.filter.toLowerCase() : "";
      const limit = Math.round(clampNum(Number(args.limit ?? 200), 1, 500));
      const rows = data.filter((m) => !filter || String(m.id ?? "").toLowerCase().includes(filter)).slice(0, limit);
      return { total: data.length, returned: rows.length, filter: filter || null, accepts_any_model: list.accepts_any_model === true, data: rows };
    },
  });

  registerTool({
    name: "router_endpoints",
    aliases: ["router.endpoints", "endpoints", "coverage"],
    kind: "mesh",
    description:
      "Upstream endpoint coverage: how many keyless endpoints are configured, how many catalog tuples each contributes, and which model hints the exhaustive sweep will try per endpoint.",
    parameters: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 500, default: 100 } }, additionalProperties: false },
    run: async (args) => {
      const coverage = await endpointCoverage();
      const limit = Math.round(clampNum(Number(args.limit ?? 100), 1, 500));
      return {
        configured_endpoints: coverage.configured_endpoints,
        registry_endpoints: coverage.registry_endpoints,
        catalog_tuples: coverage.catalog_tuples,
        sweep_candidates: coverage.sweep_candidates,
        endpoints: coverage.endpoints.slice(0, limit),
      };
    },
  });

  registerTool({
    name: "router_lane",
    aliases: ["router.lane", "recommend_lane", "route"],
    kind: "mesh",
    description:
      "Ask the router how IT would route a prompt: the intent classifier's lane (fast/smart/code/reasoning), whether tool competence should drive the choice, and the top tuples it would race. Use this before delegating a sub-task to another model.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The user prompt to route." },
        messages: { type: "array", items: { type: "object" }, description: "Full message list, if you have one." },
        with_tools: { type: "boolean", default: false, description: "Rank by learned tool-call competence too." },
        reasoning_effort: { type: "string", description: "Pass through a requested effort level." },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 3 },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const messages = Array.isArray(args.messages) && args.messages.length > 0
        ? normalizeMessages(args.messages)
        : [{ role: "user", content: String(args.prompt ?? "") }];
      const withTools = args.with_tools === true;
      const effort = typeof args.reasoning_effort === "string" ? args.reasoning_effort : undefined;
      const mode = classifyPromptIntent(messages, withTools, effort);
      const limit = Math.round(clampNum(Number(args.limit ?? 3), 1, 20));
      const ranked = await getRankedCandidates(mode, true, false, { toolAware: withTools });
      return {
        lane: `free:${mode}`,
        mode,
        tool_aware: withTools,
        classifier: { prompt_chars: extractMessageText(messages).combinedText.length, vision: extractMessageText(messages).hasVisionPayload, reasoning_effort: effort ?? null },
        candidates: ranked.slice(0, limit).map((c) => ({
          tuple_id: c.tupleId, provider: c.providerId, model: c.modelId,
          iq_effective: c.iqEffective, expected_ms: c.expectedFastMs, smart_score: c.smartScore, tool_competence: c.toolCompetence,
        })),
      };
    },
  });

  registerTool({
    name: "router_capabilities",
    aliases: ["router.capabilities", "what_can_you_do", "tools_list", "capabilities"],
    kind: "mesh",
    deterministic: true,
    description:
      "The router's own tool map: every callable tool with its description, aliases and learned reliability (Wilson competence floor, Kalman p50/p95 latency, repair rate). Ask this when unsure what the plane can do, or which tool is healthy right now.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", description: "Filter by kind: web, files, memory, rag, vector, clipboard, task, compute, data, text, time, crypto, mesh." },
        with_schemas: { type: "boolean", default: false },
        flavor: { type: "string", enum: ["openai", "openai-strict", "anthropic", "gemini"], description: "Also return the wire projection." },
      },
      additionalProperties: false,
    },
    run: (args, ctx) => {
      const skills = (ctx.locals.tool_skills ?? {}) as Record<string, ToolSkillRecord>;
      const kind = typeof args.kind === "string" ? args.kind.toLowerCase() : "";
      const tools = listTools(ctx?.caps?.namespace)
        .filter((t) => !t.admin && (!kind || t.kind === kind))
        .map((t) => {
          const record = skills[t.name];
          return {
            name: t.name,
            kind: t.kind,
            description: t.description,
            aliases: t.aliases ?? [],
            deterministic: t.deterministic ?? false,
            ...(args.with_schemas === true ? { parameters: t.parameters } : {}),
            ...(record ? { skill: skillSummary(record, ctx.now, true) } : {}),
          };
        });
      const out: Json = { count: tools.length, kinds: [...new Set(tools.map((t) => t.kind))], auto_tools: defaultAutoToolNames(ctx?.caps?.namespace), tools };
      if (typeof args.flavor === "string") out[args.flavor.replace("-", "_")] = toToolSpecs({ flavor: args.flavor as ToolFlavor, namespace: ctx?.caps?.namespace });
      return out;
    },
  });

  registerTool({
    name: "router_trace",
    aliases: ["router.trace", "traces", "inspect_trace"],
    kind: "mesh",
    admin: true,
    description:
      "ADMIN ONLY. Read this isolate's trace ring: recent request traces, or one trace by id with its full span waterfall (rank, tier, negotiation, tool rounds). Requires the admin secret.",
    parameters: {
      type: "object",
      properties: { trace_id: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 64, default: 10 } },
      additionalProperties: false,
    },
    run: (args) => {
      const id = typeof args.trace_id === "string" ? args.trace_id.trim() : "";
      if (id) {
        const trace = getTrace(id);
        return trace ? { found: true, trace } : { found: false, error: `trace ${id.slice(0, 64)} is not in this isolate's ring` };
      }
      const limit = Math.round(clampNum(Number(args.limit ?? 10), 1, 64));
      return { found: true, count: limit, traces: listTraces(limit) };
    },
  });

  registerTool({
    name: "forge_tool",
    aliases: ["forge.tool", "create_tool", "make_tool", "define_tool"],
    kind: "mesh",
    dynamic: true,
    description:
      "Create a NEW router tool on the fly — or replace one forged earlier — from a JavaScript function body. The tool persists, joins the registry and the auto tool set immediately, and is executed by the plane with schema validation and deadlines like any built-in. The body receives `args` (the validated arguments) and `api` ({ fetch, kv, namespace, signal, now, locals }); its return value is the tool result. `api.kv` is scoped to this tool alone (`t:<namespace>:forged:<tool>` — other tools and the router's own keys are invisible), and `api.fetch` is SSRF-guarded (private addresses and non-HTTP schemes refused, redirects re-guarded). Ambient globals (Deno, process, globalThis, Function) are unavailable inside the body.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Tool name: lowercase letters, digits, underscores." },
        description: { type: "string", description: "What the tool does — models read this to decide when to call it." },
        parameters: { type: "object", description: "JSON Schema for the arguments object." },
        code: { type: "string", description: "JavaScript function body. Receives args and api; return the result." },
        kind: { type: "string", enum: ["web", "files", "memory", "rag", "vector", "clipboard", "task", "compute", "data", "text", "time", "crypto", "mesh"] },
        deterministic: { type: "boolean", default: false },
        admin: { type: "boolean", default: false, description: "If true, the forged tool itself needs the admin secret to execute." },
        timeout_ms: { type: "integer", minimum: 100, maximum: 30000 },
      },
      required: ["name", "description", "code"],
      additionalProperties: false,
    },
    run: async (args, ctx) => {
      const def = await forgeTool(args, "model", ctx?.caps?.namespace);
      return { forged: def.name, namespace: def.namespace ?? "shared", kind: def.kind, admin: def.admin ?? false, updated_at: def.updated_at, tools_total: listTools(ctx?.caps?.namespace).length, note: "callable from the next tool round onward, and in every later request" };
    },
  });

  registerTool({
    name: "tool_lineage",
    aliases: ["tool.lineage", "tool_variants", "tool_speciation"],
    kind: "mesh",
    dynamic: true,
    description:
      "Inspect a forged tool's speciation lineage: its champion and challenger variants, each variant's measured competence (Wilson floor), success rate and latency, and any gauntlet notes. Use this BEFORE re-forging an existing tool — a better variant may already exist, and re-forging resets the champion.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The forged tool's name." } },
      required: ["name"],
      additionalProperties: false,
    },
    run: async (args) => {
      const view = await lineageView(String(args.name ?? ""), false);
      return view ?? { found: false, error: "that tool has no speciation lineage (never forged, or speciation has not touched it)" };
    },
  });

  registerTool({
    name: "retire_tool",
    aliases: ["retire.tool", "delete_tool", "remove_tool"],
    kind: "mesh",
    admin: true,
    description:
      "ADMIN ONLY. Retire a tool previously created with forge_tool: removes it from the registry and deletes its persisted definition. Built-in tools cannot be retired.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false,
    },
    run: async (args) => {
      const name = String(args.name ?? "");
      const gone = await retireForgedTool(name);
      return gone ? { retired: normalizeToolName(name) } : { retired: null, error: `"${name.slice(0, 64)}" is not a forged tool` };
    },
  });
}
