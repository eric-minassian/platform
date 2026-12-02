import {
  type AppConfig,
  declaredChannel,
  type PayloadSchema,
  payloadSchemaOf,
} from '@ericminassian/platform-core';
import { Context, Effect, Layer } from 'effect';

/** The payload schemas `plat.config.ts` declares, by queue, event type and channel. */
export interface DeclaredPayloads {
  queue(name: string): PayloadSchema | undefined;
  event(type: string): PayloadSchema | undefined;
  /** The schema of the declared pattern `channel` falls under (`boards/*` for `boards/b1`). */
  channel(channel: string): PayloadSchema | undefined;
}

const none: DeclaredPayloads = {
  queue: () => undefined,
  event: () => undefined,
  channel: () => undefined,
};

/**
 * The app's payload schemas, which `toFetchHandler({ app })` and
 * `defineWorker({ app })` install: `Queues`, `Events` and `Realtime` encode
 * with them, and the worker decodes before a handler runs. Without them a
 * payload is sent and handed over as the JSON it is.
 */
export const Payloads = Context.Reference<DeclaredPayloads>('@ericminassian/platform/Payloads', {
  defaultValue: () => none,
});

const declared = new WeakMap<AppConfig, DeclaredPayloads>();

/** The schemas `app` (the default export of `plat.config.ts`) declares. */
export function payloadsOf(app: AppConfig): DeclaredPayloads {
  const known = declared.get(app);
  if (known) return known;
  const payloads = readPayloads(app);
  declared.set(app, payloads);
  return payloads;
}

function readPayloads(app: AppConfig): DeclaredPayloads {
  const queues = new Map(Object.entries(app.queues ?? {}).map(([n, q]) => [n, payloadSchemaOf(q)]));
  const events = new Map(
    Array.isArray(app.events)
      ? []
      : Object.entries(app.events ?? {}).map(([t, e]) => [t, payloadSchemaOf(e)]),
  );
  const channels = Object.entries(app.realtime?.channels ?? {});
  const patterns = channels.map(([pattern]) => pattern);
  const byPattern = new Map(channels.map(([p, c]) => [p, payloadSchemaOf(c)]));
  return {
    queue: (name) => queues.get(name),
    event: (type) => events.get(type),
    channel: (channel) => {
      const pattern = declaredChannel(patterns, channel);
      return pattern === undefined ? undefined : byPattern.get(pattern);
    },
  };
}

/** Runs `self` with `app`'s payload schemas, when there is an `app`. */
export const withPayloads =
  (app: AppConfig | undefined) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    app ? Effect.provideService(self, Payloads, payloadsOf(app)) : self;

/** Installs `app`'s payload schemas. */
export const payloadsLayer = (app: AppConfig | undefined): Layer.Layer<never> =>
  app ? Layer.succeed(Payloads, payloadsOf(app)) : Layer.empty;
