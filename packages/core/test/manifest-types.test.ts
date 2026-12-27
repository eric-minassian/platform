import { assert, it as effect } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type AppConfig,
  channel,
  defineApp,
  event,
  type ManifestInput,
  type PayloadOf,
  payloadSchemaOf,
  queue,
} from '../src/index.ts';
import { parseManifest, parseManifestSync } from '../src/parse-manifest.ts';

// AppConfig (what authors write) and ManifestSchema (what the CLI and API
// validate) are declared separately; these fail `pnpm typecheck` if they drift.
type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Fields the schema still knows only to refuse them with what replaced them. */
type Removed = 'services';
/** Fields the CLI adds from what the author declared (payloads' JSON Schemas). */
type Derived = 'schemas';
const configFitsSchema: Same<keyof AppConfig, Exclude<keyof ManifestInput, Removed | Derived>> = true;
export const _checks = [
  configFitsSchema,
  (c: AppConfig): DeepReadonly<ManifestInput> => c,
  (c: ManifestInput): AppConfig => c,
];

const EmailJob = Schema.Struct({ to: Schema.String });

describe('defineApp', () => {
  const app = defineApp({
    name: 'todo',
    queues: { emails: queue(EmailJob, { maxAttempts: 2 }), plain: {} },
    events: { 'todo.created': event(Schema.Struct({ id: Schema.String })) },
    crons: { cleanup: '0 3 * * *' },
    storage: ['uploads'],
  });

  it('keeps literal names and payload types', () => {
    const store: 'uploads' | undefined = app.storage[0];
    const body: PayloadOf<typeof app.queues.emails> = { to: 'a' };
    const plain: Same<PayloadOf<typeof app.queues.plain>, unknown> = true;
    expect([store, body, plain]).toEqual(['uploads', { to: 'a' }, true]);
  });

  it('types payloads as their schemas decode them', () => {
    const counted = defineApp({
      name: 'todo',
      queues: { counts: queue(Schema.Struct({ n: Schema.NumberFromString })) },
      realtime: { channels: { board: channel(Schema.Struct({ at: Schema.DateTimeUtcFromString })) } },
    });
    const n: Same<PayloadOf<typeof counted.queues.counts>, { readonly n: number }> = true;
    const at: PayloadOf<typeof counted.realtime.channels.board>['at'] = new Date(0) as never;
    expect([n, at]).toEqual([true, new Date(0)]);
  });

  it('carries the schema, which the JSON form leaves out', () => {
    expect(payloadSchemaOf(app.queues.emails)).toBe(EmailJob);
    expect(payloadSchemaOf(app.queues.plain)).toBeUndefined();
    expect(JSON.parse(JSON.stringify(app.queues.emails))).toEqual({ maxAttempts: 2 });
  });

  it('serializes to a manifest the schema accepts', () => {
    const m = parseManifestSync(JSON.parse(JSON.stringify(app)));
    expect(m.queues.emails?.maxAttempts).toBe(2);
    expect(m.events).toEqual(['todo.created']);
    expect(m.worker?.entry).toBe('src/worker.ts');
  });

  it('rejects unknown fields at compile time', () => {
    // @ts-expect-error misspelled top-level field
    defineApp({ name: 'todo', qeues: {} });
    // @ts-expect-error misspelled queue option
    defineApp({ name: 'todo', queues: { emails: { maxattempts: 5 } } });
    // @ts-expect-error misspelled nested field
    defineApp({ name: 'todo', web: { server: 'src/server.ts', dev: { command: 'vite', prot: 5173 } } });
    // @ts-expect-error misspelled store option
    defineApp({ name: 'todo', storage: { snapshots: { pubic: true } } });
    // @ts-expect-error misspelled handler option
    defineApp({ name: 'todo', crons: { tick: { schedule: 'rate(1 minute)', memoryMB: 256 } } });
    expect(true).toBe(true);
  });

  it('keeps store names and options literal', () => {
    const files = defineApp({
      name: 'atlas',
      storage: { uploads: {}, snapshots: { public: true, expireAfterDays: 7 } },
    });
    const isPublic: true = files.storage.snapshots.public;
    const uploads: Same<typeof files.storage.uploads, {}> = true;
    expect([isPublic, uploads]).toEqual([true, true]);
  });
});

describe('handler settings', () => {
  it('keep payload types', () => {
    const app = defineApp({
      name: 'atlas',
      queues: { ais: queue(EmailJob, { memoryMb: 256, timeoutSeconds: 90 }) },
      events: { 'ship.seen': event(Schema.Struct({ mmsi: Schema.Number }), { memoryMb: 256 }) },
      crons: { ais: { schedule: 'rate(1 minute)', memoryMb: 256, timeoutSeconds: 90 } },
    });
    const body: PayloadOf<typeof app.queues.ais> = { to: 'a' };
    const detail: PayloadOf<(typeof app.events)['ship.seen']> = { mmsi: 1 };
    const m = parseManifestSync(JSON.parse(JSON.stringify(app)));
    expect([body, detail, m.eventOptions['ship.seen'], m.crons.ais?.timeoutSeconds]).toEqual([
      { to: 'a' },
      { mmsi: 1 },
      { memoryMb: 256 },
      90,
    ]);
  });
});

describe('events', () => {
  it('accepts the array form stored by earlier deployments', () => {
    expect(parseManifestSync({ name: 'todo', events: ['a.b', 'a.b'] }).events).toEqual(['a.b']);
  });
});

describe('parseManifest', () => {
  effect.effect('fails with InvalidManifest naming every issue', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(parseManifest({ name: 'X', queues: { emails: { maxAttempts: 0 } } }));
      assert.strictEqual(error._tag, 'InvalidManifest');
      assert.strictEqual(error.code, 'invalid_manifest');
      assert.match(
        error.message,
        /^Invalid plat\.config\.ts:\n {2}- name: .+\n {2}- queues\.emails\.maxAttempts: /,
      );
    }),
  );

  effect.effect('resolves a valid one', () =>
    Effect.gen(function* () {
      const m = yield* parseManifest({ name: 'todo', events: ['a.b'] });
      assert.deepStrictEqual(m.events, ['a.b']);
    }),
  );
});
