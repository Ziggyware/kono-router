// Acceptance tests — workspace checkpoint diff (visibility-and-control packet, stretch a).
//
// Pick two workspace checkpoints (toolbox/files/checkpoint.ts snapshots) and
// see what changed: files added / removed / modified, with unified diffs for
// modified text files (same lineDiff the fs_patch dry_run shows).
//
// Run: deno test --unstable-kv -A tests/workspace_checkpoint_diff_test.ts
import { executeTool } from "../tools.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}

const NS = "checkpoint-diff-test";

async function run(name: string, args: unknown): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace: NS } });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return exec.result as any;
}

async function writeFile(path: string, content: string): Promise<void> {
  await run("fs_write", { path, content });
}

async function snapshot(label: string): Promise<string> {
  const snap = await run("ws_checkpoint", { label });
  assert(typeof snap.id === "string" && snap.id, "snapshot must return an id");
  return snap.id;
}

Deno.test("checkpoint diff: added / removed / modified files with real diffs", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`diff/${tag}/keep.txt`, "one\ntwo\nthree\n");
  await writeFile(`diff/${tag}/gone.txt`, "bye\n");
  const a = await snapshot(`before-${tag}`);
  await writeFile(`diff/${tag}/keep.txt`, "one\nTWO\nthree\n");
  await run("fs_delete", { path: `diff/${tag}/gone.txt` });
  await writeFile(`diff/${tag}/new.txt`, "fresh\n");
  const b = await snapshot(`after-${tag}`);

  const diff = await run("ws_checkpoint_diff", { id_a: a, id_b: b });
  assert(diff.id_a === a && diff.id_b === b, "diff names both checkpoints");
  const byPath = new Map((diff.files as any[]).map((f) => [f.path, f]));
  const modified = byPath.get(`diff/${tag}/keep.txt`);
  assert(modified?.status === "modified", `keep.txt must be modified, got ${JSON.stringify(modified)}`);
  assert(typeof modified.diff === "string" && modified.diff.includes("-two") && modified.diff.includes("+TWO"), `modified diff must show the change: ${(modified.diff ?? "").slice(0, 200)}`);
  assert(byPath.get(`diff/${tag}/gone.txt`)?.status === "removed", "gone.txt must be removed");
  assert(byPath.get(`diff/${tag}/new.txt`)?.status === "added", "new.txt must be added");
  assert(diff.files.length === 3, `only the three changed files, got ${diff.files.length}`);
});

Deno.test("checkpoint diff: identical checkpoints report no changes", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`diff/${tag}/same.txt`, "steady\n");
  const a = await snapshot(`same-${tag}`);
  const diff = await run("ws_checkpoint_diff", { id_a: a, id_b: a });
  assert(Array.isArray(diff.files) && diff.files.length === 0, "same checkpoint diffs to nothing");
});

Deno.test("checkpoint diff: unknown checkpoint id is an error, not an empty diff", async () => {
  const tag = crypto.randomUUID().slice(0, 8);
  await writeFile(`diff/${tag}/x.txt`, "x\n");
  const a = await snapshot(`x-${tag}`);
  const exec = await executeTool("ws_checkpoint_diff", { id_a: a, id_b: "no-such-checkpoint" }, { caps: { namespace: NS } });
  assert(!exec.ok, "unknown id must fail");
});
