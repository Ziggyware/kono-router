// state.ts — shared runtime state extracted from main.ts (singletons, caches, registries).

import type { ToolSkillRecord } from "./tools.ts";
import type { StrategyArm, Lesson } from "./learning.ts";
import { Hono } from "hono";
import type { MeshModelRecord, LearningCellRecord, ArmCellRecord, ForgedToolDef } from "./types.ts";



// ============================================================================
// 1. DENO KV + L1 ISOLATE CACHE + CAS ATOMIC STATE ENGINE
// ============================================================================

// KV with an in-memory fallback: on Deno Deploy this is the real Deno KV.
// On hosts without Deno KV (e.g. Val Town) openKv throws, and the router
// runs on a process-local store implementing the surface it uses
// (get/getMany/set/delete/list/atomic). The fallback is volatile — data
// does not survive a restart — but every feature keeps working.
type MemEntry = { key: unknown[]; value: unknown; stamp: string; expiresAt: number | null };
function createMemoryKv(): Deno.Kv {
  const store = new Map<string, MemEntry>();
  let counter = 0;
  const ser = (key: readonly unknown[]) => JSON.stringify(key);
  const stamp = () => (++counter).toString(16).padStart(16, "0");
  const live = (key: readonly unknown[]): MemEntry | null => {
    const e = store.get(ser(key));
    if (!e) return null;
    if (e.expiresAt !== null && e.expiresAt <= Date.now()) { store.delete(ser(key)); return null; }
    return e;
  };
  const get = async (key: readonly unknown[]) => {
    const e = live(key);
    return e ? { key: [...e.key], value: e.value, versionstamp: e.stamp } : { key: [...key], value: null, versionstamp: null };
  };
  const set = async (key: readonly unknown[], value: unknown, opts?: { expireIn?: number }) => {
    const s = stamp();
    store.set(ser(key), { key: [...key], value, stamp: s, expiresAt: opts?.expireIn ? Date.now() + opts.expireIn : null });
    return { ok: true, versionstamp: s };
  };
  const del = async (key: readonly unknown[]) => { store.delete(ser(key)); };
  const api = {
    get,
    getMany: async (keys: readonly unknown[][]) => Promise.all(keys.map((k) => get(k))),
    set,
    delete: del,
    list: async function* (
      selector: {
        prefix?: readonly unknown[];
        start?: readonly unknown[];
        end?: readonly unknown[];
        limit?: number;
        reverse?: boolean;
      } = {},
      options?: { limit?: number; reverse?: boolean; keyLength?: number },
    ) {
      // Element-wise key ordering (a parent key sorts before its
      // descendants), matching Deno KV / the Turso adapter. JSON-string
      // ordering got that backwards, which broke cursor paging here.
      const part = (v: unknown) => typeof v === "string" ? v : JSON.stringify(v) ?? "";
      const cmp = (a: readonly unknown[], b: readonly unknown[]): number => {
        for (let i = 0; i < Math.min(a.length, b.length); i++) {
          const x = part(a[i]), y = part(b[i]);
          if (x !== y) return x < y ? -1 : 1;
        }
        return a.length - b.length;
      };
      const prefix = selector?.prefix ?? [];
      const rows = [...store.values()].filter((e) =>
        live(e.key) &&
        (!options?.keyLength || e.key.length === options.keyLength) &&
        prefix.every((p, i) => JSON.stringify(e.key[i]) === JSON.stringify(p)) &&
        (!selector?.start || cmp(e.key, selector.start) >= 0) &&
        (!selector?.end || cmp(e.key, selector.end) < 0)
      );
      rows.sort((a, b) => cmp(a.key, b.key));
      if (options?.reverse ?? selector?.reverse) rows.reverse();
      const limit = options?.limit ?? selector?.limit;
      let n = 0;
      for (const e of rows) { if (limit && ++n > limit) break; yield { key: [...e.key], value: e.value, versionstamp: e.stamp }; }
    },
    atomic: () => {
      const checks: Array<{ key: readonly unknown[]; versionstamp: string | null }> = [];
      const ops: Array<() => Promise<unknown>> = [];
      const builder = {
        check(entry: { key: readonly unknown[]; versionstamp: string | null }) { checks.push(entry); return builder; },
        set(key: readonly unknown[], value: unknown, opts?: { expireIn?: number }) { ops.push(() => set(key, value, opts)); return builder; },
        delete(key: readonly unknown[]) { ops.push(() => del(key)); return builder; },
        commit: async () => {
          for (const c of checks) { const cur = live(c.key); if ((cur?.stamp ?? null) !== c.versionstamp) return { ok: false }; }
          for (const op of ops) await op();
          return { ok: true, versionstamp: stamp() };
        },
      };
      return builder;
    },
    close: () => {},
  };
  return api as unknown as Deno.Kv;
}
const kvSelection: { kv: Deno.Kv; backend: "turso" | "deno-kv" | "memory"; persistent: boolean; warning?: string } = await (async () => {
  // Explicit local KV selection wins over hosted state. The test task uses
  // :memory: so every test process starts isolated instead of inheriting
  // years of checkpoints/catalog rows from the developer's default KV.
  const kvPath = Deno.env.get("KONO_KV_PATH")?.trim();
  if (kvPath) {
    return {
      kv: await Deno.openKv(kvPath),
      backend: "deno-kv",
      persistent: kvPath !== ":memory:",
    };
  }
  // External store first: with TURSO_DATABASE_URL (or KONO_TURSO_URL) set,
  // state lives in hosted libSQL and survives app-host replacement.
  const extUrl = Deno.env.get("TURSO_DATABASE_URL") ?? Deno.env.get("KONO_TURSO_URL");
  if (extUrl) {
    try {
      const { createTursoKv } = await import("./kv-store.ts");
      return { kv: await createTursoKv(extUrl, Deno.env.get("TURSO_AUTH_TOKEN") ?? Deno.env.get("KONO_TURSO_TOKEN")), backend: "turso", persistent: true };
    } catch (err) {
      const warning = "Configured external KV is unavailable; the router is using a fallback store.";
      console.error("[kono] external KV unavailable; falling back to local stores:", err);
      try { return { kv: await Deno.openKv(), backend: "deno-kv", persistent: true, warning }; }
      catch { return { kv: createMemoryKv(), backend: "memory", persistent: false, warning: `${warning}; process-memory storage is volatile` }; }
    }
  }
  try { return { kv: await Deno.openKv(), backend: "deno-kv", persistent: true }; }
  catch (err) {
    const warning = "Deno KV is unavailable; process-memory storage is volatile.";
    console.error("[kono] Deno KV unavailable; falling back to process-memory storage:", err);
    return { kv: createMemoryKv(), backend: "memory", persistent: false, warning };
  }
})();
export const kv: Deno.Kv = kvSelection.kv;

