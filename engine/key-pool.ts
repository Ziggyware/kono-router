/** Multi-key provider pool.
 *
 * Every provider may carry MANY keys: paste them comma / space / semicolon /
 * newline separated into `<PREFIX>_API_KEYS` (or `_API_KEY`, `_API_TOKEN(S)`,
 * numbered `_API_KEY_1`…`_API_KEY_20`, or a provider alias), or add them at
 * runtime from Settings → Provider key pool (admin; stored in server KV so
 * they survive restarts/deploys). Keys are
 * pooled, deduped, and picked healthily (rejected/quota keys are benched by
 * key-health, shared across providers). Key values are never returned by any
 * status view — counts and env names only.
 *
 * Non-LLM credentials (Stripe, Etherscan, Turso, Runway, …) are catalogued
 * as kind:"non-llm" so they are recognised and reported, but they are NEVER
 * sent to a chat endpoint.
 */
import { selectHealthyKey } from "./dispatch/key-health.ts";
import { kv, KV_STORAGE_STATUS } from "../state.ts";

export interface KeyPoolProvider {
  id: string;
  name: string;
  kind: "llm" | "non-llm";
  /** Env prefixes; `<P>_API_KEY(S)`, `<P>_API_TOKEN(S)`, `<P>_API_KEY_1..20`. */
  prefixes: string[];
  /** Extra exact env names that hold keys for this provider. */
  envs?: string[];
  /** OpenAI-compatible base (…/v1). Empty = needs `<PREFIX>_BASE_URL`. */
  baseUrl?: string;
  defaultModel?: string;
  /** Auth header style. Default bearer. */
  auth?: "bearer" | "x-api-key" | "api-key";
  /** Extra env that must be set for the endpoint URL to exist. */
  requiresEnv?: string[];
  note?: string;
}

const P = (
  id: string, name: string, prefixes: string[], baseUrl: string, defaultModel: string,
  extra: Partial<KeyPoolProvider> = {},
): KeyPoolProvider => ({ id, name, kind: "llm", prefixes, baseUrl, defaultModel, ...extra });
const N = (id: string, name: string, prefixes: string[], note: string, envs?: string[]): KeyPoolProvider =>
  ({ id, name, kind: "non-llm", prefixes, note, envs });

