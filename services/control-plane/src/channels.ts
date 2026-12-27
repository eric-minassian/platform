/**
 * Realtime channels from the console: publishing an event to everyone subscribed to one, and
 * listening to one. Both call AppSync Events as the stage's own server does, with the control plane's
 * IAM role (SigV4), so a `signed-in` channel needs no user's token.
 *
 * Nothing is stored: a listener sees what is published while it listens. AppSync names the
 * subscription an event is for and not the channel, so an event heard through `board/*` is
 * reported on `board/*`.
 */
import {
  APPSYNC_PUBLISH_PATH,
  APPSYNC_SUBPROTOCOL,
  channelPath,
  names,
  type RealtimeMessage,
  type RealtimeRuntimeConfig,
  realtimeEndpoints,
} from '@ericminassian/platform-core';
import { Cause, Clock, Context, Effect, Layer, Option, Predicate, Queue, Schema, Stream } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { Socket } from 'effect/socket';
import { Aws } from './aws/clients.ts';
import { tryAws } from './aws/error.ts';
import { Settings } from './config.ts';

/** AppSync refused, or the connection ended. The message is shown to whoever listens or publishes. */
export class RealtimeFailed extends Schema.TaggedError<RealtimeFailed, { readonly brand: unique symbol }>()(
  'RealtimeFailed',
  { message: Schema.String },
) {}

/** How long one listener stays connected, as a live tail of the logs does. */
const LISTEN_MAX = '15 minutes';
/** AppSync has answered a connect and a subscribe by then, or it isn't going to. */
const CONNECT_TIMEOUT = '10 seconds';
const PUBLISH_TIMEOUT = '10 seconds';
/**
 * Events a listener is sent each second at most: past that a person reads none of them. The rest are dropped.
 */
const LISTEN_PER_SECOND = 50;

const Answer = Schema.Struct({
  type: Schema.optional(Schema.String),
  event: Schema.optional(Schema.Unknown),
  failed: Schema.optional(Schema.Array(Schema.Unknown)),
  errors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        errorType: Schema.optional(Schema.String),
        message: Schema.optional(Schema.String),
      }),
    ),
  ),
});
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Answer));

const reasonOf = (answer: typeof Answer.Type): string =>
  (answer.errors ?? []).map((e) => [e.errorType, e.message].filter(Boolean).join(': ')).join('; ') ||
  'it gave no reason';

/** Why AppSync won't let the platform listen (pure). */
const refusedListening = (answer: typeof Answer.Type): string =>
  // A stage's namespace takes the platform's subscriptions only once a deploy has set it to
  // (`ensureChannelNamespace`).
  (answer.errors ?? []).some((e) => e.errorType?.includes('Unauthorized'))
    ? 'this stage was last deployed before channels could be watched here: deploy the app once, then try again'
    : `AppSync refused to listen: ${reasonOf(answer)}`;

/** One event as heard: AppSync sends each as the JSON string it was published as (pure). */
export function heard(raw: unknown, channel: string, now: number): RealtimeMessage {
  const json = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
  let event: unknown = json;
  try {
    event = JSON.parse(json);
  } catch {
    // Not JSON: shown as the text it is.
  }
  return { ts: new Date(now).toISOString(), channel, event, bytes: Buffer.byteLength(json) };
}

/** What a listener is told: that it's subscribed, then each event. */
export type Told = 'listening' | RealtimeMessage;

export class AppChannels extends Context.Service<
  AppChannels,
  {
    /** Publishes one event (its JSON) on a channel of the stage. */
    publish(app: string, stage: string, channel: string, event: string): Effect.Effect<void, RealtimeFailed>;
    /** What's published on a channel, or on a `prefix/*`, from when it says it's listening. */
    listen(app: string, stage: string, channel: string): Stream.Stream<Told, RealtimeFailed>;
  }
