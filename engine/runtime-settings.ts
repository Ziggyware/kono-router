/** Safe, live-read environment settings. Never enumerate the process environment. */
import { timeoutSetting } from "./dispatch/timeouts.ts";

type Rule = { name: string; label: string; description: string; group: string; default: number; min: number; max: number; unit: string; legacy?: string };
const rules: Rule[] = [];
function add(name: string, label: string, description: string, fallback: number, max = 1_800_000, min = 1, group = "Upstream", legacy?: string) {
  rules.push({ name, label, description, group, default: fallback, min, max, unit: "ms", legacy });
}
add("KONO_UPSTREAM_FIRST_TOKEN_MS", "First-token deadline", "Connect, headers and validated first tokens combined, per wire-negotiation attempt.", 20_000);
add("KONO_UPSTREAM_READ_IDLE_MS", "Response read idle", "Maximum silence during an outstanding upstream byte read after first-token commitment. Incoming bytes (including heartbeats) reset it; parser buffering is not network silence. First-token and global deadlines still apply.", 15_000);
add("KONO_IDLE_MS", "Transport heartbeat interval", "Keepalive/whitespace interval, not a generation deadline. Does not reset upstream timeouts.", 15_000, 60_000, 50, "Transport", "NOKEY_IDLE_MS");
add("KONO_CHAT_BENCH_WAIT_MS", "Bench retry wait", "Wait before the single allowed bench-reset recovery retry per dispatch.", 1_000, 10_000);
for (const mode of ["FAST", "SMART", "CODE", "REASONING"]) {
  const reasoning = mode === "REASONING", fast = mode === "FAST";
  add(`KONO_CHAT_TIMEOUT_${mode}_MS`, "Global generation deadline", "Total deadline from chat handler entry, including setup, dispatch, tool rounds and retries. Auto mode starts provisionally with the largest mode cap; elapsed time is charged when resolved.", reasoning ? 300_000 : 120_000, 1_800_000, 1, mode);
  for (let tier = 1; tier <= 4; tier++) {
    add(`KONO_CHAT_TIER${tier}_${mode}_MS`, `Tier ${tier} first-token budget`, "Maximum time for this routing tier. The shortest upstream, attempt, tier or global deadline wins.", tier === 1 ? reasoning ? 30_000 : fast ? 10_000 : 15_000 : reasoning ? 20_000 : 10_000, 1_800_000, 1, mode);
  }
  add(`KONO_CHAT_KILL_FLOOR_${mode}_MS`, "Attempt timeout floor", "Adaptive first-token kill floor. Unset uses tier-specific floors; setting a value overrides every tier in this mode.", reasoning ? 20_000 : fast ? 4_000 : 6_000, 1_800_000, 1, mode);
  add(`KONO_CHAT_KILL_CEIL_${mode}_MS`, "Attempt timeout ceiling", "Adaptive first-token kill ceiling; must be at least the floor. Tier/global/upstream deadlines still apply.", reasoning ? 45_000 : 15_000, 1_800_000, 1, mode);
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
  return Number.isFinite(n) && n > 0 ? Math.min(rule.max, Math.max(rule.min, Math.round(n))) : rule.default;
}
export function runtimeSettingsSnapshot() {
  return {
    revision, scope: "process", persistent: false,
    settings: rules.map((rule) => ({ ...rule, legacy: undefined,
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
  const entries = Object.entries(values);
  if (!entries.length || entries.length > rules.length) throw new Error("Provide at least one supported setting.");
  const next = new Map(rules.map((rule) => [rule.name, Deno.env.get(rule.name)]));
  for (const [name, value] of entries) {
    const rule = rules.find((r) => r.name === name);
    if (!rule) throw new Error("Unsupported environment setting.");
    if (value === null) next.set(name, initial.get(name));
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
