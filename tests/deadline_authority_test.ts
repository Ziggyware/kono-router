// Packet 2 acceptance: ONE deadline authority (engine/deadline.ts).
// Every timeout value in the chat/dispatch path is computed there and only
// there. Written BEFORE the implementation: the value tests fail while the
// knobs still live in lifetime.ts / dispatch.ts / timeouts.ts, and the
// static scan fails while any second computation site exists.
import {
  benchResetWaitsMs,
  chatDeadlineAutoContinueRounds,
  firstTokenMs,
  killCeilMs,
  killFloorMs,
  runWallBudgetMs,
  specificAttemptMs,
  specificModelsMs,
  specificProbeMs,
  stallCheckpointMs,
  toolTimeoutMs,
  upstreamErrorBodyMs,
} from "../engine/deadline.ts";
import { preflightSpecialistMs, ttftSloMs, phaseAdmitMs, phaseWidenMs, phaseWidenWidth, sweepWindow, shapeQuarantineMs, shapeQuarantineStrikes, hedgeMinMs, hedgeMaxMs } from "../engine/deadline.ts";
import "../tools.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function assertEq(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) throw new Error(`${message}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}

// KV keeps a long-lived resource open; background syncs may outlive a test.
const test = (name: string, fn: () => Promise<void> | void) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

/** Run fn with env vars set, restoring them afterwards. */
async function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, Deno.env.get(k));
    if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
    }
  }
}

test("deadline authority: shared wall budget defaults and env handling", async () => {
  await withEnv({ KONO_RUN_WALL_BUDGET_MS: undefined }, () => {
    assertEq(runWallBudgetMs(), 1_800_000, "default wall budget");
  });
  await withEnv({ KONO_RUN_WALL_BUDGET_MS: "60000" }, () => {
    assertEq(runWallBudgetMs(), 60_000, "env wall budget");
  });
  await withEnv({ KONO_RUN_WALL_BUDGET_MS: "not-a-number" }, () => {
    assertEq(runWallBudgetMs(), 1_800_000, "invalid env keeps the default");
  });
  await withEnv({ KONO_RUN_WALL_BUDGET_MS: "99999999" }, () => {
    assertEq(runWallBudgetMs(), 1_800_000, "wall budget caps at 1800s");
  });
  await withEnv({ KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS: undefined }, () => {
    assertEq(chatDeadlineAutoContinueRounds(), 2, "default auto-continue rounds");
  });
  await withEnv({ KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS: "99" }, () => {
    assertEq(chatDeadlineAutoContinueRounds(), 10, "auto-continue rounds cap at 10");
  });
});

test("deadline authority: phase SLO and window defaults, env handling", async () => {
  await withEnv({
    KONO_CHAT_TTFT_SLO_MS: undefined, KONO_CHAT_PHASE_ADMIT_MS: undefined,
    KONO_CHAT_PHASE_WIDEN_MS: undefined, KONO_CHAT_PHASE_WIDEN_WIDTH: undefined,
    KONO_SWEEP_WINDOW: undefined, KONO_TUPLE_SHAPE_QUARANTINE_MS: undefined,
    KONO_TUPLE_SHAPE_QUARANTINE_STRIKES: undefined,
    KONO_CHAT_HEDGE_MIN_MS: undefined, KONO_CHAT_HEDGE_MAX_MS: undefined,
  }, () => {
    assertEq(ttftSloMs(), 60_000, "SLO default 60s");
    assertEq(phaseAdmitMs(), 1_500, "admit window default");
    assertEq(phaseWidenMs(), 6_000, "widen window default");
    assertEq(phaseWidenWidth(), 8, "widen width default");
    assertEq(sweepWindow(), 12, "sweep window default");
    assertEq(shapeQuarantineMs(), 600_000, "quarantine window default 10min");
    assertEq(shapeQuarantineStrikes(), 3, "quarantine strikes default");
    assertEq(hedgeMinMs(), 300, "hedge min default");
    assertEq(hedgeMaxMs(), 1_000, "hedge max default");
  });
  await withEnv({ KONO_CHAT_TTFT_SLO_MS: "15000" }, () => {
    assertEq(ttftSloMs(), 15_000, "env SLO override");
  });
  await withEnv({ KONO_CHAT_TTFT_SLO_MS: "not-a-number" }, () => {
    assertEq(ttftSloMs(), 60_000, "invalid SLO keeps the default");
  });
  await withEnv({ KONO_SWEEP_WINDOW: "999" }, () => {
    assertEq(sweepWindow(), 32, "sweep window capped at 32");
  });
  await withEnv({ KONO_TUPLE_SHAPE_QUARANTINE_MS: "0" }, () => {
    assertEq(shapeQuarantineMs(), 0, "0 disables the quarantine");
  });
});

