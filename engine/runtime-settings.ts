import { operationalRules, operationalStartup } from "./operational-settings.ts";
/** Safe, live-read environment settings. Never enumerate the process environment. */
import { checkKillFloorCeil, killCeilMs, killFloorMs } from "./deadline.ts";
import type { RoutingMode } from "../types.ts";

type Rule = { name: string; label: string; description: string; group: string; default: number; min: number; max: number; unit: string; dependsOn?: string[] };
const rules: Rule[] = [];
function add(name: string, label: string, description: string, fallback: number, max = 1_800_000, min = 1, group = "Performance · Upstream") {
  const mode = /_(FAST|SMART|CODE|REASONING)_MS$/.exec(name)?.[1];
  const dependsOn = mode ? [`KONO_RUN_WALL_BUDGET_MS`, "KONO_UPSTREAM_FIRST_TOKEN_MS"].filter((x) => x !== name) : undefined;
  rules.push({ name, label, description, group, default: fallback, min, max, unit: "ms", dependsOn });
}
add("KONO_UPSTREAM_FIRST_TOKEN_MS", "First-token deadline", "Connect, headers and validated first tokens combined, per wire-negotiation attempt.", 20_000);
add("KONO_UPSTREAM_STALL_CHECKPOINT_MS", "Upstream stall checkpoint", "Silence during an outstanding upstream byte read after first-token commitment. When no bytes arrive for this long, a stall event fires and the run checkpoints — the stream is NOT aborted. Incoming bytes (including heartbeats) reset it; parser buffering is not network silence. First-token and the shared run wall budget still apply. Host-side Render/upstream gateway limits still exist outside this code and are handled by checkpoint+resume, not by a timer.", 60_000);
add("KONO_RUN_WALL_BUDGET_MS", "Shared run wall budget", "One wall-time budget for a run, from request start through setup, dispatch, tool rounds and retries. Replaces the old per-mode 900s deadlines, the deadline floor and the master overall deadline: stale 120s overrides can no longer kill a run. Tool rounds, stall/gate continuations and deadline auto-continuations all draw from this one budget; none extends it.", 1_800_000);
add("KONO_IDLE_MS", "Transport heartbeat interval", "Keepalive/whitespace interval, not a generation deadline. Does not reset upstream timeouts.", 15_000, 60_000, 50, "Transport");
add("KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS", "Deadline auto-continuations", "Extra deadline auto-continuations a run may consume. They draw from the shared run wall budget (KONO_RUN_WALL_BUDGET_MS) and cannot extend it: no continuation grants a fresh budget window. 0 disables auto-continuation. Applies to every client, streaming and buffered.", 2, 10, 0, "Performance · Upstream");
add("KONO_CHAT_BENCH_WAIT_MS", "Bench retry wait", "Wait before the single allowed bench-reset recovery retry per dispatch; paces re-attempts against rate-limited providers.", 5_000, 60_000, 1, "Reliability · Bench & breaker");
for (const mode of ["FAST", "SMART", "CODE", "REASONING"]) {
  const reasoning = mode === "REASONING", fast = mode === "FAST";
  // per-mode attempt timeout bounds, grouped under Performance so the
  // Performance screen owns every timeout bound.
  // No per-mode KONO_CHAT_TIMEOUT_<MODE>_MS: the one shared run wall
  // budget (KONO_RUN_WALL_BUDGET_MS) covers every mode. The attempt kill
  // floor/ceiling below are per-attempt bounds, not run budgets, and stay.
  // First-token phase budgets (SLO / admit / widen / sweep) live in
  // engine/operational-settings.ts under "Routing · Phases".
  add(`KONO_CHAT_KILL_FLOOR_${mode}_MS`, `Attempt timeout floor · ${mode}`, "Adaptive first-token kill floor. Unset uses the policy floor capped by the mode cap (fast 4s, smart/code 6s, reasoning 20s); setting a value overrides it for every attempt in this mode.", reasoning ? 20_000 : fast ? 4_000 : 6_000, 1_800_000, 1, `Performance · ${mode}`);
  add(`KONO_CHAT_KILL_CEIL_${mode}_MS`, `Attempt timeout ceiling · ${mode}`, "Adaptive first-token kill ceiling; must be at least the floor. Phase windows and the shared run wall budget still apply.", reasoning ? 45_000 : 30_000, 1_800_000, 1, `Performance · ${mode}`);
}
rules.push({ name: "KONO_STRICT_ERRORS", label: "Strict upstream errors", description: "0 returns the existing degraded response on exhaustion; 1 returns an HTTP error for debugging. Does not make partial streamed output retryable.", group: "Errors", default: 0, min: 0, max: 1, unit: "0 or 1" });

const initial = new Map(rules.map((rule) => [rule.name, Deno.env.get(rule.name)]));
const changed = new Set<string>();
// Opaque process-specific revision prevents writes to another replica/restarted process.
let revision = crypto.randomUUID();
function effective(rule: Rule, raw: string | undefined): number {
  if (rule.name === "KONO_STRICT_ERRORS") return raw === "1" ? 1 : 0;
  if (rule.name === "KONO_IDLE_MS") return Math.max(rule.min, Math.min(rule.max, Number(raw) || rule.default));
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= rule.min ? Math.min(rule.max, Math.max(rule.min, Math.round(n))) : rule.default;
}
function allRules(): Rule[] { return [...rules, ...operationalRules()]; }
/** Kill floor/ceiling values, computed by the single deadline authority.
 *  The rule table's own default IS the policy floor (it equals
 *  min(HEDGE[mode].killFloorMs, mode cap) for every mode), so passing it as
 *  the policy floor reproduces the documented default while an env override
 *  still wins. Returns undefined for rules that are not kill bounds. */
