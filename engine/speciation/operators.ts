import { operationalNumber } from "../operational-settings.ts";
import type { Json } from "../../types.ts";
import { TOOL_SKILLS, honoApp } from "../../state.ts";
import { skillSummary } from "../../tools.ts";
import type { ProbeCase, ToolLineage, ToolVariantDef, VariantOperator } from "./types.ts";
import { speciationConfig, variantIdFor } from "./store.ts";
import { variantSkillSummary } from "./dispatch.ts";

// ---------------------------------------------------------------------------
// Variation operators
// ---------------------------------------------------------------------------

function baseVariant(parent: ToolVariantDef, operator: VariantOperator, fields: Partial<ToolVariantDef>): ToolVariantDef {
  const now = Date.now();
  return {
    name: parent.name,
    variant_id: variantIdFor(parent.name, parent.generation + 1),
    parent_id: parent.variant_id,
    generation: parent.generation + 1,
    operator,
    origin: "evolution",
    status: "shadow",
    description: parent.description,
    parameters: parent.parameters,
    code: parent.code,
    kind: parent.kind,
    deterministic: parent.deterministic,
    admin: parent.admin,
    timeout_ms: parent.timeout_ms,
    probes: parent.probes,
    created_at: now,
    updated_at: now,
    ...fields,
  };
}

/** harden: wrap the parent body in a deterministic shell — one retry on
 *  transient errors, oversized string results clamped. Pure template. */
export function hardenVariant(parent: ToolVariantDef): ToolVariantDef | null {
  const code = [
    "const __parentRun = async (args, api) => {",
    parent.code,
    "};",
    "const __transient = (e) => /timeout|rate.?limit|temporar|network|econn|fetch failed|overloaded|503|502/i.test(String((e && e.message) || e));",
    "let __lastErr;",
    "for (let __i = 0; __i < 2; __i++) {",
    "  try {",
    "    const __r = await __parentRun(args, api);",
    "    const __s = typeof __r === 'string' ? __r : null;",
    "    if (__s && __s.length > 60000) return __s.slice(0, 60000) + '…[clamped by harden variant]';",
    "    return __r;",
    "  } catch (e) { __lastErr = e; if (!__transient(e) || __i === 1) throw e; }",
    "}",
    "throw __lastErr;",
  ].join("\n");
  if (code.length > 16_384) return null;
  return baseVariant(parent, "harden", { code });
}

/** The specialize operator's fuel, made legible: the dominant argument shape
 *  of a lineage, when the sampled patterns prove one shape dominates. Pure —
 *  eligibility is ≥20 samples, ≥2 distinct shapes, dominant share ≥50%. */
export function specializeShape(lin: ToolLineage): { shape: string; keys: string[]; share: number; total: number } | null {
  const patterns = lin.arg_patterns ?? {};
  const entries = Object.entries(patterns);
  const total = entries.reduce((a, [, n]) => a + n, 0);
  if (total < 20 || entries.length < 2) return null;
  entries.sort((a, b) => b[1] - a[1]);
  const [shape, count] = entries[0];
  const share = count / total;
  if (share < 0.5) return null;
  return { shape, keys: shape ? shape.split(",") : [], share, total };
}

/** specialize: a model rewrites the body around the *measured* dominant
 *  argument shape — a direct fast path for the shape most callers actually
 *  send, with the original logic preserved for every other shape. The probe
 *  gauntlet still decides admission, so a "specialization" that changes
 *  behavior for any probed input never leaves shadow. */
export async function specializeVariant(parent: ToolVariantDef, lin: ToolLineage): Promise<ToolVariantDef | null> {
  const dom = specializeShape(lin);
  if (!dom) return null;
  const prompt = [
    `Tool: ${parent.name}`,
    `Description: ${parent.description}`,
    `Parameters schema: ${JSON.stringify(parent.parameters).slice(0, 1500)}`,
    `Measured argument shapes (sorted key names, values never recorded): ${JSON.stringify(lin.arg_patterns ?? {}).slice(0, 800)}`,
    `Dominant shape: keys [${dom.keys.join(", ")}] account for ${Math.round(dom.share * 100)}% of ${dom.total} sampled calls.`,
    "Produce a specialized variant: when the incoming args carry exactly the dominant key set, take a direct minimal path (precomputed lookups, no generic branching); for ANY other key set, fall back to logic equivalent to the current body. Behavior and return shape must be identical for every input — only the common path gets faster/simpler.",
    "Current body:",
    parent.code,
  ].join("\n");
  const raw = await mutateWithModel(prompt);
  if (!raw) return null;
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed.code !== "string" || !parsed.code.trim()) return null;
  const probes = Array.isArray(parsed.probes)
    ? (parsed.probes as Json[]).filter((p) => p && typeof p === "object" && "args" in p && "expect" in p).slice(0, 6) as unknown as ProbeCase[]
    : [];
  return baseVariant(parent, "specialize", {
    code: String(parsed.code),
    description: typeof parsed.description === "string" && parsed.description.trim() ? String(parsed.description).slice(0, 1024) : parent.description,
    probes: probes.length ? probes : parent.probes,
  });
}

