// Memory cuts (Dec 15 OOM): boot graph must not statically import the
// TypeScript compiler (~49 MB RSS), the embedder must refuse to load
// into a hot process, and caches carry byte caps, not just counts.
import { embedderLoadAllowed, memoryLevel } from "../engine/memory-governor.ts";
import { gzipCacheStats } from "../engine/bandwidth.ts";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

Deno.test("governor thresholds shed far below the 512MB kill", () => {
  assert(memoryLevel(259) === "ok", "259 ok");
  assert(memoryLevel(260) === "warn", "260 warn");
  assert(memoryLevel(320) === "shed", "320 shed");
  assert(memoryLevel(380) === "critical", "380 critical");
  assert(embedderLoadAllowed(319), "embedder may load at 319");
  assert(!embedderLoadAllowed(320), "embedder load refused at 320");
  assert(!embedderLoadAllowed(450), "embedder load refused at 450");
});

Deno.test("boot graph has no static typescript import in AST/semantic tools", async () => {
  for (const f of ["toolbox/files/ast-parse.ts", "toolbox/files/ast-tools.ts", "toolbox/workspace-semantic.ts"]) {
    const src = await Deno.readTextFile(new URL("../" + f, import.meta.url));
    assert(!/^import ts from "typescript";/m.test(src), `${f} statically imports typescript`);
    assert(src.includes("ts-lazy"), `${f} uses the lazy loader`);
  }
  const lazy = await Deno.readTextFile(new URL("../toolbox/ts-lazy.ts", import.meta.url));
  assert(lazy.includes('import("typescript")'), "lazy loader dynamic-imports");
});

Deno.test("embedder pressure gate + fast idle unload wired", async () => {
  const src = await Deno.readTextFile(new URL("../toolbox/neural-embed.ts", import.meta.url));
  assert(src.includes("embedderLoadAllowed()"), "load gate present");
  assert(src.includes("15_000"), "15s idle unload default");
  assert(src.includes("i += 16"), "chunked inference bounds transient allocation");
});

Deno.test("gzip cache is byte-capped", async () => {
  const src = await Deno.readTextFile(new URL("../engine/bandwidth.ts", import.meta.url));
  assert(src.includes("GZIP_CACHE_MAX_BYTES = 2 * 1024 * 1024"), "2MB gzip cap");
  const stats = gzipCacheStats();
  assert(stats.bytes <= 2 * 1024 * 1024, "resident gzip bytes within cap");
});

Deno.test("heap cap tightened in start task", async () => {
  const deno = await Deno.readTextFile(new URL("../deno.json", import.meta.url));
  assert(deno.includes("--max-old-space-size=160"), "160MB old-space cap");
});
