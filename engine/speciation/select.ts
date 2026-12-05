import type { ForgedToolDef } from "../../types.ts";
import { FORGED_TOOLS, TOOL_SKILLS, kv } from "../../state.ts";
import { normalizeToolName, skillSummary } from "../../tools.ts";
import type { ToolSkillSummary } from "../../tools.ts";
import type { ToolLineage, ToolVariantDef } from "./types.ts";
import { LINEAGES, VARIANTS, getLineage, hydrateSpeciation, saveLineage, saveVariant, speciationConfig, speciationEnabled } from "./store.ts";
import type { SpeciationConfig } from "./store.ts";
import { variantSkillSummary } from "./dispatch.ts";
import { runGauntlet } from "./gauntlet.ts";

// ---------------------------------------------------------------------------
// Selection: promotion + retirement on measured evidence
// ---------------------------------------------------------------------------

/** Pure decision — the testable heart of selection. A challenger promotes
 *  only on enough calls, a strictly better Wilson floor, and no material
 *  latency regression. */
export function promotionDecision(
  champ: ToolSkillSummary,
  can: ToolSkillSummary,
  cfg: SpeciationConfig = speciationConfig(),
): { promote: boolean; reason: string } {
  if (can.calls < cfg.minCallsPromote) return { promote: false, reason: `insufficient evidence (${can.calls}/${cfg.minCallsPromote} calls)` };
  if (can.competence <= champ.competence) return { promote: false, reason: `competence ${can.competence} does not beat champion ${champ.competence}` };
  if (champ.calls >= cfg.minCallsPromote && can.p95_ms > champ.p95_ms * 1.25) {
    return { promote: false, reason: `latency regression (p95 ${can.p95_ms}ms vs champion ${champ.p95_ms}ms)` };
  }
  return { promote: true, reason: `competence ${can.competence} > champion ${champ.competence} on ${can.calls} calls` };
}

async function applyPromotion(lin: ToolLineage, winner: ToolVariantDef): Promise<void> {
  const { registerForgedTool } = await import("../mesh.ts");
  const oldChamp = VARIANTS.get(lin.champion);
  if (oldChamp && oldChamp.variant_id !== winner.variant_id && oldChamp.status === "champion") {
    oldChamp.status = "canary"; // the deposed champion can win its seat back
    await saveVariant(oldChamp);
  }
  winner.status = "champion";
  await saveVariant(winner);
  const def: ForgedToolDef = {
    name: winner.name,
    description: winner.description,
    parameters: winner.parameters,
    kind: winner.kind,
    code: winner.code,
    deterministic: winner.deterministic,
    admin: winner.admin,
    timeout_ms: winner.timeout_ms,
    created_at: winner.created_at,
    updated_at: Date.now(),
  };
  await kv.set(["mesh_forged_tools_v1", winner.name], def);
  FORGED_TOOLS.set(winner.name, def);
  registerForgedTool(def);
  lin.champion = winner.variant_id;
  await saveLineage(lin);
}

/** Evaluate one tool's population: retire proven losers, promote a proven
 *  winner. Returns human-readable actions taken. */
export async function evaluateLineage(nameRaw: string): Promise<string[]> {
  const actions: string[] = [];
  if (!speciationEnabled()) return actions;
  await hydrateSpeciation();
  const name = normalizeToolName(nameRaw);
  const lin = LINEAGES.get(name);
  if (!lin) return actions;
  const cfg = speciationConfig();
  const champDef = VARIANTS.get(lin.champion);
  if (!champDef) return actions;
  const champSummary = variantSkillSummary(lin.champion);
  // A fresh champion has no variant-keyed record yet; fall back to the
  // canonical tool record so a proven champion is not judged as a novice.
  const canonRec = TOOL_SKILLS.get(name);
  const champEffective = champSummary.calls > 0 || !canonRec ? champSummary : skillSummary(canonRec, Date.now());
  for (const id of [...lin.variants]) {
    const v = VARIANTS.get(id);
    if (!v || v.status !== "canary") continue;
    const s = variantSkillSummary(id);
    if (s.calls >= cfg.retireCalls && s.competence < champEffective.competence * 0.85) {
      v.status = "retired";
      await saveVariant(v);
      actions.push(`${name}: retired ${id} (competence ${s.competence} after ${s.calls} calls)`);
      continue;
    }
    const decision = promotionDecision(champEffective, s, cfg);
    if (decision.promote) {
      await applyPromotion(lin, v);
      actions.push(`${name}: promoted ${id} (${decision.reason})`);
      break; // one promotion per evaluation; the new champion resets the field
    }
  }
  return actions;
}

/** Manual promotion (admin): gauntlet first for shadows, thresholds waived. */
export async function promoteVariantManual(nameRaw: string, variantId: string): Promise<{ ok: boolean; message: string }> {
  await hydrateSpeciation();
  const name = normalizeToolName(nameRaw);
  const lin = LINEAGES.get(name);
  const v = VARIANTS.get(variantId);
  if (!lin || !v || v.name !== name) return { ok: false, message: "variant not found" };
  if (v.status === "champion") return { ok: false, message: "already champion" };
  if (v.status === "shadow") {
    const parent = VARIANTS.get(lin.champion) ?? null;
    const g = await runGauntlet(v, parent);
    if (!g.pass) return { ok: false, message: `gauntlet failed: ${g.notes.join("; ")}` };
  }
  if (v.status === "retired") return { ok: false, message: "retired variants cannot promote" };
  await applyPromotion(lin, v);
  return { ok: true, message: `promoted ${variantId}` };
}

export async function retireVariantById(nameRaw: string, variantId: string): Promise<boolean> {
  await hydrateSpeciation();
  const name = normalizeToolName(nameRaw);
  const lin = LINEAGES.get(name);
  const v = VARIANTS.get(variantId);
  if (!lin || !v || v.name !== name || v.status === "champion") return false;
  v.status = "retired";
  await saveVariant(v);
  return true;
}

export async function setPin(nameRaw: string, pinned: boolean): Promise<boolean> {
  const lin = await getLineage(nameRaw);
  if (!lin) return false;
  lin.pinned = pinned;
  await saveLineage(lin);
  return true;
}