export const KEY_POOL_PROVIDERS: KeyPoolProvider[] = [
  P("openrouter", "OpenRouter", ["OPENROUTER"], "https://openrouter.ai/api/v1", "openrouter/free"),
  P("pollinations", "Pollinations (enter.pollinations.ai)", ["POLLINATIONS"], "https://gen.pollinations.ai/v1", "openai"),
  P("zerolimitai", "ZeroLimitAI", ["ZEROLIMITAI", "ZERO_LIMIT_AI"], "", "", { note: "Set ZEROLIMITAI_BASE_URL to its OpenAI-compatible base." }),
  P("gemini", "Google Gemini", ["GEMINI", "GOOGLE"], "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash", { envs: ["GOOGLE_GENERATIVE_AI_API_KEY"] }),
  P("openai", "OpenAI", ["OPENAI"], "https://api.openai.com/v1", "gpt-4o-mini"),
  P("groq", "Groq", ["GROQ"], "https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"),
  P("siliconflow", "SiliconFlow", ["SILICONFLOW"], "https://api.siliconflow.com/v1", "Qwen/Qwen2.5-72B-Instruct"),
  P("together", "Together AI", ["TOGETHER"], "https://api.together.xyz/v1", "meta-llama/Llama-3.3-70B-Instruct-Turbo"),
  P("fireworks", "Fireworks AI", ["FIREWORKS"], "https://api.fireworks.ai/inference/v1", "accounts/fireworks/models/llama-v3p3-70b-instruct"),
  P("apifeeellm", "ApiFeeeLLM", ["APIFEEELLM", "API_FEEE_LLM"], "", "", { note: "Set APIFEEELLM_BASE_URL to its OpenAI-compatible base." }),
  P("cerebras", "Cerebras", ["CEREBRAS"], "https://api.cerebras.ai/v1", "llama-3.3-70b"),
  // $0-priced Z.AI GLM-4.7-flash: 30B-A3B MoE, 200K ctx, OpenAI-compatible.
  // Requires a Z.AI Standard API key (free, no card) — routing only engages once one is in the pool.
  // Unverified live from this sandbox; first keyed request exercises it through the normal adaptive path.
  P("zai", "Z.AI (GLM-4.7-Flash, $0)", ["ZAI", "Z.AI", "ZHIPU"], "https://api.z.ai/api/paas/v4", "glm-4.7-flash"),
  P("sambanova", "SambaNova", ["SAMBANOVA"], "https://api.sambanova.ai/v1", "Meta-Llama-3.3-70B-Instruct"),
  P("github-models", "GitHub Models", ["GITHUB_MODELS", "GITHUB"], "https://models.github.ai/inference", "openai/gpt-4o-mini",
    { note: "Uses GITHUB_MODELS_API_KEY / GITHUB_API_KEY — never a repo GITHUB_TOKEN." }),
  P("mistral", "Mistral", ["MISTRAL"], "https://api.mistral.ai/v1", "mistral-small-latest"),
  P("cloudflare", "Cloudflare Workers AI", ["CLOUDFLARE", "CF"], "", "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    { requiresEnv: ["CLOUDFLARE_ACCOUNT_ID"], note: "Base is built from CLOUDFLARE_ACCOUNT_ID; or set CLOUDFLARE_BASE_URL." }),
  P("deepinfra", "DeepInfra", ["DEEPINFRA"], "https://api.deepinfra.com/v1/openai", "meta-llama/Meta-Llama-3.3-70B-Instruct"),
  P("orcarouter", "OrcaRouter", ["ORCAROUTER", "ORCA_ROUTER"], "", "", { note: "Set ORCAROUTER_BASE_URL to its OpenAI-compatible base." }),
  P("huggingface", "Hugging Face", ["HUGGINGFACE", "HF"], "https://router.huggingface.co/v1", "Qwen/Qwen2.5-Coder-32B-Instruct", { envs: ["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"] }),
  P("azure-openai", "Microsoft Azure OpenAI (msft)", ["AZURE_OPENAI", "MSFT", "AZURE"], "", "",
    { auth: "api-key", requiresEnv: ["AZURE_OPENAI_ENDPOINT"], note: "Set AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_MODEL (deployment name)." }),
  P("inception", "Inception Labs", ["INCEPTION", "INCEPTIONLABS"], "https://api.inceptionlabs.ai/v1", "mercury"),
  P("anthropic", "Anthropic Claude", ["ANTHROPIC", "CLAUDE"], "https://api.anthropic.com/v1", "claude-3-5-haiku-latest"),
  P("nvidia", "NVIDIA NIM", ["NVIDIA"], "https://integrate.api.nvidia.com/v1", "meta/llama-3.3-70b-instruct"),
  P("kimi", "Moonshot Kimi", ["KIMI", "MOONSHOT"], "https://api.moonshot.ai/v1", "moonshot-v1-8k"),
  P("deepseek", "DeepSeek", ["DEEPSEEK"], "https://api.deepseek.com/v1", "deepseek-chat"),
  P("llm7", "LLM7", ["LLM7"], "https://api.llm7.io/v1", "gpt-oss"),
  P("runcrate", "RunCrate", ["RUNCRATE"], "", "", { note: "Set RUNCRATE_BASE_URL to its OpenAI-compatible base." }),
  P("arena", "Arena", ["ARENA"], "", "", { note: "No public chat API known; set ARENA_BASE_URL if you have one." }),
  P("muse", "Muse", ["MUSE"], "", "", { note: "No public chat API; set MUSE_BASE_URL if you have one." }),
  // Recognised, never routed to chat.
  N("valtown", "Val Town (VT)", ["VT", "VALTOWN", "VAL_TOWN"], "Deploy/hosting token, not an LLM key.", ["VT_API_TOKEN"]),
  N("etherscan", "Etherscan", ["ETHERSCAN"], "Blockchain explorer key, not an LLM key."),
  N("stripe", "Stripe", ["STRIPE"], "Payments key, never sent to a model."),
  N("runway", "Runway", ["RUNWAY", "RUNWAYML"], "Video generation secret, not a chat key.", ["RUNWAYML_API_SECRET"]),
  N("turso", "Turso", ["TURSO"], "Database token (e.g. band-bits), not an LLM key."),
  N("cjdropshipping", "CJ Dropshipping", ["CJ", "CJDROPSHIPPING"], "Commerce API key, not an LLM key."),
  N("magicweave", "MagicWeave", ["MAGICWEAVE"], "Not a known chat endpoint; not routed."),
  N("mcp-bridge", "MCP Bridge", ["MCP_BRIDGE"], "Tool bridge credential, not an LLM key."),
  N("router", "This router (ROUTER_API_KEY)", ["ROUTER"], "KONO's own inbound key; never used upstream."),
];

export function keyPoolProvider(id: string): KeyPoolProvider | undefined {
  return KEY_POOL_PROVIDERS.find((p) => p.id === id);
}

/** Split a pasted key blob: comma / semicolon / whitespace / newline separated. */
export function parseKeyBlob(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).map((k) => k.trim()).filter((k) => k.length >= 8 && !/[\x00-\x1f\x7f]/.test(k)))];
}

