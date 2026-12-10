import { operationalNumber } from "../operational-settings.ts";
import { DEFAULT_BUILDER_MODEL_ID } from "../../constants.ts";
import type { ForgedToolDef, Json } from "../../types.ts";
import { clamp as clampNum } from "../../math.ts";
import { kv } from "../../state.ts";
import { normalizeToolName } from "../../tools.ts";
import type { ToolContext, ToolSkillRecord } from "../../tools.ts";
import type { ToolLineage, ToolVariantDef } from "./types.ts";

// ---------------------------------------------------------------------------
// Storage keys + config
// ---------------------------------------------------------------------------

export const TOOL_VARIANT_PREFIX = "mesh_tool_variants_v1";
export const TOOL_LINEAGE_PREFIX = "mesh_tool_lineage_v1";
export const VARIANT_SKILL_PREFIX = "mesh_variant_skills_v1";
export const EVOLUTION_PREFIX = "mesh_tool_evolution_v1";

export interface SpeciationConfig {
  enabled: boolean;
  championFloor: number;
  maxVariants: number;
  minCallsPromote: number;
  retireCalls: number;
  cycleBudget: number;
  mutatorModel: string;
  probeDeadlineMs: number;
}

/** Env number where an explicit "0" is meaningful (the champion floor) —
 *  the usual `Number(x) || dflt` idiom would silently restore the default. */
function envNum(name: string, dflt: number): number {
  const raw = Deno.env.get(name);
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? n : dflt;
}

/** Read at call time so the kill switch (and tests) take effect immediately. */
export function speciationConfig(): SpeciationConfig {
  return {
    enabled: Deno.env.get("KONO_SPECIATION") !== "off",
    championFloor: clampNum(envNum("KONO_SPECIATION_CHAMPION_FLOOR", 0.7), 0, 0.99),
    maxVariants: Math.round(clampNum(envNum("KONO_SPECIATION_MAX_VARIANTS", 4), 1, 16)),
    minCallsPromote: Math.round(clampNum(envNum("KONO_SPECIATION_MIN_CALLS", 30), 1, 10_000)),
    retireCalls: Math.round(clampNum(envNum("KONO_SPECIATION_RETIRE_CALLS", 50), 1, 100_000)),
    cycleBudget: Math.round(clampNum(envNum("KONO_SPECIATION_CYCLE_BUDGET", 3), 0, 32)),
    mutatorModel: Deno.env.get("KONO_SPECIATION_MUTATOR") || DEFAULT_BUILDER_MODEL_ID,
    probeDeadlineMs: Math.round(clampNum(envNum("KONO_SPECIATION_PROBE_MS", 2000), 100, 30_000)),
  };
}

export function speciationEnabled(): boolean {
  return speciationConfig().enabled;
}

// ---------------------------------------------------------------------------
// In-isolate caches (same stale-while-revalidate discipline as the forge)
// ---------------------------------------------------------------------------

export const LINEAGES = new Map<string, ToolLineage>();
export const VARIANTS = new Map<string, ToolVariantDef>();
export const VARIANT_SKILLS = new Map<string, ToolSkillRecord>();
export const COMPILED = new Map<string, (args: Json, ctx: ToolContext) => Promise<unknown>>();
let speciationHydratedAt = 0;
let speciationRefresh: Promise<void> | null = null;


async function refreshSpeciation(): Promise<void> {
  const lineages = new Map<string, ToolLineage>();
  for await (const entry of kv.list<ToolLineage>({ prefix: [TOOL_LINEAGE_PREFIX] })) {
    if (entry.value && typeof entry.value.name === "string") lineages.set(entry.value.name, entry.value);
  }
  const variants = new Map<string, ToolVariantDef>();
  for await (const entry of kv.list<ToolVariantDef>({ prefix: [TOOL_VARIANT_PREFIX] })) {
    if (entry.value && typeof entry.value.variant_id === "string") variants.set(entry.value.variant_id, entry.value);
  }
  const skills = new Map<string, ToolSkillRecord>();
  for await (const entry of kv.list<ToolSkillRecord>({ prefix: [VARIANT_SKILL_PREFIX] })) {
    if (entry.value && typeof entry.value.tool === "string") skills.set(entry.value.tool, entry.value);
  }
  LINEAGES.clear(); for (const [k, v] of lineages) LINEAGES.set(k, v);
  VARIANTS.clear(); for (const [k, v] of variants) VARIANTS.set(k, v);
  VARIANT_SKILLS.clear(); for (const [k, v] of skills) VARIANT_SKILLS.set(k, v);
  speciationHydratedAt = Date.now();
}

/** Warm isolate never blocks on kv.list; a cold one hydrates once (the
 *  house stale-while-revalidate shape). pickVariant is synchronous and
 *  fire-and-forgets this; readers that need fresh state pass force. */
