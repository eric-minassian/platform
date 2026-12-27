/**
 * A browser's storage, in memory. This tab's `sessionStorage` is one for every test: Node has one from 26 on
 * and none in 24, which CI runs on, so the tests get the same one on both. `localStorage` is one only for a
 * test that asks (`keepsLocal`).
 */
class MemoryStorage implements Storage {
  readonly #kept = new Map<string, string>();
  get length() {
    return this.#kept.size;
  }
  clear() {
    this.#kept.clear();
  }
  getItem(key: string) {
    return this.#kept.get(key) ?? null;
  }
  key(index: number) {
    return [...this.#kept.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.#kept.delete(key);
  }
  setItem(key: string, value: string) {
    this.#kept.set(key, value);
  }
}

Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), configurable: true });

/** A browser whose `localStorage` keeps what's written, or is `value`; `forgetsLocal` after the test. */
export const keepsLocal = (value: Pick<Storage, 'getItem' | 'setItem'> = new MemoryStorage()): void => {
  Object.defineProperty(globalThis, 'localStorage', { value, configurable: true, writable: true });
};

export const forgetsLocal = (): void => {
  Reflect.deleteProperty(globalThis, 'localStorage');
};