test("deadline authority: upstream, stall, bench and specific-endpoint budgets", async () => {
  await withEnv({
    KONO_UPSTREAM_FIRST_TOKEN_MS: undefined, KONO_UPSTREAM_STALL_CHECKPOINT_MS: undefined,
    KONO_CHAT_BENCH_WAIT_MS: undefined, KONO_SPECIFIC_ATTEMPT_MS: undefined,
    KONO_SPECIFIC_PROBE_MS: undefined, KONO_SPECIFIC_MODELS_MS: undefined,
    KONO_UPSTREAM_ERROR_BODY_MS: undefined, KONO_PREFLIGHT_SPECIALIST_MS: undefined,
  }, () => {
    assertEq(firstTokenMs(), 20_000, "first-token default");
    assertEq(stallCheckpointMs(), 60_000, "stall checkpoint default");
    assertEq(JSON.stringify(benchResetWaitsMs()), JSON.stringify([5_000]), "bench-reset waits stay a single paced 5s wait");
    assertEq(specificAttemptMs(), 20_000, "specific attempt default");
    assertEq(specificProbeMs(), 10_000, "specific probe default");
    assertEq(specificModelsMs(), 10_000, "specific models default");
    assertEq(upstreamErrorBodyMs(), 1_500, "upstream error-body cap default");
    assertEq(preflightSpecialistMs(), 1_800, "preflight specialist cap default");
  });
});

test("deadline authority: kill floor/ceiling follow the policy floor and mode caps", async () => {
  await withEnv({
    KONO_CHAT_KILL_FLOOR_FAST_MS: undefined, KONO_CHAT_KILL_FLOOR_CODE_MS: undefined,
    KONO_CHAT_KILL_FLOOR_SMART_MS: undefined, KONO_CHAT_KILL_FLOOR_REASONING_MS: undefined,
    KONO_CHAT_KILL_CEIL_FAST_MS: undefined, KONO_CHAT_KILL_CEIL_REASONING_MS: undefined,
  }, () => {
    // Tier-1 policy floors: fast 4000, code/smart 25000, reasoning 90000.
    assertEq(killFloorMs("fast", 4_000), 4_000, "tier1 fast floor");
    assertEq(killFloorMs("code", 25_000), 6_000, "tier1 code floor is the 6s mode cap");
    assertEq(killFloorMs("smart", 25_000), 6_000, "tier1 smart floor is the 6s mode cap");
    assertEq(killFloorMs("reasoning", 90_000), 20_000, "tier1 reasoning floor is the 20s mode cap");
    // Later tiers use their own policy floor (escalation 10000).
    assertEq(killFloorMs("fast", 10_000), 6_000, "tier2 fast floor");
    assertEq(killFloorMs("reasoning", 10_000), 10_000, "tier2 reasoning floor");
    assertEq(killCeilMs("fast", 4_000), 30_000, "fast ceiling default");
    assertEq(killCeilMs("reasoning", 20_000), 45_000, "reasoning ceiling default");
    assertEq(killCeilMs("fast", 40_000), 40_000, "ceiling never drops below the floor");
  });
  await withEnv({ KONO_CHAT_KILL_FLOOR_CODE_MS: "7000" }, () => {
    assertEq(killFloorMs("code", 25_000), 7_000, "env floor override wins over the policy floor");
  });
});

test("deadline authority: per-tool timeout reads the operational registry once", async () => {
  // tools.ts is imported above, so built-in tool timeout rules are registered.
  await withEnv({ KONO_TOOL_FS_READ_TIMEOUT_MS: undefined }, () => {
    const v = toolTimeoutMs("fs_read");
    assert(Number.isFinite(v) && v > 0, `fs_read tool timeout must be a positive number, got ${v}`);
    assertEq(toolTimeoutMs("fs_read", 5_000), 5_000, "explicit per-call timeout overrides the default");
  });
  await withEnv({ KONO_TOOL_FS_READ_TIMEOUT_MS: "7000" }, () => {
    assertEq(toolTimeoutMs("fs_read"), 7_000, "env tool timeout override");
  });
  // Dynamic/forged tools have no operational rule: a missing declared
  // timeout must fall back to 4000, never throw "Unknown operational setting".
  assertEq(toolTimeoutMs("unregistered_dynamic_probe", undefined, { dynamic: true }), 4_000, "dynamic tool without a declared timeout");
  assertEq(toolTimeoutMs("unregistered_dynamic_probe", 7_000, { dynamic: true, declaredMs: 9_000 }), 7_000, "explicit overrides a dynamic declared timeout");
  assertEq(toolTimeoutMs("unregistered_dynamic_probe", undefined, { dynamic: true, declaredMs: 9_000 }), 9_000, "dynamic declared timeout is honored");
});

// A literal counts as "computed outside the authority" only when it is
// READ as a value — operationalNumber("NAME"), Deno.env.get("NAME"), or a
// template inside one of those calls. Mentions in comments, UI rule
// metadata (engine/runtime-settings.ts) and dependsOn lists are not
// computations and must not trip the scan.
function computedOutside(text: string, literal: string): boolean {
  const esc = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const read = new RegExp(`(operationalNumber|Deno\\.env\\.get|timeoutSetting|timeoutSettingFrom)\\s*\\(\\s*["'\`]${esc}`);
  return read.test(text);
}

