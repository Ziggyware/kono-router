// tool-plane/disabled.ts — shared disabled-tool state (instant in-process,
// KV write-through for persistence).
//
// The HTTP surface (routes/tools.ts) owns the admin disable/enable routes;
// this module is the single in-process source of truth they mutate, so a
// disable/enable takes effect immediately in this process: the agent loop
// reads the set on every tool dispatch (executeTool) and every exposure
// shaping (partition/projections), with no TTL wait. The durable state is
// written through to KV under `mesh_tool_disabled_v1` (plus a lineage
// mirror for forged tools) so it survives restart.
//
// KV is also how OTHER instances learn about a change, and that path is
// NOT instant: a peer instance picks the change up on its next refresh,
// at most DISABLED_TTL_MS (30 s) later, stale-while-revalidate. Only the
// instance that served the disable/enable is instant; do not claim
// cross-instance instantaneity.
//
// Refresh safety: a KV refresh must never clobber a change applied
// in-process while the refresh was in flight (or one whose KV write
// failed / was never attempted). Every local mutation records an
// override; refresh re-applies overrides that are not yet known to be
// reflected in the KV snapshot it read, and drops an override only once
// a refresh that started after its KV write completed has seen it.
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

/** The disabled set (canonical tool names). Mutated synchronously by
 *  setToolDisabled/setToolDisabledDurable; read synchronously by the
 *  agent loop on every dispatch. */
const DISABLED_TOOLS = new Set<string>();

interface LocalOverride {
  disabled: boolean;
  /** Sequence of the last local event for this tool: the mutation, or the
   *  completion of its KV write when durable. A refresh whose snapshot
   *  read started at or after this sequence is known to reflect it. */
  seq: number;
  /** True once the KV write-through landed. Non-durable overrides (KV
   *  write failed, or in-process-only setToolDisabled) are authoritative
   *  in this process and are never dropped by a refresh. */
  durable: boolean;
}
const LOCAL_OVERRIDES = new Map<string, LocalOverride>();
let overrideSeq = 0;

let disabledHydratedAt = 0;
let disabledRefresh: Promise<void> | null = null;
/** Per-tool KV write chain: concurrent disable/enable calls land in KV in
 *  the order they were applied in-process, never reversed. */
const DURABLE_WRITES = new Map<string, Promise<void>>();

function applyLocal(canonical: string, disabled: boolean, durable: boolean): LocalOverride {
  if (disabled) DISABLED_TOOLS.add(canonical);
  else DISABLED_TOOLS.delete(canonical);
  const override: LocalOverride = { disabled, seq: ++overrideSeq, durable };
  LOCAL_OVERRIDES.set(canonical, override);
  return override;
}

async function refreshDisabledToolsFromKv(): Promise<void> {
  // Captured before the KV read: overrides with a later sequence happened
  // during (or after) this snapshot and must survive it.
  const snapshotSeq = overrideSeq;
  try {
    const fresh = new Set<string>();
    for await (const entry of kv.list<{ name: string }>({ prefix: [DISABLED_TOOL_PREFIX] })) {
      if (entry.value && typeof entry.value.name === "string") fresh.add(normalizeToolName(entry.value.name));
    }
    DISABLED_TOOLS.clear();
    for (const name of fresh) DISABLED_TOOLS.add(name);
    for (const [name, override] of LOCAL_OVERRIDES) {
      if (override.durable && override.seq <= snapshotSeq) {
        // The KV write completed before this snapshot read began, so the
        // snapshot already reflects it; KV (including peer instances'
        // later changes) is authoritative from here.
        LOCAL_OVERRIDES.delete(name);
      } else {
        if (override.disabled) DISABLED_TOOLS.add(name);
        else DISABLED_TOOLS.delete(name);
      }
    }
    disabledHydratedAt = Date.now();
  } catch (err) {
    // Keep the current set (including local overrides) and leave
    // disabledHydratedAt untouched so the next caller retries the read
    // instead of trusting a stale snapshot for a full TTL.
    console.error("disabled tool refresh:", err);
  }
}

/** Hydrate the disabled set from KV. Cold start awaits once; a
 *  TTL-expired call refreshes in the background and returns immediately
 *  (stale-while-revalidate) — in-process changes are already in the set,
 *  so the background refresh only reconciles peer-instance changes and
 *  restart state. Never throws. */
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