function killBoundValue(rule: Rule): number | undefined {
  const m = /_KILL_(FLOOR|CEIL)_(FAST|SMART|CODE|REASONING)_MS$/.exec(rule.name);
  if (!m) return undefined;
  const mode = m[2].toLowerCase() as RoutingMode;
  if (m[1] === "FLOOR") return killFloorMs(mode, rule.default);
  const floorRule = rules.find((r) => r.name === rule.name.replace("_CEIL_", "_FLOOR_"))!;
  return killCeilMs(mode, killFloorMs(mode, floorRule.default));
}
export function runtimeSettingsSnapshot() {
  return {
    revision, scope: "process", persistent: false,
    settings: allRules().map((rule) => ({ ...rule,
      value: killBoundValue(rule) ?? effective(rule, Deno.env.get(rule.name)),
      source: changed.has(rule.name) ? "runtime" : Deno.env.get(rule.name) !== undefined ? "deployment" : "default",
    })),
  };
}
/** Validate the entire transaction before touching env; null restores startup value. */
export function updateRuntimeSettings(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected { revision, values }.");
  const { revision: expected, values } = input as { revision?: unknown; values?: unknown };
  if (expected !== revision) throw new Error("Settings changed; reload before applying.");
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("values must be an object.");
  const rules = allRules();
  const entries = Object.entries(values);
  if (!entries.length || entries.length > rules.length) throw new Error("Provide at least one supported setting.");
  const next = new Map(rules.map((rule) => [rule.name, Deno.env.get(rule.name)]));
  for (const [name, value] of entries) {
    const rule = rules.find((r) => r.name === name);
    if (!rule) throw new Error("Unsupported environment setting.");
    if (value === null) next.set(name, initial.has(name) ? initial.get(name) : operationalStartup(name));
    else {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < rule.min || value > rule.max) throw new Error(`${name}: use an integer from ${rule.min} to ${rule.max} (${rule.unit}).`);
      next.set(name, String(value));
    }
  }
  for (const mode of ["FAST", "SMART", "CODE", "REASONING"]) {
    const floor = rules.find((r) => r.name === `KONO_CHAT_KILL_FLOOR_${mode}_MS`)!;
    const err = checkKillFloorCeil(mode.toLowerCase() as RoutingMode, floor.default, (name) => next.get(name));
    if (err) throw new Error(err);
  }
  const callRule = rules.find((r) => r.name === "KONO_CHAT_TOOL_RESULT_CHARS")!;
  const roundRule = rules.find((r) => r.name === "KONO_CHAT_TOOL_ROUND_CHARS")!;
  if (effective(callRule, next.get(callRule.name)) > effective(roundRule, next.get(roundRule.name))) throw new Error("Tool output: per-call display must not exceed the per-round budget.");
  for (const rule of rules.filter((r) => r.name.startsWith("KONO_TOOL_") && r.name.endsWith("_DEFAULT"))) {
    const ceiling = rules.find((r) => r.name === rule.name.replace(/_DEFAULT$/, "_MAXIMUM"));
    if (ceiling && effective(rule, next.get(rule.name)) > effective(ceiling, next.get(ceiling.name))) throw new Error(`${rule.label}: default must not exceed its ceiling; update both together.`);
  }
  for (const [lower, upper] of [["KONO_PROBE_MAX_AGE_MS", "KONO_PROBE_RETENTION_MS"], ["KONO_FEEDBACK_MAX_AGE_MS", "KONO_DECISION_RETENTION_MS"], ["KONO_WORKFLOW_STEP_MS", "KONO_WORKFLOW_STALE_MS"]]) {
    const lo = rules.find((r) => r.name === lower)!; const hi = rules.find((r) => r.name === upper)!;
    if (effective(lo, next.get(lower)) > effective(hi, next.get(upper))) throw new Error(`${lower} must not exceed ${upper}; update dependent settings together.`);
  }
  const hedgeMin = next.get("KONO_CHAT_HEDGE_MIN_MS");
  const hedgeMax = next.get("KONO_CHAT_HEDGE_MAX_MS");
  if (hedgeMin !== undefined || hedgeMax !== undefined) {
    const eff = (name: string) => effective(rules.find((r) => r.name === name)!, next.get(name));
    if (eff("KONO_CHAT_HEDGE_MIN_MS") > eff("KONO_CHAT_HEDGE_MAX_MS")) throw new Error("KONO_CHAT_HEDGE_MIN_MS: hedge minimum must not exceed maximum.");
  }
  const admit = next.get("KONO_CHAT_PHASE_ADMIT_MS");
  const widen = next.get("KONO_CHAT_PHASE_WIDEN_MS");
  if (admit !== undefined || widen !== undefined) {
    const eff = (name: string) => effective(rules.find((r) => r.name === name)!, next.get(name));
    if (eff("KONO_CHAT_PHASE_ADMIT_MS") > eff("KONO_CHAT_PHASE_WIDEN_MS")) throw new Error("KONO_CHAT_PHASE_ADMIT_MS: admit window must not exceed widen window.");
  }
  const previous = new Map(entries.map(([name]) => [name, Deno.env.get(name)]));
  const set = (name: string, value: string | undefined) => value === undefined ? Deno.env.delete(name) : Deno.env.set(name, value);
  try {
    for (const [name] of entries) set(name, next.get(name));
  } catch {
    for (const [name, value] of previous) set(name, value);
    throw new Error("Environment update failed; check server permissions.");
  }
  for (const [name, value] of entries) value === null ? changed.delete(name) : changed.add(name);
  revision = crypto.randomUUID();
  return runtimeSettingsSnapshot();
}
