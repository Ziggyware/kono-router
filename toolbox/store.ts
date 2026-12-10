import { operationalNumber } from "../engine/operational-settings.ts";
// Storage façade. Tools never touch Deno.Kv directly: they get a Store, which
// is either the durable KV namespace for this tenant or an in-isolate map.
// Values are chunked, so a 1MB file does not run into KV's 64KiB value limit.

import type { ToolCaps } from "./types.ts";

export interface Store {
  get<T>(key: string[]): Promise<T | null>;
  put(key: string[], value: unknown, ttlMs?: number): Promise<void>;
  update<T>(key: string[], change: (value: T | null) => T): Promise<T>;
  del(key: string[]): Promise<void>;
  list<T>(prefix: string[], opts?: { limit?: number; reverse?: boolean }): Promise<Array<{ key: string[]; value: T }>>;
}

export const namespace = (caps?: ToolCaps): string => caps?.namespace || "shared";

class MemStore implements Store {
  #map = new Map<string, { value: unknown; exp: number }>();
  static readonly #id = "\u0000";

  #key(key: string[]): string {
    return key.map((k) => encodeURIComponent(k)).join(MemStore.#id);
  }
  #live(entry: { value: unknown; exp: number } | undefined): boolean {
    return Boolean(entry) && (entry!.exp === 0 || entry!.exp > Date.now());
  }
  get<T>(key: string[]): Promise<T | null> {
    const entry = this.#map.get(this.#key(key));
    if (!this.#live(entry)) {
      if (entry) this.#map.delete(this.#key(key));
      return Promise.resolve(null);
    }
    return Promise.resolve(entry!.value as T);
  }
  update<T>(key: string[], change: (value: T | null) => T): Promise<T> {
    const entry = this.#map.get(this.#key(key));
    const value = change(this.#live(entry) ? entry!.value as T : null);
    this.#map.set(this.#key(key), { value, exp: 0 });
    return Promise.resolve(value);
  }
  put(key: string[], value: unknown, ttlMs?: number): Promise<void> {
    this.#map.set(this.#key(key), { value, exp: ttlMs && ttlMs > 0 ? Date.now() + ttlMs : 0 });
    if (this.#map.size > 20_000) {
      const now = Date.now();
      for (const [k, v] of this.#map) if (v.exp !== 0 && v.exp <= now) this.#map.delete(k);
    }
    return Promise.resolve();
  }
  del(key: string[]): Promise<void> {
    this.#map.delete(this.#key(key));
    return Promise.resolve();
  }
  list<T>(prefix: string[], opts: { limit?: number; reverse?: boolean } = {}): Promise<Array<{ key: string[]; value: T }>> {
    const head = this.#key(prefix) + MemStore.#id;
    const out: Array<{ key: string[]; value: T }> = [];
    const joined = [...this.#map.entries()]
      .filter(([k, v]) => k.startsWith(head) && this.#live(v))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [k, v] of opts.reverse ? joined.reverse() : joined) {
      const key = k.slice(head.length).split(MemStore.#id).map(decodeURIComponent);
      out.push({ key, value: v.value as T });
      if (out.length >= (opts.limit ?? 1000)) break;
    }
    return Promise.resolve(out);
  }
}

class KvStore implements Store {
  #kv: Deno.Kv;
  constructor(kv: Deno.Kv) {
    this.#kv = kv;
  }
  async get<T>(key: string[]): Promise<T | null> {
    // Strong reads: a tool call immediately after a write must observe it,
    // even across isolates.
    const entry = await this.#kv.get<T>(key, { consistency: "strong" });
    return entry.value ?? null;
  }
  async update<T>(key: string[], change: (value: T | null) => T): Promise<T> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const entry = await this.#kv.get<T>(key, { consistency: "strong" });
      const value = change(entry.value);
      if ((await this.#kv.atomic().check(entry).set(key, value).commit()).ok) return value;
    }
    throw new Error("Concurrent store update failed; retry");
  }
  async put(key: string[], value: unknown, ttlMs?: number): Promise<void> {
    await this.#kv.set(key, value, ttlMs && ttlMs > 0 ? { expireIn: Math.max(1000, ttlMs) } : {});
  }
  async del(key: string[]): Promise<void> {
    await this.#kv.delete(key);
  }
  async list<T>(prefix: string[], opts: { limit?: number; reverse?: boolean } = {}): Promise<Array<{ key: string[]; value: T }>> {
    const out: Array<{ key: string[]; value: T }> = [];
    for await (const entry of this.#kv.list<T>({ prefix }, {
      // The prefix key itself can be present; fetch one extra so filtering it
      // does not reduce the number of descendant results.
      limit: (opts.limit ?? 1000) + 1,
      reverse: opts.reverse ?? false,
      consistency: "strong",
    })) {
      // Match MemStore: list returns the suffix below the requested prefix,
      // excluding a value stored exactly at the prefix itself.
      if (entry.key.length <= prefix.length) continue;
      out.push({ key: entry.key.slice(prefix.length) as string[], value: entry.value as T });
      if (out.length >= (opts.limit ?? 1000)) break;
    }
    return out;
  }
}

const MEM = new MemStore();

/** One store per tenant, always prefixed so tenants cannot address each other. */
export function store(caps?: ToolCaps): Store {
  if (!caps?.kv) return prefixStore(MEM, `t:${namespace(caps)}`);
  return prefixStore(new KvStore(caps.kv), `t:${namespace(caps)}`);
}

/** Scope any store under a prefix — used to give tools their own keyspace. */
export function prefixStore(inner: Store, ...prefix: string[]): Store {
  return {
    get: <T>(key: string[]) => inner.get<T>([...prefix, ...key]),
    put: (key, value, ttlMs) => inner.put([...prefix, ...key], value, ttlMs),
    update: <T>(key: string[], change: (value: T | null) => T) => inner.update([...prefix, ...key], change),
    del: (key) => inner.del([...prefix, ...key]),
    list: <T>(key: string[], opts?: { limit?: number; reverse?: boolean }) => inner.list<T>([...prefix, ...key], opts),
  };
}

// --- large values -----------------------------------------------------------
// Deno KV caps a value at 64KiB; base64 inflates by 4/3. 32KiB chunks keep a
// comfortable margin while allowing range reads to fetch only a small prefix.

const CHUNK = 32 * 1024;
// Chunks of one file are independent keys, so writes/deletes may overlap: a
// remote KV round-trip is ~tens of ms, and serializing 60+ of them for a 2MB
// file is what pushes a workspace write past its tool deadline.
const CHUNK_WRITE_BATCH = 8;

export async function putBytes(s: Store, base: string[], bytes: Uint8Array, ttlMs?: number): Promise<number> {
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK));
  for (let start = 0; start < chunks; start += CHUNK_WRITE_BATCH) {
    const batch: Array<Promise<void>> = [];
    for (let i = start; i < Math.min(chunks, start + CHUNK_WRITE_BATCH); i++) {
      const slice = bytes.subarray(i * CHUNK, (i + 1) * CHUNK);
      let bin = "";
      for (let j = 0; j < slice.length; j += 0x8000) bin += String.fromCharCode(...slice.subarray(j, j + 0x8000));
      batch.push(s.put([...base, "c", String(i)], btoa(bin), ttlMs));
    }
    await Promise.all(batch);
  }
  return chunks;
}

