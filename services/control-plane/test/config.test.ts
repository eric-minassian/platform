import { assert, describe, it } from '@effect/vitest';
import { platformNames } from '@ericminassian/platform-core';
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted } from 'effect';
import { TestClock } from 'effect/testing';
import { Aws } from '../src/aws/clients.ts';
import { keptFresh, Settings } from '../src/config.ts';
import { runtime } from './support.ts';

describe('kept values', () => {
  it.effect('reads once for every use waiting on it, then serves what it kept', () =>
    Effect.gen(function* () {
      let reads = 0;
      const gate = yield* Deferred.make<void>();
      const value = keptFresh(
        Effect.flatMap(Deferred.await(gate), () => Effect.sync(() => ++reads)),
        60_000,
        yield* Effect.scope,
      );
      const waiting = yield* Effect.forkChild(
        Effect.all([value.get, value.get], { concurrency: 'unbounded' }),
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      assert.deepStrictEqual(yield* Fiber.join(waiting), [1, 1]);
      assert.strictEqual(yield* value.get, 1);
      assert.strictEqual(reads, 1);
    }),
  );

  it.effect('reads again in the background once old, while the kept value answers', () =>
    Effect.gen(function* () {
      let reads = 0;
      const value = keptFresh(
        Effect.sync(() => ++reads),
        60_000,
        yield* Effect.scope,
      );
      assert.strictEqual(yield* value.get, 1);
      yield* TestClock.adjust('61 seconds');
      // The old value at once; the new one by the next use.
      assert.strictEqual(yield* value.get, 1);
      yield* Effect.yieldNow;
      assert.strictEqual(yield* value.get, 2);
      assert.strictEqual(reads, 2);
    }),
  );

  it.effect('tries a failed first read again, and keeps a value a refresh failed to replace', () =>
    Effect.gen(function* () {
      let reads = 0;
      const value = keptFresh(
        Effect.suspend(() =>
          ++reads === 1 || reads === 3 ? Effect.die(new Error('ssm down')) : Effect.succeed(reads),
        ),
        60_000,
        yield* Effect.scope,
      );
      assert.isTrue(Exit.hasDies(yield* Effect.exit(value.get)));
      assert.strictEqual(yield* value.get, 2);
      yield* TestClock.adjust('61 seconds');
      assert.strictEqual(yield* value.get, 2);
      yield* Effect.yieldNow;
      assert.strictEqual(yield* value.get, 2);
      assert.strictEqual(reads, 3);
    }),
  );
});

describe('Settings', () => {
  const ssmLayer = (send: Parameters<typeof Aws.layerFake>[0]['ssm']) =>
    Settings.layer.pipe(Layer.provide(Aws.layerFake({ ssm: send })));

  it.effect('reads the shared resources and the session key in one request, as the server starts', () =>
    Effect.gen(function* () {
      const sent: Array<{ readonly input: { Names?: string[] } }> = [];
      yield* Effect.gen(function* () {
        const settings = yield* Settings;
        // Started with the layer, before anything asked.
        while (sent.length === 0) yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
        assert.deepStrictEqual(sent[0]?.input.Names, [
          platformNames.runtimeConfigParameter,
          platformNames.sessionKeyParameter,
        ]);
        const [config, key] = yield* Effect.all([settings.runtime, settings.sessionKey]);
        assert.strictEqual(config.stateTable, runtime.stateTable);
        assert.strictEqual(Redacted.value(key).length, 40);
        // The key stays out of logs and spans.
        assert.isTrue(Redacted.isRedacted(key));
        assert.strictEqual(sent.length, 1);
      }).pipe(
        Effect.provide(
          ssmLayer((command) => {
            sent.push(command);
            return {
              Parameters: [
                { Name: platformNames.runtimeConfigParameter, Value: JSON.stringify(runtime) },
                { Name: platformNames.sessionKeyParameter, Value: 'k'.repeat(40) },
              ],
            };
          }),
        ),
      );
    }),
  );

  it.effect('treats shared resources that don’t decode as a defect', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.flatMap(Settings, (s) => s.runtime).pipe(
          Effect.provide(
            ssmLayer(() => ({
              Parameters: [
                {
                  Name: platformNames.runtimeConfigParameter,
                  Value: JSON.stringify({ ...runtime, stateTable: 7 }),
                },
                { Name: platformNames.sessionKeyParameter, Value: 'k'.repeat(40) },
              ],
            })),
          ),
        ),
      );
      assert.isTrue(Exit.hasDies(exit));
    }),
  );

  it.effect('reads the GitHub App across pages, its secrets redacted', () =>
    Effect.gen(function* () {
      const prefix = platformNames.githubAppParameterPrefix;
      const app = yield* Effect.flatMap(Settings, (s) => s.githubApp).pipe(
        Effect.provide(
          ssmLayer((command: { input: { Path?: string; NextToken?: string } }) =>
            command.input.Path === undefined
              ? {
                  Parameters: [
                    { Name: platformNames.runtimeConfigParameter, Value: JSON.stringify(runtime) },
                    { Name: platformNames.sessionKeyParameter, Value: 'k'.repeat(40) },
                  ],
                }
              : command.input.NextToken === undefined
                ? {
                    Parameters: [{ Name: `${prefix}client_id`, Value: 'Iv1.app' }],
                    NextToken: 'more',
                  }
                : { Parameters: [{ Name: `${prefix}client_secret`, Value: 'shh' }] },
          ),
        ),
      );
      const settings = Option.getOrThrow(app);
      assert.strictEqual(settings.clientId, 'Iv1.app');
      assert.strictEqual(Redacted.value(settings.clientSecret), 'shh');
      assert.isTrue(Redacted.isRedacted(settings.clientSecret));
      assert.isUndefined(settings.privateKey);
    }),
  );
});
