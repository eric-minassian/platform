import { defineWorker, Email, Metrics, PermanentFailure, Platform } from '@ericminassian/platform';
import { Effect } from 'effect';
import app from '../plat.config.ts';

// Handles exactly the `queues`, `events` and `crons` in plat.config.ts (a missing
// or extra handler is a type error). Payloads arrive decoded with the config's
// schemas: a message that no longer matches (sent by an older deploy) goes to the
// dead-letter queue at once instead of half-running. A failed handler retries the
// job, so an email that wasn't sent (`EmailNotSent`) is tried again before it
// dead-letters, unless the address was refused, which no retry changes.
export default defineWorker({
  app,
  layer: Platform.layer,

  queues: {
    emails: (message) =>
      Effect.gen(function* () {
        const email = yield* Email;
        yield* email
          .send({ to: message.body.to, subject: message.body.subject, text: message.body.body })
          .pipe(
            Effect.catchTag('EmailNotSent', (e) =>
              Effect.fail(e.reason === 'rejected' ? new PermanentFailure({ message: e.message }) : e),
            ),
          );
        const metrics = yield* Metrics;
        yield* metrics.count('emails.sent');
      }),
  },

  events: {
    'todo.created': (event) =>
      Effect.logInfo('todo created').pipe(
        Effect.annotateLogs({ id: event.detail.id, userId: event.detail.userId }),
      ),
  },

  crons: {
    cleanup: () =>
      Effect.gen(function* () {
        yield* Effect.logInfo('nightly cleanup ran');
        const metrics = yield* Metrics;
        yield* metrics.count('cleanup.runs');
      }),
  },
});
