/**
 * What a page showed of a stage, kept in this browser, so its next load holds the room its cards
 * will take: how many rows a table listed, whether a card was empty. A first visit has nothing
 * here, and a browser without storage never does; those loads hold what a first visit does.
 */
import { Effect, Option, Schema } from 'effect';

/** The most entries one memory keeps, unless it says otherwise: the oldest written go first. */
const KEPT = 100;

/**
 * A memory under `platform-console:<name>`, by key (`app/stage`, and what else tells one card's
 * shape from another's).
 */
export const stageMemory = <S extends Schema.Codec<unknown>>(name: string, value: S, keeps = KEPT) => {
  const storageKey = `platform-console:${name}`;
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, value)));
  // A page reads its shapes many times a frame: what storage holds is decoded once until it changes.
  let last: { readonly text: string; readonly entries: Readonly<Record<string, S['Type']>> } | undefined;
  const all = (): Readonly<Record<string, S['Type']>> => {
    try {
      const text = globalThis.localStorage?.getItem(storageKey) ?? '{}';
      if (last?.text !== text) last = { text, entries: Option.getOrElse(decode(text), () => ({})) };
      return last.entries;
    } catch {
      return {};
    }
  };
  /** Each entry from what was kept under its key, in one read and one write. */
  const writeAll = (
    entries: ReadonlyArray<{ readonly key: string; readonly shown: (was: S['Type'] | null) => S['Type'] }>,
  ) =>
    Effect.sync(() => {
      try {
        const was = all();
        const keys = new Set(entries.map((e) => e.key));
        // The newest last, so the oldest are the first dropped.
        const kept = Object.entries(was).filter(([key]) => !keys.has(key));
        const written = entries.map((e) => [e.key, e.shown(was[e.key] ?? null)] as const);
        globalThis.localStorage?.setItem(
          storageKey,
          JSON.stringify(Object.fromEntries([...kept, ...written].slice(-keeps))),
        );
      } catch {
        // Storage refused (full, or off): the next load holds what a first visit does.
      }
    });
  return {
    read: (key: string): S['Type'] | null => all()[key] ?? null,
    /** Every entry, the oldest written first. */
    entries: (): ReadonlyArray<readonly [key: string, shown: S['Type']]> => Object.entries(all()),
    write: (key: string, shown: S['Type']) => writeAll([{ key, shown: () => shown }]),
    writeAll,
  };
};
