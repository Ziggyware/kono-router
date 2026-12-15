// File-reference awareness: rename/move rewrites references everywhere,
// a newly introduced file repairs broken references that name it, and
// fs_file_refs exposes the graph. Plus proper tasks per request and
// always-visible cancel buttons (source-level UI assertions).
// deno-lint-ignore-file no-explicit-any
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import {
  extractReferences,
  planNewFileReferences,
  planRenameReferences,
} from "../toolbox/files/references.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function run(name: string, args: unknown, ns: string): Promise<any> {
  const exec = await executeTool(name, args, { caps: { namespace: ns } });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = () => "refs-" + crypto.randomUUID();

Deno.test("planRenameReferences: imports, html, css, markdown, extensionless, ts-js, moved referrer", () => {
  const files = [
    { path: "src/main.ts", text: `import { u } from "./util.js";\nimport { v } from "./lib/helper";\n` },
    { path: "index.html", text: `<link href="css/site.css"><script src="/src/main.ts"></script>` },
    { path: "css/site.css", text: `@import "theme.css"; .a{background:url(../img/logo.png)}` },
    { path: "docs/guide.md", text: `[util](../src/util.ts) ![logo](../img/logo.png)` },
    { path: "src/lib/helper.ts", text: `import { u } from "../util.js";` },
  ];
  const known = new Set([...files.map((f) => f.path), "src/util.ts", "css/theme.css", "img/logo.png"]);
  const moves = new Map([
    ["src/util.ts", "src/core/utils.ts"],
    ["css/site.css", "styles/site.css"],
    ["src/lib/helper.ts", "src/helper.ts"],
  ]);
  const updates = planRenameReferences(files, moves, known);
  const byPath = new Map(updates.map((u) => [u.path, u.text]));
  assert(byPath.get("src/main.ts")?.includes(`from "./core/utils.js"`), "ts-js import follows rename: " + byPath.get("src/main.ts"));
  assert(byPath.get("src/main.ts")?.includes(`from "./helper"`), "extensionless import follows move");
  assert(byPath.get("index.html")?.includes(`href="styles/site.css"`), "html href follows");
  assert(byPath.get("styles/site.css")?.includes(`@import "../css/theme.css"`), "moved referrer recomputes: " + byPath.get("styles/site.css"));
  assert(byPath.get("styles/site.css")?.includes(`url(../img/logo.png)`), "unchanged-depth ref stays");
  assert(byPath.get("docs/guide.md")?.includes(`](../src/core/utils.ts)`), "markdown link follows");
  assert(byPath.get("src/helper.ts")?.includes(`from "./core/utils.js"`), "moved file internal ref recomputed");
});

Deno.test("planNewFileReferences: broken ref repaired, ambiguous left alone", () => {
  const files = [
    { path: "index.html", text: `<link href="style.css"><script src="app.js"></script>` },
    { path: "src/main.ts", text: `import { x } from "./widget";` },
  ];
  const known = new Set(["index.html", "src/main.ts", "css/style.css", "src/widget.ts"]);
  const { updates } = planNewFileReferences(files, "css/style.css", known);
  assert(updates[0]?.text.includes(`href="css/style.css"`), "href repaired to new file location");
  const amb = planNewFileReferences(files, "lib/style.css", new Set([...known, "lib/style.css"]));
  assert(amb.updates.length === 0 && amb.ambiguous.length === 1, "ambiguous basename not guessed");
  const ext = planNewFileReferences(
    [{ path: "src/main.ts", text: `import { x } from "./widget";` }],
    "src/ui/widget.ts",
    new Set(["src/main.ts", "src/ui/widget.ts"]),
  );
  assert(ext.updates[0]?.text.includes(`from "./ui/widget"`), "extensionless stem repaired, form kept");
});

Deno.test("extractReferences: packages and URLs are not file references", () => {
  const refs = extractReferences("a.ts", `import x from "react"; import y from "https://cdn/x.js"; import z from "./local.js";`);
  assert(refs.length === 2, "URL excluded, package + local extracted");
  const known = new Set(["a.ts", "local.js"]);
  const updates = planRenameReferences(
    [{ path: "a.ts", text: `import x from "react"; import z from "./local.js";` }],
    new Map([["local.js", "lib/local.js"]]),
    known,
  );
  assert(updates[0].text.includes(`from "react"`) && updates[0].text.includes(`from "./lib/local.js"`), "package untouched, local rewritten");
});

