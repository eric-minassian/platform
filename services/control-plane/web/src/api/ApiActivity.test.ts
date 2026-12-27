import { describe, expect, it } from '@effect/vitest';
import { Effect, Option, Stream } from 'effect';
import { ApiActivity, type ApiStatus, type Outcome, readName } from './ApiActivity.ts';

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
  it.effect("a read's failure lasts until that read answers, whatever settles after it", () =>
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

  it.effect("the platform is reached once any read answers, a refusal too, and failures don't undo it", () =>
    Effect.gen(function* () {
      expect((yield* status)?.reached).toBe(false);
      yield* settle('offline', '/me');
      yield* settle('server', '/apps');
      expect((yield* status)?.reached).toBe(false);
      yield* settle('refused', '/apps/nope');
      expect((yield* status)?.reached).toBe(true);
      yield* settle('offline', '/me');
      expect((yield* status)?.reached).toBe(true);
    }).pipe(Effect.provide(ApiActivity.layer)),
  );

  it.effect('remembers when a page’s own reads answered, not every one ever made', () =>
    Effect.gen(function* () {
      yield* settle('ok', '/long-ago');
      for (let n = 0; n < 200; n++) yield* settle('ok', `/${n}`);
      yield* settle('server', '/199');
      expect((yield* status)?.dataFrom).toBeTypeOf('number');
      yield* settle('server', '/long-ago');
      expect((yield* status)?.dataFrom).toBeNull();
    }).pipe(Effect.provide(ApiActivity.layer)),
  );

  it.effect("another page forgets the last one's failures", () =>
    Effect.gen(function* () {
      yield* settle('server', '/gone');
      expect((yield* status)?.failing).toBe('server');
      yield* (yield* ApiActivity).forget;
      expect((yield* status)?.failing).toBeNull();
    }).pipe(Effect.provide(ApiActivity.layer)),
  );

  it.effect('names the reads that failed, each once and with why, for the notice', () =>
    Effect.gen(function* () {
      yield* settle('server', 'http://console/v1/apps/atlas/metrics?range=24h');
      yield* settle('server', 'http://console/v1/apps/atlas/metrics?range=7d');
      yield* settle('ok', 'http://console/v1/apps/atlas/deployments');
      yield* settle('offline', 'http://console/v1/apps/atlas/routes');
      expect((yield* status)?.reads).toEqual([
        { name: 'Traffic', why: 'server' },
        { name: 'Routes', why: 'offline' },
      ]);
      yield* settle('ok', 'http://console/v1/apps/atlas/routes');
      expect((yield* status)?.reads).toEqual([{ name: 'Traffic', why: 'server' }]);
    }).pipe(Effect.provide(ApiActivity.layer)),
  );

  it("names a read by its path, whatever app or query, and one it doesn't know by its last word", () => {
    expect(readName('/v1/me')).toBe('Your account');
    expect(readName('/v1/apps/atlas')).toBe('App');
    expect(readName('/v1/apps/notes/email/suppressed?cursor=x')).toBe('Suppressed addresses');
    expect(readName('/v1/apps/atlas/traces/4bf92f3577b34da6')).toBe('Trace');
    expect(readName('/v1/apps/atlas/sessions/s-1/replay')).toBe('Recording');
    expect(readName('/v1/admin/edge')).toBe('Edge floor');
    expect(readName('/v1/apps/atlas/brand-new-thing')).toBe('Brand new thing');
  });
});
