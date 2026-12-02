import { assert, describe, it } from '@effect/vitest';
import { Platform } from '@ericminassian/platform';
import { queueJob, runJob } from '@ericminassian/platform/testing';
import { Effect } from 'effect';
import worker from '../src/worker.ts';

// `runJob` runs a job through the worker as the deployed one does: its payload
// decoded with plat.config.ts's schemas, its handler run, and a failure retried
// or dead-lettered. On `Platform.layerMemory`, nothing reaches AWS: `Email.send`
// and dead letters are recorded instead (`Platform.Memory`).
describe('worker', () => {
  it.effect('sends the email a job asks for', () =>
    Effect.gen(function* () {
      const memory = yield* Platform.Memory;
      const run = yield* runJob(
        worker,
        queueJob('emails', { to: 'alice@example.com', subject: 'New todo', body: 'Buy milk' }),
      );
      assert.strictEqual(run.status, 'ok');
      assert.deepInclude((yield* memory.emails)[0], {
        to: ['alice@example.com'],
        subject: 'New todo',
        text: 'Buy milk',
      });
      assert.deepInclude((yield* memory.metrics)[0], { name: 'emails.sent', value: 1 });
    }).pipe(Effect.provide(Platform.layerMemory())),
  );

  it.effect('dead-letters at once a message that no longer matches EmailJob', () =>
    Effect.gen(function* () {
      const memory = yield* Platform.Memory;
      const run = yield* runJob(worker, queueJob('emails', { recipient: 'alice@example.com' }));
      assert.deepInclude(run, { status: 'error', next: 'dead' });
      assert.deepStrictEqual(yield* memory.emails, []);
      const [letter] = yield* memory.deadLetters;
      assert.deepInclude(letter!.job, { name: 'emails', attempt: 1 });
    }).pipe(Effect.provide(Platform.layerMemory())),
  );

  it.effect('dead-letters at once a message whose address was refused', () =>
    Effect.gen(function* () {
      const memory = yield* Platform.Memory;
      const run = yield* runJob(
        worker,
        queueJob('emails', { to: 'not-an-address', subject: 'x', body: 'y' }),
      );
      assert.deepInclude(run, { status: 'error', next: 'dead' });
      assert.deepStrictEqual(yield* memory.emails, []);
      const [letter] = yield* memory.deadLetters;
      assert.strictEqual(letter!.error.name, 'PermanentFailure');
      assert.include(letter!.error.message, 'not an email address');
    }).pipe(Effect.provide(Platform.layerMemory())),
  );

  it.effect('retries an email the stage was not allowed to send', () =>
    Effect.gen(function* () {
      const run = yield* runJob(
        worker,
        queueJob('emails', { to: 'alice@example.com', subject: 'New todo', body: 'Buy milk' }),
      );
      assert.deepInclude(run, { status: 'error', next: 'retry' });
    }).pipe(Effect.provide(Platform.layerMemory({ email: { paused: true } }))),
  );
});
