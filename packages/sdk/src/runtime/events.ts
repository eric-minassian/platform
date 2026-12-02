import { APP_CONFIG_FILE, type EventEnvelope } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { encodePayload } from '../payload.ts';
import type { EventDetail, EventType } from '../register.ts';
import { Bindings } from './bindings.ts';
import { AwsClients, aws, orDieAws } from './clients.ts';
import { currentTrace } from './context.ts';
import { Payloads } from './payloads.ts';
import { sdkSpan } from './tracer.ts';

/**
 * This stage's event bus. The detail is encoded with the event's schema and
 * sent in an envelope with the trace, so the trace survives the hop.
 */
export const makeEvents = Effect.gen(function* () {
  const b = yield* Bindings;
  const clients = yield* AwsClients;

  const publish = <K extends EventType>(type: K, detail: EventDetail<K>): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!b.bus)
        return yield* Effect.die(
          new Error(`This app has no event bus. Add an \`events\` entry to ${APP_CONFIG_FILE}.`),
        );
      const payloads = yield* Payloads;
      const envelope: EventEnvelope = {
        data: yield* encodePayload(payloads.event(type), detail, `event "${type}": the detail`),
        trace: yield* currentTrace,
      };
      const eventbridge = yield* clients.events;
      const { PutEventsCommand } = yield* Effect.promise(() => import('@aws-sdk/client-eventbridge'));
      const out = yield* aws((signal) =>
        eventbridge.send(
          new PutEventsCommand({
            Entries: [
              {
                EventBusName: b.bus!.name,
                Source: `platform.${b.app}`,
                DetailType: type,
                Detail: JSON.stringify(envelope),
              },
            ],
          }),
          { abortSignal: signal },
        ),
      ).pipe(orDieAws);
      const failed = out.FailedEntryCount ? out.Entries?.find((x) => x.ErrorCode) : undefined;
      return yield* out.FailedEntryCount
        ? Effect.die(
            new Error(
              `events.publish("${type}") failed: ${failed?.ErrorCode ?? 'unknown'} ${failed?.ErrorMessage ?? ''}`.trim(),
            ),
          )
        : Effect.void;
    }).pipe(sdkSpan('events.publish', type));

  return { publish };
});
