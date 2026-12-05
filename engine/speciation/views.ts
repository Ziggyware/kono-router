import { hydrateForgedTools } from "../../hydrate.ts";
import type { Json } from "../../types.ts";
import { FORGED_TOOLS, TOOL_SKILLS, kv } from "../../state.ts";
import { normalizeToolName, skillSummary } from "../../tools.ts";
import type { EvolutionReport, ToolVariantDef } from "./types.ts";
import { EVOLUTION_PREFIX, LINEAGES, VARIANTS, ensureLineage, hydrateSpeciation, saveLineage, speciationConfig, speciationEnabled } from "./store.ts";
import { variantSkillSummary } from "./dispatch.ts";
import { admitVariant } from "./gauntlet.ts";
import { hardenVariant, paramVariant, rewriteVariant, specializeShape, specializeVariant } from "./operators.ts";
import { evaluateLineage } from "./select.ts";

// ---------------------------------------------------------------------------
// Views (routes + the tool_lineage meta-tool read these)
// ---------------------------------------------------------------------------

export async function lineageView(nameRaw: string, includeCode = false): Promise<Json | null> {
  await hydrateSpeciation();
  const name = normalizeToolName(nameRaw);
  const lin = LINEAGES.get(name);
  if (!lin) return null;
  const now = Date.now();
  return {
    name,
    champion: lin.champion,
    pinned: lin.pinned,
    disabled: lin.disabled ?? false,
    arg_patterns: lin.arg_patterns ?? {},
    variants: lin.variants.map((id) => {
      const v = VARIANTS.get(id);
      if (!v) return { variant_id: id, missing: true };
      const s = variantSkillSummary(id, now);
      return {
        variant_id: id,
        parent_id: v.parent_id,
        generation: v.generation,
        operator: v.operator,
        origin: v.origin,
        status: v.status,
        description: v.description,
        timeout_ms: v.timeout_ms ?? null,
        probes: v.probes.length,
        gauntlet_note: v.gauntlet_note ?? null,
        skill: { calls: s.calls, errors: s.errors, success_rate: s.success_rate, competence: s.competence, p50_ms: s.p50_ms, p95_ms: s.p95_ms, top_errors: s.top_errors },
        ...(includeCode ? { code: v.code } : { code_bytes: v.code.length }),
        created_at: v.created_at,
        updated_at: v.updated_at,
      };
    }),
  };
}

export async function speciationOverview(): Promise<Json> {
  await hydrateSpeciation();
  const reports: EvolutionReport[] = [];
  for await (const entry of kv.list<EvolutionReport>({ prefix: [EVOLUTION_PREFIX] })) {
    if (entry.value) reports.push(entry.value);
  }
  reports.sort((a, b) => b.at - a.at);
  return {
    enabled: speciationEnabled(),
    config: speciationConfig() as unknown as Json,
    tools: [...LINEAGES.values()].map((lin) => ({
      name: lin.name,
      champion: lin.champion,
      pinned: lin.pinned,
      variants: lin.variants.map((id) => ({ variant_id: id, status: VARIANTS.get(id)?.status ?? "missing" })),
    })),
    recent_cycles: reports.slice(0, 5),
  };
}

// ---------------------------------------------------------------------------
// The evolution cycle
// ---------------------------------------------------------------------------

function selectTargets(budget: number): string[] {
  const now = Date.now();
  const scored: Array<{ name: string; score: number }> = [];
  for (const def of FORGED_TOOLS.values()) {
    if (def.admin) continue;
    const rec = TOOL_SKILLS.get(def.name);
    if (!rec) continue;
    const s = skillSummary(rec, now);
    if (s.calls < 30) continue;
    // Worst competence first; high-traffic slow tools next. Lower = needier.
    const score = s.competence * 1000 - Math.min(500, s.calls / 10) + (s.p95_ms > 3000 ? -100 : 0);
    scored.push({ name: def.name, score });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, budget).map((t) => t.name);
}

export async function runEvolutionCycle(opts: { toolName?: string; budget?: number } = {}): Promise<EvolutionReport> {
  const at = Date.now();
  const cfg = speciationConfig();
  const report: EvolutionReport = { at, targets: [], actions: [], mutations: 0 };
  if (!cfg.enabled) { report.actions.push("speciation disabled (KONO_SPECIATION=off)"); return report; }
  await hydrateForgedTools().catch(() => undefined);
  await hydrateSpeciation();
  const budget = opts.budget ?? cfg.cycleBudget;
  const targets = opts.toolName ? [normalizeToolName(opts.toolName)] : selectTargets(budget);
  report.targets = targets;
  for (const name of targets) {
    if (report.mutations >= budget) break;
    const def = FORGED_TOOLS.get(name);
    if (!def || def.admin) { report.actions.push(`${name}: skipped (not a forged tool or admin)`); continue; }
    const lin = await ensureLineage(def);
    if (lin.pinned || lin.disabled) { report.actions.push(`${name}: skipped (pinned/disabled)`); continue; }
    report.actions.push(...await evaluateLineage(name));
    const liveCount = lin.variants.filter((id) => { const s = VARIANTS.get(id)?.status; return s === "champion" || s === "canary"; }).length;
    if (liveCount >= cfg.maxVariants) { report.actions.push(`${name}: population at cap (${liveCount}/${cfg.maxVariants})`); continue; }
    const champ = VARIANTS.get(lin.champion);
    if (!champ) continue;
    // Operator choice: harden when the champion's failures look transient,
    // param when its timeout is untested/mismatched, rewrite otherwise —
    // rewrite is also the only cold-start operator (it brings its own probes).
    const champSummary = variantSkillSummary(lin.champion);
    const transientish = champSummary.top_errors.some((e) => /TIMEOUT|TOOL_ERROR/i.test(e.code)) && champ.probes.length > 0;
    let candidate: ToolVariantDef | null = null;
    if (transientish) candidate = hardenVariant(champ);
    if (!candidate && champ.probes.length > 0) candidate = paramVariant(champ);
    // specialize rides the arg-pattern telemetry: when one argument shape
    // dominates and no specialize variant is already in play, aim the
    // mutator at that shape before spending it on a generic rewrite.
    if (!candidate && specializeShape(lin) &&
      !lin.variants.some((id) => { const v = VARIANTS.get(id); return v && v.operator === "specialize" && v.status !== "retired"; })) {
      candidate = await specializeVariant(champ, lin);
    }
    if (!candidate) candidate = await rewriteVariant(champ);
    if (!candidate) { report.actions.push(`${name}: no candidate produced (mutator unavailable or operator no-op)`); continue; }
    const result = await admitVariant(candidate);
    report.mutations++;
    report.actions.push(`${name}: ${candidate.operator} variant ${candidate.variant_id} ${result.pass ? "admitted as canary" : `held in shadow (${result.notes.join("; ")})`}`);
    // Persist any arg-pattern samples gathered since the last cycle.
    await saveLineage(lin);
  }
  await kv.set([EVOLUTION_PREFIX, String(at)], report).catch(() => undefined);
  return report;
}
