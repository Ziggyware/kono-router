import { operationalRules, operationalStartup } from "./operational-settings.ts";
/** Safe, live-read environment settings. Never enumerate the process environment. */
import { timeoutSetting } from "./dispatch/timeouts.ts";

type Rule = { name: string; label: string; description: string; group: string; default: number; min: number; max: number; unit: string; dependsOn?: string[]; legacy?: string };
const rules: Rule[] = [];
function add(name: string, label: string, description: string, fallback: number, max = 1_800_000, min = 1, group = "Upstream", legacy?: string) {
  const mode = /_(FAST|SMART|CODE|REASONING)_MS$/.exec(name)?.[1];
  const dependsOn = mode ? [`KONO_CHAT_TIMEOUT_${mode}_MS`, `KONO_CHAT_KILL_FLOOR_${mode}_MS`, `KONO_CHAT_KILL_CEIL_${mode}_MS`, "KONO_UPSTREAM_FIRST_TOKEN_MS"].filter((x) => x !== name) : undefined;
  rules.push({ name, label, description, group, default: fallback, min, max, unit: "ms", legacy, dependsOn });
}
add("KONO_UPSTREAM_FIRST_TOKEN_MS", "First-token deadline", "Connect, headers and validated first tokens combined, per wire-negotiation attempt.", 20_000);
add("KONO_UPSTREAM_READ_IDLE_MS", "Response read idle", "Maximum silence during an outstanding upstream byte read after first-token commitment. Incoming bytes (including heartbeats) reset it; parser buffering is not network silence. First-token and global deadlines still apply. Default 120s: reasoning providers routinely pause longer than 30s between chunks while thinking, which previously aborted healthy responses.", 120_000);
add("KONO_IDLE_MS", "Transport heartbeat interval", "Keepalive/whitespace interval, not a generation deadline. Does not reset upstream timeouts.", 15_000, 60_000, 50, "Transport", "NOKEY_IDLE_MS");
add("KONO_CHAT_DEADLINE_FLOOR_MS", "Chat deadline floor", "Configured global generation deadlines below this value are raised to it, so a stale 120000 override cannot abort a stream early. Applies to every routing mode; five minutes by default.", 300_000, 1_800_000, 1, "Upstream");
add("KONO_CHAT_OVERALL_DEADLINE_MS", "Overall stream deadline", "Master total deadline for every chat mode, including setup, dispatch, tool rounds and retries. 0 uses the per-mode KONO_CHAT_TIMEOUT_<MODE>_MS deadlines. An explicit positive value is deliberate and bypasses the deadline floor (so it can be set to 120000 if that is really wanted), capped at thirty minutes. Change this one setting instead of four mode deadlines.", 0, 1_800_000, 0, "Upstream");
add("KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS", "Deadline auto-continuations", "Extra overall-deadline budget windows granted automatically when the total request deadline fires: the same stream continues on the same upstream request instead of aborting, up to this many extensions. 0 aborts at the first deadline (legacy behaviour). Applies to every client, streaming and buffered.", 2, 10, 0, "Upstream");
add("KONO_CHAT_BENCH_WAIT_MS", "Bench retry wait", "Wait before the single allowed bench-reset recovery retry per dispatch.", 1_000, 10_000);
for (const mode of ["FAST", "SMART", "CODE", "REASONING"]) {
  const reasoning = mode === "REASONING", fast = mode === "FAST";
  add(`KONO_CHAT_TIMEOUT_${mode}_MS`, "Global generation deadline", "Total deadline from chat handler entry, including setup, dispatch, tool rounds and retries. Auto mode starts provisionally with the largest mode cap; elapsed time is charged when resolved. Minimum 300000 ms: lower values are raised to the five-minute floor so a stale 120000 override cannot abort a stream early.", 900_000, 1_800_000, 300_000, mode);
  for (let tier = 1; tier <= 4; tier++) {
    add(`KONO_CHAT_TIER${tier}_${mode}_MS`, `Tier ${tier} first-token budget`, "Maximum time for this routing tier. The shortest upstream, attempt, tier or global deadline wins.", tier === 1 ? reasoning ? 30_000 : fast ? 10_000 : 30_000 : reasoning ? 20_000 : 10_000, 1_800_000, 1, mode);
  }
  add(`KONO_CHAT_KILL_FLOOR_${mode}_MS`, "Attempt timeout floor", "Adaptive first-token kill floor. Unset uses tier-specific floors; setting a value overrides every tier in this mode.", reasoning ? 20_000 : fast ? 4_000 : 6_000, 1_800_000, 1, mode);
  add(`KONO_CHAT_KILL_CEIL_${mode}_MS`, "Attempt timeout ceiling", "Adaptive first-token kill ceiling; must be at least the floor. Tier/global/upstream deadlines still apply.", reasoning ? 45_000 : 30_000, 1_800_000, 1, mode);
}
rules.push({ name: "KONO_STRICT_ERRORS", label: "Strict upstream errors", description: "0 returns the existing degraded response on exhaustion; 1 returns an HTTP error for debugging. Does not make partial streamed output retryable.", group: "Errors", default: 0, min: 0, max: 1, unit: "0 or 1", legacy: "NOKEY_STRICT_ERRORS" });

const initial = new Map(rules.map((rule) => [rule.name, Deno.env.get(rule.name)]));
const changed = new Set<string>();
// Opaque process-specific revision prevents writes to another replica/restarted process.
let revision = crypto.randomUUID();
function effective(rule: Rule, raw: string | undefined): number {
  if (rule.name === "KONO_STRICT_ERRORS") return (raw ?? Deno.env.get(rule.legacy!)) === "1" ? 1 : 0;
  if (rule.name === "KONO_IDLE_MS") return Math.max(rule.min, Math.min(rule.max, Number(raw ?? Deno.env.get(rule.legacy!)) || rule.default));
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= rule.min ? Math.min(rule.max, Math.max(rule.min, Math.round(n))) : rule.default;
}
function allRules(): Rule[] { return [...rules, ...operationalRules()]; }
export function runtimeSettingsSnapshot() {
  return {
    revision, scope: "process", persistent: false,
    settings: allRules().map((rule) => ({ ...rule, legacy: undefined,
      value: rule.name.includes("_KILL_CEIL_") ? Math.max(timeoutSetting(rule.name.replace("_CEIL_", "_FLOOR_"), rules.find((r) => r.name === rule.name.replace("_CEIL_", "_FLOOR_"))!.default), effective(rule, Deno.env.get(rule.name))) : effective(rule, Deno.env.get(rule.name)),
      source: changed.has(rule.name) ? "runtime" : Deno.env.get(rule.name) !== undefined || rule.legacy && Deno.env.get(rule.legacy) !== undefined ? "deployment" : "default",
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
    const ceil = rules.find((r) => r.name === `KONO_CHAT_KILL_CEIL_${mode}_MS`)!;
    if (effective(floor, next.get(floor.name)) > effective(ceil, next.get(ceil.name))) throw new Error(`${mode}: attempt floor must not exceed ceiling.`);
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
  for (const rule of rules.filter((r) => r.name.startsWith("KONO_CHAT_HEDGE_") && r.name.endsWith("_MIN_MS"))) {
    const max = rules.find((r) => r.name === rule.name.replace(/_MIN_MS$/, "_MAX_MS"))!;
    if (effective(rule, next.get(rule.name)) > effective(max, next.get(max.name))) throw new Error(`${rule.name}: hedge minimum must not exceed maximum.`);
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
