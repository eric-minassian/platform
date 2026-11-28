/**
 * A least-recently-used map, bounded by entry count and optionally by a total
 * weight, with an optional time to live per entry. Everything a warm ingest
 * remembers between requests lives in one of these, so a flood of distinct
 * keys can't grow its memory.
 */
export class Lru<K, V> {
  readonly #entries = new Map<K, { value: V; weight: number; expires: number }>();
  readonly #maxEntries: number;
  readonly #maxWeight: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #weight = 0;

  constructor(
    maxEntries: number,
    maxWeight = Number.POSITIVE_INFINITY,
    ttlMs = Number.POSITIVE_INFINITY,
    now: () => number = Date.now,
  ) {
    this.#maxEntries = maxEntries;
    this.#maxWeight = maxWeight;
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  get(key: K): V | undefined {
    const e = this.#entries.get(key);
    if (!e) return undefined;
    this.#entries.delete(key);
    if (e.expires <= this.#now()) {
      this.#weight -= e.weight;
      return undefined;
    }
    this.#entries.set(key, e);
    return e.value;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }

  set(key: K, value: V, weight = 1): void {
    this.delete(key);
    if (weight > this.#maxWeight) return;
    this.#entries.set(key, { value, weight, expires: this.#now() + this.#ttlMs });
    this.#weight += weight;
    for (const [k, e] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries && this.#weight <= this.#maxWeight) break;
      this.#entries.delete(k);
      this.#weight -= e.weight;
    }
  }

  delete(key: K): void {
    const e = this.#entries.get(key);
    if (!e) return;
    this.#entries.delete(key);
    this.#weight -= e.weight;
  }

  get size(): number {
    return this.#entries.size;
  }
}
