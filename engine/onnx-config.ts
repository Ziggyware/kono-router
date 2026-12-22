/**
 * Local ONNX text-generation fallback configuration.
 *
 * When every configured provider fails, the router can answer with a small
 * language model running in-process (transformers.js / ONNX Runtime — the
 * same runtime as the local neural embedder) instead of returning the
 * all-providers-failed error. This module owns:
 *
 *  - the model catalog (a variety of ONNX-ready instruct models, smallest
 *    to largest, all downloadable from the Hugging Face hub on first use),
 *  - deployment configuration via KONO_ONNX_* environment variables,
 *  - process-local admin overrides (Settings → Local fallback model),
 *    mirroring the specific-endpoints admin pattern: effective values
 *    apply to new work immediately, persist only until restart, and never
 *    touch credentials,
 *  - validation shared by the admin route and the tests.
 *
 * nothing is loaded until the first fallback (or an explicit prewarm with
 * KONO_ONNX_PREWARM=1); a 512 MB host keeps the runtime unloaded at idle
 * via the idle-unload timer in engine/onnx-chat.ts.
 */
import { fileURLToPath } from "node:url";

export type OnnxDtype = "q8" | "q4" | "q4f16" | "fp16" | "fp32";
export const ONNX_DTYPES: readonly OnnxDtype[] = ["q8", "q4", "q4f16", "fp16", "fp32"];

export interface OnnxCatalogEntry {
  id: string;
  label: string;
  params: string;
  /** Approximate one-time download size at q8 quantization. */
  download: string;
  note: string;
}

/** Curated ONNX-ready models. Every id is a Hugging Face repository with
 *  ONNX weights that @huggingface/transformers can load. Smallest first. */
export const ONNX_MODEL_CATALOG: readonly OnnxCatalogEntry[] = Object.freeze([
  { id: "onnx-community/SmolLM2-135M-Instruct", label: "SmolLM2 135M Instruct (default)", params: "135M", download: "~145 MB", note: "Tiny and fast; the 512 MB-host default. Weak but honest answers." },
  { id: "onnx-community/SmolLM2-360M-Instruct", label: "SmolLM2 360M Instruct", params: "360M", download: "~380 MB", note: "Better reasoning, still comfortable on small hosts." },
  { id: "onnx-community/Qwen3-0.6B", label: "Qwen3 0.6B", params: "0.6B", download: "~700 MB", note: "Newer generation; thinks a little, answers compactly." },
  { id: "onnx-community/Qwen2.5-0.5B-Instruct", label: "Qwen2.5 0.5B Instruct", params: "0.5B", download: "~520 MB", note: "Strong general instruct model for its size." },
  { id: "onnx-community/Llama-3.2-1B-Instruct", label: "Llama 3.2 1B Instruct", params: "1B", download: "~1.1 GB", note: "Popular 1B instruct; good balance of speed and quality." },
  { id: "onnx-community/SmolLM2-1.7B-Instruct", label: "SmolLM2 1.7B Instruct", params: "1.7B", download: "~1.8 GB", note: "Meaningfully better instruction following." },
  { id: "onnx-community/Qwen2.5-1.5B-Instruct", label: "Qwen2.5 1.5B Instruct", params: "1.5B", download: "~1.6 GB", note: "Stronger code and multilingual coverage." },
  { id: "onnx-community/Qwen2.5-3B-Instruct", label: "Qwen2.5 3B Instruct", params: "3B", download: "~3.2 GB", note: "Best quality here; wants real memory headroom." },
  { id: "Xenova/gpt2", label: "GPT-2 (legacy)", params: "124M", download: "~250 MB", note: "Pre-instruct model; completion only, no chat template. Last resort." },
]);

