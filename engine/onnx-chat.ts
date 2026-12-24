/**
 * Local ONNX text-generation backend: a small instruct model running
 * in-process via @huggingface/transformers (ONNX Runtime WASM, the same
 * runtime as toolbox/neural-embed.ts). Used when every provider fails
 * (routes/chat fallbacks) or when Settings → Local fallback model is in
 * "Only use ONNX" mode.
 *
 * Failure contract: callers get a thrown error for ANY unavailability —
 * disabled, memory-governed out, download failure, inference timeout,
 * empty completion — and are expected to fall back to the legacy degraded
 * response. The local model must never mask a client abort; aborts are
 * re-thrown untouched.
 */
import { embedderLoadAllowed } from "./memory-governor.ts";
import type { ProviderAttempt } from "./dispatch/exhaustion.ts";
import {
  onnxCacheDir,
  onnxEffectiveSettings,
  onnxLocalOnly,
  type OnnxSettings,
} from "./onnx-config.ts";
import type { Json } from "../types.ts";

type ChatMessage = { role: string; content: string };
export interface OnnxReply {
  text: string;
  model: string;
  dtype: string;
  ms: number;
  chars: number;
  truncatedInput: boolean;
}

// ---------------------------------------------------------------------------
// Pipeline lifecycle (lazy, idle-unloaded) — same discipline as neural-embed.
// ---------------------------------------------------------------------------

type Generator = (messages: Array<Record<string, unknown>>, options: Record<string, unknown>) => Promise<Array<{ generated_text?: unknown }>>;
let generatorPromise: Promise<Generator | null> | null = null;
let generatorKey = "";
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let unloadCount = 0;
let testGenerator: Generator | null | undefined;

export function onnxModelLoaded(): boolean { return generatorPromise !== null; }
export function onnxUnloadCount(): number { return unloadCount; }
/** Test hook: inject a fake generator (undefined restores the real path). */
export function __setOnnxGeneratorForTests(fake: Generator | null | undefined): void {
  testGenerator = fake;
  generatorPromise = null;
  generatorKey = "";
  unloadCount = 0;
}

function armIdleUnload(ms: number): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (ms <= 0) return;
  idleTimer = setTimeout(() => { void unloadOnnxModel(); }, ms);
  // Never keep the event loop alive just for the unload timer.
  idleTimer.unref?.();
}

/** Drop the generator so the runtime/model memory can be reclaimed. The
 *  model file itself stays in the filesystem cache. */
export async function unloadOnnxModel(): Promise<void> {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const pending = generatorPromise;
  generatorPromise = null;
  generatorKey = "";
  if (!pending) return;
  unloadCount++;
  try {
    const generator = await pending;
    await (generator as unknown as { dispose?: () => Promise<void> | void })?.dispose?.();
  } catch { /* already broken — the memory point stands */ }
}

// ---------------------------------------------------------------------------
// Hub auth scrub. transformers.js reads HF_TOKEN / HF_ACCESS_TOKEN from the
// environment and sends it as a Bearer header for ANY huggingface.co file,
// including public model repos — an invalid or stale token in the host env
// turns every file fetch into 401 "Unauthorized access to file" (the classic
// operator misconfig: key set for the router's HF provider, not valid for the
// Hub). The fallback models are all public repos, so on a 401 we retry once
// with the token scrubbed, then restore the environment exactly as it was.
// ---------------------------------------------------------------------------
type HubProc = { env: Record<string, string | undefined> };

const HUB_AUTH_KEYS = ["HF_TOKEN", "HF_ACCESS_TOKEN"] as const;

function hubProc(): HubProc | null {
  const p = (globalThis as { process?: HubProc }).process;
  return p && typeof p.env === "object" ? p : null;
}

function snapshotHubAuth(): Record<string, string | undefined> {
  const p = hubProc();
  const snap: Record<string, string | undefined> = {};
  for (const k of HUB_AUTH_KEYS) snap[k] = p?.env[k];
  return snap;
}

