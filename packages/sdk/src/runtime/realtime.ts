import {
  APP_CONFIG_FILE,
  channelPath,
  declaredChannel,
  isChannel,
  REALTIME_MAX_EVENT_BYTES,
  REALTIME_PUBLISH_BATCH,
  REALTIME_TOKEN_PATH,
  REALTIME_TOKEN_TTL_SECONDS,
  type RealtimeBindings,
  type RealtimeToken,
  signRealtimeToken,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect';
import { encodePayload } from '../payload.ts';
import type { ChannelEvent, ChannelName } from '../register.ts';
import { AuthSessions, unauthorized } from './auth/index.ts';
import { Bindings } from './bindings.ts';
import { Payloads } from './payloads.ts';
import { sdkSpan, uninstrumentedFetch } from './tracer.ts';

/**
 * Why `channel` can't be published to, or undefined if it can. `declared` is
 * `realtime.channels` from `plat.config.ts`. Shared with the in-memory platform.
 */
export function realtimeChannelError(channel: string, declared: readonly string[]): string | undefined {
  if (!isChannel(channel))
    return `Invalid realtime channel "${channel}": use 1-4 segments of a-z, 0-9 and hyphens separated by "/" (no wildcards when publishing).`;
  if (!declaredChannel(declared, channel))
    return `Realtime channel "${channel}" isn't declared under realtime.channels in ${APP_CONFIG_FILE} (declared: ${declared.join(', ') || 'none'}).`;
  return undefined;
}

/**
 * Each event as the JSON string AppSync carries, encoded with the channel's
 * schema; one that can't be sent is a defect. Shared with the in-memory platform.
 */
export const encodeRealtimeEvents = Effect.fnUntraced(function* (
  channel: string,
  events: ReadonlyArray<unknown>,
) {
  const schema = (yield* Payloads).channel(channel);
  const encoded: string[] = [];
  for (const event of events) {
    const json = JSON.stringify(
      yield* encodePayload(schema, event, `realtime.publish("${channel}"): the event`),
    );
    if (json === undefined)
      return yield* Effect.die(
        new Error(`realtime.publish("${channel}"): the event must be JSON (got ${typeof event})`),
      );
    const bytes = new TextEncoder().encode(json).byteLength;
    if (bytes > REALTIME_MAX_EVENT_BYTES)
      return yield* Effect.die(
        new Error(
          `realtime.publish("${channel}"): the event is ${bytes} bytes; AppSync's limit is ${REALTIME_MAX_EVENT_BYTES}. Publish an id and let browsers fetch the rest.`,
        ),
      );
    encoded.push(json);
  }
  return encoded;
});

/** What AppSync answers a publish with. */
const AppSyncAnswer = Schema.Struct({
  failed: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  errors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        errorType: Schema.optionalKey(Schema.String),
        message: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(AppSyncAnswer));

/** Sends one AppSync publish request: `events` are JSON strings, at most five. */
export class RealtimeTransport extends Context.Service<
  RealtimeTransport,
  { publish(r: RealtimeBindings, path: string, events: ReadonlyArray<string>): Effect.Effect<void> }
>()('@ericminassian/platform/RealtimeTransport') {
  /** AppSync's HTTP publish endpoint, signed with the stage role (SigV4). */
  static readonly layer: Layer.Layer<RealtimeTransport, never, Bindings> = Layer.effect(
    RealtimeTransport,
    Effect.gen(function* () {
      const { region } = yield* Bindings;
      // Created on the first publish: the imports are lazy, so apps that never publish don't load them.
      const signer = yield* Effect.cached(
        Effect.promise(async () => {
          const [{ SignatureV4 }, { Hash }, { defaultProvider }] = await Promise.all([
            import('@smithy/signature-v4'),
            import('@smithy/hash-node'),
            import('@aws-sdk/credential-provider-node'),
          ]);
          return new SignatureV4({
            service: 'appsync',
            region,
            // Memoized: refreshes the role's credentials before they expire.
            credentials: defaultProvider(),
            sha256: Hash.bind(null, 'sha256'),
          });
        }),
      );
      const publish = Effect.fnUntraced(function* (
        r: RealtimeBindings,
        path: string,
        events: ReadonlyArray<string>,
      ) {
        const url = new URL(r.publishUrl);
        const body = JSON.stringify({ channel: path, events });
        const sigv4 = yield* signer;
        const signed = yield* Effect.promise(() =>
          sigv4.sign({
            method: 'POST',
            protocol: url.protocol,
            hostname: url.hostname,
            ...(url.port ? { port: Number(url.port) } : {}),
            path: url.pathname,
            query: {},
            headers: { host: url.host, 'content-type': 'application/json' },
            body,
          }),
        );
        // fetch sets Host from the URL (the same value that was signed).
        const { host: _host, ...headers } = signed.headers;
        const { status, ok, text } = yield* Effect.promise(async (signal) => {
          const res = await uninstrumentedFetch()(url, { method: 'POST', headers, body, signal });
          return { status: res.status, ok: res.ok, text: await res.text() };
        });
        // Not JSON: the status and the start of the body say what happened.
        const parsed: typeof AppSyncAnswer.Type = Option.getOrElse(decodeAnswer(text), () => ({}));
        if (!ok) {
          const e = parsed.errors?.[0];
          return yield* Effect.die(
            new Error(
              `realtime.publish to ${path} failed: AppSync answered ${status}${e ? ` ${e.errorType ?? ''}: ${e.message ?? ''}` : ` ${text.slice(0, 200)}`}`.trim(),
            ),
          );
        }
        return yield* parsed.failed?.length
          ? Effect.die(
              new Error(
                `realtime.publish to ${path}: AppSync rejected ${parsed.failed.length} of ${events.length} events: ${JSON.stringify(parsed.failed).slice(0, 300)}`,
              ),
            )
          : Effect.void;
      });
      return RealtimeTransport.of({ publish });
    }),
  );
}

/** Live updates to browsers on the stage's channel namespace. */
export const makeRealtime = Effect.gen(function* () {
  const b = yield* Bindings;
  const transport = yield* RealtimeTransport;

  const send = Effect.fnUntraced(function* (channel: string, events: ReadonlyArray<unknown>) {
    const r = b.realtime;
    if (!r)
      return yield* Effect.die(
        new Error(
          `Realtime is not enabled for this app. Add a \`realtime\` block with its channels to ${APP_CONFIG_FILE}.`,
        ),
      );
    const problem = realtimeChannelError(channel, r.channels);
    if (problem) return yield* Effect.die(new Error(problem));
    const encoded = yield* encodeRealtimeEvents(channel, events);
    const path = channelPath(r.namespace, channel);
    // The declared pattern names the span: channel ids would make every span unique.
    if (encoded.length === 0) return yield* Effect.void;
    return yield* Effect.gen(function* () {
      for (let i = 0; i < encoded.length; i += REALTIME_PUBLISH_BATCH)
        yield* transport.publish(r, path, encoded.slice(i, i + REALTIME_PUBLISH_BATCH));
    }).pipe(sdkSpan('realtime.publish', declaredChannel(r.channels, channel)));
  });

  return {
    publish: <C extends ChannelName>(channel: C, event: ChannelEvent<C>): Effect.Effect<void> =>
      send(channel, [event]),
    publishMany: <C extends ChannelName>(
      channel: C,
      events: Iterable<ChannelEvent<C>>,
    ): Effect.Effect<void> => send(channel, [...events]),
  };
});

// ---------------------------------------------------------------- /__platform/realtime/token

/**
 * `REALTIME_TOKEN_PATH`: a subscribe token for the signed-in user of a
 * `signed-in` stage (the browser can't present its session cookie to AppSync).
 * None for other paths.
 */
export const realtimeTokenRoute: (
  request: Request,
) => Effect.Effect<Response | undefined, never, Bindings | AuthSessions> = Effect.fnUntraced(function* (
  request: Request,
) {
  if (new URL(request.url).pathname !== REALTIME_TOKEN_PATH) return undefined;
  const b = yield* Bindings;
  if (b.realtime?.subscribe !== 'signed-in')
    return Response.json(
      { error: { code: 'not_found', message: 'This app has no signed-in realtime channels' } },
      { status: 404 },
    );
  if (request.method !== 'GET')
    return Response.json(
      { error: { code: 'method_not_allowed', message: 'Use GET' } },
      { status: 405, headers: { allow: 'GET' } },
    );
  const user = yield* (yield* AuthSessions).user(request);
  if (!user) return unauthorized();
  if (!b.stageKey)
    return yield* Effect.die(
      new Error('This stage has no stage key, so it cannot issue realtime tokens. Redeploy it.'),
    );
  const stageKey = b.stageKey;
  const expires = Math.floor((yield* Clock.currentTimeMillis) / 1000) + REALTIME_TOKEN_TTL_SECONDS;
  const body: RealtimeToken = {
    token: yield* Effect.promise(() =>
      signRealtimeToken(stageKey, { a: b.app, s: b.stage, u: user.id, e: expires }),
    ),
    expiresAt: expires * 1000,
  };
  return Response.json(body, { headers: { 'cache-control': 'no-store' } });
});