export const ONNX_DEFAULT_MODEL = "onnx-community/SmolLM2-135M-Instruct";
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,64}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface OnnxSettings {
  /** Answer with the local model when every provider fails (default true). */
  enabled: boolean;
  /** Skip providers entirely — ONNX is the only backend for chat. */
  only: boolean;
  model: string;
  dtype: OnnxDtype;
  maxNewTokens: number;
  temperature: number;
  topP: number;
  topK: number;
  repetitionPenalty: number;
  /** Transcript budget sent to the model (small windows!). */
  maxInputChars: number;
  /** Budget for first load, which includes the one-time model download. */
  loadTimeoutMs: number;
  /** Per-answer inference budget; a hang is disposed and reported. */
  inferTimeoutMs: number;
  /** Unload the runtime after this idle time; 0 keeps it resident. */
  idleUnloadMs: number;
  /** Fixed sampling seed; null samples randomly. */
  seed: number | null;
}

export const ONNX_RANGES = {
  maxNewTokens: { min: 16, max: 2048 },
  temperature: { min: 0, max: 2 },
  topP: { min: 0.05, max: 1 },
  topK: { min: 0, max: 200 },
  repetitionPenalty: { min: 1, max: 2 },
  maxInputChars: { min: 500, max: 32_000 },
  loadTimeoutMs: { min: 1_000, max: 900_000 },
  inferTimeoutMs: { min: 500, max: 300_000 },
  idleUnloadMs: { min: 0, max: 3_600_000 },
} as const;

const bool = (raw: string | undefined, fallback: boolean): boolean => {
  if (raw === undefined || raw.trim() === "") return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
};
const num = (raw: string | undefined, fallback: number, min: number, max: number): number => {
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n * 100) / 100)) : fallback;
};
const int = (raw: string | undefined, fallback: number, min: number, max: number): number =>
  Math.round(num(raw, fallback, min, max));

export function onnxEnvSettings(readEnv: (name: string) => string | undefined = (n) => Deno.env.get(n)): OnnxSettings {
  const seedRaw = readEnv("KONO_ONNX_SEED");
  const seed = seedRaw?.trim() && Number.isFinite(Number(seedRaw)) ? Math.round(Number(seedRaw)) : null;
  const dtype = (readEnv("KONO_ONNX_DTYPE")?.trim().toLowerCase() || "q8") as OnnxDtype;
  return {
    enabled: bool(readEnv("KONO_ONNX_ENABLED"), true),
    only: bool(readEnv("KONO_ONNX_ONLY"), false),
    model: readEnv("KONO_ONNX_MODEL")?.trim() || ONNX_DEFAULT_MODEL,
    dtype: ONNX_DTYPES.includes(dtype) ? dtype : "q8",
    maxNewTokens: int(readEnv("KONO_ONNX_MAX_NEW_TOKENS"), 512, ONNX_RANGES.maxNewTokens.min, ONNX_RANGES.maxNewTokens.max),
    temperature: num(readEnv("KONO_ONNX_TEMPERATURE"), 0.6, ONNX_RANGES.temperature.min, ONNX_RANGES.temperature.max),
    topP: num(readEnv("KONO_ONNX_TOP_P"), 0.9, ONNX_RANGES.topP.min, ONNX_RANGES.topP.max),
    topK: int(readEnv("KONO_ONNX_TOP_K"), 40, ONNX_RANGES.topK.min, ONNX_RANGES.topK.max),
    repetitionPenalty: num(readEnv("KONO_ONNX_REPETITION_PENALTY"), 1.1, ONNX_RANGES.repetitionPenalty.min, ONNX_RANGES.repetitionPenalty.max),
    maxInputChars: int(readEnv("KONO_ONNX_MAX_INPUT_CHARS"), 8000, ONNX_RANGES.maxInputChars.min, ONNX_RANGES.maxInputChars.max),
    loadTimeoutMs: int(readEnv("KONO_ONNX_LOAD_TIMEOUT_MS"), 180_000, ONNX_RANGES.loadTimeoutMs.min, ONNX_RANGES.loadTimeoutMs.max),
    inferTimeoutMs: int(readEnv("KONO_ONNX_INFER_TIMEOUT_MS"), 60_000, ONNX_RANGES.inferTimeoutMs.min, ONNX_RANGES.inferTimeoutMs.max),
    idleUnloadMs: int(readEnv("KONO_ONNX_IDLE_UNLOAD_MS"), 60_000, ONNX_RANGES.idleUnloadMs.min, ONNX_RANGES.idleUnloadMs.max),
    seed,
  };
}

