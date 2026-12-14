// Memory governor: the host instance has 512 MB. Chat + hedge fan-out
// + catalog + embedder climb toward it and the OOM kill cuts streams
// mid-run (observed Dec 14: 391 MB and rising, stream cut, resume
// hammering a restarting host). Shed load BEFORE the kill:
//   warn  (>KONO_MEM_WARN_MB, default 320): hedge top-K drops to 1
//   shed  (>KONO_MEM_SHED_MB, default 400): + response cache bypassed,
//         embedder unloaded, arena/catalog refresh deferred
//   critical (>KONO_MEM_CRITICAL_MB, default 460): + backfill yields,
//         new hedge waves single-flight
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
  if (mb >= envMb("KONO_MEM_CRITICAL_MB", 460)) return "critical";
  if (mb >= envMb("KONO_MEM_SHED_MB", 400)) return "shed";
  if (mb >= envMb("KONO_MEM_WARN_MB", 320)) return "warn";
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
  const level = memoryLevel();
  return level === "ok" || level === "warn";
}
export function governorStatus(): { memory_mb: number; level: MemoryLevel } {
  const mb = memoryMb();
  return { memory_mb: mb, level: memoryLevel(mb) };
}
let lastUnloadAt = 0;
/** Under shed/critical pressure, unload the embedder (190-260 MB ONNX
 *  resident) at most once a minute. Caller supplies the unload fn to
 *  avoid an import cycle. */
export function maybeUnloadEmbedder(unload: () => void): boolean {
  const level = memoryLevel();
  if (level !== "shed" && level !== "critical") return false;
  const now = Date.now();
  if (now - lastUnloadAt < 60000) return false;
  lastUnloadAt = now;
  try { unload(); return true; } catch { return false; }
}