Deno.test("fs_move rewrites references; fs_write new file repairs broken refs; fs_file_refs graph", async () => {
  const n = ns();
  await run("fs_write", { path: "index.html", content: `<link href="style.css"><script type="module" src="src/main.ts"></script>` }, n);
  await run("fs_write", { path: "src/util.ts", content: "export const u = 1;" }, n);
  await run("fs_write", { path: "src/main.ts", content: `import { u } from "./util.js"; console.log(u);` }, n);

  // New file introduced at css/style.css repairs href="style.css".
  const created = await run("fs_write", { path: "css/style.css", content: "body{}" }, n);
  assert(created.reference_count === 1, "one reference repaired: " + JSON.stringify(created));
  const index = await run("fs_read", { path: "index.html" }, n);
  assert(index.content.includes(`href="css/style.css"`), "index.html now points at css/style.css");

  // Rename updates the importer, preserving the .js specifier style.
  const moved = await run("fs_move", { from: "src/util.ts", to: "src/core/utils.ts" }, n);
  assert(moved.reference_count === 1, "importer rewritten: " + JSON.stringify(moved));
  const main = await run("fs_read", { path: "src/main.ts" }, n);
  assert(main.content.includes(`from "./core/utils.js"`), "import follows rename");

  // Directory move recomputes references inside moved files.
  await run("fs_write", { path: "css/theme.css", content: ":root{}" }, n);
  await run("fs_write", { path: "css/site.css", content: `@import "theme.css";` }, n);
  const dirMoved = await run("fs_move", { from: "css", to: "assets/css" }, n);
  assert(dirMoved.moved === 3, "directory moved");
  const index2 = await run("fs_read", { path: "index.html" }, n);
  assert(index2.content.includes(`href="assets/css/style.css"`), "href follows directory move");

  // Graph: outgoing + incoming + broken.
  await run("fs_write", { path: "broken.html", content: `<img src="missing.png">` }, n);
  const graph = await run("fs_file_refs", { path: "src/core/utils.ts" }, n);
  assert(graph.incoming_count === 1 && graph.incoming[0].from === "src/main.ts", "incoming referrer found");
  const all = await run("fs_file_refs", { broken_only: true }, n);
  assert(all.broken.some((b: any) => b.spec === "missing.png"), "broken reference listed");

  // Opt-out leaves references alone.
  const optOut = await run("fs_move", { from: "src/core/utils.ts", to: "src/u.ts", update_references: false }, n);
  assert(!optOut.reference_count, "opt-out rewrites nothing");
});

Deno.test("proper tasks per request: decomposition, assignees, questions get none", async () => {
  const src = await Deno.readTextFile(new URL("../ui/chat-queue-tasks.js", import.meta.url));
  const plan = new Function(`${src}; return requestTaskPlan;`)() as (t: string) => any[];
  const compound = plan("Fix the editor white-out and add a cancel button to every task. Then research embedding uses and verify with tests.");
  assert(compound.length >= 3, "compound request decomposes: " + JSON.stringify(compound));
  assert(compound.some((t) => t.assignee === "researcher"), "research assigned to researcher");
  assert(compound.some((t) => t.assignee === "tester"), "verify assigned to tester");
  assert(compound.every((t) => t.title && t.acceptance?.length), "every task titled with acceptance");
  assert(plan("What is the capital of France?").length === 0, "pure question gets no tasks");
  assert(plan("thanks!").length === 0, "greeting gets no tasks");
  const bullets = plan("- fix the scroll\n- update the docs\n- run the tests");
  assert(bullets.length === 3, "bullets become tasks");
  const single = plan("update the embeddings page to show duplicate entries");
  assert(single.length === 1 && single[0].assignee === "builder", "single actionable request = one builder task");
});

Deno.test("cancel button always visible on every task; cancel stops the run", async () => {
  const tasks = await Deno.readTextFile(new URL("../ui/chat-render-tasks.js", import.meta.url));
  assert(tasks.includes("data-task-cancel-status"), "cancel button rendered with status for every row");
  assert(!tasks.includes("const cancellable"), "no cancellable gate hiding the button");
  assert(tasks.includes("terminal ? \" disabled\""), "terminal tasks show disabled button, still visible");
  assert(tasks.includes("cs.ctl?.abort()"), "cancelling active/streaming task aborts the run");
  assert(tasks.includes("cs.userStopped = true"), "abort marked user-stopped, not a system cut");
  const css = await Deno.readTextFile(new URL("../ui/chat-compact.css", import.meta.url));
  assert(css.includes(":is(#thread,#task-pin) .tl-task-cancel"), "cancel styled in chat and pinned bar");
  assert(css.includes("opacity:1;visibility:visible"), "cancel always visible, never hover-only");
});