>()('@ericminassian/platform-control-plane/AppChannels') {
  /** Over `Socket.WebSocketConstructor`, so tests can stand in for AppSync. */
  static readonly layerNoSocket: Layer.Layer<
    AppChannels,
    never,
    Aws | Settings | HttpClient.HttpClient | Socket.WebSocketConstructor
  > = Layer.effect(
    AppChannels,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const http = yield* HttpClient.HttpClient;
      const connect = yield* Socket.WebSocketConstructor;

      const api = Effect.gen(function* () {
        const runtime = yield* settings.runtime;
        if (!runtime.realtime) return yield* new RealtimeFailed({ message: 'the platform has no Event API' });
        return {
          region: runtime.region,
          realtime: runtime.realtime,
          ...realtimeEndpoints(runtime, runtime.realtime),
        };
      });

      /** The headers AppSync checks a request by, signed: a publish's, a connection's or a subscription's. */
      const sign = Effect.fnUntraced(function* (
        { httpDomain }: RealtimeRuntimeConfig,
        region: string,
        headers: Record<string, string>,
        body: string,
      ) {
        const client = yield* aws.ssm.client;
        const { hostname, port, host, protocol } = new URL(`https://${httpDomain}`);
        const signed = yield* tryAws(async () => {
          // The SDK's own signer, told of another service.
          const signer = await client.config.signer();
          return signer.sign(
            {
              method: 'POST',
              protocol,
              hostname,
              ...(port ? { port: Number(port) } : {}),
              path: APPSYNC_PUBLISH_PATH,
              query: {},
              headers: { host, ...headers },
              body,
            },
            { signingService: 'appsync', signingRegion: region },
          );
        }).pipe(Effect.orDie);
        return signed.headers;
      });

      const publish = Effect.fn('AppChannels.publish')(function* (
        app: string,
        stage: string,
        channel: string,
        event: string,
      ) {
        const { region, realtime, publishUrl } = yield* api;
        const body = JSON.stringify({
          channel: channelPath(names.realtimeNamespace(app, stage), channel),
          events: [event],
        });
        const { host: _host, ...headers } = yield* sign(
          realtime,
          region,
          { 'content-type': 'application/json' },
          body,
        );
        const { status, text } = yield* HttpClientRequest.post(publishUrl).pipe(
          HttpClientRequest.setHeaders(headers),
          HttpClientRequest.bodyText(body, 'application/json'),
          http.execute,
          Effect.flatMap((res) => Effect.map(res.text, (said) => ({ status: res.status, text: said }))),
          Effect.timeout(PUBLISH_TIMEOUT),
          Effect.mapError((e) => new RealtimeFailed({ message: `AppSync didn't answer: ${e.message}` })),
        );
        const answer = Option.getOrElse(decodeAnswer(text), (): typeof Answer.Type => ({}));
        return yield* status >= 300 || answer.failed?.length
          ? new RealtimeFailed({ message: `AppSync refused the event: ${reasonOf(answer)}` })
          : Effect.void;
      });

      const listen = (app: string, stage: string, channel: string) =>
        Stream.callback<Told, RealtimeFailed>(
          Effect.fnUntraced(function* (queue) {
            const { region, realtime, websocketUrl } = yield* api;
            const path = channelPath(names.realtimeNamespace(app, stage), channel);
            // What AppSync has a signed connection name, and in these cases.
            const base = {
              accept: 'application/json, text/javascript',
              'content-encoding': 'amz-1.0',
              'content-type': 'application/json; charset=UTF-8',
            };
            const opening = yield* sign(realtime, region, base, '{}');
            const authorization = yield* sign(realtime, region, base, JSON.stringify({ channel: path }));
            const clock = yield* Clock.Clock;
            const fail = (message: string) =>
              Queue.failCauseUnsafe(queue, Cause.fail(new RealtimeFailed({ message })));
            const subscribed = yield* Queue.unbounded<true>();
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const socket = connect(websocketUrl, [
                  APPSYNC_SUBPROTOCOL,
                  `header-${Buffer.from(JSON.stringify(opening)).toString('base64url')}`,
                ]);
                socket.addEventListener('open', () =>
                  socket.send(JSON.stringify({ type: 'connection_init' })),
                );
                socket.addEventListener('close', () => fail('AppSync closed the connection'));
                // `close` follows, and says no less.
                socket.addEventListener('error', () => {});
                socket.addEventListener('message', (message) => {
                  const data = Predicate.hasProperty(message, 'data') ? message.data : undefined;
                  const answer = Option.getOrUndefined(decodeAnswer(String(data)));
                  if (answer?.type === 'connection_ack')
                    socket.send(
                      JSON.stringify({ type: 'subscribe', id: 'console', channel: path, authorization }),
                    );
                  else if (answer?.type === 'subscribe_success') {
                    Queue.offerUnsafe(subscribed, true);
                    Queue.offerUnsafe(queue, 'listening');
                  } else if (answer?.type === 'data')
                    for (const event of Array.isArray(answer.event) ? answer.event : [answer.event])
                      Queue.offerUnsafe(queue, heard(event, channel, clock.currentTimeMillisUnsafe()));
                  // `connection_error`, `subscribe_error` or `error`.
                  else if (answer?.type?.endsWith('error')) fail(refusedListening(answer));
                });
                return socket;
              }),
              (socket) => Effect.sync(() => socket.close()),
            );
            yield* Queue.take(subscribed).pipe(
              Effect.timeout(CONNECT_TIMEOUT),
              Effect.mapError(() => new RealtimeFailed({ message: 'AppSync didn’t answer in time' })),
            );
          }),
          // A browser that reads slowly loses the oldest it hasn't read.
          { bufferSize: 1_000, strategy: 'sliding' },
        ).pipe(
          Stream.rechunk(1),
          Stream.throttle({
            cost: (events) => events.length,
            units: LISTEN_PER_SECOND,
            duration: '1 second',
            strategy: 'enforce',
          }),
          Stream.interruptWhen(Effect.sleep(LISTEN_MAX)),
        );

      return AppChannels.of({ publish, listen });
    }),
  );

  static readonly layer: Layer.Layer<AppChannels, never, Aws | Settings | HttpClient.HttpClient> =
    AppChannels.layerNoSocket.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
}
