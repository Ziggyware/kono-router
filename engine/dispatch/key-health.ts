/** Per-credential health: benching rejected/quota-limited bearer keys
 * across every tuple that shares them (never stores raw tokens — only
 * non-reversible digests).
 *
 * Moved verbatim from engine/dispatch/failure.ts (fast-fail repair):
 * failure.ts had grown past the 24 KB cohesive ceiling enforced by
 * tests/code_index_test.ts, and this block is a coherent, self-contained
 * seam — it only needs the failure classification types. failure.ts
 * re-exports every symbol here, so all existing imports keep working.
 * The type import is type-only, so there is no runtime cycle back into
 * failure.ts. */
import type { ClassifiedUpstreamFailure, UpstreamFailureKind } from "./failure.ts";

interface KeyBench {
  until: number;
  kind: UpstreamFailureKind;
}
const KEY_BENCHES = new Map<string, KeyBench>();
const MAX_KEY_BENCHES = 256;

/** Non-reversible digest so credentials never appear in memory maps, logs or traces. */
export function keyDigest(token: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function extractBearerToken(headers: Record<string, string>): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && /^bearer\s+\S+/i.test(v)) return v.replace(/^bearer\s+/i, "").trim();
  }
  return undefined;
}

/** Sideline a rejected/quota-limited credential across every tuple that shares it. */
export function noteBearerKeyFailure(headers: Record<string, string>, f: ClassifiedUpstreamFailure, now = Date.now()): void {
  if (f.kind !== "auth" && f.kind !== "credits" && f.kind !== "rate_limit") return;
  const token = extractBearerToken(headers);
  // Ignore placeholder tokens hardcoded for keyless relays ("unused", "none", ...).
  if (!token || token.length < 16) return;
  const sec = f.kind === "auth" ? 1800 : f.kind === "credits" ? 900 : Math.max(30, f.retryAfterSec ?? 90);
  if (KEY_BENCHES.size >= MAX_KEY_BENCHES) {
    const oldest = KEY_BENCHES.keys().next().value;
    if (oldest !== undefined) KEY_BENCHES.delete(oldest);
  }
  const d = keyDigest(token);
  const until = now + sec * 1000;
  const prev = KEY_BENCHES.get(d);
  if (!prev || prev.until < until) KEY_BENCHES.set(d, { until, kind: f.kind });
}

/** Prefer healthy keys; if every key is cooling down, return the one expiring soonest. */
export function selectHealthyKey(keys: string[], rand: () => number = Math.random, now = Date.now()): string | null {
  const clean = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
  if (!clean.length) return null;
  const healthy = clean.filter((k) => (KEY_BENCHES.get(keyDigest(k))?.until ?? 0) <= now);
  if (healthy.length) return healthy[Math.floor(rand() * healthy.length) % healthy.length];
  let soonest = clean[0];
  let soonestAt = Infinity;
  for (const k of clean) {
    const until = KEY_BENCHES.get(keyDigest(k))?.until ?? 0;
    if (until < soonestAt) { soonestAt = until; soonest = k; }
  }
  return soonest;
}

export function clearKeyBenchesForTest(): void {
  KEY_BENCHES.clear();
}
