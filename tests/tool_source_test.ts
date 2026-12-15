// Tool source view/save: exact built-in definitions, forged body
// round-trip through PUT, admin gating.
// deno-lint-ignore-file no-explicit-any
import { app } from "../main.ts";
import { executeTool, listTools } from "../tools.ts";
import { builtinToolSource, extractToolObject } from "../tool-plane/source.ts";
import { retireForgedTool } from "../engine/mesh.ts";

const SECRET = "tool-source-test-admin";
const ADMIN = { "x-admin-secret": SECRET, "content-type": "application/json" };
const assert = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = ADMIN) {
  const res = await app.fetch(new Request(`https://router.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status, data: await res.json().catch(() => null) as any };
}
async function withSecret(fn: () => Promise<void>) {
  const prev = Deno.env.get("ADMIN_SECRET");
  Deno.env.set("ADMIN_SECRET", SECRET);
  try {
    await fn();
  } finally {
    if (prev === undefined) Deno.env.delete("ADMIN_SECRET");
    else Deno.env.set("ADMIN_SECRET", prev);
  }
}

test("tool source extraction ignores braces in strings, comments and regexes", async () => {
  const source = `
    // { name: "demo", description: "comment decoy", parameters: {}, run: () => 0 }
    const tools = [{
      name: "demo",
      kind: "compute",
      description: "braces } {{ in text",
      parameters: { type: "object", properties: {} },
      run: (args) => /\\{[a-z]+\\}/.test(String(args.x ?? "")) ? "{" : "}",
    }];
  `;
  const found = extractToolObject(source, "demo");
  assert(found, "definition not extracted");
  assert(found!.source.includes('description: "braces } {{ in text"'), "wrong object extracted");
  assert(found!.startLine === 3 && found!.endLine === 9, `lines ${found!.startLine}-${found!.endLine}`);
});

test("every registered built-in tool has exact source in the tree", async () => {
  const missing: string[] = [];
  for (const tool of listTools()) {
    if (tool.dynamic) continue;
    const found = await builtinToolSource(tool.name);
    if (!found || !found.source.includes(tool.name) || !/\brun\s*(?::|\()/.test(found.source)) {
      missing.push(tool.name);
    }
  }
  assert(!missing.length, `missing built-in source: ${missing.join(", ")}`);
});

test("source endpoint is admin-only; built-ins view but cannot hot-swap", async () => {
  await withSecret(async () => {
    const denied = await call("GET", "/v1/tools/calculate/source", undefined, {});
    assert(denied.status === 403, `unauthenticated source -> ${denied.status}`);
    const got = await call("GET", "/v1/tools/calculate/source");
    assert(got.status === 200, `calculate source -> ${got.status} ${JSON.stringify(got.data)}`);
    assert(got.data.dynamic === false && got.data.editable === false, "built-in flags");
    assert(String(got.data.path).endsWith(".ts") && got.data.start_line > 0, "origin path/line");
    assert(String(got.data.source).includes('name: "calculate"'), "exact definition shown");
    assert(got.data.workspace_path === "tools/calculate.tool.ts", "workspace path");
    const put = await call("PUT", "/v1/tools/calculate/source", { code: "return 1;" });
    assert(put.status === 409, `built-in PUT -> ${put.status}`);
    assert(String(put.data.error.message).includes("workspace copy"), "409 explains workspace path");
  });
});

test("forged tool source saves live through PUT and executes the new body", async () => {
  const name = "tool_source_probe";
  await retireForgedTool(name).catch(() => false);
  try {
    await withSecret(async () => {
      const forged = await call("POST", "/v1/tools/forge", {
        name,
        description: "Tool source save probe",
        parameters: { type: "object", properties: { x: { type: "integer" } } },
        code: "return { value: (args.x ?? 0) + 1 };",
      });
      assert(forged.status === 200, `forge -> ${forged.status} ${JSON.stringify(forged.data)}`);
      const got = await call("GET", `/v1/tools/${name}/source`);
      assert(got.status === 200 && got.data.dynamic === true && got.data.editable === true, "forged source flags");
      assert(String(got.data.source).includes("+ 1"), "stored body shown");
      assert(got.data.workspace_path === `tools/${name}.tool.js`, "forged workspace path");
      const saved = await call("PUT", `/v1/tools/${name}/source`, {
        code: "return { value: (args.x ?? 0) + 41 };",
      });
      assert(saved.status === 200 && saved.data.ok === true, `save -> ${saved.status} ${JSON.stringify(saved.data)}`);
      const ran = await executeTool(name, { x: 1 });
      assert(ran.ok && (ran.result as any)?.value === 42, `saved body did not execute: ${JSON.stringify(ran)}`);
      const bad = await call("PUT", `/v1/tools/${name}/source`, { code: "return {" });
      assert(bad.status === 400, `syntax-error save -> ${bad.status}`);
      const still = await executeTool(name, { x: 1 });
      assert(still.ok && (still.result as any)?.value === 42, "failed save replaced the live body");
    });
  } finally {
    await retireForgedTool(name).catch(() => false);
  }
});