function envNamesFor(p: KeyPoolProvider): string[] {
  const names = [...(p.envs ?? [])];
  for (const pre of p.prefixes) {
    names.push(`${pre}_API_KEYS`, `${pre}_API_KEY`, `${pre}_API_TOKENS`, `${pre}_API_TOKEN`);
    for (let i = 1; i <= 20; i++) names.push(`${pre}_API_KEY_${i}`);
  }
  // A repo token must never be drafted into model duty.
  return names.filter((n) => n !== "GITHUB_TOKEN" && n !== "GH_TOKEN");
}

/** Runtime-added keys (Settings UI), per provider. Persisted in server KV
 * (never returned by any status view) and merged back at boot — the old
 * process-memory-only pool lost every Settings-added key on each deploy. */
const addedKeys = new Map<string, string[]>();
export const KEY_POOL_KV_KEY = ["key_pool_added_v1"] as const;
/** Runtime endpoint overrides (base URL + default model) per provider —
 *  e.g. provisioned from the user's key sheet after Google sign-in.
 *  Env vars still win over these; the static catalog entry is the last
 *  fallback. Values are configuration, never secrets, but are still not
 *  echoed anywhere beyond the counts-only status. */
const endpointOverrides = new Map<string, { baseUrl?: string; model?: string }>();
export const KEY_POOL_ENDPOINTS_KV_KEY = ["key_pool_endpoints_v1"] as const;
let poolLoaded = false;
let poolLoad: Promise<void> | null = null;
let poolLoadFailedAt = 0;

/** Load stored Settings-added keys into the pool (once, coalesced). */
export function warmKeyPool(): Promise<void> {
  if (poolLoaded) return Promise.resolve();
  if (Date.now() - poolLoadFailedAt < 30_000) return Promise.resolve();
  poolLoad ??= (async () => {
    try {
      const entry = await kv.get(KEY_POOL_KV_KEY);
      const rec = entry.value as { providers?: Record<string, unknown> } | null;
      for (const [id, keys] of Object.entries(rec?.providers ?? {})) {
        const prov = keyPoolProvider(id);
        if (!prov || prov.kind !== "llm" || !Array.isArray(keys)) continue;
        const clean = keys.filter((k): k is string => typeof k === "string" && k.length >= 8);
        addedKeys.set(id, [...new Set([...(addedKeys.get(id) ?? []), ...clean])].slice(0, 200));
      }
      const ep = await kv.get(KEY_POOL_ENDPOINTS_KV_KEY);
      const epRec = ep.value as { providers?: Record<string, unknown> } | null;
      for (const [id, v] of Object.entries(epRec?.providers ?? {})) {
        const o = v as { baseUrl?: unknown; model?: unknown };
        endpointOverrides.set(id, {
          ...(typeof o.baseUrl === "string" && o.baseUrl ? { baseUrl: o.baseUrl } : {}),
          ...(typeof o.model === "string" && o.model ? { model: o.model } : {}),
        });
      }
      poolLoaded = true;
    } catch {
      poolLoadFailedAt = Date.now(); // env keys still work; retry after backoff
    }
  })().finally(() => { poolLoad = null; });
  return poolLoad;
}

async function persistAddedKeys(): Promise<void> {
  const providers: Record<string, string[]> = {};
  for (const [id, keys] of addedKeys) if (keys.length) providers[id] = keys;
  await kv.set(KEY_POOL_KV_KEY, { version: 1, providers, updated_at: Date.now() });
}

