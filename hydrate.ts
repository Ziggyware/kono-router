import { operationalNumber } from "./engine/operational-settings.ts";
// hydrate.ts — extracted from main.ts to keep shared state/hydration acyclic.
import { IMAGE_BLOCK_KV, KV_PREFIX} from "./engine/core.ts";
import { FORGED_TOOL_PREFIX,  LEARN_ARM_CELL_PREFIX, LEARN_CELL_PREFIX,  LESSON_PREFIX, TOOL_SKILL_PREFIX } from "./constants.ts";
import { registerForgedTool, forgedMapKey, forgedKvKey, forgedNamespace } from "./engine/mesh/forged.ts";
import { DEFAULT_STRATEGY_ARMS, estimateShrinkageKappa } from "./learning.ts";
import { hydrateProviderFatal } from "./engine/learning.ts";
import type { Lesson, StrategyArm } from "./learning.ts";
import { ARM_CELLS, ARM_DEFS, FORGED_TOOLS, IMAGE_BLOCKED, L1_CACHE, LEARNING_CELLS, LEARN_ARM_DEF_PREFIX, LESSONS, TOOL_SKILLS, VIRTUAL_TUPLES, kv } from "./state.ts";
import { unregisterTool } from "./tools.ts";
import { systemStore } from "./toolbox/store.ts";
import type { ToolSkillRecord } from "./tools.ts";
import type { ArmCellRecord, ForgedToolDef, LearningCellRecord, MeshModelRecord } from "./types.ts";
import { armCellKey, learnCellKey } from "./util.ts";

let l1LastHydrated = 0;

let l1Refresh: Promise<Map<string, MeshModelRecord>> | null = null;

export function hydrateL1Cache(force = false): Promise<Map<string, MeshModelRecord>> {
  const refresh = () => (l1Refresh ??= refreshL1Cache(force).finally(() => (l1Refresh = null)));
  if (force || L1_CACHE.size === 0) return refresh();
  if (Date.now() - l1LastHydrated >= operationalNumber("KONO_L1_REFRESH_MS")) refresh().catch((e) => console.error("L1 refresh:", e));
  return Promise.resolve(L1_CACHE);
}

async function refreshL1Cache(force: boolean): Promise<Map<string, MeshModelRecord>> {
  const now = Date.now();
  const iter = kv.list<MeshModelRecord>({ prefix: [KV_PREFIX] });
  const fresh = new Map<string, MeshModelRecord>();
  for await (const entry of iter) {
    if (entry.value) {
      fresh.set(entry.value.tuple_id, entry.value);
    }
  }
  if (fresh.size > 0 || force) {
    // Catalog seeds live only in L1 (no KV row until first real usage);
    // carry them across the refresh so the catalog never shrinks to the
    // persisted subset.
    for (const id of VIRTUAL_TUPLES) {
      if (!fresh.has(id)) {
        const v = L1_CACHE.get(id);
        if (v) fresh.set(id, v);
        else VIRTUAL_TUPLES.delete(id);
      }
    }
    L1_CACHE.clear();
    for (const [k, v] of fresh) L1_CACHE.set(k, v);
    l1LastHydrated = now;
  }
  return L1_CACHE;
}

let toolSkillsHydratedAt = 0;

let toolSkillRefresh: Promise<Map<string, ToolSkillRecord>> | null = null;

async function refreshToolSkills(force: boolean): Promise<Map<string, ToolSkillRecord>> {
  const now = Date.now();
  const fresh = new Map<string, ToolSkillRecord>();
  // Explicit system scope: skill rows are global KV rows, read across
  // namespaces by the hydrator only. A legacy 2-part key reads as
  // "shared"; a 3-part key carries its namespace.
  for (const entry of await systemStore(kv).list<ToolSkillRecord>([TOOL_SKILL_PREFIX])) {
    if (!entry.value?.tool) continue;
    const ns = entry.key.length >= 2 ? String(entry.key[0]) : "shared";
    fresh.set(ns === "shared" ? entry.value.tool : `${ns}\0${entry.value.tool}`, entry.value);
  }
  if (fresh.size > 0 || force) {
    TOOL_SKILLS.clear();
    for (const [k, v] of fresh) TOOL_SKILLS.set(k, v);
    toolSkillsHydratedAt = now;
  }
  return TOOL_SKILLS;
}

export function hydrateToolSkills(force = false): Promise<Map<string, ToolSkillRecord>> {
  const refresh = () => (toolSkillRefresh ??= refreshToolSkills(force).finally(() => (toolSkillRefresh = null)));
  if (force || TOOL_SKILLS.size === 0) return refresh();
  if (Date.now() - toolSkillsHydratedAt >= operationalNumber("KONO_SKILL_REFRESH_MS")) refresh().catch((e) => console.error("tool skill refresh:", e));
  return Promise.resolve(TOOL_SKILLS);
}

let learnHydratedAt = 0;

let learnHydratedOnce = false;

let learnRefresh: Promise<void> | null = null;

