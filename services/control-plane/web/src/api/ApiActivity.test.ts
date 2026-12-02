import { describe, expect, it } from '@effect/vitest';
import { Effect, Option, Stream } from 'effect';
import { ApiActivity, type ApiStatus, type Outcome } from './ApiActivity.ts';

/** Settles one read of `key` (started first, as the client does), and the status after. */
const settle = (outcome: Outcome, key: string) =>
  Effect.gen(function* () {
    const activity = yield* ApiActivity;
    yield* activity.started(key);
    yield* activity.settled(key, outcome);
  });

/** The status now: the first the changes stream gives. */
const status: Effect.Effect<ApiStatus | undefined, never, ApiActivity> = Effect.gen(function* () {
  const activity = yield* ApiActivity;
  return Option.getOrUndefined(yield* Stream.runHead(activity.changes));
});

describe('API activity', () => {
  it.effect('a read’s failure lasts until that read answers, whatever settles after it', () =>
    Effect.gen(function* () {
      yield* settle('ok', '/a');
      yield* settle('server', '/a');
      // Another read answering says nothing about /a.
      yield* settle('ok', '/b');
      const failing = yield* status;
      expect(failing?.failing).toBe('server');
      // /a last answered, so the page shows data from then.
      expect(failing?.dataFrom).toBeTypeOf('number');
      yield* settle('ok', '/a');
      expect((yield* status)?.failing).toBeNull();
    }).pipe(Effect.provide(ApiActivity.layer)),
  );

  it.effect('no data age when a failing read never answered, and any answer ends "offline"', () =>
    Effect.gen(function* () {
      yield* settle('offline', '/never');
      const offline = yield* status;
      expect(offline?.failing).toBe('offline');
      expect(offline?.dataFrom).toBeNull();
      yield* settle('ok', '/other');
      expect((yield* status)?.failing).toBeNull();
    }).pipe(Effect.provide(ApiActivity.layer)),
  );

  it.effect('another page forgets the last one’s failures', () =>
    Effect.gen(function* () {
      yield* settle('server', '/gone');
      expect((yield* status)?.failing).toBe('server');
      yield* (yield* ApiActivity).forget;
      expect((yield* status)?.failing).toBeNull();
    }).pipe(Effect.provide(ApiActivity.layer)),
  );
});