export function envKeysFor(p: KeyPoolProvider): string[] {
  const out: string[] = [];
  for (const name of envNamesFor(p)) {
    const v = Deno.env.get(name);
    if (v) out.push(...parseKeyBlob(v));
  }
  return [...new Set(out)];
}

export function poolKeysFor(id: string): string[] {
  if (!poolLoaded) void warmKeyPool(); // stored keys join dispatch ASAP
  const p = keyPoolProvider(id);
  if (!p || p.kind !== "llm") return [];
  return [...new Set([...envKeysFor(p), ...(addedKeys.get(id) ?? [])])];
}

export function pickPoolKey(id: string): string | null {
  return selectHealthyKey(poolKeysFor(id));
}

/** Add many keys at once (paste blob). Returns how many were new. */
export function addPoolKeys(id: string, blob: string): { added: number; total: number } {
  const p = keyPoolProvider(id);
  if (!p) throw new Error(`Unknown provider: ${id}`);
  if (p.kind !== "llm") throw new Error(`${p.name} is not an LLM provider; its keys are never pooled for chat.`);
  const incoming = parseKeyBlob(blob);
  if (!incoming.length) throw new Error("No keys found in the pasted text.");
  const existing = new Set(poolKeysFor(id));
  const fresh = incoming.filter((k) => !existing.has(k));
  const cur = addedKeys.get(id) ?? [];
  addedKeys.set(id, [...new Set([...cur, ...fresh])].slice(0, 200));
  return { added: fresh.length, total: poolKeysFor(id).length };
}

export function clearAddedPoolKeys(id: string): void {
  addedKeys.delete(id);
}

/** Add keys and durably store them; rolls back in-memory on storage failure
 * so the UI never claims "added" for keys that would vanish on restart. */
export async function addPoolKeysStored(id: string, blob: string): Promise<{ added: number; total: number; stored: boolean }> {
  await warmKeyPool();
  const before = addedKeys.get(id);
  const r = addPoolKeys(id, blob);
  try {
    await persistAddedKeys();
  } catch (e) {
    if (before) addedKeys.set(id, before); else addedKeys.delete(id);
    throw new Error(`Keys were NOT stored: server storage failed (${e instanceof Error ? e.message : "unknown"}). Try again.`);
  }
  return { ...r, stored: KV_STORAGE_STATUS.persistent };
}

/** Clear a provider's Settings-added keys, durably. */
export async function clearAddedPoolKeysStored(id: string): Promise<void> {
  await warmKeyPool();
  const before = addedKeys.get(id);
  addedKeys.delete(id);
  try {
    await persistAddedKeys();
  } catch (e) {
    if (before) addedKeys.set(id, before);
    throw new Error(`Clear was NOT stored: server storage failed (${e instanceof Error ? e.message : "unknown"}). Try again.`);
  }
}

/** Set (or clear) a provider's runtime base URL / default model, durably.
 *  Used when a key source (the user's Google sheet) supplies the endpoint
 *  for a provider whose catalog entry has none. Values must be plausible
 *  URLs / model ids — never key material. */
