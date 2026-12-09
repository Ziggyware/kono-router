import { strict as assert } from "node:assert";
import { executeTool, resolveTool } from "../tools.ts";
import { registerForgedTool, validateForgedDef } from "../engine/mesh/forged.ts";
import { FORGED_TOOLS } from "../state.ts";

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
