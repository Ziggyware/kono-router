import type { Json } from "../../types.ts";
import { FORGED_TOOLS, kv } from "../../state.ts";
import type { ToolContext } from "../../tools.ts";
import { errText } from "../../util.ts";
import { compileForgedRun, validateForgedDef } from "../mesh.ts";
import type { ProbeCase, ToolVariantDef } from "./types.ts";
import { LINEAGES, VARIANTS, ensureLineage, hydrateSpeciation, saveLineage, saveVariant, speciationConfig } from "./store.ts";

// ---------------------------------------------------------------------------
// The gauntlet — candidate admission. Effect assertions, not "didn't throw":
// a variant that succeeds by doing less must fail here, not win.
// ---------------------------------------------------------------------------

export interface GauntletResult { pass: boolean; notes: string[] }

function probeCtx(deadlineMs: number): ToolContext {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("PROBE_TIMEOUT")), deadlineMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  // Raw kv handle on purpose: compileForgedRun scopes it to
  // `t:speciation-probe:forged:<tool>` before any probe code can touch it.
  return {
    signal: ctrl.signal,
    now: Date.now(),
    deadlineMs: performance.now() + deadlineMs,
    locals: {},
    caps: { kv: kv as never, namespace: "speciation-probe" },
    event: undefined,
  } as ToolContext;
}

function resultPathValue(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const part of path.split(".").filter(Boolean)) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else return undefined;
  }
  return cur;
}

async function runProbe(run: (args: Json, ctx: ToolContext) => Promise<unknown>, probe: ProbeCase, deadlineMs: number): Promise<string | null> {
  const t0 = performance.now();
  let result: unknown;
  let threw: string | null = null;
  try {
    result = await run(probe.args, probeCtx(deadlineMs));
  } catch (err) {
    threw = errText(err).slice(0, 160);
  }
  const ms = performance.now() - t0;
  if (probe.expect.ok && threw) return `expected success, threw: ${threw}`;
  if (!probe.expect.ok && !threw) return "expected failure, but the call succeeded";
  if (threw) return null;
  if (probe.expect.max_ms !== undefined && ms > probe.expect.max_ms) return `probe took ${Math.round(ms)}ms > max_ms ${probe.expect.max_ms}`;
  if (probe.expect.result_includes !== undefined) {
    const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
    if (!text.includes(probe.expect.result_includes)) return `result does not include ${JSON.stringify(probe.expect.result_includes)}`;
  }
  if (probe.expect.result_path !== undefined && resultPathValue(result, probe.expect.result_path) === undefined) {
    return `result path ${probe.expect.result_path} is missing`;
  }
  return null;
}

export async function runGauntlet(candidate: ToolVariantDef, parent: ToolVariantDef | null): Promise<GauntletResult> {
  const notes: string[] = [];
  try {
    validateForgedDef({
      name: candidate.name,
      description: candidate.description,
      parameters: candidate.parameters,
      code: candidate.code,
      kind: candidate.kind,
      deterministic: candidate.deterministic,
      admin: candidate.admin,
      timeout_ms: candidate.timeout_ms,
    });
  } catch (err) {
    return { pass: false, notes: [`static gate: ${errText(err).slice(0, 200)}`] };
  }
  const probes = candidate.probes.length > 0 ? candidate.probes : parent?.probes ?? [];
  if (probes.length === 0) {
    return { pass: false, notes: ["no probes: a variant that cannot prove an effect cannot take live traffic"] };
  }
  const cfg = speciationConfig();
  // Probes run through the same sandboxed api as live tools, scoped to the
  // candidate's tool under the probe namespace — a probe can never read or
  // poison the live tool's state, or phone home to a private host.
  const run = compileForgedRun(candidate.code, candidate.name);
  for (const [i, probe] of probes.slice(0, 10).entries()) {
    const failure = await runProbe(run, probe, cfg.probeDeadlineMs);
    if (failure) return { pass: false, notes: [`probe ${i}: ${failure}`] };
  }
  notes.push(`${Math.min(probes.length, 10)} probes passed`);
  // Differential note: if the parent *fails* a probe the candidate passes,
  // that is an improvement signal worth recording (not a rejection).
  if (parent && (candidate.operator === "rewrite" || candidate.operator === "harden")) {
    try {
      const parentRun = compileForgedRun(parent.code, parent.name);
      for (const probe of probes.slice(0, 10)) {
        const failure = await runProbe(parentRun, probe, cfg.probeDeadlineMs);
        if (failure) { notes.push(`differential: parent fails a probe the candidate passes (${failure})`); break; }
      }
    } catch { /* a parent that no longer compiles is its own signal; ignore */ }
  }
  return { pass: true, notes };
}

/** Gauntlet + persist. Passing candidates enter as canaries; failures stay
 *  shadow with the reason recorded on the def. */
export async function admitVariant(candidate: ToolVariantDef): Promise<GauntletResult> {
  await hydrateSpeciation();
  const lin = LINEAGES.get(candidate.name) ?? await ensureLineage(FORGED_TOOLS.get(candidate.name) ?? (() => { throw new Error(`unknown forged tool ${candidate.name}`); })());
  const parent = VARIANTS.get(candidate.parent_id ?? "") ?? VARIANTS.get(lin.champion) ?? null;
  const result = await runGauntlet(candidate, parent);
  candidate.status = result.pass ? "canary" : "shadow";
  candidate.gauntlet_note = result.notes.join("; ").slice(0, 500);
  if (!lin.variants.includes(candidate.variant_id)) lin.variants.push(candidate.variant_id);
  await saveVariant(candidate);
  await saveLineage(lin);
  return result;
}
