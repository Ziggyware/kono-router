// Acceptance tests — workspace replace across files (visibility-and-control packet, stretch b).
//
// Search-and-replace across the workspace with a preview of every change
// and per-file/per-match apply. No silent mass edits, ever:
//   - dry_run previews every match (file, line, column, before/after text)
//     and writes nothing;
//   - applying requires explicit match_ids (or explicit apply_all:true);
//   - applying requires the workspace signature from the preview — if the
//     workspace changed since, the apply is refused and nothing changes;
//   - regex mode supports $1 capture expansion; literal mode is the default.
//
// Run: deno test --unstable-kv -A tests/workspace_replace_test.ts
import { executeTool } from "../tools.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const NS = "workspace-replace-test";

async function run(name: string, args: unknown): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace: NS } });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return exec.result as any;
}

async function writeFile(path: string, content: string): Promise<void> {
  await run("fs_write", { path, content });
}

async function readFile(path: string): Promise<string> {
  const content = (await run("fs_read", { path })).content as string;
  return content;
}

Deno.test("workspace replace: dry_run previews every match and writes nothing", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`repl/${tag}/a.txt`, "foo bar\nfoo baz\n");
  await writeFile(`repl/${tag}/b.txt`, "nothing here\nfoo again\n");
  const preview = await run("ws_replace", { pattern: "foo", replacement: "qux", path: `repl/${tag}`, dry_run: true });
  assert(preview.dry_run === true, "preview must say dry_run");
  assert(preview.total === 3, `expected 3 matches, got ${preview.total}`);
  assert(Array.isArray(preview.matches) && preview.matches.length === 3, "matches listed");
  const first = preview.matches[0];
  assert(first.path === `repl/${tag}/a.txt` && first.line === 1, `first match location wrong: ${JSON.stringify(first)}`);
  assert(first.line_text === "foo bar" && first.replacement_line === "qux bar", `preview lines wrong: ${JSON.stringify(first)}`);
  assert(typeof preview.expect_sig === "string" && preview.expect_sig, "preview returns the workspace sig for a safe apply");
  assert((await readFile(`repl/${tag}/a.txt`)) === "foo bar\nfoo baz\n", "dry_run must not change files");
});

Deno.test("workspace replace: apply with explicit match_ids changes only those matches", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`repl/${tag}/a.txt`, "foo one\nfoo two\n");
  await writeFile(`repl/${tag}/b.txt`, "foo three\n");
  const preview = await run("ws_replace", { pattern: "foo", replacement: "qux", path: `repl/${tag}`, dry_run: true });
  const onlyFirst = preview.matches.filter((m: any) => m.path === `repl/${tag}/a.txt` && m.line === 1).map((m: any) => m.id);
  assert(onlyFirst.length === 1, "one match selected");
  const applied = await run("ws_replace", { pattern: "foo", replacement: "qux", path: `repl/${tag}`, match_ids: onlyFirst, expect_sig: preview.expect_sig });
  assert(applied.applied === 1, `expected 1 applied, got ${applied.applied}`);
  assert((await readFile(`repl/${tag}/a.txt`)) === "qux one\nfoo two\n", "only the selected match changes");
  assert((await readFile(`repl/${tag}/b.txt`)) === "foo three\n", "unselected files are untouched");
});

Deno.test("workspace replace: apply without match_ids or apply_all is refused — no silent mass edit", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`repl/${tag}/a.txt`, "foo one\n");
  const preview = await run("ws_replace", { pattern: "foo", replacement: "qux", path: `repl/${tag}`, dry_run: true });
  const exec = await executeTool("ws_replace", { pattern: "foo", replacement: "qux", path: `repl/${tag}`, expect_sig: preview.expect_sig }, { caps: { namespace: NS } });
  assert(!exec.ok, "apply with no selection must fail");
  assert((await readFile(`repl/${tag}/a.txt`)) === "foo one\n", "refused apply changes nothing");
});

Deno.test("workspace replace: a stale workspace signature refuses the apply", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`repl/${tag}/a.txt`, "foo one\n");
  const preview = await run("ws_replace", { pattern: "foo", replacement: "qux", path: `repl/${tag}`, dry_run: true });
  await writeFile(`repl/${tag}/a.txt`, "foo one\nfoo changed\n");
  const exec = await executeTool("ws_replace", { pattern: "foo", replacement: "qux", path: `repl/${tag}`, match_ids: preview.matches.map((m: any) => m.id), expect_sig: preview.expect_sig }, { caps: { namespace: NS } });
  assert(!exec.ok, "stale sig must refuse");
  assert((await readFile(`repl/${tag}/a.txt`)) === "foo one\nfoo changed\n", "refused apply changes nothing");
});

Deno.test("workspace replace: regex mode expands $1 captures; literal mode does not", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`repl/${tag}/a.txt`, "color: red\ncolor: blue\n");
  const preview = await run("ws_replace", { pattern: "color: (\\w+)", replacement: "colour: $1!", path: `repl/${tag}`, regex: true, dry_run: true });
  assert(preview.matches[0].replacement_line === "colour: red!", `capture must expand: ${preview.matches[0].replacement_line}`);
  const applied = await run("ws_replace", { pattern: "color: (\\w+)", replacement: "colour: $1!", path: `repl/${tag}`, regex: true, apply_all: true, expect_sig: preview.expect_sig });
  assert(applied.applied === 2, "both matches applied");
  assert((await readFile(`repl/${tag}/a.txt`)) === "colour: red!\ncolour: blue!\n", "regex apply lands");

  await writeFile(`repl/${tag}/b.txt`, "price $1 each\n");
  const literal = await run("ws_replace", { pattern: "$1", replacement: "X$1Y", path: `repl/${tag}/b.txt`, dry_run: true });
  assert(literal.matches.length === 1 && literal.matches[0].replacement_line === "price X$1Y each", `literal replacement must not expand $1: ${literal.matches[0].replacement_line}`);
});
