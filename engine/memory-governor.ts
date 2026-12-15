// Memory governor: the host instance has 512 MB. Chat + hedge fan-out
// + catalog + embedder climb toward it and the OOM kill cuts streams
// mid-run (observed Dec 14: 391 MB and rising, stream cut, resume
// hammering a restarting host). Shed load BEFORE the kill:
//   warn  (>KONO_MEM_WARN_MB, default 260): hedge top-K capped,
//         embedder unloaded (it is 190-260 MB resident alone)
//   shed  (>KONO_MEM_SHED_MB, default 320): + response/gzip caches
//         bypassed, embedder load refused, arena/catalog deferred
//   critical (>KONO_MEM_CRITICAL_MB, default 380): + backfill yields,
//         new hedge waves single-flight
// Thresholds sit far below the 512 MB kill: RSS lags allocation
// bursts (hedge fan-out, ONNX load) and the old 400/460 shed points
// fired after the spike that got the process killed.
// Levels are read live from RSS; no state to go stale.
export type MemoryLevel = "ok" | "warn" | "shed" | "critical";
function envMb(name: string, fallback: number): number {
  const v = Number(Deno.env.get(name));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
export function memoryMb(): number {
  try { return Math.round(Deno.memoryUsage().rss / 1048576); } catch { return 0; }
}
export function memoryLevel(mb = memoryMb()): MemoryLevel {
  if (mb >= envMb("KONO_MEM_CRITICAL_MB", 380)) return "critical";
  if (mb >= envMb("KONO_MEM_SHED_MB", 320)) return "shed";
  if (mb >= envMb("KONO_MEM_WARN_MB", 260)) return "warn";
  return "ok";
}
/** Hedge fan-out allowed at current pressure (1 = no parallel race). */
export function governedTopK(configured: number): number {
  const level = memoryLevel();
  if (level === "ok") return configured;
  if (level === "warn") return Math.min(configured, 2);
  return 1;
}
export function cacheAllowed(): boolean {
  return memoryLevel() === "ok";
}
/** Loading the ONNX embedder adds 190-260 MB RSS. Refuse the load
 *  once past shed so a hot process falls back to hash-384 instead of
 *  allocating its way into the 512 MB kill. Already-loaded sessions
 *  are unloaded by maybeUnloadEmbedder at warn. */
export function embedderLoadAllowed(mb = memoryMb()): boolean {
  return mb < envMb("KONO_MEM_SHED_MB", 320);
}
export function governorStatus(): { memory_mb: number; level: MemoryLevel } {
  const mb = memoryMb();
  return { memory_mb: mb, level: memoryLevel(mb) };
}
let lastUnloadAt = 0;
/** Under warn-or-worse pressure, unload the embedder (190-260 MB ONNX
 *  resident) at most once a minute. Caller supplies the unload fn to
 *  avoid an import cycle. */
export function maybeUnloadEmbedder(unload: () => void): boolean {
  if (memoryLevel() === "ok") return false;
  const now = Date.now();
  if (now - lastUnloadAt < 60000) return false;
  lastUnloadAt = now;
  try { unload(); return true; } catch { return false; }
}