export function hydrateSpeciation(force = false): Promise<void> {
  const refresh = () => (speciationRefresh ??= refreshSpeciation()
    .catch((e) => console.error("speciation refresh:", e))
    .finally(() => { speciationRefresh = null; }));
  if (force || (LINEAGES.size === 0 && VARIANTS.size === 0)) return refresh();
  if (Date.now() - speciationHydratedAt >= operationalNumber("KONO_SPECIATION_REFRESH_MS")) refresh().catch((e) => console.error("speciation refresh:", e));
  return Promise.resolve();
}

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

export async function saveLineage(lin: ToolLineage): Promise<void> {
  lin.updated_at = Date.now();
  LINEAGES.set(lin.name, lin);
  await kv.set([TOOL_LINEAGE_PREFIX, lin.name], lin);
}

export async function saveVariant(def: ToolVariantDef): Promise<void> {
  def.updated_at = Date.now();
  VARIANTS.set(def.variant_id, def);
  COMPILED.delete(def.variant_id);
  await kv.set([TOOL_VARIANT_PREFIX, def.name, def.variant_id], def);
}

export async function getLineage(nameRaw: string): Promise<ToolLineage | null> {
  const name = normalizeToolName(nameRaw);
  await hydrateSpeciation();
  return LINEAGES.get(name) ?? null;
}

export function getVariant(variantId: string): ToolVariantDef | null {
  return VARIANTS.get(variantId) ?? null;
}

export function variantIdFor(name: string, generation: number): string {
  return `${name}@${generation}-${Math.random().toString(36).slice(2, 8)}`;
}

function defToVariant(def: ForgedToolDef, fields: Partial<ToolVariantDef>): ToolVariantDef {
  const now = Date.now();
  return {
    name: def.name,
    variant_id: fields.variant_id ?? variantIdFor(def.name, fields.generation ?? 0),
    parent_id: fields.parent_id ?? null,
    generation: fields.generation ?? 0,
    operator: fields.operator ?? "original",
    origin: fields.origin ?? "human",
    status: fields.status ?? "champion",
    description: def.description,
    parameters: def.parameters,
    code: def.code,
    kind: def.kind,
    deterministic: def.deterministic,
    admin: def.admin,
    timeout_ms: def.timeout_ms,
    probes: fields.probes ?? [],
    created_at: fields.created_at ?? def.created_at ?? now,
    updated_at: now,
  };
}

/** Snapshot the current champion def as generation 0, if no lineage exists. */
export async function ensureLineage(def: ForgedToolDef): Promise<ToolLineage> {
  await hydrateSpeciation();
  const existing = LINEAGES.get(def.name);
  if (existing) return existing;
  const gen0 = defToVariant(def, { generation: 0, operator: "original", status: "champion" });
  const lin: ToolLineage = {
    name: def.name,
    champion: gen0.variant_id,
    variants: [gen0.variant_id],
    pinned: false,
    updated_at: Date.now(),
  };
  await saveVariant(gen0);
  await saveLineage(lin);
  return lin;
}

/** Called by forgeTool after every (re-)forge: human/model edits join the
 *  lineage as a new champion instead of erasing history. The previous
 *  champion is kept as a retired variant. */
export async function recordManualVariant(def: ForgedToolDef, origin: "human" | "model"): Promise<void> {
  if (!speciationEnabled() || def.admin) return;
  await hydrateSpeciation();
  const lin = LINEAGES.get(def.name);
  if (!lin) { await ensureLineage(def); return; }
  const champ = VARIANTS.get(lin.champion);
  if (champ && champ.code === def.code && champ.description === def.description) return; // same def, nothing new
  const generation = Math.max(0, ...lin.variants.map((id) => VARIANTS.get(id)?.generation ?? 0)) + 1;
  const manual = defToVariant(def, { generation, operator: "manual", origin, status: "champion", parent_id: lin.champion });
  if (champ && champ.status === "champion") { champ.status = "retired"; await saveVariant(champ); }
  await saveVariant(manual);
  lin.champion = manual.variant_id;
  lin.variants.push(manual.variant_id);
  await saveLineage(lin);
}

/** Called by retireForgedTool: the only path that deletes lineage. */
export async function cleanupLineage(nameRaw: string): Promise<void> {
  const name = normalizeToolName(nameRaw);
  await hydrateSpeciation();
  const lin = LINEAGES.get(name);
  if (lin) {
    for (const id of lin.variants) {
      VARIANTS.delete(id);
      COMPILED.delete(id);
      await kv.delete([TOOL_VARIANT_PREFIX, name, id]).catch(() => undefined);
      await kv.delete([VARIANT_SKILL_PREFIX, id]).catch(() => undefined);
      VARIANT_SKILLS.delete(id);
    }
    LINEAGES.delete(name);
  }
  await kv.delete([TOOL_LINEAGE_PREFIX, name]).catch(() => undefined);
}