const CHUNK_READ_BATCH = 8;
const RANGE_READ_BATCH = 4;

function decodeChunk(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function joinBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Read a complete byte value, fetching KV chunks in small parallel batches. */
export async function getBytes(s: Store, base: string[], chunks: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (let start = 0; start < chunks; start += CHUNK_READ_BATCH) {
    const values = await Promise.all(Array.from(
      { length: Math.min(CHUNK_READ_BATCH, chunks - start) },
      (_, i) => s.get<string>([...base, "c", String(start + i)]),
    ));
    for (const b64 of values) {
      if (b64 === null) return joinBytes(parts);
      parts.push(decodeChunk(b64));
    }
  }
  return joinBytes(parts);
}

/** Fetch leading chunk batches until the requested 1-based line end is present. */
export async function getBytesThroughLine(s: Store, base: string[], chunks: number, endLine: number): Promise<Uint8Array> {
  const target = Math.max(1, Math.floor(endLine));
  const parts: Uint8Array[] = [];
  let lineBreaks = 0;
  for (let start = 0; start < chunks; start += RANGE_READ_BATCH) {
    const values = await Promise.all(Array.from(
      { length: Math.min(RANGE_READ_BATCH, chunks - start) },
      (_, i) => s.get<string>([...base, "c", String(start + i)]),
    ));
    for (let i = 0; i < values.length; i++) {
      const b64 = values[i];
      if (b64 === null) throw new Error(`workspace file data is missing chunk ${start + i} of ${chunks}`);
      const bytes = decodeChunk(b64);
      for (let j = 0; j < bytes.length; j++) {
        if (bytes[j] !== 0x0a) continue;
        lineBreaks++;
        if (lineBreaks === target) {
          // LF is an ASCII boundary, so the selected lines end on a complete
          // UTF-8 code point even when the following line starts in this chunk.
          parts.push(bytes.subarray(0, j + 1));
          return joinBytes(parts);
        }
      }
      parts.push(bytes);
    }
  }
  return joinBytes(parts);
}

export async function delBytes(s: Store, base: string[], chunks: number): Promise<void> {
  for (let start = 0; start < chunks; start += CHUNK_WRITE_BATCH) {
    await Promise.all(Array.from(
      { length: Math.min(CHUNK_WRITE_BATCH, chunks - start) },
      (_, i) => s.del([...base, "c", String(start + i)]),
    ));
  }
}

/** JSON cache with TTL; a miss returns null and never throws. */
export async function cacheGet<T>(s: Store, key: string[], maxAgeMs: number, ttlMs?: number): Promise<T | null> {
  const entry = await s.get<{ at: number; value: T }>(key);
  if (!entry) return null;
  if (maxAgeMs > 0 && Date.now() - entry.at > maxAgeMs) return null;
  if (ttlMs) await s.put(key, entry, ttlMs);
  return entry.value;
}

export async function cachePut<T>(s: Store, key: string[], value: T, ttlMs = operationalNumber("KONO_STORE_CACHE_MS")): Promise<void> {
  await s.put(key, { at: Date.now(), value }, ttlMs);
}

/** Half-open byte range; fetch only the chunks intersecting the requested page. */
export async function getBytesRange(s: Store, base: string[], chunks: number, start: number, end: number): Promise<Uint8Array> {
  if (end <= start) return new Uint8Array();
  const first = Math.floor(start / CHUNK), last = Math.min(chunks, Math.ceil(end / CHUNK));
  const parts: Uint8Array[] = [];
  for (let at = first; at < last; at += RANGE_READ_BATCH) {
    const values = await Promise.all(Array.from({ length: Math.min(RANGE_READ_BATCH, last - at) }, (_, i) => s.get<string>([...base, 'c', String(at + i)])));
    for (let i = 0; i < values.length; i++) {
      if (values[i] === null) throw new Error('file changed during range read; read it again');
      const chunk = decodeChunk(values[i]!);
      const offset = (at + i) * CHUNK;
      parts.push(chunk.subarray(Math.max(0, start - offset), Math.min(chunk.length, end - offset)));
    }
  }
  return joinBytes(parts);
}
