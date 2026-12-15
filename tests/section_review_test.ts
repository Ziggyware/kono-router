// Section-by-section sign-off: no file is complete until each section has
// been asked "is this as good as I can make this part?" — gate-enforced.
import { executeTool, type ToolExecutionOk } from "../tools.ts";
import { buildGate, fileSections } from "../toolbox/testing.ts";
import { workspaceSigFor } from "../toolbox/project.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
// deno-lint-ignore no-explicit-any
async function run(name: string, args: unknown, caps: Record<string, unknown>): Promise<any> {
  const exec = await executeTool(name, args, { caps });
  if (!exec.ok) throw new Error(`${name} failed: ${exec.code} ${exec.error}`);
  return (exec as ToolExecutionOk).result;
}
const ns = (p: string) => ({ namespace: `${p}_${crypto.randomUUID().slice(0, 8)}` });

Deno.test("fileSections: declarations, headings, landmarks, chunk fallback", () => {
  const ts = fileSections("lib.ts", "export function alpha() {}\nconst beta = 1;\nclass Gamma {}\n  const inner = 2;\n");
  assert(ts.map((s) => s.name).join("|") === "function alpha|const beta|class Gamma", JSON.stringify(ts));
  assert(ts[1].line === 2, JSON.stringify(ts));
  const md = fileSections("README.md", "# Title\ntext\n## Usage\n");
  assert(md.length === 2 && md[1].name === "## Usage", JSON.stringify(md));
  const html = fileSections("index.html", "<head></head><body><main id=\"app\"></main><script></script>");
  assert(html.some((s) => s.name === "<main app>") && html.some((s) => s.name === "<script>"), JSON.stringify(html));
  const plain = fileSections("data.txt", Array.from({ length: 130 }, (_, i) => `row ${i}`).join("\n"));
  assert(plain.length === 3 && plain[2].name === "lines 121–130", JSON.stringify(plain));
});

Deno.test("build gate: clean file is sent back for section review once per content version", async () => {
  const caps = ns("section_review");
  const start = await workspaceSigFor(caps);
  await run("fs_write", { path: "lib.ts", content: "export function alpha(): number { return 1; }\nexport const beta = 2;\n" }, caps);
  await run("task", { op: "add", title: "write lib", status: "done" }, caps);
  let g = await buildGate(caps, { startSig: start });
  assert(!g.done && /\[section review\]/.test(g.message!), String(g.message));
  assert(/as good as I can make this part/.test(g.message!), String(g.message));
  assert(/lib\.ts:1 function alpha/.test(g.message!) && /lib\.ts:2 const beta/.test(g.message!), String(g.message));
  assert((g.summary.section_review as { sections: number }).sections === 2, JSON.stringify(g.summary));
  // Same content: review recorded, gate passes.
  g = await buildGate(caps, { startSig: start });
  assert(g.done && (g.summary.section_review as { status: string }).status === "recorded", String(g.message));
  // Editing re-opens review of the new content.
  await run("fs_write", { path: "lib.ts", content: "export function alpha(): number { return 2; }\nexport const beta = 2;\n" }, caps);
  g = await buildGate(caps, { startSig: start });
  assert(!g.done && /\[section review\]/.test(g.message!), String(g.message));
  // Sub-agents do not sign off; the lead does.
  assert((await buildGate(caps, { startSig: start, review: false })).done, "review:false exempts sub-agents");
});

Deno.test("editor inlay hints render at end of line, never over source", async () => {
  const ide = await Deno.readTextFile(new URL("../ui/editor-ide.js", import.meta.url));
  assert(/indexOf\("\\n", h\.offset\)/.test(ide) && /End-of-line only/.test(ide), "inlay hints must anchor at line end");
  assert(!/left:\$\{p\.x \+ 2\}px/.test(ide), "mid-line inlay placement obscures source");
  const css = await Deno.readTextFile(new URL("../ui/editor.css", import.meta.url));
  assert(/#wsp-ed \.ide-inlay \{[^}]*background:transparent/.test(css), "inlay hint must not paint over source");
});