function scrubHubAuth(): void {
  const p = hubProc();
  if (!p) return;
  for (const k of HUB_AUTH_KEYS) delete p.env[k];
}

function restoreHubAuth(snap: Record<string, string | undefined>): void {
  const p = hubProc();
  if (!p) return;
  for (const k of HUB_AUTH_KEYS) {
    if (snap[k] === undefined) delete p.env[k];
    else p.env[k] = snap[k];
  }
}

const HUB_401 = /401|unauthorized/i;

async function loadGenerator(settings: OnnxSettings): Promise<Generator | null> {
  if (testGenerator !== undefined) return testGenerator;
  if (!embedderLoadAllowed()) {
    console.warn("[onnx-fallback] load refused by the memory governor");
    return null;
  }
  const mod = await import("@huggingface/transformers");
  const { env } = mod as unknown as { env: { useBrowserCache: boolean; useFSCache: boolean; allowLocalModels: boolean; cacheDir: string } };
  // Deno's Cache Storage integration in transformers.js is broken; the
  // filesystem cache works and is what neural-embed measures on.
  env.useBrowserCache = false;
  env.useFSCache = true;
  env.allowLocalModels = false;
  env.cacheDir = onnxCacheDir();
  const pipeline = (mod as unknown as {
    pipeline: (task: string, model: string, opts: Record<string, unknown>) => Promise<Generator>;
  }).pipeline;
  try {
    return await pipeline("text-generation", settings.model, { dtype: settings.dtype });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const snap = snapshotHubAuth();
    const tokenWasSet = HUB_AUTH_KEYS.some((k) => snap[k]);
    if (tokenWasSet && HUB_401.test(message)) {
      // Retry once without the poisoned token: public files never need it,
      // and a valid token would not have produced a 401 in the first place.
      scrubHubAuth();
      try {
        return await pipeline("text-generation", settings.model, { dtype: settings.dtype });
      } finally {
        restoreHubAuth(snap);
      }
    }
    throw error;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function generator(settings: OnnxSettings): Promise<Generator | null> {
  const key = `${settings.model}|${settings.dtype}|${onnxCacheDir()}`;
  if (generatorPromise && generatorKey === key) return generatorPromise;
  await unloadOnnxModel();
  generatorKey = key;
  generatorPromise = withTimeout(loadGenerator(settings), settings.loadTimeoutMs, "onnx model load")
    .catch((error) => {
      console.warn(`[onnx-fallback] failed to load ${settings.model}:`, error instanceof Error ? error.message : error);
      generatorPromise = null;
      generatorKey = "";
      return null;
    });
  return generatorPromise;
}

// ---------------------------------------------------------------------------
// Transcript shaping — the whole point is that small instruct windows and
// vision/tool traffic must be flattened to plain text under a hard budget.
// ---------------------------------------------------------------------------

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (part && typeof part === "object") {
        const p = part as Json;
        if (typeof p.text === "string") parts.push(p.text);
        else if (p.type === "image_url" || p.type === "image") parts.push("[image omitted]");
      } else if (typeof part === "string") parts.push(part);
    }
    return parts.join("\n");
  }
  if (content == null) return "";
  return String(content);
}

export interface FlattenedTranscript {
  messages: ChatMessage[];
  /** True when the budget forced dropping/truncating earlier turns. */
  truncated: boolean;
  chars: number;
}

/** Keep the system prompt (bounded) plus as many of the newest messages as
 *  fit the character budget. Returns plain {role, content} text messages. */