export function onnxCacheDir(readEnv: (name: string) => string | undefined = (n) => Deno.env.get(n)): string {
  const fromEnv = readEnv("KONO_ONNX_CACHE_DIR")?.trim();
  if (fromEnv) return fromEnv;
  const dir = fileURLToPath(new URL("../.cache/transformers/", import.meta.url));
  try {
    Deno.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return "/tmp/kono-transformers";
  }
}

export function onnxPrewarmRequested(readEnv: (name: string) => string | undefined = (n) => Deno.env.get(n)): boolean {
  return /^(1|true|yes|on)$/i.test(readEnv("KONO_ONNX_PREWARM")?.trim() ?? "");
}

// ---------------------------------------------------------------------------
// Process-local admin overrides (Settings → Local fallback model). The wire
// format is deliberately identical to the specific-endpoints screen: opaque
// revision, validation before mutation, restore returns startup values.
// ---------------------------------------------------------------------------

export interface OnnxConfigView {
  revision: string;
  scope: "process";
  persistent: false;
  settings: OnnxSettings;
  sources: Record<keyof OnnxSettings, "env" | "runtime" | "default">;
  catalog: readonly OnnxCatalogEntry[];
}

const envStartup = onnxEnvSettings();
/** Env var name lookup (explicit table — camelCase mapping is error-prone) */
const ENV_NAME: Record<keyof OnnxSettings, string> = {
  enabled: "KONO_ONNX_ENABLED",
  only: "KONO_ONNX_ONLY",
  model: "KONO_ONNX_MODEL",
  dtype: "KONO_ONNX_DTYPE",
  maxNewTokens: "KONO_ONNX_MAX_NEW_TOKENS",
  temperature: "KONO_ONNX_TEMPERATURE",
  topP: "KONO_ONNX_TOP_P",
  topK: "KONO_ONNX_TOP_K",
  repetitionPenalty: "KONO_ONNX_REPETITION_PENALTY",
  maxInputChars: "KONO_ONNX_MAX_INPUT_CHARS",
  loadTimeoutMs: "KONO_ONNX_LOAD_TIMEOUT_MS",
  inferTimeoutMs: "KONO_ONNX_INFER_TIMEOUT_MS",
  idleUnloadMs: "KONO_ONNX_IDLE_UNLOAD_MS",
  seed: "KONO_ONNX_SEED",
};
const envSet = (name: keyof OnnxSettings): boolean => {
  const raw = Deno.env.get(ENV_NAME[name]);
  return raw !== undefined && raw.trim() !== "";
};
const overrides = new Map<keyof OnnxSettings, OnnxSettings[keyof OnnxSettings]>();
let revision = crypto.randomUUID();

export function onnxEffectiveSettings(): OnnxSettings {
  const base = onnxEnvSettings();
  const out = { ...base };
  for (const [key, value] of overrides) (out as Record<string, unknown>)[key] = value;
  // `only` implies enabled: skipping providers with the fallback disabled
  // would strand the user with a wall of errors.
  if (out.only) out.enabled = true;
  return out;
}

export function onnxFallbackEnabled(): boolean {
  const s = onnxEffectiveSettings();
  return s.enabled || s.only;
}

/** True when providers must be skipped entirely (Settings → “Only use ONNX”
 *  or KONO_ONNX_ONLY=1). Dispatch short-circuits to the local model. */
export function onnxLocalOnly(): boolean {
  return onnxEffectiveSettings().only;
}

export function onnxConfigView(): OnnxConfigView {
  const settings = onnxEffectiveSettings();
  const sources = Object.fromEntries(
    (Object.keys(settings) as (keyof OnnxSettings)[]).map((key) => [
      key,
      overrides.has(key) ? "runtime" : envSet(key) ? "env" : "default",
    ]),
  ) as OnnxConfigView["sources"];
  return { revision, scope: "process", persistent: false, settings, sources, catalog: ONNX_MODEL_CATALOG };
}

