// Smoke the standalone embedding service: health + discovery +
// one embeddings call. Usage:
//   deno run -A scripts/smoke-embed.ts [baseUrl]
// Default http://localhost:8001. Set KONO_EMBED_KEY if the service
// requires auth. Exit code nonzero on any failure.
const base = (Deno.args[0] ?? "http://localhost:8001").replace(/\/+$/, "");
const key = Deno.env.get("KONO_EMBED_KEY")?.trim();
const auth: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
let fail = 0;
async function check(path: string, init?: RequestInit): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(base + path, { ...init, signal: AbortSignal.timeout(60000) });
    console.log(`${r.status} ${path}`);
    if (!r.ok) { fail++; await r.body?.cancel(); return null; }
    return await r.json() as Record<string, unknown>;
  } catch (e) {
    console.log(`ERR ${path} ${e}`);
    fail++;
    return null;
  }
}
try {
  const r = await fetch(base + "/", { signal: AbortSignal.timeout(60000) });
  const html = await r.text();
  console.log(`${r.status} / (html dashboard)`);
  if (!r.ok || !html.includes("kono-embeddings")) { console.log("  dashboard invalid"); fail++; }
} catch (e) { console.log(`ERR / ${e}`); fail++; }
const health = await check("/health");
if (health) console.log(`  service=${health.service} model=${health.model} dims=${health.dims} neural_loaded=${health.neural_loaded}`);
const doc = await check("/.well-known/kono-embeddings");
if (doc && doc.service !== "kono-embeddings") { console.log("  discovery document invalid"); fail++; }
const emb = await check("/v1/embeddings", {
  method: "POST",
  headers: { "content-type": "application/json", ...auth },
  body: JSON.stringify({ input: ["smoke test", "embedding service"] }),
});
const rows = (emb?.data ?? []) as Array<{ embedding?: number[] }>;
if (emb) {
  console.log(`  model=${emb.model} vectors=${rows.length} dims=${rows[0]?.embedding?.length ?? 0}`);
  if (rows.length !== 2 || !rows[0]?.embedding?.length) fail++;
}
console.log(fail ? `smoke:embed FAILED (${fail})` : "smoke:embed OK");
if (fail) Deno.exit(1);
