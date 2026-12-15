import { operationalNumber } from "../engine/operational-settings.ts";
// Storage façade. Tools never touch Deno.Kv directly: they get a Store, which
// is either the durable KV namespace for this tenant or an in-isolate map.
// Values are chunked, so a 1MB file does not run into KV's 64KiB value limit.

import type { ToolCaps } from "./types.ts";

export const SHARED_NAMESPACE = "shared";

/** Canonical namespace form for DERIVED keys (registry entries, skill and
 *  forged-def keys): the same folding `toolNamespace` applies at the HTTP
 *  layer. Absent/blank → "shared". Deliberately NOT truncated: the 48-char
 *  truncation lives only in `toolNamespace` (a documented known limitation
 *  there), and truncating here would collide namespaces that differ past
 *  48 chars — e.g. `workflow-log-<uuid>` / `workflow-log-<uuid>other`.
 *  The store() prefix itself is NOT folded (see `namespace` below):
 *  existing data and tests address raw KV by the verbatim namespace. */
export function normalizeNamespace(raw?: string): string {
  const n = (raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return n || SHARED_NAMESPACE;
}

/** Refusal for a cross-namespace access. Thrown by the store layer at key
 *  construction and surfaced by the tool plane as
 *  `{ok:false, code:"NAMESPACE_DENIED"}` — never a silent empty result. */
export class NamespaceDeniedError extends Error {
  readonly code = "NAMESPACE_DENIED" as const;
  readonly namespace: string;
  constructor(namespace: string, detail?: string) {
    super(`access denied for namespace "${namespace}"${detail ? `: ${detail}` : ""}`);
    this.name = "NamespaceDeniedError";
    this.namespace = namespace;
  }
}

/** A store key must be relative to the caller's own scope. A segment that
 *  looks like an absolute/foreign namespace address (`t:<other>`) is
 *  refused at key construction — enforcement here, never string-prefix
 *  matching on read results. (Empty segments are allowed: the web fetch
 *  cache legitimately keys on an empty body segment.) */
export function validateStoreKey(key: readonly unknown[], scope: string): void {
  for (const segment of key) {
    if (typeof segment !== "string") {
      throw new NamespaceDeniedError(scope, "store keys must be strings");
    }
    if (segment.startsWith("t:")) {
      throw new NamespaceDeniedError(scope, `absolute namespace address "${segment}" is not addressable from a scoped store`);
    }
  }
}

export interface StoreListOptions {
  limit?: number;
  reverse?: boolean;
  /** Cursor: only keys at/after this suffix (relative to the list
   *  prefix) are returned — paged scans never restart from zero. */
  start?: string[];
  /** Keys only, values null: enumerating ids must not download
   *  payloads (backfill dedupe on a 512 MB host). */
  keysOnly?: boolean;
}

export interface Store {
  /** Tenant namespace this store is scoped to, when known (store()
   *  sets it; raw/prefixed stores may not). Live indexing uses it to
   *  scope chunks without threading caps through every file write. */
  namespace?: string;
  get<T>(key: string[]): Promise<T | null>;
  /** Batched reads/writes: one round trip per batch, not per key. */
  getMany<T>(keys: string[][]): Promise<Array<T | null>>;
  put(key: string[], value: unknown, ttlMs?: number): Promise<void>;
  putMany(entries: Array<{ key: string[]; value: unknown; ttlMs?: number }>): Promise<void>;
  update<T>(key: string[], change: (value: T | null) => T): Promise<T>;
  del(key: string[]): Promise<void>;
  delMany(keys: string[][]): Promise<void>;
  list<T>(prefix: string[], opts?: StoreListOptions): Promise<Array<{ key: string[]; value: T }>>;
}

/** The store prefix uses the namespace VERBATIM (pre-packet behaviour):
 *  folding it would move existing data — raw KV is addressed by the
 *  unfolded namespace everywhere (tests, forged runtime scopes, and the
 *  data already in the shared KV). Blank → "shared". */
export const namespace = (caps?: ToolCaps): string => caps?.namespace || SHARED_NAMESPACE;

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
  async getMany<T>(keys: string[][]): Promise<Array<T | null>> {
    return Promise.all(keys.map((k) => this.get<T>(k)));
  }
  async putMany(entries: Array<{ key: string[]; value: unknown; ttlMs?: number }>): Promise<void> {
    for (const e of entries) await this.put(e.key, e.value, e.ttlMs);
  }
  async delMany(keys: string[][]): Promise<void> {
    for (const k of keys) await this.del(k);
  }
  list<T>(prefix: string[], opts: StoreListOptions = {}): Promise<Array<{ key: string[]; value: T }>> {
    const head = this.#key(prefix) + MemStore.#id;
    const startHead = opts.start ? head + this.#key(opts.start) : undefined;
    const out: Array<{ key: string[]; value: T }> = [];
    const joined = [...this.#map.entries()]
      .filter(([k, v]) => k.startsWith(head) && (!startHead || k >= startHead) && this.#live(v))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [k, v] of opts.reverse ? joined.reverse() : joined) {
      const key = k.slice(head.length).split(MemStore.#id).map(decodeURIComponent);
      out.push({ key, value: (opts.keysOnly ? null : v.value) as T });
      if (out.length >= (opts.limit ?? 1000)) break;
    }
    return Promise.resolve(out);
  }
  /** Owner of a key that lives under another tenant's prefix, if any:
   *  `suffix` is the key below the `t:<namespace>` segment. Used only on
   *  the miss path so a named resource that exists elsewhere is refused
   *  with NAMESPACE_DENIED instead of a silent "not found". */
  findForeignOwner(suffix: string[], ownPrefix: string): string | null {
    for (const [k, v] of this.#map) {
      if (!this.#live(v)) continue;
      const parts = k.split(MemStore.#id).map(decodeURIComponent);
      if (parts.length !== suffix.length + 1) continue;
      if (parts[0] === ownPrefix || !parts[0].startsWith("t:")) continue;
      if (suffix.every((s, i) => parts[i + 1] === s)) return parts[0].slice(2);
    }
    return null;
  }
}

class KvStore implements Store {
  #kv: Deno.Kv;
  // In-flight read dedupe: concurrent identical gets (parallel tool
  // rounds, brief+check overlap) share one round trip. No TTL cache —
  // strong-read semantics are preserved; only simultaneity is merged.
  #inflight = new Map<string, Promise<unknown>>();
  constructor(kv: Deno.Kv) {
    this.#kv = kv;
  }
  get<T>(key: string[]): Promise<T | null> {
    const id = JSON.stringify(key);
    const hit = this.#inflight.get(id);
    if (hit) return hit as Promise<T | null>;
    const run = (async () => {
      // Strong reads: a tool call immediately after a write must observe it,
      // even across isolates.
      const entry = await this.#kv.get<T>(key, { consistency: "strong" });
      return entry.value ?? null;
    })();
    this.#inflight.set(id, run);
    run.catch(() => {}).finally(() => { if (this.#inflight.get(id) === run) this.#inflight.delete(id); });
    return run;
  }
  async getMany<T>(keys: string[][]): Promise<Array<T | null>> {
    const out: Array<T | null> = [];
    // Deno KV caps getMany at 10 keys; the Turso adapter batches IN
    // lists, so 10-key groups are the portable round-trip unit.
    for (let i = 0; i < keys.length; i += 10) {
      const entries = await this.#kv.getMany(keys.slice(i, i + 10), { consistency: "strong" }) as unknown as Array<Deno.KvEntryMaybe<T>>;
      for (const e of entries) out.push(e.value ?? null);
    }
    return out;
  }
  async putMany(entries: Array<{ key: string[]; value: unknown; ttlMs?: number }>): Promise<void> {
    // Batch by count and bytes (Deno KV atomic cap: 800 KB mutations).
    let batch: typeof entries = [];
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      let tx = this.#kv.atomic();
      for (const e of batch)
        tx = tx.set(e.key, e.value, e.ttlMs && e.ttlMs > 0 ? { expireIn: Math.max(1000, e.ttlMs) } : undefined);
      batch = []; bytes = 0;
      if (!(await tx.commit()).ok) throw new Error("putMany commit failed");
    };
    for (const e of entries) {
      const size = (typeof e.value === "string" ? e.value.length : JSON.stringify(e.value)?.length ?? 0) + 128;
      if (batch.length >= 100 || (batch.length && bytes + size > 700_000)) await flush();
      batch.push(e); bytes += size;
    }
    await flush();
  }
  async delMany(keys: string[][]): Promise<void> {
    for (let i = 0; i < keys.length; i += 100) {
      let tx = this.#kv.atomic();
      for (const k of keys.slice(i, i + 100)) tx = tx.delete(k);
      if (!(await tx.commit()).ok) throw new Error("delMany commit failed");
    }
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
  async list<T>(prefix: string[], opts: StoreListOptions = {}): Promise<Array<{ key: string[]; value: T }>> {
    const out: Array<{ key: string[]; value: T }> = [];
    const selector = opts.start
      ? { prefix, start: [...prefix, ...opts.start] }
      : { prefix };
    for await (const entry of this.#kv.list<T>(selector, {
      // The prefix key itself can be present; fetch one extra so filtering it
      // does not reduce the number of descendant results.
      limit: (opts.limit ?? 1000) + 1,
      reverse: opts.reverse ?? false,
      consistency: "strong",
      // One page sized to the limit: the adapter default (100/page)
      // turned a 1000-row list into 10 round trips.
      batchSize: Math.min(1000, (opts.limit ?? 1000) + 1),
      // Turso adapter extension; real Deno KV ignores unknown options.
      keysOnly: opts.keysOnly ?? false,
    } as Deno.KvListOptions)) {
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

/** One store per tenant, always prefixed so tenants cannot address each
 *  other — and every key is validated at construction time, so an
 *  absolute/foreign-namespace address is refused, not silently re-scoped. */
export function store(caps?: ToolCaps): Store {
  const ns = namespace(caps);
  const inner = !caps?.kv ? prefixStore(MEM, `t:${ns}`) : prefixStore(new KvStore(caps.kv), `t:${ns}`);
  return {
    namespace: ns,
    get: async <T>(key: string[]) => { validateStoreKey(key, ns); return inner.get<T>(key); },
    getMany: async <T>(keys: string[][]) => { for (const k of keys) validateStoreKey(k, ns); return inner.getMany<T>(keys); },
    put: async (key, value, ttlMs) => { validateStoreKey(key, ns); return inner.put(key, value, ttlMs); },
    putMany: async (entries) => { for (const e of entries) validateStoreKey(e.key, ns); return inner.putMany(entries); },
    update: async <T>(key: string[], change: (value: T | null) => T) => { validateStoreKey(key, ns); return inner.update<T>(key, change); },
    del: async (key) => { validateStoreKey(key, ns); return inner.del(key); },
    delMany: async (keys) => { for (const k of keys) validateStoreKey(k, ns); return inner.delMany(keys); },
    list: async <T>(key: string[], opts?: StoreListOptions) => { validateStoreKey(key, ns); return inner.list<T>(key, opts); },
  };
}

/** Explicit system scope: the unprefixed store for engine-internal global
 *  reads (catalog/model/learning rows, forged-def and skill hydration).
 *  There is no ambient bypass — a call site must import and call this by
 *  name, so a global read is always a declared one. Never hand this to
 *  tool code or a forged body. */
export function systemStore(kv: Deno.Kv): Store {
  return new KvStore(kv);
}

/** Owner namespace of a tenant-scoped key that exists under a *different*
 *  namespace than the caller's, or null. Bounded scan, miss-path only:
 *  callers use it to turn "not found" into an honest NAMESPACE_DENIED
 *  when the resource provably belongs to someone else. The scan is ranged
 *  to first-parts between "t:" and "u", so only tenant keys are visited
 *  (global rows sort elsewhere); backends that ignore start/end (the
 *  Turso adapter is prefix-only) still get a bounded full scan and may
 *  miss — which degrades to a plain "not found", never to a leak. */
const FOREIGN_SCAN_LIMIT = 2000;
export async function findForeignOwner(caps: ToolCaps | undefined, suffix: string[]): Promise<string | null> {
  const own = `t:${namespace(caps)}`;
  if (caps?.kv) {
    let n = 0;
    for await (const entry of caps.kv.list({ start: ["t:"], end: ["u"] }, { limit: FOREIGN_SCAN_LIMIT })) {
      if (++n > FOREIGN_SCAN_LIMIT) break;
      const key = entry.key;
      if (key.length !== suffix.length + 1) continue;
      if (typeof key[0] !== "string" || key[0] === own || !key[0].startsWith("t:")) continue;
      if (suffix.every((s, i) => key[i + 1] === s)) return key[0].slice(2);
    }
    return null;
  }
  return MEM.findForeignOwner(suffix, own);
}

/** Throw NamespaceDeniedError when a named resource exists in another
 *  namespace. Named-resource tools call this on the miss path. */
export async function throwIfForeign(caps: ToolCaps | undefined, suffix: string[]): Promise<void> {
  const owner = await findForeignOwner(caps, suffix);
  if (owner) throw new NamespaceDeniedError(owner, "resource exists in another namespace");
}

/** Scope any store under a prefix — used to give tools their own keyspace. */
export function prefixStore(inner: Store, ...prefix: string[]): Store {
  return {
    namespace: inner.namespace,
    get: <T>(key: string[]) => inner.get<T>([...prefix, ...key]),
    getMany: <T>(keys: string[][]) => inner.getMany<T>(keys.map((k) => [...prefix, ...k])),
    put: (key, value, ttlMs) => inner.put([...prefix, ...key], value, ttlMs),
    putMany: (entries) => inner.putMany(entries.map((e) => ({ ...e, key: [...prefix, ...e.key] }))),
    update: <T>(key: string[], change: (value: T | null) => T) => inner.update([...prefix, ...key], change),
    del: (key) => inner.del([...prefix, ...key]),
    delMany: (keys) => inner.delMany(keys.map((k) => [...prefix, ...k])),
    list: <T>(key: string[], opts?: StoreListOptions) => inner.list<T>([...prefix, ...key], opts),
  };
}

// --- scoped Deno.Kv ---------------------------------------------------------
// prefixStore cannot express this: forged tools need the full Deno.Kv
// surface (getMany, list cursors, atomic check/CAS) inside their scope, with
// versionstamps preserved by delegating to the real KV. Every key the
// caller sees is rewritten under `prefix` and every key it gets back has
// the prefix stripped, so it can never address — or enumerate — anything
// outside its scope. watch/enqueue cannot be scoped safely (a watch would
// leak entries outside the scope; the memory/Turso backends lack them), so
// they throw a clear error instead of silently dropping. close is a no-op:
// a forged tool must never close the shared handle.

const FORGED_SANDBOX_UNSUPPORTED = (name: string) =>
  new Error(`Deno.Kv ${name}() is unsupported in the forged sandbox`);

export function scopedKv(kv: Deno.Kv, prefix: Deno.KvKey): Deno.Kv {
  const pre = [...prefix];
  // NOTE (Packet 3): no key validation here. The forged api.kv surface
  // contains by rewriting (Packet 1): an absolute-looking key is re-scoped
  // under the tool's own prefix and reads null, and the Packet 1 tests pin
  // exactly that. Refusal-at-construction lives in store(), the
  // tool-plane Store — not on this raw-KV surface.
  const rw = (key: Deno.KvKey): Deno.KvKey => [...pre, ...key];
  const strip = <T>(entry: Deno.KvEntry<T>): Deno.KvEntry<T> => ({
    ...entry,
    key: (entry.key as Deno.KvKey).slice(pre.length),
  });
  const rewriteSelector = (selector: Deno.KvListSelector): Deno.KvListSelector => {
    if ("prefix" in selector && selector.prefix !== undefined) return { prefix: rw(selector.prefix) };
    if ("start" in selector && "end" in selector) return { start: rw(selector.start), end: rw(selector.end) };
    return { prefix: rw([]) };
  };

  const api = {
    async get<T>(key: Deno.KvKey, options?: { consistency?: Deno.KvConsistencyLevel }): Promise<Deno.KvEntryMaybe<T>> {
      // Strip the prefix from the returned key: forged code that feeds the
      // entry back into atomic().check() must see its own key, or the
      // check would rewrite an already-prefixed key a second time.
      const entry = await kv.get<T>(rw(key), options);
      return strip(entry as Deno.KvEntry<T>) as unknown as Deno.KvEntryMaybe<T>;
    },
    async getMany(keys: readonly Deno.KvKey[], options?: { consistency?: Deno.KvConsistencyLevel }): Promise<Array<Deno.KvEntryMaybe<unknown>>> {
      // Deno.Kv.getMany is typed as a mapped tuple over the key list; the
      // scoped wrapper takes plain keys and delegates, casting the result.
      const entries = await kv.getMany(keys.map(rw), options) as unknown as Array<Deno.KvEntryMaybe<unknown>>;
      return entries.map((entry) => strip(entry as Deno.KvEntry<unknown>) as unknown as Deno.KvEntryMaybe<unknown>);
    },
    set(key: Deno.KvKey, value: unknown, options?: { expireIn?: number }): Promise<Deno.KvCommitResult> {
      return kv.set(rw(key), value, options);
    },
    delete(key: Deno.KvKey): Promise<void> {
      return kv.delete(rw(key));
    },
    list<T>(selector: Deno.KvListSelector, options?: Deno.KvListOptions): Deno.KvListIterator<T> {
      const underlying = kv.list<T>(rewriteSelector(selector), options);
      const mapped = {
        async next(): Promise<IteratorResult<Deno.KvEntry<T>>> {
          const r = await underlying.next();
          if (r.done) return { done: true, value: undefined };
          return { done: false, value: strip(r.value) };
        },
        [Symbol.asyncIterator]() {
          return mapped;
        },
        get cursor(): string {
          return underlying.cursor;
        },
      } as Deno.KvListIterator<T>;
      // Delegate early-exit so the underlying scan can stop on break. The
      // typed iterator does not declare return/throw (async generators have
      // them at runtime), so go through an untyped view.
      const anyUnderlying = underlying as unknown as Record<string, unknown>;
      if (typeof anyUnderlying.return === "function") {
        (mapped as unknown as Record<string, unknown>).return = (...args: unknown[]) =>
          (anyUnderlying.return as (...a: unknown[]) => unknown)(...args);
      }
      if (typeof anyUnderlying.throw === "function") {
        (mapped as unknown as Record<string, unknown>).throw = (...args: unknown[]) =>
          (anyUnderlying.throw as (...a: unknown[]) => unknown)(...args);
      }
      return mapped;
    },
    atomic(): Deno.AtomicOperation {
      const inner = kv.atomic();
      const builder = {
        check(entry: Deno.KvEntry<unknown>): Deno.AtomicOperation {
          inner.check({ ...entry, key: rw(entry.key) });
          return builder as unknown as Deno.AtomicOperation;
        },
        mutate(op: Deno.KvMutation): Deno.AtomicOperation {
          if (typeof inner.mutate !== "function") throw FORGED_SANDBOX_UNSUPPORTED("atomic mutate");
          inner.mutate({ ...op, key: rw(op.key) });
          return builder as unknown as Deno.AtomicOperation;
        },
        set(key: Deno.KvKey, value: unknown, options?: { expireIn?: number }): Deno.AtomicOperation {
              inner.set(rw(key), value, options);
          return builder as unknown as Deno.AtomicOperation;
        },
        delete(key: Deno.KvKey): Deno.AtomicOperation {
              inner.delete(rw(key));
          return builder as unknown as Deno.AtomicOperation;
        },
        sum(key: Deno.KvKey, value: bigint): Deno.AtomicOperation {
              if (typeof inner.sum !== "function") throw FORGED_SANDBOX_UNSUPPORTED("atomic sum");
          inner.sum(rw(key), value);
          return builder as unknown as Deno.AtomicOperation;
        },
        min(key: Deno.KvKey, value: bigint): Deno.AtomicOperation {
              if (typeof inner.min !== "function") throw FORGED_SANDBOX_UNSUPPORTED("atomic min");
          inner.min(rw(key), value);
          return builder as unknown as Deno.AtomicOperation;
        },
        max(key: Deno.KvKey, value: bigint): Deno.AtomicOperation {
              if (typeof inner.max !== "function") throw FORGED_SANDBOX_UNSUPPORTED("atomic max");
          inner.max(rw(key), value);
          return builder as unknown as Deno.AtomicOperation;
        },
        commit(): Promise<Deno.KvCommitResult | Deno.KvCommitError> {
          return inner.commit();
        },
      };
      return builder as unknown as Deno.AtomicOperation;
    },
    watch(): never {
      throw FORGED_SANDBOX_UNSUPPORTED("watch");
    },
    enqueue(): never {
      throw FORGED_SANDBOX_UNSUPPORTED("enqueue");
    },
    close(): void {
      // No-op by design: the shared handle stays open.
    },
  };
  return api as unknown as Deno.Kv;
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
