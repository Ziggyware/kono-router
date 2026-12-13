import type { ForgedToolDef } from "../../types.ts";
import { FORGED_TOOLS, kv } from "../../state.ts";
import { FORGED_TOOL_PREFIX } from "../../constants.ts";
import { normalizeToolName, skillSummary } from "../../tools.ts";
import type { ToolSkillSummary } from "../../tools.ts";
import type { ToolLineage, ToolVariantDef } from "./types.ts";
import { LINEAGES, VARIANTS, getLineage, hydrateSpeciation, lineageKey, saveLineage, saveVariant, speciationConfig, speciationEnabled } from "./store.ts";
import type { SpeciationConfig } from "./store.ts";
import { getToolSkillRecord } from "../dispatch/skills.ts";
import { normalizeNamespace, SHARED_NAMESPACE } from "../../toolbox/store.ts";
import { variantSkillSummary } from "./dispatch.ts";
import { runGauntlet } from "./gauntlet.ts";

/** Namespace a lineage belongs to, from its map key (bare name = shared).
 *  Lineages carry no namespace field; the key is the record. */
export function lineageNamespace(lin: ToolLineage): string {
  for (const [key, value] of LINEAGES) {
    if (value === lin) {
      const sep = key.indexOf("\0");
      return sep === -1 ? SHARED_NAMESPACE : key.slice(0, sep);
    }
  }
  return SHARED_NAMESPACE;
}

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

async function applyPromotion(lin: ToolLineage, winner: ToolVariantDef, namespace: string = SHARED_NAMESPACE): Promise<void> {
  const { registerForgedTool } = await import("../mesh.ts");
  const ns = normalizeNamespace(namespace);
  const oldChamp = VARIANTS.get(lin.champion);
  if (oldChamp && oldChamp.variant_id !== winner.variant_id && oldChamp.status === "champion") {
    oldChamp.status = "canary"; // the deposed champion can win its seat back
    await saveVariant(oldChamp, ns);
  }
  winner.status = "champion";
  await saveVariant(winner, ns);
  const def: ForgedToolDef = {
    name: winner.name,
    description: winner.description,
    parameters: winner.parameters,
    kind: winner.kind,
    code: winner.code,
    deterministic: winner.deterministic,
    admin: winner.admin,
    timeout_ms: winner.timeout_ms,
    ...(ns !== SHARED_NAMESPACE ? { namespace: ns } : {}),
    created_at: winner.created_at,
    updated_at: Date.now(),
  };
  // Namespaced def key; the shared fallback keeps its legacy global key.
  await kv.set(ns === SHARED_NAMESPACE ? [FORGED_TOOL_PREFIX, winner.name] : [FORGED_TOOL_PREFIX, ns, winner.name], def);
  FORGED_TOOLS.set(ns === SHARED_NAMESPACE ? winner.name : `${ns}\0${winner.name}`, def);
  registerForgedTool(def);
  lin.champion = winner.variant_id;
  await saveLineage(lin, ns);
}

/** Evaluate one tool's population: retire proven losers, promote a proven
 *  winner. Returns human-readable actions taken. */
export async function evaluateLineage(nameRaw: string, namespace: string = SHARED_NAMESPACE): Promise<string[]> {
  const actions: string[] = [];
  if (!speciationEnabled()) return actions;
  await hydrateSpeciation();
  const ns = normalizeNamespace(namespace);
  const name = normalizeToolName(nameRaw);
  const lin = LINEAGES.get(lineageKey(ns, name));
  if (!lin) return actions;
  const cfg = speciationConfig();
  const champDef = VARIANTS.get(lin.champion);
  if (!champDef) return actions;
  const champSummary = variantSkillSummary(lin.champion, Date.now(), ns);
  // A fresh champion has no variant-keyed record yet; fall back to the
  // canonical tool record so a proven champion is not judged as a novice.
  const canonRec = getToolSkillRecord(ns, name);
  const champEffective = champSummary.calls > 0 || !canonRec ? champSummary : skillSummary(canonRec, Date.now());
  for (const id of [...lin.variants]) {
    const v = VARIANTS.get(id);
    if (!v || v.status !== "canary") continue;
    const s = variantSkillSummary(id, Date.now(), ns);
    if (s.calls >= cfg.retireCalls && s.competence < champEffective.competence * 0.85) {
      v.status = "retired";
      await saveVariant(v, ns);
      actions.push(`${name}: retired ${id} (competence ${s.competence} after ${s.calls} calls)`);
      continue;
    }
    const decision = promotionDecision(champEffective, s, cfg);
    if (decision.promote) {
      await applyPromotion(lin, v, ns);
      actions.push(`${name}: promoted ${id} (${decision.reason})`);
      break; // one promotion per evaluation; the new champion resets the field
    }
  }
  return actions;
}

/** Manual promotion (admin): gauntlet first for shadows, thresholds waived. */
export async function promoteVariantManual(nameRaw: string, variantId: string, namespace: string = SHARED_NAMESPACE): Promise<{ ok: boolean; message: string }> {
  await hydrateSpeciation();
  const ns = normalizeNamespace(namespace);
  const name = normalizeToolName(nameRaw);
  const lin = LINEAGES.get(lineageKey(ns, name));
  const v = VARIANTS.get(variantId);
  if (!lin || !v || v.name !== name) return { ok: false, message: "variant not found" };
  if (v.status === "champion") return { ok: false, message: "already champion" };
  if (v.status === "shadow") {
    const parent = VARIANTS.get(lin.champion) ?? null;
    const g = await runGauntlet(v, parent);
    if (!g.pass) return { ok: false, message: `gauntlet failed: ${g.notes.join("; ")}` };
  }
  if (v.status === "retired") return { ok: false, message: "retired variants cannot promote" };
  await applyPromotion(lin, v, ns);
  return { ok: true, message: `promoted ${variantId}` };
}

export async function retireVariantById(nameRaw: string, variantId: string, namespace: string = SHARED_NAMESPACE): Promise<boolean> {
  await hydrateSpeciation();
  const ns = normalizeNamespace(namespace);
  const name = normalizeToolName(nameRaw);
  const lin = LINEAGES.get(lineageKey(ns, name));
  const v = VARIANTS.get(variantId);
  if (!lin || !v || v.name !== name || v.status === "champion") return false;
  v.status = "retired";
  await saveVariant(v, ns);
  return true;
}

export async function setPin(nameRaw: string, pinned: boolean, namespace: string = SHARED_NAMESPACE): Promise<boolean> {
  const lin = await getLineage(nameRaw, namespace);
  if (!lin) return false;
  lin.pinned = pinned;
  await saveLineage(lin, namespace);
  return true;
}
