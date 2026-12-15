// External/third-party indexing + long-body splitting + file coverage.
function assert(cond: unknown, msg = "assert"): asserts cond { if (!cond) throw new Error(msg); }
function assertEquals(a: unknown, b: unknown) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${String(a)} !== ${String(b)}`); }
import {
  buildExternalDrafts,
  buildSystemKnowledgeDrafts,
  chunkExternalText,
} from "../toolbox/rag-external.ts";
import {
  buildChatChunks,
  buildToolChunks,
  splitChunkBody,
} from "../toolbox/rag-chunk-build.ts";
import { buildFileChunks, classifyFile } from "../toolbox/rag-live.ts";

Deno.test("external docs chunk with provenance, scrubbed, empty skipped", async () => {
  const drafts = await buildExternalDrafts("shared", [
    {
      title: "Paper",
      url: "https://example.com/paper",
      source: "openalex",
      text: "word ".repeat(800) + "api_key=sk-secretvalue123456",
      meta: { doi: "10.1/x" },
    },
    { title: "Empty", url: "https://example.com/e", source: "web", text: "  " },
    { title: "Bad", url: "ftp://x", source: "web", text: "hello world" },
  ]);
  assert(drafts.length > 1, "long external doc splits");
  assert(drafts.every((d) => d.kind === "doc" && d.coll === "rag-docs"));
  assert(drafts.every((d) => d.source.startsWith("ext:openalex:")));
  assert(drafts.every((d) => (d.meta as { external?: boolean }).external));
  assert(!drafts.some((d) => d.text.includes("sk-secretvalue")));
  assert(chunkExternalText("").length === 0);
});

Deno.test("long tool result and chat message split into searchable pieces", async () => {
  const body = Array.from({ length: 60 }, (_, i) => `paragraph ${i} ${"x".repeat(80)}`).join("\n\n");
  const tool = await buildToolChunks({
    namespace: "shared",
    runId: "r1",
    call: { name: "web_fetch", arguments: { url: "https://example.com" } },
    result: { ok: true, text: body, ms: 5 },
  });
  assert(tool.length > 2);
  assert(tool.every((c) => c.text.length <= 1700));
  assert(tool.every((c) => c.text.includes("tool web_fetch")));
  assert(tool.some((c) => c.text.includes("paragraph 59")), "tail is indexed");
  const chat = await buildChatChunks({
    namespace: "shared",
    runId: "r1",
    messages: [{ role: "assistant", content: body }],
  });
  assert(chat.length > 2);
  assert(chat.some((c) => c.text.includes("paragraph 59")));
  assertEquals(splitChunkBody("short"), ["short"]);
});

Deno.test("classify covers env templates and more text types; secrets stay out", () => {
  assertEquals(classifyFile(".env.example"), "code");
  assertEquals(classifyFile("docs/page.mdx"), "doc");
  assertEquals(classifyFile("nb.ipynb"), "doc");
  assertEquals(classifyFile(".gitignore"), "code");
  assertEquals(classifyFile(".env"), null);
  assertEquals(classifyFile(".env.local"), null);
  assertEquals(classifyFile("package-lock.json"), null);
});

Deno.test("file chunks include top-level lines outside symbols", async () => {
  const src = [
    'import { x } from "./x.js";',
    "const wiring = x + 1;",
    "export function main() { return wiring; }",
    "main(); // boot call",
  ].join("\n");
  const chunks = await buildFileChunks("shared", "app.js", src, "sha1");
  const all = chunks.map((c) => c.text).join("\n");
  assert(all.includes("main"), "symbol chunk present");
  assert(all.includes("wiring = x + 1"), "top-level remainder indexed");
  assert(all.includes("boot call"), "trailing top-level indexed");
});

Deno.test("system knowledge drafts: tools + config names, shared namespace", async () => {
  const drafts = await buildSystemKnowledgeDrafts({
    tools: [{ name: "web_fetch", description: "Fetch a URL", aliases: ["browse"] }],
    configLines: ["KONO_INDEX_EXTERNAL", "PORT"],
  });
  assertEquals(drafts.length, 2);
  assert(drafts.every((d) => d.scope.namespace === "shared"));
  assert(drafts[0].text.includes("web_fetch"));
  assert(drafts[1].text.includes("KONO_INDEX_EXTERNAL"));
});
