/** Multi-key provider pool: many keys per provider, non-LLM never pooled. */
import {
  addPoolKeys, addPoolKeysStored, clearAddedPoolKeys, clearAddedPoolKeysStored,
  keyPoolStatus, parseKeyBlob, resetKeyPoolForTest, warmKeyPool,
  pickPoolKey, poolKeysFor, poolProviderUsable, keyPoolProvider,
} from "../engine/key-pool.ts";
import { KEYED_PROVIDERS, PROVIDERS } from "../engine/providers/catalog.ts";

function assert(cond: unknown, msg: string) { if (!cond) throw new Error(msg); }

Deno.test("key pool: parse blob separators and dedupe", () => {
  assert(parseKeyBlob("aaaaaaaa1, bbbbbbbb2;cccccccc3\ndddddddd4 aaaaaaaa1").length === 4, "parse");
  assert(parseKeyBlob("short, tiny").length === 0, "too short dropped");
});

Deno.test("key pool: env many-keys + numbered + runtime add", () => {
  const prev = Deno.env.get("GROQ_API_KEYS"), prev1 = Deno.env.get("GROQ_API_KEY_1");
  try {
    Deno.env.set("GROQ_API_KEYS", "groqkey-aaaa1111, groqkey-bbbb2222\ngroqkey-cccc3333");
    Deno.env.set("GROQ_API_KEY_1", "groqkey-dddd4444");
    assert(poolKeysFor("groq").length === 4, `env pool ${poolKeysFor("groq").length}`);
    const r = addPoolKeys("groq", "groqkey-eeee5555 groqkey-aaaa1111");
    assert(r.added === 1 && r.total === 5, `add ${JSON.stringify(r)}`);
    assert(poolKeysFor("groq").includes(pickPoolKey("groq")!), "pick from pool");
    assert(poolProviderUsable(keyPoolProvider("groq")!), "groq usable");
    const spec = PROVIDERS.find((p) => p.id === "groq");
    assert(spec?.isConfigured(), "groq in dispatch when keyed");
  } finally {
    clearAddedPoolKeys("groq");
    if (prev === undefined) Deno.env.delete("GROQ_API_KEYS"); else Deno.env.set("GROQ_API_KEYS", prev);
    if (prev1 === undefined) Deno.env.delete("GROQ_API_KEY_1"); else Deno.env.set("GROQ_API_KEY_1", prev1);
  }
});

Deno.test("key pool: listed providers present, non-LLM never pooled", () => {
  const ids = new Set(keyPoolStatus().providers.map((p) => p.id));
  for (const id of ["pollinations", "zerolimitai", "gemini", "openai", "siliconflow", "together",
    "fireworks", "apifeeellm", "cerebras", "sambanova", "github-models", "mistral", "cloudflare",
    "deepinfra", "orcarouter", "huggingface", "azure-openai", "inception", "anthropic", "nvidia",
    "kimi", "deepseek", "llm7", "runcrate", "arena", "muse"]) assert(ids.has(id), `missing ${id}`);
  for (const id of ["stripe", "turso", "etherscan", "runway", "valtown"]) {
    assert(poolKeysFor(id).length === 0, `${id} pooled`);
    let threw = false;
    try { addPoolKeys(id, "somekey-12345678"); } catch { threw = true; }
    assert(threw, `${id} accepted keys`);
  }
  // Status never leaks values.
  Deno.env.set("OPENAI_API_KEYS", "sk-secretvalue123456");
  try {
    assert(!JSON.stringify(keyPoolStatus()).includes("secretvalue"), "status leaks key");
  } finally { Deno.env.delete("OPENAI_API_KEYS"); }
  // Every keyed provider is in the dispatch catalog exactly once.
  const catalogIds = PROVIDERS.map((p) => p.id);
  for (const p of KEYED_PROVIDERS) assert(catalogIds.filter((i) => i === p.id).length === 1, p.id);
});

Deno.test("empty documents are never indexed", async () => {
  const { isEmptyDocumentText } = await import("../toolbox/rag-schema.ts");
  const { buildDocChunks } = await import("../toolbox/rag-code.ts");
  const { buildFileChunks } = await import("../toolbox/rag-live.ts");
  assert(isEmptyDocumentText("  \n\n  ") && isEmptyDocumentText("# ---\n***"), "empty detected");
  assert(!isEmptyDocumentText("# Title"), "title not empty");
  assert((await buildDocChunks({ namespace: "t", path: "a.md", text: " \n---\n" })).length === 0, "doc empty");
  assert((await buildFileChunks("t", "a.ts", "   \n", "sha")).length === 0, "file empty");
});

Deno.test("key pool: Settings-added keys are stored and survive a restart", async () => {
  resetKeyPoolForTest();
  try {
    const r = await addPoolKeysStored("groq", "groqkey-stored1111, groqkey-stored2222");
    assert(r.added === 2, `stored add ${JSON.stringify(r)}`);
    assert(keyPoolStatus().storage.loaded, "storage loaded reported");
    // Simulate deploy/restart: in-memory pool wiped, reload from KV.
    resetKeyPoolForTest();
    assert(poolKeysFor("groq").length === 0, "pool empty before reload");
    await warmKeyPool();
    assert(poolKeysFor("groq").length === 2, `keys restored ${poolKeysFor("groq").length}`);
    assert(!JSON.stringify(keyPoolStatus()).includes("stored1111"), "status leaks stored key");
    await clearAddedPoolKeysStored("groq");
    resetKeyPoolForTest();
    await warmKeyPool();
    assert(poolKeysFor("groq").length === 0, "clear persisted");
  } finally {
    await clearAddedPoolKeysStored("groq").catch(() => {});
    resetKeyPoolForTest();
  }
});

Deno.test("key pool: Settings-added keys are used — hints/dispatch see them, even after restart", async () => {
  const { providerModelHints } = await import("../engine/registry.ts");
  const { activeProviderList } = await import("../engine/providers/catalog.ts");
  resetKeyPoolForTest();
  try {
    await clearAddedPoolKeysStored("cerebras").catch(() => {});
    const before = await providerModelHints();
    assert(!before.has("cerebras") || Deno.env.get("CEREBRAS_API_KEY"), "cerebras hintless before keys");
    const r = await addPoolKeysStored("cerebras", "cerebras-storedkey1111");
    assert(r.added === 1 && r.stored !== undefined, `stored ${JSON.stringify(r)}`);
    // Hints are not frozen at first build: the newly keyed provider is
    // dispatchable with its real default model, not the universal alias.
    const after = await providerModelHints();
    assert(after.get("cerebras")?.[0] === "llama-3.3-70b", `cerebras hint ${after.get("cerebras")}`);
    assert((await activeProviderList()).some((p) => p.id === "cerebras" && p.isConfigured()), "cerebras in dispatch");
    // Restart: in-memory pool wiped; hints/dispatch warm from KV first.
    resetKeyPoolForTest();
    const revived = await providerModelHints();
    assert(revived.get("cerebras")?.[0] === "llama-3.3-70b", "stored key revives hint after restart");
    assert(pickPoolKey("cerebras") === "cerebras-storedkey1111", "stored key is the picked key");
    await clearAddedPoolKeysStored("cerebras");
    const cleared = await providerModelHints();
    assert(!cleared.has("cerebras") || Deno.env.get("CEREBRAS_API_KEY"), "clear removes hint");
  } finally {
    await clearAddedPoolKeysStored("cerebras").catch(() => {});
    resetKeyPoolForTest();
  }
});
