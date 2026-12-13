import { operationalNumber } from "../operational-settings.ts";
import type { Json } from "../../types.ts";
import { kv } from "../../state.ts";
import { emptyToolSkill, observeToolSkill, skillSummary } from "../../tools.ts";
import type { ToolContext, ToolSkillRecord, ToolSkillSummary } from "../../tools.ts";
import { errText } from "../../util.ts";
import { isPlainObject } from "../../tools-text.ts";
import { parseToolArguments } from "../../tool-plane/args.ts";
import { compileForgedRun } from "../mesh.ts";
import type { ToolVariantDef } from "./types.ts";
import { normalizeNamespace, SHARED_NAMESPACE } from "../../toolbox/store.ts";
import { COMPILED, LINEAGES, VARIANTS, VARIANT_SKILLS, VARIANT_SKILL_PREFIX, hydrateSpeciation, lineageKey, lineageKvKey, speciationConfig, speciationEnabled, variantSkillKey } from "./store.ts";

// ---------------------------------------------------------------------------
// Per-variant skill records (own store: canonical totals never double-count)
// ---------------------------------------------------------------------------

/** KV key for a variant skill record: namespaced, or the legacy global key
 *  for the shared fallback (never migrated, never rewritten). */
export function variantSkillKvKey(namespace: string | undefined, variantId: string): string[] {
  const ns = normalizeNamespace(namespace);
  return ns === SHARED_NAMESPACE ? [VARIANT_SKILL_PREFIX, variantId] : [VARIANT_SKILL_PREFIX, ns, variantId];
}

async function atomicVariantSkill(
  variantId: string,
  mutator: (current: ToolSkillRecord) => ToolSkillRecord,
  maxRetries = 3,
  namespace: string = SHARED_NAMESPACE,
): Promise<void> {
  const ns = normalizeNamespace(namespace);
  const key = variantSkillKvKey(ns, variantId);
  const mapKey = variantSkillKey(ns, variantId);
  const now = Date.now();
  const seeded = VARIANT_SKILLS.get(mapKey) ?? VARIANT_SKILLS.get(variantId) ?? emptyToolSkill(variantId, now);
  VARIANT_SKILLS.set(mapKey, mutator(seeded));
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const entry = await kv.get<ToolSkillRecord>(key);
    const updated = mutator(entry.value ?? emptyToolSkill(variantId, now));
    const res = await kv.atomic().set(key, updated).commit();
    if (res.ok) { VARIANT_SKILLS.set(mapKey, updated); return; }
    await new Promise((r) => setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")));
  }
}

export async function recordVariantObservation(
  variantId: string,
  obs: { ok: boolean; ms: number; error?: string | null; code?: string | null },
  namespace: string = SHARED_NAMESPACE,
): Promise<void> {
  try {
    await atomicVariantSkill(variantId, (rec) =>
      observeToolSkill(rec, { ok: obs.ok, ms: obs.ms, error: obs.ok ? null : obs.error ?? null, code: obs.ok ? null : obs.code ?? null }, Date.now()), 3, namespace);
  } catch (err) {
    console.error("[speciation] variant skill update failed:", err);
  }
}

export function variantSkillSummary(variantId: string, now = Date.now(), namespace: string = SHARED_NAMESPACE): ToolSkillSummary {
  const rec = VARIANT_SKILLS.get(variantSkillKey(namespace, variantId)) ?? VARIANT_SKILLS.get(variantId) ?? emptyToolSkill(variantId, now);
  return skillSummary(rec, now);
}

// ---------------------------------------------------------------------------
// Dispatch: variant selection + execution (called from the forge wrapper)
// ---------------------------------------------------------------------------

/** Arg-key sampler: records which argument *shapes* a tool is called with
 *  (sorted key names only — never values). Persisted lazily by the cycle. */
export function sampleArgPattern(name: string, args: Json, namespace: string = SHARED_NAMESPACE): void {
  const lin = LINEAGES.get(lineageKey(namespace, name));
  if (!lin) return;
  const shape = Object.keys(args ?? {}).sort().join(",");
  lin.arg_patterns = lin.arg_patterns ?? {};
  lin.arg_patterns[shape] = Math.min(1_000_000, (lin.arg_patterns[shape] ?? 0) + 1);
  const total = Object.values(lin.arg_patterns).reduce((a, b) => a + b, 0);
  if (total % 50 === 0) void kv.set(lineageKvKey(namespace, name), lin).catch(() => undefined);
}

/** Pick a non-champion variant for this call, or null to run the champion.
 *  Synchronous by design: the plane cannot stall on evolution bookkeeping.
 *  The champion floor is a guaranteed share; the rest is Thompson-split
 *  among canaries on their measured posteriors. */
