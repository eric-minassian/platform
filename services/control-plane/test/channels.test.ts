import { assert, describe, it } from '@effect/vitest';
import { APPSYNC_SUBPROTOCOL, names } from '@ericminassian/platform-core';
import { Effect, Fiber, Layer, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Socket } from 'effect/socket';
import { TestClock } from 'effect/testing';
import { AppChannels, heard, RealtimeFailed } from '../src/channels.ts';
import { awsLayer, runtime, settingsLayer } from './support.ts';

const HTTP = 'abc.appsync-api.us-east-1.amazonaws.com';
const REALTIME = 'abc.appsync-realtime-api.us-east-1.amazonaws.com';
const NAMESPACE = names.realtimeNamespace('shop', 'prod');

type Answer = (message: Record<string, unknown>) => Record<string, unknown> | undefined;

/** A WebSocket to a made-up AppSync, which answers each of the client's messages with `answer`. */
class FakeSocket extends EventTarget {
  static opened: FakeSocket[] = [];
  readonly sent: Array<Record<string, unknown>> = [];
  readonly url: string;
  readonly protocols: ReadonlyArray<string>;
  readonly answer: Answer;
  closed = false;
  constructor(url: string, protocols: ReadonlyArray<string>, answer: Answer) {
    super();
    this.url = url;
    this.protocols = protocols;
    this.answer = answer;
    FakeSocket.opened.push(this);
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
  }
  say(message: Record<string, unknown>) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
  send(data: string) {
    const message = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(message);
    const answer = this.answer(message);
    if (answer) queueMicrotask(() => this.say(answer));
  }
  close() {
    this.closed = true;
  }
}

const welcoming = ({ type, id }: Record<string, unknown>) =>
  type === 'connection_init'
    ? { type: 'connection_ack' }
    : type === 'subscribe'
      ? { type: 'subscribe_success', id }
      : undefined;

const setup = (
  options: {
    readonly answer?: Answer;
    readonly fetch?: (url: string, init: RequestInit) => Response;
  } = {},
) => {
  FakeSocket.opened = [];
  const layer = AppChannels.layerNoSocket.pipe(
    Layer.provide([
      awsLayer({}),
      settingsLayer({
        runtime: Effect.succeed({
          ...runtime,
          realtime: { apiId: 'abc', httpDomain: HTTP, realtimeDomain: REALTIME },
        }),
      }),
      FetchHttpClient.layer.pipe(
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, (async (input, init) =>
            options.fetch!(new Request(input).url, init ?? {})) as typeof fetch),
        ),
      ),
      Layer.succeed(
        Socket.WebSocketConstructor,
        (url, protocols) =>
          new FakeSocket(
            url,
            [protocols ?? []].flat().map(String),
            options.answer ?? welcoming,
          ) as unknown as globalThis.WebSocket,
      ),
    ]),
  );
  return <A, E, R>(f: (channels: AppChannels['Service']) => Effect.Effect<A, E, R>) =>
    Effect.provide(AppChannels.use(f), layer);
};

/** The fake socket once it has been asked for `n` messages. */
const socketAfter = (n: number) =>
  Effect.gen(function* () {
    for (;;) {
      const [socket] = FakeSocket.opened;
      if (socket && socket.sent.length >= n) return socket;
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
    }
  });

describe('publishing', () => {
  it.effect('posts the event to the stage’s channel, signed for AppSync', () =>
    Effect.gen(function* () {
      const posted: Array<{ url: string; headers: Headers; body: unknown }> = [];
      const use = setup({
        fetch: (url, init) => {
          posted.push({
            url,
            headers: new Headers(init.headers),
            body: JSON.parse(new TextDecoder().decode(init.body as Uint8Array)),
          });
          return Response.json({ successful: [{ index: 0 }], failed: [] });
        },
      });
      yield* use((c) => c.publish('shop', 'prod', 'board/7', '{"x":1}'));
      const [request] = posted;
      assert.strictEqual(request?.url, `https://${HTTP}/event`);
      assert.deepStrictEqual(request?.body, { channel: `/${NAMESPACE}/board/7`, events: ['{"x":1}'] });
      assert.match(
        request?.headers.get('authorization') ?? '',
        /^AWS4-HMAC-SHA256 Credential=test\/\d{8}\/us-east-1\/appsync\/aws4_request/,
      );
    }),
  );

  it.effect('says why AppSync refused, however it does', () =>
    Effect.gen(function* () {
      const failing = (answer: Response) =>
        Effect.map(
          Effect.flip(setup({ fetch: () => answer })((c) => c.publish('shop', 'prod', 'news', '1'))),
          (e) => [e._tag, e.message],
        );
      assert.deepStrictEqual(
        yield* failing(
          Response.json({ errors: [{ errorType: 'UnauthorizedException', message: 'no' }] }, { status: 401 }),
        ),
        ['RealtimeFailed', 'AppSync refused the event: UnauthorizedException: no'],
      );
      assert.deepStrictEqual(yield* failing(Response.json({ successful: [], failed: [{ index: 0 }] })), [
        'RealtimeFailed',
        'AppSync refused the event: it gave no reason',
      ]);
    }),
  );
});

