/** Provider catalog, sync, candidate ranking and image catalog — see engine/providers/*.ts. */

import type { ProviderSpec } from "../../types.ts";
import { pickOpenRouterKey } from "../core.ts";
import { KEY_POOL_PROVIDERS, pickPoolKey, poolAuthHeaders, poolBaseUrl, poolDefaultModel, poolProviderUsable, warmKeyPool, type KeyPoolProvider } from "../key-pool.ts";
import { openUpstreamAdaptive } from "../dispatch.ts";
import { OPENROUTER_OCT2026_FREE_FALLBACK, buildOptionalParams, serviceJsonProviderList } from "../registry.ts";
import { analyzeModelCapabilities } from "../capabilities.ts";
const byIqPrior = (a: { id: string }, b: { id: string }) =>
  analyzeModelCapabilities(b.id).iqPrior - analyzeModelCapabilities(a.id).iqPrior;


// Keyed pool providers (engine/key-pool.ts): join dispatch only with pooled
// keys + base URL + model; each completion picks a healthy pooled key.
function makeKeyedProvider(p: KeyPoolProvider): ProviderSpec {
  const base = () => poolBaseUrl(p);
  return {
    id: p.id, name: p.name, chatUrl: `${base()}/chat/completions`,
    isConfigured: () => poolProviderUsable(p),
    discoverModels: async (signal) => {
      const fallback = [{ id: poolDefaultModel(p), context: 128000 }];
      const key = pickPoolKey(p.id);
      if (!key || !base()) return fallback;
      try {
        const res = await fetch(`${base()}/models`, { headers: poolAuthHeaders(p, key), signal });
        if (!res.ok) return fallback;
        const json = await res.json().catch(() => null) as { data?: Array<Record<string, unknown>> } | null;
        const models = (json?.data ?? [])
          .map((m) => ({ id: String(m.id || ""), context: Number(m.context_length || m.context_window || 128000) }))
          .filter((m) => m.id);
        // Best models first before the cap: provider API order buried
        // flagships past position 200.
        return models.length ? models.sort(byIqPrior).slice(0, 200) : fallback;
      } catch { return fallback; }
    },
    executeCompletion: (modelId, messages, signal, options) => {
      const key = pickPoolKey(p.id);
      if (!key) throw new Error(`HTTP_401: no pooled key configured for ${p.id}`);
      return openUpstreamAdaptive(`${base()}/chat/completions`, poolAuthHeaders(p, key),
        { model: modelId, messages, ...buildOptionalParams(options) }, signal);
    },
  };
}
export const KEYED_PROVIDERS: ProviderSpec[] = KEY_POOL_PROVIDERS
  .filter((p) => p.kind === "llm" && p.id !== "openrouter" && p.id !== "llm7")
  .map(makeKeyedProvider);