export function flattenTranscript(source: unknown, maxInputChars: number): FlattenedTranscript {
  const list = Array.isArray(source) ? source : [];
  const normalized: ChatMessage[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Json;
    let role = typeof m.role === "string" ? m.role : "user";
    let text = contentToText(m.content).trim();
    if (role === "tool") {
      role = "user";
      text = `Tool result${typeof m.name === "string" && m.name ? ` (${m.name})` : ""}: ${text}`;
    } else if (role === "function") {
      role = "user";
      text = `Function result: ${text}`;
    } else if (!["system", "user", "assistant"].includes(role)) {
      role = "user";
    }
    if (!text) continue;
    normalized.push({ role, content: text });
  }
  if (normalized.length === 0) normalized.push({ role: "user", content: "Hello." });
  const budget = Math.max(500, maxInputChars);
  const system = normalized.filter((m) => m.role === "system");
  const rest = normalized.filter((m) => m.role !== "system");
  const kept: ChatMessage[] = [];
  let chars = 0;
  let truncated = false;
  const push = (m: ChatMessage) => { kept.push(m); chars += m.content.length; };
  // System prompt first, capped at a third of the budget so a hostile or
  // bloated system prompt cannot crowd out the actual conversation.
  const systemBudget = Math.floor(budget / 3);
  for (const m of system) {
    if (chars >= systemBudget) { truncated = true; continue; }
    const room = systemBudget - chars;
    const content = m.content.length > room ? "…" + m.content.slice(m.content.length - room + 1) : m.content;
    if (content.length !== m.content.length) truncated = true;
    push({ role: "system", content });
  }
  // Newest messages win over older ones.
  const picked: ChatMessage[] = [];
  let pickedChars = 0;
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i];
    const cost = m.content.length + 16;
    if (pickedChars + cost > budget - chars) { truncated = true; continue; }
    picked.unshift(m);
    pickedChars += cost;
  }
  for (const m of picked) push(m);
  // If everything was dropped (one enormous final message), keep its tail.
  if (picked.length === 0 && rest.length) {
    const tail = rest[rest.length - 1].content;
    const room = budget - chars;
    kept.push({ role: rest[rest.length - 1].role, content: "…" + tail.slice(Math.max(0, tail.length - room + 1)) });
    chars += room;
    truncated = true;
  }
  return { messages: kept, truncated, chars };
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

class OnnxAborted extends Error { override readonly name = "OnnxAborted"; }

function samplingOptions(settings: OnnxSettings): Record<string, unknown> {
  const doSample = settings.temperature > 0;
  return {
    max_new_tokens: settings.maxNewTokens,
    do_sample: doSample,
    ...(doSample ? { temperature: settings.temperature, top_p: settings.topP } : {}),
    ...(settings.topK > 0 ? { top_k: settings.topK } : {}),
    ...(settings.repetitionPenalty > 1 ? { repetition_penalty: settings.repetitionPenalty } : {}),
    ...(settings.seed !== null ? { seed: settings.seed } : {}),
  };
}

function extractGeneratedText(output: unknown, promptChars: number): string {
  const first = Array.isArray(output) ? output[0] : undefined;
  const generated = first && typeof first === "object" ? (first as { generated_text?: unknown }).generated_text : undefined;
  // Chat-template output: [...messages, { role: "assistant", content }]
  if (Array.isArray(generated)) {
    for (let i = generated.length - 1; i >= 0; i--) {
      const entry = generated[i] as { role?: unknown; content?: unknown } | null;
      if (entry && typeof entry === "object" && entry.role === "assistant") {
        const text = contentToText(entry.content).trim();
        if (text) return text;
      }
    }
    const last = generated[generated.length - 1] as { content?: unknown } | null;
    return contentToText(last?.content).trim();
  }
  if (typeof generated === "string") {
    // Completion-style output includes the prompt; strip it.
    const trimmed = generated.trim();
    return (trimmed.length > promptChars ? trimmed.slice(promptChars) : trimmed).trim();
  }
  return "";
}

/** Generate a completion. Throws on any unavailability; never returns
 *  partial or fabricated text. Client aborts are rethrown untouched. */
