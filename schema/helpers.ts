/** JSON Schema subset & repair public API — see schema/*.ts. */

import { isPlainObject } from "../tools-text.ts";
import type { Json } from "../tools-text.ts";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };



// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

export const MAX_DEPTH = 24;


/** Validation budget. The HTTP body limit is 512KB, so ~250k scalar nodes is
 *  the most any single payload can hold; the cap only stops pathological
 *  nesting/fan-out, and it reports once instead of per node. */
export const MAX_NODES = 250_000;



export function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}



export function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}



/** Cheap, bounded deep clone used before mutating a caller's payload. */
export function cloneJson<T>(value: T, depth = 0): T {
  if (depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((v) => cloneJson(v, depth + 1)) as unknown as T;
  if (isPlainObject(value)) {
    const out: Json = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneJson(v, depth + 1);
    return out as unknown as T;
  }
  return value;
}



const REGEX_CACHE = new Map<string, RegExp | null>();


export function cachedRegex(pattern: string, flags = ""): RegExp | null {
  const key = `${flags}\u0000${pattern}`;
  if (REGEX_CACHE.has(key)) return REGEX_CACHE.get(key)!;
  let re: RegExp | null = null;
  try {
    re = new RegExp(pattern, flags);
  } catch {
    re = null;
  }
  if (REGEX_CACHE.size > 512) REGEX_CACHE.clear();
  REGEX_CACHE.set(key, re);
  return re;
}



export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
