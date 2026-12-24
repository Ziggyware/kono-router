// constants.ts — extracted from main.ts to keep shared state/hydration acyclic.
import { clamp as clampNum } from "./math.ts";

/** Canonical virtual model IDs and the router's route defaults. */
export const MODEL_LANES = Object.freeze({
  auto: "free:auto",
  fast: "free:fast",
  smart: "free:smart",
  code: "free:code",
  reasoning: "free:reasoning",
  tools: "free:tools",
} as const);
export const VIRTUAL_MODEL_IDS = Object.freeze(Object.values(MODEL_LANES));
export const DEFAULT_MODEL_ID = MODEL_LANES.auto;
export const DEFAULT_AGENT_MODEL_ID = MODEL_LANES.smart;
export const DEFAULT_BUILDER_MODEL_ID = MODEL_LANES.code;
export const DEFAULT_TEMPERATURE = 0.7;
export const IMAGE_GENERATION_DEFAULTS = Object.freeze({
  size: "1024x1024",
  count: 1,
  maxCount: 4,
  steps: 20,
  cfgScale: 7,
  samplerName: "k_euler",
});

export const FORGED_KINDS = new Set(["web", "files", "memory", "rag", "vector", "clipboard", "task", "compute", "data", "text", "time", "crypto", "mesh"]);

export const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...params: string[]) => (...args: unknown[]) => Promise<unknown>;

export const encoder = new TextEncoder();

export const IP_BUCKETS = new Map<string, { tokens: number; lastRefill: number }>();

export const MAX_BURST = clampNum(Number(Deno.env.get("KONO_RATE_BURST")) || 120, 5, 10_000);

export const REFILL_PER_SEC = clampNum(Number(Deno.env.get("KONO_RATE_REFILL")) || 8, 0.1, 1_000);

export const perEndpointSyncGate = new Map<string, Promise<void>>();

export const PROVIDER_BREAKER = new Map<string, { fails: number; openUntil: number }>();
/** providerId -> benched-until (epoch ms). Auth/credits/WAF failures bench a whole provider for KONO_PROVIDER_FATAL_MS; ranked pools skip it (sweep still re-attempts, mirroring the breaker). */
export const PROVIDER_FATAL = new Map<string, number>();
/** providerId -> benched-until (epoch ms). 429/anonymous-quota failures bench the whole provider for KONO_PROVIDER_RATELIMIT_MS (floor: upstream Retry-After); ranked pools skip it, and the sweep skips it only while at least one un-benched provider remains — the try-all-before-error guarantee is preserved when everything is rate-limited. */
export const PROVIDER_RATELIMIT_BENCH = new Map<string, number>();
/** tupleId -> quarantine-until (epoch ms). Consecutive wrong-shape/empty
 *  completions are deterministic properties of the tuple (model emits
 *  nothing): re-proving them every round is pure quota burn. Ranked pools
 *  skip quarantined tuples; the exhaustive sweep still reaches them. */
export const TUPLE_SHAPE_QUARANTINE = new Map<string, number>();

export const VALID_ROLES = new Set(["system", "user", "assistant", "tool", "developer", "function"]);

export const IMAGE_CATALOG = new Map<string, string[]>();

export const IMAGE_STATS = new Map<string, { ok: number; fail: number }>();

export const IMAGE_KV_PREFIX = "kono_images";

export const IMAGE_MODEL_RE = /flux|sdxl|stable-diffusion|\bsd-?3|dall-e|gpt-image|imagen|bria|recraft|ideogram|kandinsky|hidream|seedream|cogview|qwen-image|playground-v|midjourney|janus-pro|\bimage(?!-to-text|-?2-?text)\b/i;

export function isImageModelId(id: string): boolean {
  return IMAGE_MODEL_RE.test(id) && !/vision|\bvl\b|-vl-|caption|embed/i.test(id);
}

export const TOOL_SKILL_PREFIX = "mesh_tool_skills_v1";

export const LEARN_CELL_PREFIX = "mesh_learning_cells_v1";

export const LEARN_ARM_CELL_PREFIX = "mesh_learning_arm_cells_v1";

export const LESSON_PREFIX = "mesh_lessons_v1";

export const LEARN_TTL_MS = 30_000;

export const FORGED_TOOL_PREFIX = "mesh_forged_tools_v1";

export const FORGED_TTL_MS = 30_000;
