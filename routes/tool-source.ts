// routes/tool-source.ts — admin tool-source view/save endpoints.
import { bustResponseCache } from "../engine/response-cache.ts";
import { listTools, normalizeToolName } from "../tools.ts";
import { honoApp } from "../state.ts";
import { hydrateForgedTools } from "../hydrate.ts";
import type { Json } from "../types.ts";
import { requireAdmin } from "../engine/core.ts";
import { forgeTool, forgedNamespace, getForgedDef } from "../engine/mesh.ts";
import { builtinToolSource } from "../tool-plane/source.ts";
import { toolNamespace, logErr, errText } from "../util.ts";

export function registerToolSourceRoutes() {
// Tool source for the Tools view (admin only: built-in definitions are
// operator code, and a forged body may contain operator logic). Forged
// tools return their exact stored body and can be saved back live with
// PUT; built-ins return the exact definition object from the deployed
// source tree and are edited as a workspace copy / through chat, then
// patched into the repo — they are never hot-swapped in-process.
function resolveToolForSource(nameRaw: string, ns: string) {
  const wanted = normalizeToolName(nameRaw);
  return listTools(ns).find((t) =>
    t.name === wanted || (t.aliases ?? []).some((a) => normalizeToolName(a) === wanted));
}

honoApp.get("/v1/tools/:name/source", requireAdmin, async (c) => {
  await hydrateForgedTools().catch(logErr);
  const ns = toolNamespace(c);
  const tool = resolveToolForSource(c.req.param("name"), ns);
  if (!tool) return c.json({ error: { message: "unknown tool" } }, 404);
  const def = tool.dynamic ? getForgedDef(ns, tool.name) : undefined;
  if (def) {
    return c.json({
      tool: tool.name,
      dynamic: true,
      editable: true,
      language: "javascript",
      source: def.code,
      path: null,
      start_line: null,
      end_line: null,
      workspace_path: `tools/${tool.name}.tool.js`,
      namespace: forgedNamespace(def),
      updated_at: def.updated_at,
      definition: {
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        kind: def.kind,
        deterministic: def.deterministic ?? false,
        admin: def.admin ?? false,
        timeout_ms: def.timeout_ms ?? null,
      },
      note: "Forged tool body. Save tool applies the edited body live and stores a workspace copy.",
    });
  }
  const found = await builtinToolSource(tool.name);
  return c.json({
    tool: tool.name,
    dynamic: false,
    editable: false,
    language: "typescript",
    source: found?.source ?? String(tool.run),
    path: found?.path ?? null,
    start_line: found?.startLine ?? null,
    end_line: found?.endLine ?? null,
    workspace_path: `tools/${tool.name}.tool.ts`,
    namespace: "shared",
    updated_at: null,
    definition: null,
    note: found
      ? "Built-in definition from the deployed source tree. Save tool stores the edited workspace copy; the live built-in changes only when the patch lands in the repo and deploys."
      : "Source tree unavailable in this deployment; showing the runtime function only. Save tool stores the edited workspace copy.",
  });
});

honoApp.put("/v1/tools/:name/source", requireAdmin, async (c) => {
  await hydrateForgedTools().catch(logErr);
  const ns = toolNamespace(c);
  const tool = resolveToolForSource(c.req.param("name"), ns);
  if (!tool) return c.json({ error: { message: "unknown tool" } }, 404);
  const def = tool.dynamic ? getForgedDef(ns, tool.name) : undefined;
  if (!def) {
    return c.json({
      error: {
        message: `"${tool.name}" is a built-in tool; its live code cannot be hot-swapped. Save the workspace copy and patch the repo source instead.`,
      },
    }, 409);
  }
  const body = await c.req.json().catch(() => ({} as Json)) as Json;
  const code = typeof body.code === "string" ? body.code
    : typeof body.source === "string" ? body.source : "";
  if (!code.trim()) return c.json({ error: { message: "code (a JavaScript function body) is required" } }, 400);
  try {
    // Save back into the namespace that owns the def: saving a shared
    // def from a session must update the shared tool, not shadow it.
    const saved = await forgeTool({
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      kind: def.kind,
      deterministic: def.deterministic,
      admin: def.admin,
      timeout_ms: def.timeout_ms,
      code,
    }, "human", forgedNamespace(def));
    bustResponseCache("/v1/tools");
    return c.json({
      ok: true,
      tool: saved.name,
      dynamic: true,
      editable: true,
      namespace: forgedNamespace(saved),
      updated_at: saved.updated_at,
      workspace_path: `tools/${saved.name}.tool.js`,
    });
  } catch (err) {
    return c.json({ error: { message: errText(err) } }, 400);
  }
});

}