/** Batched writes: one atomic commit per 100 mutations instead of one
 *  round trip per key (chunk publish/cleanup paths). On the Turso
 *  backend a commit is begin+batch+commit regardless of mutation
 *  count; on Deno KV it is a single atomic operation. */
export async function kvSetMany(
  entries: Array<{ key: Deno.KvKey; value: unknown; expireIn?: number }>,
): Promise<void> {
  // Batch by count AND bytes: Deno KV caps one atomic at 800 KB of
  // mutations, so 100 x 30 KB chunks must split across commits.
  let batch: typeof entries = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    let tx = kv.atomic();
    for (const e of batch)
      tx = tx.set(e.key, e.value, e.expireIn ? { expireIn: e.expireIn } : undefined);
    batch = []; bytes = 0;
    const r = await tx.commit();
    if (!r.ok) throw new Error("kvSetMany commit failed");
  };
  for (const e of entries) {
    const size = (typeof e.value === "string" ? e.value.length : JSON.stringify(e.value)?.length ?? 0) + 128;
    if (batch.length >= 100 || (batch.length && bytes + size > 700_000)) await flush();
    batch.push(e); bytes += size;
  }
  await flush();
}
export async function kvDeleteMany(keys: Deno.KvKey[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 100) {
    let tx = kv.atomic();
    for (const k of keys.slice(i, i + 100)) tx = tx.delete(k);
    const r = await tx.commit();
    if (!r.ok) throw new Error("kvDeleteMany commit failed");
  }
}
/** Exposed to health/API surfaces so volatile fallback is never mistaken for durable saving. */
export const KV_STORAGE_STATUS = {
  backend: kvSelection.backend,
  persistent: kvSelection.persistent,
  durability: kvSelection.backend === "turso" ? "remote" : kvSelection.backend === "deno-kv" ? "runtime-managed" : "volatile",
  warning: kvSelection.warning ?? null,
} as const;