async function refreshLearning(force: boolean): Promise<void> {
  const cells = new Map<string, LearningCellRecord>();
  for await (const e of kv.list<LearningCellRecord>({ prefix: [LEARN_CELL_PREFIX] })) {
    if (e.value?.tuple_id) cells.set(learnCellKey(e.value.scope, e.value.tuple_id, e.value.task_class), e.value);
  }
  const armCells = new Map<string, ArmCellRecord>();
  for await (const e of kv.list<ArmCellRecord>({ prefix: [LEARN_ARM_CELL_PREFIX] })) {
    if (e.value?.arm_id) armCells.set(armCellKey(e.value.arm_id, e.value.task_class), e.value);
  }
  const defs = new Map<string, StrategyArm>(DEFAULT_STRATEGY_ARMS.map((a) => [a.id, a]));
  for await (const e of kv.list<StrategyArm>({ prefix: [LEARN_ARM_DEF_PREFIX] })) {
    if (e.value?.id) defs.set(e.value.id, e.value);
  }
  const lessons = new Map<string, Lesson>();
  for await (const e of kv.list<Lesson>({ prefix: [LESSON_PREFIX] })) {
    if (e.value?.id) lessons.set(e.value.id, e.value);
  }
  if (cells.size > 0 || force) {
    LEARNING_CELLS.clear();
    for (const [k, v] of cells) LEARNING_CELLS.set(k, v);
  }
  if (armCells.size > 0 || force) {
    ARM_CELLS.clear();
    for (const [k, v] of armCells) ARM_CELLS.set(k, v);
  }
  ARM_DEFS.clear();
  for (const [k, v] of defs) ARM_DEFS.set(k, v);
  if (lessons.size > 0 || force) {
    LESSONS.clear();
    for (const [k, v] of lessons) LESSONS.set(k, v);
  }
  learnHydratedAt = Date.now();
  learnHydratedOnce = true;
}

export function hydrateLearning(force = false): Promise<void> {
  // Credential-fatal benches live in KV (engine/learning.ts writes them on
  // auth/credits/waf failures); rehydrating here keeps a redeploy from
  // re-probing known-dead keys at full volume.
  if (!learnHydratedOnce) void hydrateProviderFatal().catch((e: unknown) => console.error("provider-fatal hydrate:", e));
  const refresh = () => (learnRefresh ??= refreshLearning(force).finally(() => (learnRefresh = null)));
  if (force || !learnHydratedOnce) return refresh();
  if (Date.now() - learnHydratedAt >= operationalNumber("KONO_LEARNING_REFRESH_MS")) refresh().catch((e) => console.error("learning refresh:", e));
  return Promise.resolve();
}

let kappaCache = { at: 0, value: 8 };

export function learningKappa(): number {
  const now = Date.now();
  if (now - kappaCache.at < operationalNumber("KONO_LEARNING_REFRESH_MS")) return kappaCache.value;
  const samples = [...LEARNING_CELLS.values()]
    .filter((c) => c.scope === "global")
    .map((c) => ({ successes: c.rewardSum, trials: c.pulls }));
  kappaCache = { at: now, value: estimateShrinkageKappa(samples, 8) };
  return kappaCache.value;
}

let forgedHydratedAt = 0;

let forgedRefresh: Promise<void> | null = null;

async function refreshForgedTools(): Promise<void> {
  const fresh = new Map<string, ForgedToolDef>();
  // Explicit system scope: forged defs are global KV rows, read across
  // namespaces by the hydrator only. A legacy 2-part key is the shared
  // fallback; a 3-part key carries its namespace (the def's own
  // `namespace` field wins when present).
  for (const entry of await systemStore(kv).list<ForgedToolDef>([FORGED_TOOL_PREFIX])) {
    const def = entry.value;
    if (def && typeof def.name === "string" && typeof def.code === "string") {
      const ns = def.namespace ?? (entry.key.length >= 2 ? String(entry.key[0]) : "shared");
      fresh.set(forgedMapKey(ns, def.name), { ...def, ...(ns === "shared" ? {} : { namespace: ns }) });
    }
  }
  for (const name of [...FORGED_TOOLS.keys()]) {
    if (!fresh.has(name)) {
      const def = FORGED_TOOLS.get(name);
      FORGED_TOOLS.delete(name);
      if (def) unregisterTool(def.name, forgedNamespace(def));
    }
  }
  for (const def of fresh.values()) {
    const prev = FORGED_TOOLS.get(forgedMapKey(forgedNamespace(def), def.name));
    if (!prev || prev.updated_at !== def.updated_at) {
      try { registerForgedTool(def); } catch (e) {
        // Stale defs whose names later became reserved built-in aliases
        // (list_files/read_file/write_file) — or whose code no longer
        // compiles — can NEVER register. Purge them from KV with a
        // one-line warning instead of retrying (and dumping a stack
        // trace) on every hydration cycle forever.
        const reason = String((e as Error)?.message ?? e).split("\n")[0];
        console.warn(`forged tool "${def.name}" purged from KV (unregistrable): ${reason}`);
        await kv.delete(forgedKvKey(forgedNamespace(def), def.name)).catch(() => {});
      }
    }
  }
  forgedHydratedAt = Date.now();
}

export function hydrateForgedTools(force = false): Promise<void> {
  const refresh = () => (forgedRefresh ??= refreshForgedTools()
    .catch((e) => console.error("forged tool refresh:", e))
    .finally(() => { forgedRefresh = null; }));
  // Gate on the periodic interval only: the old size===0 shortcut
  // re-refreshed (and re-failed) on every call whenever no forged tool
  // was registered — e.g. a process whose only defs were purged above.
  if (force || Date.now() - forgedHydratedAt >= operationalNumber("KONO_FORGED_REFRESH_MS")) return refresh();
  return Promise.resolve();
}

let imageBlockHydrated = 0;

export async function hydrateImageBlocks(): Promise<void> {
  if (Date.now() - imageBlockHydrated < 60_000) return;
  imageBlockHydrated = Date.now();
  IMAGE_BLOCKED.clear();
  for await (const e of kv.list({ prefix: [IMAGE_BLOCK_KV] })) IMAGE_BLOCKED.add(String(e.key[1]));
}
