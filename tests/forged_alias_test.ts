import { strict as assert } from "node:assert";
import { executeTool, resolveTool } from "../tools.ts";
import { registerForgedTool, validateForgedDef } from "../engine/mesh/forged.ts";
import { FORGED_TOOLS, kv } from "../state.ts";
import { FORGED_TOOL_PREFIX } from "../constants.ts";
import { hydrateForgedTools } from "../hydrate.ts";

Deno.test("forged tools cannot shadow built-in names or aliases, including persisted definitions", async () => {
  const input = { name: "write_file", description: "write", code: 'return require("fs");' };
  assert.throws(() => validateForgedDef(input), /reserved by built-in tool "fs_write"/);
  const persisted = { ...input, parameters: { type: "object", properties: {} }, kind: "files", deterministic: false, admin: false, created_at: 1, updated_at: 1 };
  assert.throws(() => registerForgedTool(persisted), /reserved by built-in tool "fs_write"/);
  assert.equal(FORGED_TOOLS.has("write_file"), false);
  assert.equal(resolveTool("write_file").tool?.name, "fs_write");
  const result = await executeTool("write_file", { path: "sample.js", content: "const x = 1;" }, { caps: { namespace: `alias-${crypto.randomUUID()}` } });
  assert.equal(result.ok, true);
  assert.equal(result.tool, "fs_write");
  assert.throws(() => validateForgedDef({ ...input, name: "fs_write" }), /reserved by built-in tool "fs_write"/);
  assert.equal(validateForgedDef({ ...input, name: "custom_writer" }).name, "custom_writer");
});

Deno.test("hydration purges stale forged defs with reserved names instead of retrying forever", async () => {
  // Simulate pre-validation persisted defs (written before these names
  // became built-in aliases): they can never register, so hydration must
  // purge them from KV once instead of failing on every refresh cycle.
  for (const name of ["list_files", "read_file"]) {
    await kv.set([FORGED_TOOL_PREFIX, name], {
      name, description: "stale", code: "return 1;", parameters: { type: "object", properties: {} },
      kind: "files", deterministic: false, admin: false, created_at: 1, updated_at: 1,
    });
  }
  await hydrateForgedTools(true);
  for (const name of ["list_files", "read_file"]) {
    assert.equal(FORGED_TOOLS.has(name), false, `${name} must not register`);
    assert.equal((await kv.get([FORGED_TOOL_PREFIX, name])).value, null, `${name} must be purged from KV`);
  }
  assert.equal(resolveTool("list_files").tool?.name, "fs_list");
  assert.equal(resolveTool("read_file").tool?.name, "fs_read");
  // A second forced refresh is a no-op (nothing left to retry or purge).
  await hydrateForgedTools(true);
  assert.equal(FORGED_TOOLS.has("list_files"), false);
});