describe('listening', () => {
  it.effect('connects and subscribes as the control plane, and hands on each event', () =>
    Effect.gen(function* () {
      const use = setup();
      const listening = yield* Effect.forkChild(
        use((c) => c.listen('shop', 'prod', 'board/*').pipe(Stream.take(3), Stream.runCollect)),
      );
      const socket = yield* socketAfter(2);
      assert.strictEqual(socket.url, `wss://${REALTIME}/event/realtime`);
      assert.strictEqual(socket.protocols[0], APPSYNC_SUBPROTOCOL);
      const opening = JSON.parse(
        Buffer.from(socket.protocols[1]!.replace(/^header-/, ''), 'base64url').toString(),
      ) as Record<string, string>;
      assert.strictEqual(opening.host, HTTP);
      assert.include(opening.authorization, 'Credential=test/');
      assert.deepInclude(socket.sent[1], {
        type: 'subscribe',
        channel: `/${NAMESPACE}/board/*`,
      });
      // The signature is for the channel: another than the connection's.
      const { authorization } = socket.sent[1] as { authorization: Record<string, string> };
      assert.notStrictEqual(authorization.authorization, opening.authorization);

      socket.say({ type: 'ka' });
      socket.say({ type: 'data', id: 'console', event: '{"x":1}' });
      socket.say({ type: 'data', id: 'console', event: ['{"x":2}'] });
      const events = yield* Fiber.join(listening);
      assert.deepStrictEqual(
        events.map((e) => (e === 'listening' ? e : [e.channel, e.event, e.bytes])),
        ['listening', ['board/*', { x: 1 }, 7], ['board/*', { x: 2 }, 7]],
      );
      // Nobody listens any more.
      assert.isTrue(socket.closed);
    }),
  );

  it.effect('ends saying why: refused, closed, or no answer', () =>
    Effect.gen(function* () {
      const ending = (answer: Answer) =>
        setup({ answer })((c) => Effect.flip(Stream.runDrain(c.listen('shop', 'prod', 'news'))));
      const refused = (errorType: string) =>
        ending((m) =>
          m.type === 'subscribe'
            ? { type: 'subscribe_error', errors: [{ errorType, message: 'no' }] }
            : welcoming(m),
        );
      assert.deepStrictEqual(
        yield* refused('LimitExceededError'),
        new RealtimeFailed({ message: 'AppSync refused to listen: LimitExceededError: no' }),
      );
      // The namespace of a stage not deployed since takes no IAM subscription.
      assert.include((yield* refused('UnauthorizedException')).message, 'deploy the app once');

      const closing = yield* Effect.forkChild(ending(welcoming));
      (yield* socketAfter(2)).dispatchEvent(new Event('close'));
      assert.strictEqual((yield* Fiber.join(closing)).message, 'AppSync closed the connection');

      const waiting = yield* Effect.forkChild(ending(() => undefined));
      yield* socketAfter(1);
      yield* TestClock.adjust('10 seconds');
      assert.strictEqual((yield* Fiber.join(waiting)).message, 'AppSync didn’t answer in time');
    }),
  );

  it.effect('stops after fifteen minutes, without an error', () =>
    Effect.gen(function* () {
      const listening = yield* Effect.forkChild(
        setup()((c) => Stream.runDrain(c.listen('shop', 'prod', 'news'))),
      );
      const socket = yield* socketAfter(2);
      yield* TestClock.adjust('15 minutes');
      yield* Fiber.join(listening);
      assert.isTrue(socket.closed);
    }),
  );

  it('shows an event that isn’t JSON as its text', () => {
    assert.deepInclude(heard('hé', 'news', 0), { event: 'hé', bytes: 3, ts: '1970-01-01T00:00:00.000Z' });
    assert.deepInclude(heard({ x: 1 }, 'news', 0), { event: { x: 1 }, bytes: 7 });
  });
});
