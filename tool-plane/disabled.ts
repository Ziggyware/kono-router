// tool-plane/disabled.ts — shared disabled-tool mirror.
//
// The HTTP surface (routes/tools.ts) owns the admin disable/enable routes
// and writes the durable state under `mesh_tool_disabled_v1` in KV; this
// module mirrors that set so the server-side agent loop never offers a
// disabled tool to the model and executeTool refuses it with TOOL_DISABLED.
// The mirror hydrates from the same KV prefix through the shared `kv` in
// state.ts. The set is TTL-cached (30 s, same as the speciation cache and
// FORGED_TTL_MS) and refreshed stale-while-revalidate, so there is no KV
// round-trip per tool call: executeTool awaits the refresh only on a cold
// start, and a disable reaches the loop within one TTL. For immediate effect
// the route layer can call setToolDisabled() directly at disable/enable
// time.
//
// Import notes: `kv` is imported statically from ../state.ts — state.ts has
// no runtime import from the tool plane (only type-only imports), so there
// is no cycle. The speciation helpers are dynamically imported inside
// setToolDisabledDurable instead: engine/speciation/store.ts runtime-imports
// the tools.ts shim, which re-exports tool-plane/execute.ts, which imports
// this module — a static import here would close that cycle.

import { kv } from "../state.ts";
import { getTool, normalizeToolName, resolveTool } from "./registry.ts";

export const DISABLED_TOOL_PREFIX = "mesh_tool_disabled_v1";
const DISABLED_TTL_MS = 30_000;

/** Loop-side mirror of the disabled set (canonical tool names). */
const DISABLED_TOOLS = new Set<string>();
let disabledHydratedAt = 0;
let disabledRefresh: Promise<void> | null = null;

async function refreshDisabledToolsFromKv(): Promise<void> {
  try {
    const fresh = new Set<string>();
    for await (const entry of kv.list<{ name: string }>({ prefix: [DISABLED_TOOL_PREFIX] })) {
      if (entry.value && typeof entry.value.name === "string") fresh.add(normalizeToolName(entry.value.name));
    }
    DISABLED_TOOLS.clear();
    for (const name of fresh) DISABLED_TOOLS.add(name);
    disabledHydratedAt = Date.now();
  } catch (err) {
    console.error("disabled tool refresh:", err);
  }
}

/** Hydrate the loop-side disabled set from KV. Cold start awaits once;
 *  a TTL-expired call refreshes in the background and returns the current
 *  set immediately (same stale-while-revalidate shape as
 *  hydrateForgedTools in main.ts). Never throws. */
export function refreshDisabledTools(force = false): Promise<void> {
  const refresh = () => (disabledRefresh ??= refreshDisabledToolsFromKv()
    .catch((err) => console.error("disabled tool refresh:", err))
    .finally(() => { disabledRefresh = null; }));
  if (force || disabledHydratedAt === 0) return refresh();
  if (Date.now() - disabledHydratedAt >= DISABLED_TTL_MS) refresh().catch((err) => console.error("disabled tool refresh:", err));
  return Promise.resolve();
}

/** Canonical name for disable checks: a resolved tool's name, else the
 *  normalized spelling, so aliases and dotted/camel variants all match. */
export function canonicalDisabledName(raw: string): string {
  return resolveTool(raw).tool?.name ?? normalizeToolName(raw);
}

/** Synchronous check against the loop-side mirror. No KV access: callers
 *  that can await (executeTool) refresh first; sync exposure functions
 *  read whatever the mirror currently holds. */
export function isToolDisabled(name: string): boolean {
  return DISABLED_TOOLS.has(canonicalDisabledName(name));
}

/** Apply a disable/enable to the loop-side mirror immediately (the hook
 *  the route layer calls at disable/enable time for zero-lag sync).
 *  Returns false for unknown tools, mirroring the route's 404. Does not
 *  write KV — the route layer owns the durable write. */
export function setToolDisabled(name: string, disabled: boolean): boolean {
  const canonical = canonicalDisabledName(name);
  if (!canonical || !getTool(canonical)) return false;
  if (disabled) DISABLED_TOOLS.add(canonical);
  else DISABLED_TOOLS.delete(canonical);
  return true;
}

/** Durable disable/enable: writes/deletes the KV row, updates the mirror,
 *  and mirrors the `disabled` flag onto the speciation lineage row where
 *  one exists (best-effort: the KV row above is the enforcement point,
 *  this only steers evolution/variant selection for forged tools).
 *  Returns { ok: false } for unknown tools. */
export async function setToolDisabledDurable(name: string, disabled: boolean): Promise<{ ok: boolean; message?: string }> {
  const canonical = canonicalDisabledName(name);
  if (!canonical || !getTool(canonical)) return { ok: false, message: `unknown tool "${String(name).slice(0, 64)}"` };
  if (disabled) {
    DISABLED_TOOLS.add(canonical);
    await kv.set([DISABLED_TOOL_PREFIX, canonical], { name: canonical, disabled_at: Date.now() });
  } else {
    DISABLED_TOOLS.delete(canonical);
    await kv.delete([DISABLED_TOOL_PREFIX, canonical]);
  }
  try {
    const { getLineage, TOOL_LINEAGE_PREFIX } = await import("../engine/speciation.ts");
    const lin = await getLineage(canonical).catch(() => null);
    if (lin) await kv.set([TOOL_LINEAGE_PREFIX, canonical], { ...lin, disabled }).catch((err) => console.error("disabled lineage mirror:", err));
  } catch (err) {
    console.error("disabled lineage mirror:", err);
  }
  return { ok: true };
}

/** Snapshot of the loop-side disabled set (canonical names, sorted). */
export function listDisabledTools(): string[] {
  return [...DISABLED_TOOLS].sort();
}
