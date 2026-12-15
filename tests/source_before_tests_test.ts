// Source-before-tests workflow: fs_write refuses creating a test
// file in a workspace with no source; gate reviews run order.
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { isSourcePath, isTestPath, orderViolation, testBeforeSourceRefusal } from "../toolbox/files/order.ts";
import { REQUEST_POLICY } from "../engine/request-policy.ts";

function assert(ok: unknown, message = "assertion failed"): asserts ok {
  if (!ok) throw new Error(message);
}
const ns = () => `order-${crypto.randomUUID()}`;

Deno.test("order helpers classify paths and violations", () => {
  assert(isTestPath("tests/app.test.json") && isTestPath("src/app.test.ts") && isTestPath("spec/x.js"));
  assert(isSourcePath("index.html") && isSourcePath("src/main.tsx") && !isSourcePath("src/main.test.ts"));
  assert(testBeforeSourceRefusal("tests/a.test.json", [])?.includes("source-before-tests"));
  assert(testBeforeSourceRefusal("tests/a.test.json", ["index.html"]) === null, "source exists: allowed");
  assert(testBeforeSourceRefusal("index.html", []) === null, "source first: allowed");
  assert(orderViolation([{ path: "tests/a.test.json", mtime: 1 }, { path: "index.html", mtime: 2 }]) !== null);
  assert(orderViolation([{ path: "index.html", mtime: 1 }, { path: "tests/a.test.json", mtime: 2 }]) === null);
  assert(REQUEST_POLICY.includes("Create source files before tests"), "policy wording");
});

Deno.test("fs_write: test file refused before source, allowed after", async () => {
  const namespace = ns();
  const write = (path: string, content: string) =>
    executeTool("fs_write", { path, content }, { caps: { namespace } });
  const refused = await write("tests/app.test.json", "[]");
  assert(!refused.ok, "test-first write refused");
  assert(JSON.stringify(refused).includes("source-before-tests"), "refusal names the rule");
  const src = await write("index.html", "<p>hi</p>");
  assert(src.ok, "source write ok");
  const test = await write("tests/app.test.json", "[]");
  assert(test.ok && ((test as ToolExecutionOk).result as { created?: boolean })?.created === true, "test after source ok");
  // Editing an existing test file is never blocked.
  const edit = await write("tests/app.test.json", '[{"name":"x","steps":[{"wait_for":"body"}]}]');
  assert(edit.ok, "test edit ok");
});
