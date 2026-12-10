import { executeTool, registerTool, unregisterTool } from "../tools.ts";
import { executeOwnedToolCalls } from "../routes/dispatch/guard.ts";
function assert(value: unknown): asserts value { if (!value) throw new Error("assertion failed"); }
Deno.test("tool cancelled between scheduling and run never starts its side effect", async () => {
  let ran = false;
  registerTool({ name: "cancel_scheduling_test", kind: "compute", description: "Test cancelled scheduling without side effects", parameters: { type: "object", properties: {} }, run: () => { ran = true; return { ok: true }; } });
  const controller = new AbortController();
  try {
    const pending = executeTool("cancel_scheduling_test", {}, { signal: controller.signal });
    controller.abort(new Error("CLIENT_DISCONNECTED"));
    const result = await pending;
    assert(!result.ok && !ran);
    try {
      await executeOwnedToolCalls([{ id: "call", type: "function", function: { name: "cancel_scheduling_test", arguments: "{}" } }], { signal: controller.signal });
      throw new Error("unexpected success");
    } catch (error) { assert(String(error).includes("CLIENT_DISCONNECTED")); }
    assert(!ran);
  } finally { unregisterTool("cancel_scheduling_test"); }
});
