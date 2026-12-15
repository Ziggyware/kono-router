// Live incremental indexing + admin embedding view + service status.
// New content only: files on write, messages on save, manual actions;
// no bulk backfill of old content.
import {
  buildFileChunks,
  classifyFile,
  flushLiveFileIndex,
  indexConversationMessages,
  indexFileText,
  indexWorkspaceLive,
  installLiveFileIndexing,
  setLiveIndexCaps,
} from "../toolbox/rag-live.ts";
import { ragAdminChunks, ragAdminOverview } from "../toolbox/rag-admin.ts";
import { createRagIngester, flushRagIngest, setRagIngestCaps } from "../toolbox/rag-ingest.ts";
import { listChunksScoped } from "../toolbox/rag.ts";
import { putFile, removeFile } from "../toolbox/files/store.ts";
import { store } from "../toolbox/store.ts";
import { embedEndpointStatus } from "../toolbox/embed-client.ts";
import type { ToolContext } from "../toolbox/types.ts";

function assert(cond: unknown, msg = "assertion failed"): asserts cond {
  if (!cond) throw new Error(msg);
}
const ns = () => `rag-live-${crypto.randomUUID()}`;
const ctxFor = (namespace: string): ToolContext => ({
  signal: AbortSignal.timeout(30_000),
  now: Date.now(),
  deadlineMs: 30_000,
  locals: {},
  caps: { namespace },
});
const stubEmbed = async (texts: string[]) => ({
  vectors: texts.map((t) => {
    const v = new Float32Array(384);
    v[0] = 0.5;
    v[1] = (t.length % 10) / 100;
    return v;
  }),
  model: "test-embed-384",
});

Deno.test("classify: all source/content files indexable, secrets and lockfiles never", () => {
  assert(classifyFile("src/app.ts") === "code");
  assert(classifyFile("src/main.py") === "code");
  assert(classifyFile("index.html") === "code");
  assert(classifyFile("data/config.json") === "code");
  assert(classifyFile("Dockerfile") === "code");
  assert(classifyFile("README.md") === "doc");
  assert(classifyFile("notes.txt") === "doc");
  assert(classifyFile("data.csv") === "doc");
  assert(classifyFile(".env") === null, ".env never indexed");
  assert(classifyFile("app/.env.local") === null);
  assert(classifyFile("package-lock.json") === null);
  assert(classifyFile("photo.png") === null);
});

Deno.test("buildFileChunks: symbols for TS, ranged chunks for other source, scrubbed", async () => {
  const namespace = ns();
  const ts = await buildFileChunks(
    namespace,
    "src/a.ts",
    "export function alpha() { return 1; }\nconst k = 'api_key=supersecretvalue';\n",
    "sha1",
  );
  assert(ts.length >= 1 && ts[0].kind === "code" && ts[0].coll === "rag-code");
  assert(!JSON.stringify(ts).includes("supersecretvalue"), "secret scrubbed");
  const py = await buildFileChunks(namespace, "src/b.py", "def beta():\n    return 2\n", "sha2");
  assert(py.length === 1 && py[0].links.filePath === "src/b.py");
  assert(py[0].meta?.fileSha === "sha2");
});

Deno.test("indexFileText: incremental by sha, stale chunks removed on change", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace);
  const ingester = createRagIngester({ embed: stubEmbed });
  const r1 = await indexFileText(ctx.caps, namespace, "src/a.py", "def one():\n    return 1\n", "sha-a", { ingester });
  assert(!r1.skipped && r1.chunks === 1);
  await ingester.flush();
  let chunks = await listChunksScoped(ctx, "rag-code", namespace);
  assert(chunks.length === 1 && chunks[0].text.includes("one"), "indexed");
  assert(chunks[0].embed_model === "test-embed-384" && chunks[0].dims === 384);

  const r2 = await indexFileText(ctx.caps, namespace, "src/a.py", "def one():\n    return 1\n", "sha-a", { ingester });
  assert(r2.skipped, "unchanged sha skipped, no re-embed");

  const r3 = await indexFileText(ctx.caps, namespace, "src/a.py", "def two():\n    return 2\n", "sha-b", { ingester });
  assert(!r3.skipped && r3.removed === 1, "stale removed");
  await ingester.flush();
  chunks = await listChunksScoped(ctx, "rag-code", namespace);
  assert(chunks.length === 1 && chunks[0].text.includes("two"), "only fresh chunk remains");
});