/** Synchronous check against the in-process set. No KV access: callers
 *  that can await (executeTool) refresh first for peer/restart state;
 *  sync exposure functions read the current set, which already includes
 *  every disable/enable applied in this process. */
export function isToolDisabled(name: string): boolean {
  return DISABLED_TOOLS.has(canonicalDisabledName(name));
}

/** Apply a disable/enable in-process only, effective immediately.
 *  Returns false for unknown tools, mirroring the route's 404. Does not
 *  write KV: the override is authoritative in this process (refreshes
 *  never clobber it) but does not survive restart or reach peers. The
 *  admin routes use setToolDisabledDurable instead. */
export function setToolDisabled(name: string, disabled: boolean): boolean {
  const canonical = canonicalDisabledName(name);
  if (!canonical) return false;
  // Enabling a name that is in the disabled set always works, even if
  // the tool itself is gone (a forged tool retired while disabled):
  // otherwise the stale disabled row could never be cleared and would
  // silently disable a future tool reusing the name. Disabling an
  // unknown tool stays a refusal (the route's 404).
  if (!getTool(canonical) && (disabled || !DISABLED_TOOLS.has(canonical))) return false;
  applyLocal(canonical, disabled, false);
  return true;
}

/** Durable disable/enable: applies to the in-process set first (instant
 *  for the agent loop, before any await), then writes/deletes the KV row
 *  and mirrors the `disabled` flag onto the speciation lineage row where
 *  one exists (best-effort: the KV row above is the enforcement point,
 *  this only steers evolution/variant selection for forged tools).
 *
 *  A KV write failure does not roll the state back: the change still
 *  applies in this process, the failure is logged, and the result
 *  reports `durable: false` so the caller can surface that it will not
 *  survive restart or reach other instances. Returns { ok: false } for
 *  unknown tools. `store` is a test seam for injecting write failures. */
export async function setToolDisabledDurable(
  name: string,
  disabled: boolean,
  store: Pick<Deno.Kv, "set" | "delete"> = kv,
): Promise<{ ok: boolean; durable?: boolean; message?: string }> {
  const canonical = canonicalDisabledName(name);
  // Same stale-row rule as setToolDisabled: enable clears a disabled
  // name whose tool no longer exists; disable of an unknown tool 404s.
  if (!canonical || (!getTool(canonical) && (disabled || !DISABLED_TOOLS.has(canonical)))) {
    return { ok: false, message: `unknown tool "${String(name).slice(0, 64)}"` };
  }
  const override = applyLocal(canonical, disabled, false);
  let durable = true;
  const write = (DURABLE_WRITES.get(canonical) ?? Promise.resolve()).then(async () => {
    try {
      if (disabled) await store.set([DISABLED_TOOL_PREFIX, canonical], { name: canonical, disabled_at: Date.now() });
      else await store.delete([DISABLED_TOOL_PREFIX, canonical]);
    } catch (err) {
      durable = false;
      console.error(`disabled tool ${disabled ? "disable" : "enable"} KV write for "${canonical}" failed; state applies in-process only:`, err);
    }
    if (durable && LOCAL_OVERRIDES.get(canonical) === override) {
      // Stamp completion so a refresh that started before the write landed
      // cannot drop this override against a pre-write snapshot. If a newer
      // local change superseded this one mid-write, its own override (and
      // its own write) governs; leave it alone.
      override.durable = true;
      override.seq = ++overrideSeq;
    }
  });
  DURABLE_WRITES.set(canonical, write);
  await write;
  try {
    const { getLineage, TOOL_LINEAGE_PREFIX } = await import("../engine/speciation.ts");
    const lin = await getLineage(canonical).catch(() => null);
    if (lin) await kv.set([TOOL_LINEAGE_PREFIX, canonical], { ...lin, disabled }).catch((err) => console.error("disabled lineage mirror:", err));
  } catch (err) {
    console.error("disabled lineage mirror:", err);
  }
  return durable
    ? { ok: true, durable: true }
    : { ok: true, durable: false, message: "applied in this process, but KV persistence failed; the change will not survive restart or reach other instances" };
}

/** Snapshot of the disabled set (canonical names, sorted). */
export function listDisabledTools(): string[] {
  return [...DISABLED_TOOLS].sort();
}