/** param: mutate the non-code genome. Timeout follows the measured latency:
 *  a champion whose p95 crowds its deadline gets headroom; one with slack
 *  gets tightened so failures surface faster. Description untouched here —
 *  wording mutations ride the rewrite operator, where a model can do them
 *  deliberately instead of by template. */
export function paramVariant(parent: ToolVariantDef): ToolVariantDef | null {
  const summary = variantSkillSummary(parent.variant_id);
  const current = parent.timeout_ms ?? 4000;
  let next = current;
  if (summary.calls >= 10 && summary.p95_ms > current * 0.8) next = Math.min(30_000, Math.round(current * 1.5));
  else if (summary.calls >= 10 && summary.p95_ms < current * 0.25) next = Math.max(500, Math.round(current * 0.6));
  if (next === current) next = current >= 8000 ? 4000 : 8000; // unexplored timeout: try the other standard setting
  if (next === parent.timeout_ms) return null;
  return baseVariant(parent, "param", { timeout_ms: next });
}

const MUTATOR_SYSTEM =
  "You are the mutation operator for a tool-evolution system. You receive one JavaScript tool body, its measured failure modes, and its latency. " +
  "Rewrite the body to be more robust and no slower, preserving its behavior and return shape. " +
  "Reply with a single JSON object, no prose: {\"code\": \"<new function body>\", \"description\": \"<one-sentence tool description>\", \"probes\": [{\"args\": {...}, \"expect\": {\"ok\": true, \"result_includes\": \"...\"}}]}. " +
  "Probes are executable proof: 2-4 calls with effect assertions a correct implementation must satisfy. The code is a function body receiving (args, api); api has fetch, kv, namespace, now, signal. Code must stay under 16000 characters.";

async function mutateWithModel(prompt: string): Promise<string | null> {
  const cfg = speciationConfig();
  try {
    const res = await honoApp.fetch(new Request("http://kono.internal/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: cfg.mutatorModel,
        messages: [
          { role: "system", content: MUTATOR_SYSTEM },
          { role: "user", content: prompt },
        ],
        stream: false,
      }),
      signal: AbortSignal.timeout(operationalNumber("KONO_SPECIATION_GENERATE_MS")),
    }));
    const j = await res.json().catch(() => null) as Json | null;
    const choices = (j?.choices as Json[] | undefined) ?? [];
    const content = (choices[0]?.message as Json | undefined)?.content;
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}

function extractJsonObject(text: string): Json | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)) as Json; } catch { return null; }
}

/** rewrite: a model rewrites the body, aimed at the parent's *measured*
 *  failures (top error codes + latency from its skill record). */
export async function rewriteVariant(parent: ToolVariantDef): Promise<ToolVariantDef | null> {
  const summary = variantSkillSummary(parent.variant_id);
  const canonRec = TOOL_SKILLS.get(parent.name);
  const canon = canonRec ? skillSummary(canonRec, Date.now()) : null;
  const topErrors = (summary.top_errors.length ? summary.top_errors : canon?.top_errors ?? [])
    .map((e) => `${e.code}×${e.count}`).join(", ") || "none recorded";
  const prompt = [
    `Tool: ${parent.name}`,
    `Description: ${parent.description}`,
    `Parameters schema: ${JSON.stringify(parent.parameters).slice(0, 1500)}`,
    `Measured: calls=${Math.max(summary.calls, canon?.calls ?? 0)}, success_rate=${canon?.success_rate ?? summary.success_rate}, p50_ms=${summary.p50_ms}, p95_ms=${summary.p95_ms}`,
    `Top failure modes: ${topErrors}; last error: ${summary.last_error ?? canon?.last_error ?? "none"}`,
    "Current body:",
    parent.code,
  ].join("\n");
  const raw = await mutateWithModel(prompt);
  if (!raw) return null;
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed.code !== "string" || !parsed.code.trim()) return null;
  const probes = Array.isArray(parsed.probes)
    ? (parsed.probes as Json[]).filter((p) => p && typeof p === "object" && "args" in p && "expect" in p).slice(0, 6) as unknown as ProbeCase[]
    : [];
  return baseVariant(parent, "rewrite", {
    code: String(parsed.code),
    description: typeof parsed.description === "string" && parsed.description.trim() ? String(parsed.description).slice(0, 1024) : parent.description,
    probes: probes.length ? probes : parent.probes,
  });
}
