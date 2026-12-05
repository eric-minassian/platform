import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { stageMemory } from './remembered.ts';

/** A browser's storage, as much of it as a memory uses. */
const storage = (items: Record<string, string> = {}) => ({
  items,
  getItem: (key: string) => items[key] ?? null,
  setItem: (key: string, value: string) => {
    items[key] = value;
  },
});

const stub = (value: unknown) =>
  Object.defineProperty(globalThis, 'localStorage', { value, configurable: true, writable: true });

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('what a page remembers of a stage', () => {
  it.effect('a stage reads back what was written for it, and another stage has nothing', () =>
    Effect.gen(function* () {
      stub(storage());
      const memory = stageMemory('rows', Schema.Finite);
      expect(memory.read('atlas/prod')).toBeNull();
      yield* memory.write('atlas/prod', 4);
      yield* memory.write('inbox/prod', 0);
      expect(memory.read('atlas/prod')).toBe(4);
      expect(memory.read('inbox/prod')).toBe(0);
      expect(memory.read('atlas/pr-41')).toBeNull();
    }),
  );

  it.effect("what storage holds that it can't read, or storage that refuses, is a first visit", () =>
    Effect.gen(function* () {
      stub(storage({ 'platform-console:rows': '{"atlas/prod":"four"}' }));
      expect(stageMemory('rows', Schema.Finite).read('atlas/prod')).toBeNull();
      stub({
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      });
      const memory = stageMemory('rows', Schema.Finite);
      yield* memory.write('atlas/prod', 4);
      expect(memory.read('atlas/prod')).toBeNull();
    }),
  );

  it.effect('it keeps the newest hundred: the oldest written go first', () =>
    Effect.gen(function* () {
      const held = storage();
      stub(held);
      const memory = stageMemory('rows', Schema.Finite);
      for (let i = 0; i < 101; i++) yield* memory.write(`app-${i}/prod`, i);
      expect(memory.read('app-0/prod')).toBeNull();
      expect(memory.read('app-1/prod')).toBe(1);
      // Writing one again makes it the newest.
      yield* memory.write('app-1/prod', 1);
      yield* memory.write('app-101/prod', 101);
      expect(memory.read('app-1/prod')).toBe(1);
      expect(memory.read('app-2/prod')).toBeNull();
      const kept = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Finite)),
      )(held.items['platform-console:rows']);
      expect(Object.keys(kept)).toHaveLength(100);
    }),
  );

  it.effect('several entries are written at once, each from what was kept under its key', () =>
    Effect.gen(function* () {
      stub(storage());
      const memory = stageMemory('rows', Schema.Finite);
      yield* memory.write('atlas/prod', 4);
      yield* memory.write('inbox/prod', 2);
      yield* memory.writeAll([
        { key: 'atlas/prod', shown: (was) => (was ?? 0) + 1 },
        { key: 'kestrel/prod', shown: (was) => (was ?? 0) + 1 },
      ]);
      expect(memory.read('atlas/prod')).toBe(5);
      expect(memory.read('kestrel/prod')).toBe(1);
      expect(memory.read('inbox/prod')).toBe(2);
    }),
  );
});