export const L1_CACHE = new Map<string, MeshModelRecord>();

/** Tuples whose L1 record is a catalog seed with NO KV row yet. Model rows
 *  are created lazily — only real usage (success/failure/verdict) persists
 *  one — so the store holds one packed catalog row per provider plus a row
 *  per tuple that has actually been observed, not one per catalog entry.
 *  refreshL1Cache carries these across KV refreshes; the telemetry writers
 *  remove a tuple from the set when they persist it. */
export const VIRTUAL_TUPLES = new Set<string>();


/** Tool skill records, keyed `<namespace>\0<tool>` (Packet 3). Legacy
 *  global rows (`[mesh_tool_skills_v1, tool]`) read as "shared". Never key
 *  this map by bare tool name: two namespaces' records for the same tool
 *  are different records. */
export const TOOL_SKILLS = new Map<string, ToolSkillRecord>();


export const LEARN_ARM_DEF_PREFIX = "mesh_learning_arms_v1";


export const LEARN_DECISION_PREFIX = "mesh_learning_decisions_v1";


export const DECISION_TTL_MS = 7 * 86_400_000;


export const TENANT_EVIDENCE_MIN = 30;


export const MAX_LEARN_CELLS = 4000;



export const LEARNING_CELLS = new Map<string, LearningCellRecord>();


export const ARM_CELLS = new Map<string, ArmCellRecord>();


export const ARM_DEFS = new Map<string, StrategyArm>();


export const LESSONS = new Map<string, Lesson>();


/** Forged tool defs, keyed by name for the shared fallback and
 *  `<namespace>\0<name>` for namespaced defs (Packet 3). A namespaced def
 *  shadows the shared def of the same name in its own namespace only. */
export const FORGED_TOOLS = new Map<string, ForgedToolDef>();



// A model id accepted by the widest set of keyless relays (used only on the
// last protocol-negotiation rung, never on the fast path).
export const UNIVERSAL_MODEL_ALIAS = "gpt-4o-mini";



export const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", "Connection": "keep-alive" };



export const honoApp = new Hono();




// ---------------------------------------------------------------------------
// FREE TIER — no API key, no problem: 50 requests per day per IP, counted
// in Deno KV (UTC day buckets; entries expire after 48h so old days clean
// themselves up). A request carrying a WRONG key still 401s — the free
// tier is for having no key, not for guessing one. Unlimited is $5/month:
// see /pricing. A KV hiccup never fails a request (consume fails open).
// ---------------------------------------------------------------------------
export const FREE_TIER_DAILY = 50;



// ============================================================================
// IMAGE GENERATION -- OpenAI-compatible POST /v1/images/generations
// Keyless upstreams only: Pollinations image API (primary) and the AI Horde
// anonymous pool (fallback / explicit). Model ids:
//   kono-image       -> Pollinations "turbo" (fast)
//   kono-image-flux  -> Pollinations "flux" (higher quality, slower)
//   kono-image-horde -> AI Horde stable_diffusion (anonymous key)
// Response follows the OpenAI shape: { created, data: [{ url } | { b64_json }] }
// ============================================================================

export const IMAGE_MODELS = [
  { id: "kono-image", provider: "pollinations", upstreamModel: "turbo" },
  { id: "kono-image-flux", provider: "pollinations", upstreamModel: "flux" },
  { id: "kono-image-horde", provider: "horde", upstreamModel: "stable_diffusion" },
];


// Backends that answered 401/402/403 need a key or payment: kept out of the
// list and the chain for a day, shared across isolates through KV.
export const IMAGE_BLOCKED = new Set<string>();
