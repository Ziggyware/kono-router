// Loop-level enforcement of the per-tool disable kill switch
// (tool-plane/partition.ts + tool-plane/projections.ts): a disabled tool
// must never reach the model through the auto tool set, the preamble, or
// class shaping — including when named by an alias. The HTTP surface
// (routes/tools.ts) is covered by tests/tool_usage_admin_test.ts; this
// file drives the tool plane directly, plus the KV hydration that keeps
// the loop-side mirror in sync with what the routes persist. The
// executeTool refusal (TOOL_DISABLED) is packet A's execute.ts work and
// is asserted in its own coverage, not here.
import {
  defaultAutoToolNames,
  autoToolsForClass,
  resolveAutoToolNames,
} from "../tool-plane/partition.ts";
import { toolPreamble } from "../tool-plane/projections.ts";
import {
  isToolDisabled,
  setToolDisabled,
  refreshDisabledTools,
  listDisabledTools,
} from "../tool-plane/disabled.ts";
import { kv } from "../state.ts";

const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};

// sanitizeOps/Resources off: refreshDisabledTools lazily opens KV via
// state.ts, like the admin test.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

// Builtin probe: in the default auto set, in the chat class focus, and in
// the no-arg preamble, so one disable exercises every exposure path.
const PROBE = "calculate";
const KV_PREFIX = "mesh_tool_disabled_v1";

// The preamble's advice prose also names tools ("calculate/data/time/..."
// in the "Prefer tools to guessing" sentence), so assertions must read the
// "Available: ..." list, not substring-match the whole preamble.
function availableNames(preamble: string): string[] {
  const m = preamble.match(/Available: ([^.]*)\./);
  return m ? m[1].split(", ").map((s) => s.trim()).filter(Boolean) : [];
}

test("disabled tool is absent from the auto set / preamble / class shaping", async () => {
  assert(!isToolDisabled(PROBE), "probe disabled before the test");
  assert(defaultAutoToolNames().includes(PROBE), "probe missing from default auto set before disable");
  assert(availableNames(toolPreamble()).includes(PROBE), "probe missing from preamble before disable");

  assert(setToolDisabled(PROBE, true) === true, "setToolDisabled rejected a known tool");
  try {
    assert(isToolDisabled(PROBE), "isToolDisabled false after disable");
    assert(isToolDisabled("math"), "alias did not resolve to the disabled tool");
    assert(listDisabledTools().includes(PROBE), "disabled tool missing from listDisabledTools");
    assert(!defaultAutoToolNames().includes(PROBE), "disabled tool still in default auto set");
    assert(!availableNames(toolPreamble()).includes(PROBE), "disabled tool still in preamble");
    assert(availableNames(toolPreamble()).includes("time"), "preamble lost an unrelated tool");
    assert(!availableNames(toolPreamble([PROBE, "time"])).includes(PROBE), "disabled tool still in explicit preamble list");
    assert(availableNames(toolPreamble([PROBE, "time"])).includes("time"), "explicit preamble lost an unrelated tool");
    const chat = autoToolsForClass("chat", defaultAutoToolNames().concat(PROBE));
    assert(!chat.includes(PROBE), "disabled tool still in chat class set");
    const code = autoToolsForClass("code", defaultAutoToolNames().concat(PROBE));
    assert(!code.includes(PROBE), "disabled tool still in code class set (full set is not an exemption)");
    assert(resolveAutoToolNames(PROBE) === null, "explicit request for only a disabled tool did not resolve to null");
    const mixed = resolveAutoToolNames(`${PROBE},time`);
    assert(mixed !== null && mixed.length === 1 && mixed[0] === "time", `explicit mixed request wrong: ${JSON.stringify(mixed)}`);
  } finally {
    assert(setToolDisabled(PROBE, false) === true, "setToolDisabled rejected the enable");
  }

  assert(!isToolDisabled(PROBE), "tool still disabled after enable");
  assert(defaultAutoToolNames().includes(PROBE), "tool not back in default auto set after enable");
  assert(availableNames(toolPreamble()).includes(PROBE), "tool not back in preamble after enable");
});

test("setToolDisabled rejects unknown tools", async () => {
  assert(setToolDisabled("no_such_tool_xyz", true) === false, "disable of unknown tool returned true");
  assert(!isToolDisabled("no_such_tool_xyz"), "unknown tool reads as disabled");
});

test("refreshDisabledTools hydrates the loop set from KV and drops re-enabled tools", async () => {
  const TARGET = "web_search";
  assert(!isToolDisabled(TARGET), "target disabled before the test");
  try {
    // Exactly the row the admin route writes: [prefix, name] -> { name, disabled_at }.
    await kv.set([KV_PREFIX, TARGET], { name: TARGET, disabled_at: Date.now() });
    await refreshDisabledTools(true);
    assert(isToolDisabled(TARGET), "KV-disabled tool not in loop set after refresh");
    assert(!defaultAutoToolNames().includes(TARGET), "KV-disabled tool still in default auto set");

    // Re-enable at the KV layer: the next forced refresh must drop it.
    await kv.delete([KV_PREFIX, TARGET]);
    await refreshDisabledTools(true);
    assert(!isToolDisabled(TARGET), "re-enabled tool still in loop set after refresh");
    assert(defaultAutoToolNames().includes(TARGET), "re-enabled tool not back in default auto set");
  } finally {
    await kv.delete([KV_PREFIX, TARGET]).catch(() => undefined);
    await refreshDisabledTools(true).catch(() => undefined);
  }
  assert(!isToolDisabled(TARGET), "target left disabled after cleanup");
});