export async function setPoolEndpointStored(
  id: string,
  opts: { baseUrl?: string; model?: string },
): Promise<{ base_url: string | null; model: string | null; stored: boolean }> {
  await warmKeyPool();
  const p = keyPoolProvider(id);
  if (!p || p.kind !== "llm") throw new Error(`Unknown LLM provider: ${id}`);
  const next: { baseUrl?: string; model?: string } = { ...endpointOverrides.get(id) };
  if (opts.baseUrl !== undefined) {
    const url = opts.baseUrl.trim().replace(/\/+$/, "");
    if (url) {
      if (!/^https?:\/\//i.test(url)) throw new Error("Base URL must start with http:// or https://");
      if (url.length > 500) throw new Error("Base URL too long.");
      next.baseUrl = url;
    } else delete next.baseUrl;
  }
  if (opts.model !== undefined) {
    const model = opts.model.trim();
    if (model) {
      if (model.length > 200 || /[\s\x00-\x1f]/.test(model)) throw new Error("Invalid default model id.");
      next.model = model;
    } else delete next.model;
  }
  const before = endpointOverrides.get(id);
  if (next.baseUrl || next.model) endpointOverrides.set(id, next);
  else endpointOverrides.delete(id);
  try {
    const providers: Record<string, { baseUrl?: string; model?: string }> = {};
    for (const [pid, v] of endpointOverrides) providers[pid] = v;
    await kv.set(KEY_POOL_ENDPOINTS_KV_KEY, { version: 1, providers, updated_at: Date.now() });
  } catch (e) {
    if (before) endpointOverrides.set(id, before); else endpointOverrides.delete(id);
    throw new Error(`Endpoint was NOT stored: server storage failed (${e instanceof Error ? e.message : "unknown"}).`);
  }
  return {
    base_url: endpointOverrides.get(id)?.baseUrl ?? null,
    model: endpointOverrides.get(id)?.model ?? null,
    stored: KV_STORAGE_STATUS.persistent,
  };
}

export function poolEndpointOverride(id: string): { baseUrl?: string; model?: string } {
  return endpointOverrides.get(id) ?? {};
}

/** Resolved OpenAI-compatible base URL, honouring `<PREFIX>_BASE_URL`. */
export function poolBaseUrl(p: KeyPoolProvider): string {
  for (const pre of p.prefixes) {
    const v = Deno.env.get(`${pre}_BASE_URL`)?.trim();
    if (v) return v.replace(/\/+$/, "");
  }
  if (p.id === "cloudflare") {
    const acct = Deno.env.get("CLOUDFLARE_ACCOUNT_ID")?.trim();
    if (acct) return `https://api.cloudflare.com/client/v4/accounts/${acct}/ai/v1`;
  }
  if (p.id === "azure-openai") {
    const ep = Deno.env.get("AZURE_OPENAI_ENDPOINT")?.trim().replace(/\/+$/, "");
    if (ep) return `${ep}/openai/v1`;
  }
  const override = endpointOverrides.get(p.id)?.baseUrl;
  if (override) return override;
  return p.baseUrl ?? "";
}

export function poolDefaultModel(p: KeyPoolProvider): string {
  for (const pre of p.prefixes) {
    const v = Deno.env.get(`${pre}_MODEL`)?.trim();
    if (v) return v;
  }
  const override = endpointOverrides.get(p.id)?.model;
  if (override) return override;
  return p.defaultModel ?? "";
}

/** Usable right now: LLM kind, at least one pooled key, a base URL, a model. */
export function poolProviderUsable(p: KeyPoolProvider): boolean {
  return p.kind === "llm" && poolKeysFor(p.id).length > 0 && Boolean(poolBaseUrl(p)) && Boolean(poolDefaultModel(p));
}

export function poolAuthHeaders(p: KeyPoolProvider, key: string): Record<string, string> {
  if (p.auth === "x-api-key") return { "x-api-key": key };
  if (p.auth === "api-key") return { "api-key": key };
  return { "Authorization": `Bearer ${key}` };
}

/** Counts-only status for admin UI / health. Never includes key values. */
/** Provider ids the user actually has key access to (env or Settings
 *  pool, usable endpoint). Ranking prefers these services first. */
export function keyAccessProviderIds(): Set<string> {
  return new Set(KEY_POOL_PROVIDERS.filter((p) => p.kind === "llm" && poolProviderUsable(p)).map((p) => p.id));
}

export function keyPoolStatus() {
  return {
    storage: { backend: KV_STORAGE_STATUS.backend, persistent: KV_STORAGE_STATUS.persistent, loaded: poolLoaded },
    providers: KEY_POOL_PROVIDERS.map((p) => {
      const env = p.kind === "llm" ? envKeysFor(p).length : 0;
      const added = addedKeys.get(p.id)?.length ?? 0;
      return {
        id: p.id, name: p.name, kind: p.kind,
        env_keys: env, added_keys: added, total_keys: env + added,
        base_url: p.kind === "llm" ? poolBaseUrl(p) || null : null,
        default_model: p.kind === "llm" ? poolDefaultModel(p) || null : null,
        usable: poolProviderUsable(p),
        env_names: envNamesFor(p).slice(0, 6),
        note: p.note ?? null,
      };
    }),
  };
}

/** Test seam: forget in-memory added keys + load state (simulates restart). */
export function resetKeyPoolForTest(): void {
  addedKeys.clear();
  endpointOverrides.clear();
  poolLoaded = false;
  poolLoadFailedAt = 0;
}