export function pickVariant(name: string, locals: Json | undefined, namespace: string = SHARED_NAMESPACE): ToolVariantDef | null {
  if (!speciationEnabled()) return null;
  void hydrateSpeciation();
  const ns = normalizeNamespace(namespace);
  const lin = LINEAGES.get(lineageKey(ns, name));
  if (!lin || lin.disabled || lin.pinned) return null;
  const pin = locals?.tool_variant;
  if (typeof pin === "string") {
    const pinned = VARIANTS.get(pin);
    if (pinned && pinned.name === name && pinned.status !== "retired") return pinned;
  }
  const canaries = lin.variants
    .map((id) => VARIANTS.get(id))
    .filter((v): v is ToolVariantDef => !!v && v.status === "canary");
  if (canaries.length === 0) return null;
  const cfg = speciationConfig();
  if (Math.random() < cfg.championFloor) return null;
  const now = Date.now();
  let best: ToolVariantDef | null = null;
  let bestDraw = -1;
  for (const v of canaries) {
    const rec = VARIANT_SKILLS.get(variantSkillKey(ns, v.variant_id)) ?? VARIANT_SKILLS.get(v.variant_id);
    // No evidence yet: optimistic prior so fresh canaries get explored.
    const draw = rec && rec.calls > 0 ? skillSummary(rec, now).competence_draw : 0.55 + Math.random() * 0.1;
    if (draw > bestDraw) { bestDraw = draw; best = v; }
  }
  return best;
}

function compiledFor(def: ToolVariantDef): (args: Json, ctx: ToolContext) => Promise<unknown> {
  let run = COMPILED.get(def.variant_id);
  if (!run) {
    // Variants run through the same sandboxed api as the champion, scoped
    // to the tool they belong to — never the raw shared KV/fetch.
    run = compileForgedRun(def.code, def.name);
    COMPILED.set(def.variant_id, run);
  }
  return run;
}

/** Execute a picked variant and record the outcome on *its* skill record.
 *  Errors propagate exactly like a champion error — the plane's handling
 *  (deadlines, error codes, canonical skill record) is untouched.
 *
 *  The variant runs through the same mechanics as the champion path
 *  (tool-plane/execute.ts), not raw: arguments are validated against the
 *  variant's own parameters with the same repair ladder, the variant's own
 *  timeout_ms is enforced (never beyond the outer ctx deadline), and
 *  failures are recorded with their real code (INVALID_ARGUMENTS / TIMEOUT /
 *  TOOL_ERROR) so the evolution cycle can retire bad variants. The
 *  variant's skill record follows the executing namespace. */
export async function runVariantExecution(def: ToolVariantDef, args: Json, ctx: ToolContext): Promise<unknown> {
  const t0 = performance.now();
  const ns = normalizeNamespace(ctx.caps?.namespace);
  const ms = () => Math.max(0, Math.round(performance.now() - t0));
  // A variant declares its own contract: validate with the same ladder the
  // champion path uses, so a variant that cannot accept the call fails fast
  // instead of running on undeclared inputs.
  const parsed = parseToolArguments(args, def.parameters ?? true, { coerce: true });
  if (!parsed.ok || !isPlainObject(parsed.value)) {
    const error = parsed.error ?? "invalid arguments";
    void recordVariantObservation(def.variant_id, { ok: false, ms: ms(), error: error.slice(0, 200), code: "INVALID_ARGUMENTS" }, ns);
    throw new Error(`INVALID_ARGUMENTS: variant ${def.variant_id} (${def.name}): ${error}`);
  }
  const validated = parsed.value as Json;
  // The variant's own timeout, bounded by the outer deadline: a slow canary
  // can no longer burn the whole tool timeout, and it can never extend the
  // run past the deadline the caller already set.
  const remainingOuter = Math.max(0, ctx.deadlineMs - performance.now());
  const budgetMs = def.timeout_ms !== undefined
    ? Math.min(Math.max(1, Math.round(def.timeout_ms)), remainingOuter)
    : remainingOuter;
  const ctrl = new AbortController();
  const onOuter = () => ctrl.abort(ctx.signal.reason ?? new Error("ABORTED"));
  ctx.signal.addEventListener("abort", onOuter, { once: true });
  if (ctx.signal.aborted) onOuter();
  const deadline = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(ctrl.signal.reason ?? new Error("TOOL_TIMEOUT"));
    ctrl.signal.addEventListener("abort", abort, { once: true });
    if (ctrl.signal.aborted) abort();
  });
  const timer = setTimeout(
    () => ctrl.abort(new Error(`TOOL_TIMEOUT: variant ${def.variant_id} exceeded ${Math.max(1, Math.round(budgetMs))}ms`)),
    Math.max(1, Math.round(budgetMs)),
  );
  try {
    const result = await Promise.race([
      deadline,
      compiledFor(def)(validated, { ...ctx, signal: ctrl.signal, deadlineMs: performance.now() + budgetMs }),
    ]);
    void recordVariantObservation(def.variant_id, { ok: true, ms: ms() }, ns);
    return result;
  } catch (err) {
    const timedOut = ctrl.signal.aborted &&
      /TOOL_TIMEOUT/.test(err instanceof Error ? err.message : String(err)) &&
      !(err instanceof Error && /ABORTED|CLIENT_DISCONNECTED/i.test(err.message));
    const code = timedOut ? "TIMEOUT" : "TOOL_ERROR";
    void recordVariantObservation(def.variant_id, {
      ok: false,
      ms: ms(),
      error: errText(err).slice(0, 200),
      code,
    }, ns);
    throw err;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onOuter);
  }
}
