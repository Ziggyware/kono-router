import { operationalNumber } from "./operational-settings.ts";
// engine/core.ts — core subsystem, partitioned from engine.ts (originally main.ts).

import { encoder, IP_BUCKETS, MAX_BURST, REFILL_PER_SEC } from "../constants.ts";
import type { MeshModelRecord } from "../types.ts";
import { L1_CACHE, kv, UNIVERSAL_MODEL_ALIAS, VIRTUAL_TUPLES } from "../state.ts";
import type { MiddlewareHandler } from "hono";
import { selectHealthyKey } from "./dispatch/failure.ts";
import { adminConfigured, verifyAdminCredential, warmAdminPassword } from "./admin-password.ts";




export const KV_PREFIX = "mesh_models_v5_2";




export const L1_TTL_MS = 15_000;





export async function atomicUpdateModel(
  tupleId: string,
  mutator: (current: MeshModelRecord) => MeshModelRecord,
  maxRetries = 4,
  opts: { optimistic?: boolean } = {},
): Promise<void> {
  const key = [KV_PREFIX, tupleId];
  // Optimistic L1 write: concurrent requests on this isolate see cooldowns before the KV commit lands.
  // The scoreboard coalescer already applied the mutator at enqueue and
  // passes optimistic:false so it is not applied twice to L1.
  const cached = L1_CACHE.get(tupleId);
  if (cached && opts.optimistic !== false) L1_CACHE.set(tupleId, mutator(cached));
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const entry = await kv.get<MeshModelRecord>(key);
    if (!entry.value) return;
    const updated = mutator(entry.value);
    const res = await kv.atomic().check(entry).set(key, updated).commit();
    if (res.ok) {
      L1_CACHE.set(tupleId, updated);
      return;
    }
    await new Promise((r) => setTimeout(r, operationalNumber("KONO_CAS_RETRY_BASE_MS") * (attempt + 1) + Math.random() * operationalNumber("KONO_CAS_RETRY_JITTER_MS")));
  }
}

/** Like atomicUpdateModel, but creates the KV row from `seed()` when the
 *  tuple has never been persisted. Catalog sync no longer writes a row per
 *  discovered model; rows appear on first real observation instead. A
 *  concurrent create race is benign: both writers start from an equivalent
 *  seed and the loser's mutation replays on its next observation. */
export async function atomicUpdateModelOrCreate(
  tupleId: string,
  seed: () => MeshModelRecord,
  mutator: (current: MeshModelRecord) => MeshModelRecord,
  opts: { optimistic?: boolean } = {},
): Promise<void> {
  const key = [KV_PREFIX, tupleId];
  const entry = await kv.get<MeshModelRecord>(key);
  if (entry.value) {
    await atomicUpdateModel(tupleId, mutator, 4, opts);
    return;
  }
  const created = mutator(seed());
  await kv.set(key, created);
  L1_CACHE.set(tupleId, created);
  VIRTUAL_TUPLES.delete(tupleId);
}




export const TOOL_SKILL_TTL_MS = 30_000;





export function timingSafeCompare(a: string, b: string): boolean {
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) {
    let diff = 1;
    for (let i = 0; i < bufB.byteLength; i++) diff |= bufB[i] ^ bufB[i];
    return diff === 0;
  }
  let diff = 0;
  for (let i = 0; i < bufA.byteLength; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}





export function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const bucket = IP_BUCKETS.get(ip) ?? { tokens: MAX_BURST, lastRefill: now };
  const elapsedSec = Math.max(0, (now - bucket.lastRefill) / 1000);
  bucket.tokens = Math.min(MAX_BURST, bucket.tokens + elapsedSec * REFILL_PER_SEC);
  bucket.lastRefill = now;

  if (IP_BUCKETS.size > 5000) IP_BUCKETS.clear();

  if (bucket.tokens < 1) {
    IP_BUCKETS.set(ip, bucket);
    return false;
  }
  bucket.tokens -= 1;
  IP_BUCKETS.set(ip, bucket);
  return true;
}





export function pickOpenRouterKey(): string | null {
  const raw = [Deno.env.get("OPENROUTER_API_KEY") ?? "", Deno.env.get("OPENROUTER_API_KEYS") ?? ""].join(",");
  return selectHealthyKey(raw.split(","));
}





export const SERVICE_JSON_FILE = "services.json";





export function isServiceJsonFile(path: string): boolean {
  const base = path.split("/").pop()?.split("\\").pop();
  if (!base) return false;
  return base === SERVICE_JSON_FILE;
}





// ---------------------------------------------------------------------------
// UNIVERSAL ENDPOINT COVERAGE
// The catalog only contains tuples whose discovery succeeded. That silently
// excluded endpoints whose /models endpoint was down, rate limited, or behind
// a different schema -- exactly the long tail that "try everything" needs.
// providerModelHints() builds a static per-endpoint model ladder from the
// registry's own telemetry (defaultModel + discoveredModels), so EVERY
// configured endpoint always has a dispatchable candidate, with or without KV.
// ---------------------------------------------------------------------------

export const NATIVE_MODEL_HINTS: Record<string, string[]> = {
  openrouter: ["openrouter/free", UNIVERSAL_MODEL_ALIAS],
  llm7: ["gpt-oss", UNIVERSAL_MODEL_ALIAS],
  kilo: ["kilo-auto/free", "kilo-auto/small", UNIVERSAL_MODEL_ALIAS],
  opencode: ["deepseek-v4.1-flash-free", "glm-5.3-flash-free", UNIVERSAL_MODEL_ALIAS],
};





export async function freeTierConsume(ip: string): Promise<number> {
  const key = ["free_tier_v1", ip, new Date().toISOString().slice(0, 10)];
  let used = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = await kv.get(key);
    used = (typeof entry.value === "number" ? entry.value : 0) + 1;
    const res = await kv.atomic().check(entry).set(key, used, { expireIn: 48 * 3600 * 1000 }).commit();
    if (res.ok) return used;
  }
  return used;
}





/** Admin guard, fail-closed: with no admin credential configured (no
 *  ADMIN_SECRET in the environment and no admin password saved from the
 *  Tools tab) every admin route refuses — an unconfigured deployment
 *  has no admin tier, never an open one. Non-admin routes do not pass
 *  through here and are unaffected. The refusal names the missing
 *  configuration only; it never echoes a secret or the supplied
 *  header. Verification (env trim, saved-password hash) lives in
 *  engine/admin-password.ts — every guard shares it. */
export const requireAdmin: MiddlewareHandler = async (c, next) => {
  await warmAdminPassword();
  if (!adminConfigured()) {
    return c.json({ error: { message: "Admin routes are disabled: configure ADMIN_SECRET on the server, or set an admin password in the Tools tab." } }, 403);
  }
  const provided = c.req.header("x-admin-secret") || "";
  if (!(await verifyAdminCredential(provided))) {
    return c.json({ error: { message: "Forbidden: admin password incorrect (x-admin-secret does not match the server's ADMIN_SECRET or saved admin password)" } }, 403);
  }
  await next();
};




export const IMAGE_BLOCK_KV = "kono_images_blocked";