Deno.test("live hook: putFile indexes, removeFile removes (debounced flush)", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace);
  setRagIngestCaps(null);
  setLiveIndexCaps(null);
  installLiveFileIndexing();
  const s = store(ctx.caps);
  await putFile(s, "src/live.ts", new TextEncoder().encode("export function liveFn() { return 7; }\n"));
  await flushLiveFileIndex();
  await flushRagIngest();
  let chunks = await listChunksScoped(ctx, "rag-code", namespace);
  assert(chunks.some((c) => c.text.includes("liveFn")), `live indexed: ${chunks.length}`);
  await removeFile(s, "src/live.ts");
  // Delete path is async fire-and-forget; give it a tick.
  await new Promise((r) => setTimeout(r, 50));
  chunks = await listChunksScoped(ctx, "rag-code", namespace);
  assert(!chunks.some((c) => c.links?.filePath === "src/live.ts"), "chunks removed on delete");
});

Deno.test("indexWorkspaceLive: manual whole-workspace, incremental second run", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace);
  const s = store(ctx.caps);
  const enc = new TextEncoder();
  await putFile(s, "src/x.py", enc.encode("def x():\n    return 1\n"));
  await putFile(s, "README.md", enc.encode("# Title\n\nhello workspace\n"));
  await putFile(s, ".env", enc.encode("SECRET=nope\n"));
  const r1 = await indexWorkspaceLive(ctx, { embed: stubEmbed });
  assert(r1.filesIndexed === 2, `indexed 2, got ${JSON.stringify(r1)}`);
  assert(r1.indexed >= 2 && r1.failed === 0);
  const r2 = await indexWorkspaceLive(ctx, { embed: stubEmbed });
  assert(r2.filesIndexed === 0 && r2.filesSkipped >= 2, "second run incremental");
  const docs = await listChunksScoped(ctx, "rag-docs", namespace);
  assert(docs.some((c) => c.text.includes("hello workspace")));
  const code = await listChunksScoped(ctx, "rag-code", namespace);
  assert(!JSON.stringify(code).includes("SECRET=nope"), ".env not indexed");
});

Deno.test("conversation save indexing: only new messages enqueued", async () => {
  const namespace = ns();
  const conv = `conv-${crypto.randomUUID()}`;
  const msgs = [
    { role: "user", content: "first question" },
    { role: "assistant", content: [{ type: "text", text: "first answer" }] },
  ];
  assert(await indexConversationMessages({ namespace, conversationId: conv, messages: msgs }) === 2);
  assert(await indexConversationMessages({ namespace, conversationId: conv, messages: msgs }) === 0, "re-save deduped");
  assert(
    await indexConversationMessages({
      namespace,
      conversationId: conv,
      messages: [...msgs, { role: "user", content: "second question" }],
    }) === 1,
    "only the new message",
  );
});

Deno.test("admin overview + chunks: all indexes and embeddings visible", async () => {
  const namespace = ns();
  const ctx = ctxFor(namespace);
  const ingester = createRagIngester({ embed: stubEmbed });
  await indexFileText(ctx.caps, namespace, "src/a.py", "def adm():\n    return 3\n", "sha-adm", { ingester });
  await ingester.flush();
  const overview = await ragAdminOverview(ctx);
  assert(overview.totals.chunks >= 1);
  assert(overview.live_indexed_files === 1);
  const code = overview.collections.find((c) => c.name === "rag-code");
  assert(code && code.chunks === 1 && code.embed_models[0].model === "test-embed-384");
  assert("available" in overview.service && "health_url" in overview.service);

  const page = await ragAdminChunks(ctx, { collection: "rag-code", limit: 10 });
  assert(page.total === 1 && page.returned === 1);
  const c = page.chunks[0];
  assert(c.text.includes("adm") && c.dims === 384 && c.vec_bytes === 384);
  assert(c.vec_preview.length === 8, "vector preview, not dump");
  const filtered = await ragAdminChunks(ctx, { q: "no-such-text-xyz" });
  assert(filtered.total === 0);
});

Deno.test("service status: available flag + root/health URLs", () => {
  const status = embedEndpointStatus();
  assert(typeof status.available === "boolean");
  assert("root_url" in status && "health_url" in status);
  if (status.root_url) {
    assert(String(status.health_url).endsWith("/health"));
  }
});

Deno.test("panel wiring: service row, manual and admin controls present", async () => {
  const read = (p: string) => Deno.readTextFile(new URL("../" + p, import.meta.url));
  const html = await read("index.html");
  for (const id of ["rag-service", "rag-service-health", "rag-embed-manual", "rag-index-workspace", "rag-admin-overview", "rag-admin-chunks"]) {
    assert(html.includes(`id="${id}"`), `index.html has ${id}`);
  }
  const panel = await read("ui/rag-panel.js");
  for (const needle of ["/v1/rag/service", "/v1/rag/admin/embed", "/v1/rag/admin/index-workspace", "/v1/rag/admin/overview", "/v1/rag/admin/chunks"]) {
    assert(panel.includes(needle), `panel calls ${needle}`);
  }
  const routes = await read("routes/rag.ts");
  assert(routes.includes("installLiveFileIndexing()"), "live hook installed");
  const conv = await read("routes/conversations.ts");
  assert(conv.includes("indexConversationMessages"), "saves indexed");
});