export async function onnxGenerate(sourceMessages: unknown, opts: { signal?: AbortSignal } = {}): Promise<OnnxReply> {
  if (opts.signal?.aborted) throw new OnnxAborted("client aborted");
  const settings = onnxEffectiveSettings();
  const started = performance.now();
  const flat = flattenTranscript(sourceMessages, settings.maxInputChars);
  const gen = await generator(settings);
  if (!gen) throw new Error("onnx runtime unavailable (disabled, memory governor, or model could not be loaded)");
  if (opts.signal?.aborted) throw new OnnxAborted("client aborted");
  const options = samplingOptions(settings);
  const promptChars = flat.messages.reduce((sum, m) => sum + m.content.length + 16, 0);
  let text = "";
  try {
    const output = await withTimeout(
      gen(flat.messages as unknown as Array<Record<string, unknown>>, options),
      settings.inferTimeoutMs,
      "onnx inference",
    );
    text = extractGeneratedText(output, promptChars);
  } catch (error) {
    if (error instanceof Error && /timed out/.test(error.message)) {
      // A hung WASM session poisons every later call — dispose it.
      console.warn("[onnx-fallback] inference timed out; disposing the runtime");
      await unloadOnnxModel();
    }
    throw error;
  }
  if (!text) throw new Error("onnx model returned an empty completion");
  armIdleUnload(settings.idleUnloadMs);
  return { text, model: settings.model, dtype: settings.dtype, ms: Math.round(performance.now() - started), chars: text.length, truncatedInput: flat.truncated };
}

/** Prewarm on boot when KONO_ONNX_PREWARM=1 (opt-in; costs RSS). */
export function prewarmOnnxFallback(): void {
  const raw = Deno.env.get("KONO_ONNX_PREWARM")?.trim();
  if (!raw || !/^(1|true|yes|on)$/i.test(raw)) return;
  onnxGenerate([{ role: "user", content: "Reply with the single word: ready" }])
    .then(() => console.log("[onnx-fallback] prewarm complete"))
    .catch((e) => console.warn("[onnx-fallback] prewarm failed:", e instanceof Error ? e.message : e));
}

// ---------------------------------------------------------------------------
// Response builders — same shapes as the degraded responses, but the content
// is a genuine local-model answer marked with kono.local_fallback.
// ---------------------------------------------------------------------------

export interface FallbackOpts {
  id: string;
  created: number;
  requestedModel: string;
  attempts: number;
  endpoints: number;
  lastErr: string;
  traceId: string;
  /** Every provider attempt that failed before this fallback fired. */
  providerAttempts?: ProviderAttempt[];
  deadlineHit?: boolean;
  stream: boolean;
}

export function onnxFallbackMeta(o: FallbackOpts, reply: { model: string; dtype: string; ms: number; chars: number; truncatedInput: boolean }) {
  return {
    degraded: false,
    local_fallback: true,
    fallback_provider: "kono-onnx",
    model_onnx: reply.model,
    requested_model: o.requestedModel,
    endpoints_available: o.endpoints,
    attempts: o.attempts,
    reason: "all_upstreams_failed",
    ...(o.providerAttempts?.length
      ? {
          providers_tried: [...new Set(o.providerAttempts.map((a) => a.providerId))],
          provider_attempts: o.providerAttempts,
        }
      : {}),
    ...(o.deadlineHit ? { deadline_hit: true } : {}),
    ...(onnxLocalOnly() ? { onnx_only: true } : {}),
    onnx: { dtype: reply.dtype, inference_ms: reply.ms, chars: reply.chars, input_truncated: reply.truncatedInput },
    trace_id: o.traceId,
  };
}

/** The local answer as SSE frames — mirrors degradedSse but with real content. */
export function onnxSse(o: FallbackOpts, reply: OnnxReply): string {
  const meta = onnxFallbackMeta(o, reply);
  const frame = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: o.id,
      object: "chat.completion.chunk",
      created: o.created,
      model: reply.model,
      provider: "kono-onnx",
      kono: meta,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return frame({ role: "assistant" }, null) +
    frame({ content: reply.text }, null) +
    frame({}, "stop") +
    "data: [DONE]\n\n";
}

export { onnxLocalOnly, onnxFallbackEnabled } from "./onnx-config.ts";
