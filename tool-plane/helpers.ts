/** Tool plane public API — see tool-plane/*.ts for implementation modules. */

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function asBool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}



/** Bounded LRU — the plane caches compiled expressions, paths and schemas. */
class Lru<K, V> {
  #map = new Map<K, V>();
  constructor(readonly capacity: number) {}
  get(key: K): V | undefined {
    const hit = this.#map.get(key);
    if (hit !== undefined) {
      this.#map.delete(key);
      this.#map.set(key, hit);
    }
    return hit;
  }
  set(key: K, value: V): void {
    if (this.#map.has(key)) this.#map.delete(key);
    this.#map.set(key, value);
    if (this.#map.size > this.capacity) {
      const oldest = this.#map.keys().next();
      if (!oldest.done) this.#map.delete(oldest.value);
    }
  }
  get size(): number {
    return this.#map.size;
  }
  clear(): void {
    this.#map.clear();
  }
}
