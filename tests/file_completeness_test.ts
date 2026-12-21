// Complete-code guard: the workspace never receives partial or stubbed
// source. Truncated files (unbalanced structure) are refused, stub
// bodies (empty, pass/..., not-implemented throws, comment-only) are
// refused, and append/binary writes keep working.
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { toolResultContent } from "../tool-plane/execute.ts";
import { sourceCompletenessRefusal, stripCommentsAndStrings } from "../toolbox/files/completeness.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(actual: unknown, expected: unknown, msg = ""): void {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${msg} — expected ${e}, got ${a}`);
}
const ns = () => "completeness-" + crypto.randomUUID();
async function run(name: string, args: unknown, n: string): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace: n } });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
async function refuse(name: string, args: unknown, n: string): Promise<string> {
  const exec = await executeTool(name, args, { caps: { namespace: n } });
  assert(!exec.ok, `${name} must refuse`);
  return String((exec as any).error ?? "");
}

Deno.test("completeness: a truncated source file is refused, complete writes land", async () => {
  const n = ns();
  const err = await refuse("fs_write", {
    path: "src/app.ts",
    content: "export function boot() {\n  if (x) {\n    run();\n",
  }, n);
  assert(/incomplete/i.test(err), "names the truncation: " + err);
  assert(/complete/i.test(err), "says what to write instead: " + err);

  const ok = await run("fs_write", {
    path: "src/app.ts",
    content: "export function boot() {\n  if (x) {\n    run();\n  }\n}\n",
  }, n);
  assert(ok.created && ok.bytes > 0, "the complete file lands");
});

Deno.test("completeness: stub bodies are refused and named", async () => {
  const n = ns();
  const cases: Array<[string, string]> = [
    ["a.ts", "export function solve() {\n  // TODO: implement the solver here\n}\n"],
    ["b.ts", "export function solve() {\n  throw new Error(\"not implemented\");\n}\n"],
    ["c.js", "export const solve = () => {};\n"],
    ["d.ts", "export function solve() {\n  ...\n}\n"],
    ["e.py", "def solve(x):\n    pass\n"],
    ["f.py", "def solve(x):\n    ...\n"],
    ["g.js", "Deno.test(\"solve: TODO behavior\", () => {\n  const result = solve();\n  if (result === undefined) throw new Error(\"TODO assert solve result\");\n});\n"],
  ];
  for (const [path, content] of cases) {
    const err = await refuse("fs_write", { path, content }, n);
    assert(/stub/i.test(err), `${path} refused as stub: ${err}`);
  }
  // Real code with comments, empty explicit no-ops and regexes is fine.
  const ok = await run("fs_write", {
    path: "src/real.ts",
    content: [
      "const RE = /[{}]/;",
      "// Parse the header line.",
      "export function parse(line: string) {",
      "  const m = RE.exec(line);",
      "  return m ? m[0] : \"\";",
      "}",
      "export const noop = () => { return; };",
      "export const handler = () => { /* intentionally empty */ return; };",
      "const label = `x ${1 + 2} y`;",
      "export { label };",
      "",
    ].join("\n"),
  }, n);
  assert(ok.created, "legit source lands");
});

Deno.test("completeness: strings and templates never count as structure", () => {
  eq(sourceCompletenessRefusal("a.ts", 'const s = "}}}";\n'), null, "string braces are content");
  eq(sourceCompletenessRefusal("a.ts", "const s = `a ${\"}\"} b`;\n"), null, "template interpolation stays balanced");
  const stripped = stripCommentsAndStrings('f(`a ${ {x: 1}.x } b`); // }\n');
  assert(!stripped.includes("a $"), "template text blanked");
  assert(stripped.includes("{x: 1}"), "interpolation kept as code");
  assert(sourceCompletenessRefusal("a.json", "{") === null, "json is left to the syntax diagnostics");
  assert(sourceCompletenessRefusal("a.ts", "export const x = 1;\n") === null, "complete file passes");
});

Deno.test("completeness: append chunks and binary are not judged mid-stream", async () => {
  const n = ns();
  const first = await run("fs_write", { path: "big.js", content: "export function all() {\n", mode: "append" }, n);
  assert(first.created, "first chunk lands");
  const second = await run("fs_write", { path: "big.js", content: "  return 42;\n}\n", mode: "append" }, n);
  assert(!second.created, "second chunk completes the file");
  const b64 = btoa("binary \x00 data");
  const bin = await run("fs_write", { path: "blob.bin", content: b64, encoding: "base64" }, n);
  assert(bin.created, "binary writes pass the guard");
});

Deno.test("completeness: the refusal names the offending function(s)", async () => {
  const n = ns();
  const err = await refuse("fs_write", {
    path: "weak.ts",
    content: "export function boot() {\n  console.log('real');\n}\nfunction onMouseMove(e: MouseEvent) {\n  // Orbit camera based on mouse movement\n}\n",
  }, n);
  assert(/onMouseMove/.test(err), "names the comment-only handler: " + err);
  assert(/Implement the named function/.test(err), "says how to fix it: " + err);
});

Deno.test("completeness: a failed write envelope never shows schema-default repair notes as issues", async () => {
  const n = ns();
  const exec = await executeTool("fs_write", {
    path: "stubbed.ts",
    content: "export function boot() {\n  // TODO: implement boot\n}\n",
  }, { caps: { namespace: n } });
  assert(!exec.ok, "the stub must be refused");
  const envelope = JSON.parse(toolResultContent(exec)) as { error?: string; code?: string; issues?: string[] };
  assert(/stub code/.test(String(envelope.error)), "names the stub: " + envelope.error);
  const issues = (envelope.issues ?? []).join("; ");
  assert(!/filled from schema default/.test(issues), "repair notes must never read as issues: " + issues);
});