export const PROVIDERS: ProviderSpec[] = [
  {
    id: "openrouter",
    name: "OpenRouter (paid + :free)",
    chatUrl: "https://openrouter.ai/api/v1/chat/completions",
    isConfigured: () => Boolean(pickOpenRouterKey()),
    discoverModels: async (signal) => {
      try {
        // OpenRouter's /api/v1/models endpoint is public and returns live pricing & :free slugs
        const res = await fetch("https://openrouter.ai/api/v1/models", { signal });
        if (res.ok) {
          const json = await res.json();
          const data: Array<Record<string, unknown>> = Array.isArray(json.data) ? json.data : [];
          const isFree = (m: Record<string, unknown>) => {
            const id = String(m.id || "");
            const pricing = (m.pricing as Record<string, unknown>) || {};
            return id.endsWith(":free") || id === "openrouter/free" ||
              (String(pricing.prompt) === "0" && String(pricing.completion) === "0");
          };
          // Paid/key access: a keyed OpenRouter account can run paid
          // models — cataloguing only :free wasted the paid tier.
          // Paid best-first, then free; ranking tiers paid ahead.
          const paid = data.filter((m) => String(m.id || "") && !isFree(m))
            .map((m) => ({ id: String(m.id), context: Number(m.context_length || 262144) }))
            .sort(byIqPrior).slice(0, 160);
          const free = data.filter(isFree)
            .map((m) => ({ id: String(m.id), context: Number(m.context_length || 262144) }))
            .sort(byIqPrior);
          const mapped = [...paid, ...free];
          if (mapped.length > 0) {
            if (!mapped.some((m) => m.id === "openrouter/free")) {
              mapped.push({ id: "openrouter/free", context: 262144 });
            }
            return mapped;
          }
        }
      } catch {
        // Fallback to verified October 2026 :free list
      }
      return OPENROUTER_OCT2026_FREE_FALLBACK;
    },
    executeCompletion: (modelId, messages, signal, options) => {
      const apiKey = pickOpenRouterKey();
      if (!apiKey) {
        throw new Error("HTTP_401: OPENROUTER_API_KEY not configured for openrouter provider");
      }
      return openUpstreamAdaptive(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          "Authorization": `Bearer ${apiKey}`,
          "HTTP-Referer": "https://vajra-mesh.deno.dev",
          "X-Title": "Vajra Empirical Sovereign Router",
        },
        { model: modelId, messages, ...buildOptionalParams(options) },
        signal,
      );
    },
  },
  {
    id: "llm7",
    name: "LLM7 Anonymous Mesh",
    chatUrl: "https://api.llm7.io/v1/chat/completions",
    // Anonymous access was revoked 2026-10-27; enabled again whenever the
    // key pool holds LLM7 keys (LLM7_API_KEYS etc. or Settings-added).
    isConfigured: () => Boolean(pickPoolKey("llm7")),
    discoverModels: async (signal) => {
      const res = await fetch("https://api.llm7.io/v1/models", { signal });
      if (!res.ok) throw new Error("Failed LLM7 model discovery");
      const json = await res.json();
      const list = Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];
      return list.map((m: Record<string, unknown>) => ({
        id: String(m.id),
        context: Number(m.context_window || m.context_length || 128000),
      }));
    },
    executeCompletion: (modelId, messages, signal, options) =>
      openUpstreamAdaptive(
        "https://api.llm7.io/v1/chat/completions",
        { "Authorization": `Bearer ${pickPoolKey("llm7") ?? "unused"}` },
        { model: modelId, messages, ...buildOptionalParams(options) },
        signal,
      ),
  },
  {
    id: "kilo",
    name: "Kilo Code AI Gateway",
    chatUrl: "https://ai-gateway.kilo.ai/api/v1/chat/completions",
    isConfigured: () => true,
    discoverModels: async (signal) => {
      try {
        const res = await fetch("https://ai-gateway.kilo.ai/api/v1/models", { signal });
        if (res.ok) {
          const json = await res.json();
          const freeOnes = (json.data || []).filter((m: Record<string, unknown>) =>
            String(m.id).includes(":free") ||
            String(m.id).includes("free") ||
            String(m.id).includes("kilo-auto")
          );
          if (freeOnes.length > 0) {
            return freeOnes.map((m: Record<string, unknown>) => ({
              id: String(m.id),
              context: Number(m.context_length || 262144),
            }));
          }
        }
      } catch {
        // Fallback to known keyless endpoints
      }
      return [
        { id: "kilo-auto/free", context: 262144 },
        { id: "kilo-auto/small", context: 128000 },
        { id: "google/gemma-4-31b-it:free", context: 262144 },
        { id: "google/gemma-4-26b-a4b-it:free", context: 262144 },
        { id: "qwen/qwen3.8-27b:free", context: 262144 },
        { id: "poolside/laguna-s-2.1:free", context: 262144 },
        { id: "cohere/north-mini-code:free", context: 256000 },
      ];
    },
    executeCompletion: (modelId, messages, signal, options) =>
      openUpstreamAdaptive(
        "https://ai-gateway.kilo.ai/api/v1/chat/completions",
        { "x-kilocode-mode": "code", "User-Agent": "Kilo-Code/3.4.0" },
        { model: modelId, messages, ...buildOptionalParams(options) },
        signal,
      ),
  },
  {
    id: "opencode",
    name: "OpenCode V2 Zen",
    chatUrl: "https://opencode.ai/inference/openai/v1/chat/completions",
    isConfigured: () => true,
    discoverModels: () => Promise.resolve([
      { id: "deepseek-v4.1-flash-free", context: 1048576 },
      { id: "glm-5.3-flash-free", context: 1048576 },
      { id: "nemotron-3.5-lightning-free", context: 1048576 },
      { id: "qwen3.8-27b-free", context: 262144 },
      { id: "mimo-v2.6-flash-free", context: 262144 },
    ]),
    executeCompletion: (modelId, messages, signal, options) =>
      openUpstreamAdaptive(
        "https://opencode.ai/inference/openai/v1/chat/completions",
        {
          "x-opencode-client": "cli",
          "x-opencode-project": "opencode-cli",
          "User-Agent": "opencode-ai/2.6.4",
        },
        { model: modelId, messages, ...buildOptionalParams(options) },
        signal,
      ),
  },
  ...KEYED_PROVIDERS,
];





export async function activeProviderList(): Promise<ProviderSpec[]> {
  // Settings-added keys live in KV; load them before deciding which
  // providers are configured, or the first requests after a restart
  // dispatch as if those keys did not exist.
  await warmKeyPool();
  try {
    const native = PROVIDERS.filter((p) => p.isConfigured());
    const serviceJsonParts = await serviceJsonProviderList();
    const serviceJson = serviceJsonParts.filter((p) => p.isConfigured());
    return [...native, ...serviceJson];
  } catch (err) {
    console.error("active-provider-list rejected:", err);
    return PROVIDERS.filter((p) => p.isConfigured());
  }
}





// Resolve a candidate's provider by id across BOTH provider universes
// (native PROVIDERS and the services.json registry). The dispatch race and
// the canary probe previously searched PROVIDERS only, so any registry
// candidate that ranked into a wave instantly failed with "Provider missing
// or unconfigured" -- enough of them near the head of the ranking and every
// request returned 502 "All promises were rejected" while healthy native
// providers sat idle.
export async function resolveProviderById(providerId: string): Promise<ProviderSpec | undefined> {
  const native = PROVIDERS.find((p) => p.id === providerId);
  if (native) return native;
  const extra = await serviceJsonProviderList();
  return extra.find((p) => p.id === providerId);
}