const MODEL_HELP = "a Hugging Face repo id with ONNX weights, e.g. onnx-community/Qwen2.5-0.5B-Instruct";
function validateModel(value: unknown): string {
  const model = String(value ?? "").trim();
  if (!MODEL_ID_RE.test(model)) throw new Error(`model must be ${MODEL_HELP}`);
  return model;
}
function validateDtype(value: unknown): OnnxDtype {
  const dtype = String(value ?? "").trim().toLowerCase() as OnnxDtype;
  if (!ONNX_DTYPES.includes(dtype)) throw new Error(`dtype must be one of ${ONNX_DTYPES.join(", ")}`);
  return dtype;
}
function validateNumber(value: unknown, name: keyof typeof ONNX_RANGES): number {
  const { min, max } = ONNX_RANGES[name];
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return n;
}
function validateBool(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${name} must be true or false`);
  return value;
}

/** Validate the whole transaction before applying anything. null restores
 *  the startup (env) value for that key. */
export function updateOnnxConfig(input: unknown): OnnxConfigView {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected { revision, values }.");
  }
  const { revision: expected, values } = input as { revision?: unknown; values?: unknown };
  if (expected !== revision) throw new Error("Settings changed; reload before applying.");
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("values must be an object.");
  }
  const entries = Object.entries(values as Record<string, unknown>);
  if (!entries.length) throw new Error("Provide at least one setting.");
  if (entries.length > 32) throw new Error("Too many settings in one transaction.");
  const next = new Map(overrides);
  for (const [name, value] of entries) {
    switch (name) {
      case "enabled": next.set("enabled", validateBool(value, name)); break;
      case "only": next.set("only", validateBool(value, name)); break;
      case "model": next.set("model", value === null ? envStartup.model : validateModel(value)); break;
      case "dtype": next.set("dtype", value === null ? envStartup.dtype : validateDtype(value)); break;
      case "maxNewTokens": next.set("maxNewTokens", value === null ? envStartup.maxNewTokens : validateNumber(value, "maxNewTokens")); break;
      case "temperature": next.set("temperature", value === null ? envStartup.temperature : validateNumber(value, "temperature")); break;
      case "topP": next.set("topP", value === null ? envStartup.topP : validateNumber(value, "topP")); break;
      case "topK": next.set("topK", value === null ? envStartup.topK : Math.round(validateNumber(value, "topK"))); break;
      case "repetitionPenalty": next.set("repetitionPenalty", value === null ? envStartup.repetitionPenalty : validateNumber(value, "repetitionPenalty")); break;
      case "maxInputChars": next.set("maxInputChars", value === null ? envStartup.maxInputChars : Math.round(validateNumber(value, "maxInputChars"))); break;
      case "loadTimeoutMs": next.set("loadTimeoutMs", value === null ? envStartup.loadTimeoutMs : Math.round(validateNumber(value, "loadTimeoutMs"))); break;
      case "inferTimeoutMs": next.set("inferTimeoutMs", value === null ? envStartup.inferTimeoutMs : Math.round(validateNumber(value, "inferTimeoutMs"))); break;
      case "idleUnloadMs": next.set("idleUnloadMs", value === null ? envStartup.idleUnloadMs : Math.round(validateNumber(value, "idleUnloadMs"))); break;
      case "seed": {
        if (value === null) { next.set("seed", envStartup.seed); break; }
        if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("seed must be a whole number or null");
        next.set("seed", Math.round(value));
        break;
      }
      default: throw new Error(`Unsupported ONNX setting: ${name}`);
    }
  }
  // Apply only after every value validated.
  overrides.clear();
  for (const [key, value] of next) overrides.set(key, value);
  revision = crypto.randomUUID();
  return onnxConfigView();
}

/** Drop every runtime override — back to deployment variables/defaults. */
export function resetOnnxConfig(): OnnxConfigView {
  overrides.clear();
  revision = crypto.randomUUID();
  return onnxConfigView();
}