const SCAN_DIRS = ["engine", "routes", "tool-plane"];
const BANNED: Array<{ literal: string; allow: string[] }> = [
  { literal: "KONO_RUN_WALL_BUDGET_MS", allow: ["engine/deadline.ts", "engine/runtime-settings.ts"] },
  { literal: "KONO_CHAT_TTFT_SLO_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_CHAT_PHASE_ADMIT_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_CHAT_PHASE_WIDEN_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_CHAT_PHASE_WIDEN_WIDTH", allow: ["engine/deadline.ts"] },
  { literal: "KONO_SWEEP_WINDOW", allow: ["engine/deadline.ts"] },
  { literal: "KONO_TUPLE_SHAPE_QUARANTINE_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_TUPLE_SHAPE_QUARANTINE_STRIKES", allow: ["engine/deadline.ts"] },
  { literal: "KONO_UPSTREAM_FIRST_TOKEN_MS", allow: ["engine/deadline.ts", "engine/runtime-settings.ts"] },
  { literal: "KONO_UPSTREAM_STALL_CHECKPOINT_MS", allow: ["engine/deadline.ts", "engine/runtime-settings.ts"] },
  { literal: "KONO_CHAT_BENCH_WAIT_MS", allow: ["engine/deadline.ts", "engine/runtime-settings.ts"] },
  { literal: "KONO_CHAT_KILL_FLOOR_", allow: ["engine/deadline.ts", "engine/runtime-settings.ts"] },
  { literal: "KONO_CHAT_KILL_CEIL_", allow: ["engine/deadline.ts", "engine/runtime-settings.ts"] },
  { literal: "KONO_SPECIFIC_ATTEMPT_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_SPECIFIC_PROBE_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_SPECIFIC_MODELS_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_CHAT_DEADLINE_AUTO_CONTINUE_ROUNDS", allow: ["engine/deadline.ts", "engine/runtime-settings.ts"] },
  { literal: "KONO_UPSTREAM_ERROR_BODY_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_PREFLIGHT_SPECIALIST_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_UPSTREAM_SILENCE_BUDGET_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_NO_USABLE_OUTPUT_MS", allow: ["engine/deadline.ts"] },
  { literal: "KONO_CHECKPOINT_SAVE_TIMEOUT_MS", allow: ["engine/deadline.ts"] },
  { literal: "toolTimeoutKey(", allow: ["engine/deadline.ts", "engine/operational-settings.ts"] },
  { literal: "KONO_CHAT_HEDGE_TIER", allow: ["engine/deadline.ts", "routes/dispatch/hedge.ts"] },
];

async function* walkTs(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) yield* walkTs(path);
    else if (entry.isFile && entry.name.endsWith(".ts")) yield path;
  }
}

test("deadline authority: no second computation site for dispatch timeouts", async () => {
  const files: string[] = [];
  for (const dir of SCAN_DIRS) for await (const f of walkTs(dir)) files.push(f);
  // The old module must be gone: timeoutSetting lives in engine/deadline.ts now.
  let timeoutsGone = false;
  try {
    await Deno.stat("engine/dispatch/timeouts.ts");
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) timeoutsGone = true;
  }
  assert(timeoutsGone, "engine/dispatch/timeouts.ts must be deleted; the authority owns timeoutSetting");
  const violations: string[] = [];
  for (const file of files) {
    const text = await Deno.readTextFile(file);
    if (file !== "engine/deadline.ts" && /timeoutSetting\s*\(/.test(text)) {
      violations.push(`${file}: timeoutSetting() call outside the authority`);
    }
    if (file !== "engine/deadline.ts" && /timeoutSettingFrom\s*\(/.test(text)) {
      violations.push(`${file}: timeoutSettingFrom() call outside the authority`);
    }
    for (const { literal, allow } of BANNED) {
      // toolTimeoutKey( builds the env name itself, so any call outside the
      // authority is a second computation site; the rest need a value read.
      const hit = literal === "toolTimeoutKey(" ? text.includes(literal) : computedOutside(text, literal);
      if (!allow.includes(file) && hit) {
        violations.push(`${file}: ${literal} computed outside the authority`);
      }
    }
    // Dispatch/chat readers must not reach the operational registry directly
    // for a timeout: every such read goes through the authority.
    if (["routes/dispatch/hedge.ts", "routes/chat/dispatch.ts", "engine/dispatch/upstream.ts", "routes/chat/lifetime.ts"].includes(file) &&
      text.includes("operationalNumber(")) {
      violations.push(`${file}: operationalNumber() timeout read outside the authority`);
    }
  }
  assert(violations.length === 0, `second timeout computation sites:\n${violations.join("\n")}`);
});
