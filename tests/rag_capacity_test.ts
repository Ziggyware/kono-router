import { executeTool, type ToolExecutionOk } from "../tools.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function run(
  name: string,
  args: Record<string, unknown>,
  options: { namespace: string },
) {
  const result = await executeTool(name, args, {
    caps: { namespace: options.namespace },
  });
  if (!result.ok) throw new Error(result.error);
  return (result as ToolExecutionOk).result as Record<string, any>;
}

Deno.test("rag index enforces its chunk ceiling without partially adding overflow", async () => {
  const ns = `rag-cap-${crypto.randomUUID()}`;
  const batchText = (batch: number) =>
    Array.from({ length: 625 }, (_, i) => {
      const prefix = `${String(batch).padStart(2, "0")}_${
        String(i).padStart(4, "0")
      }`;
      return prefix + "x".repeat(200 - prefix.length);
    }).join("");
  for (let batch = 0; batch < 8; batch++) {
    const indexed = await run("rag_index", {
      collection: "bounded",
      chunk_chars: 200,
      overlap: 0,
      docs: [{ id: `batch-${batch}`, text: batchText(batch) }],
    }, { namespace: ns });
    assert(
      indexed.chunks_added === 625,
      `batch ${batch}: ${JSON.stringify(indexed)}`,
    );
  }
  const before = await run("rag_collections", { collection: "bounded" }, {
    namespace: ns,
  });
  assert(before.chunks === 5000, `ceiling setup ${before.chunks}`);
  const overflow = await executeTool("rag_index", {
    collection: "bounded",
    chunk_chars: 200,
    overlap: 0,
    docs: [{ id: "overflow", text: `overflow-${"z".repeat(191)}` }],
  }, { caps: { namespace: ns } });
  assert(
    !overflow.ok && /limit is 5000/.test(overflow.error),
    "overflow is rejected before writing",
  );
  const after = await run("rag_collections", { collection: "bounded" }, {
    namespace: ns,
  });
  assert(
    after.chunks === before.chunks && after.chars === before.chars,
    "rejected indexing leaves the collection unchanged",
  );
});
