import { afterAll, assert, beforeAll, describe, it } from '@effect/vitest';
import {
  REALTIME_TOKEN_PATH,
  type RealtimeBindings,
  type RealtimeToken,
  type TelemetryEvent,
  verifyRealtimeToken,
} from '@ericminassian/platform-core';
import { Cause, DateTime, Effect, Exit, Layer, Schema } from 'effect';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { channel, defineApp } from '../src/config.ts';
import { Platform, Realtime } from '../src/index.ts';
import { observability } from '../src/observability.ts';
import { Bindings } from '../src/runtime/bindings.ts';
import { newContext, RequestContext } from '../src/runtime/context.ts';
import { withPayloads } from '../src/runtime/payloads.ts';
import { RealtimeTransport } from '../src/runtime/realtime.ts';
import { rootSpan } from '../src/runtime/tracer.ts';
import { captureTelemetry, PlatformTest, testBindings } from '../src/testing.ts';
import { stage } from './support.ts';

const PUBLISH_URL = 'https://abc.appsync-api.us-east-1.amazonaws.com/event';
const realtimeBindings: RealtimeBindings = {
  namespace: 'draw--prod',
  publishUrl: PUBLISH_URL,
  subscribe: 'public',
  channels: ['board', 'boards/*'],
};

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };
interface Call {
  url: string;
  headers: Record<string, string>;
  body: { channel: string; events: string[] };
}

beforeAll(() => {
  // The default credential chain reads these first.
  process.env.AWS_ACCESS_KEY_ID = 'AKIDTESTONLY';
  process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
  process.env.AWS_SESSION_TOKEN = 'test-session';
});
afterAll(() => {
  process.env = savedEnv;
  globalThis.fetch = realFetch;
});

/** `fetch` answering AppSync's publishes with `answer`, recording each, for the test's scope. */
const appSync = (answer: { current: () => Response }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const calls: Call[] = [];
      globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(input instanceof Request ? input.url : input),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: JSON.parse(init?.body as string) as Call['body'],
        });
        return answer.current();
      };
      return calls;
    }),
    () => Effect.sync(() => void (globalThis.fetch = realFetch)),
  );

const accepted = () => Response.json({ successful: [{ identifier: 'x', index: 0 }], failed: [] });

/** The live `Realtime` on `realtime` bindings. */
const live = (realtime: RealtimeBindings | null = realtimeBindings) =>
  Realtime.layer.pipe(Layer.provide(stage({ bindings: realtime ? { realtime } : {} })));

const defect = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : 'succeeded';

describe('Realtime.publish', () => {
  it.effect('posts a SigV4-signed request for the namespaced channel', () =>
    Effect.gen(function* () {
      const calls = yield* appSync({ current: accepted });
      const realtime = yield* Effect.provide(Realtime, live());
      yield* realtime.publish('boards/b1', { stroke: [1, 2, 3] });
      assert.lengthOf(calls, 1);
      const [call] = calls;
      assert.strictEqual(call!.url, PUBLISH_URL);
      assert.deepStrictEqual(call!.body, {
        channel: '/draw--prod/boards/b1',
        events: ['{"stroke":[1,2,3]}'],
      });
      assert.match(
        call!.headers.authorization!,
        /^AWS4-HMAC-SHA256 Credential=AKIDTESTONLY\/\d{8}\/us-east-1\/appsync\/aws4_request, SignedHeaders=[^,]*host[^,]*, Signature=[0-9a-f]{64}$/,
      );
      assert.match(call!.headers['x-amz-date']!, /^\d{8}T\d{6}Z$/);
      assert.strictEqual(call!.headers['x-amz-security-token'], 'test-session');
      assert.strictEqual(call!.headers['content-type'], 'application/json');
      assert.isUndefined(call!.headers.host);
    }),
  );

  it.effect('sends five events per request, in order', () =>
    Effect.gen(function* () {
      const calls = yield* appSync({ current: accepted });
      const realtime = yield* Effect.provide(Realtime, live());
      yield* realtime.publishMany(
        'board',
        Array.from({ length: 12 }, (_, i) => ({ i })),
      );
      assert.deepStrictEqual(
        calls.map((c) => c.body.events.length),
        [5, 5, 2],
      );
      assert.deepStrictEqual(
        calls.flatMap((c) => c.body.events.map((e) => (JSON.parse(e) as { i: number }).i)),
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      );
      yield* realtime.publishMany('board', []);
      assert.lengthOf(calls, 3);
    }),
  );

  it.effect('records one span named by the declared pattern', () =>
    Effect.gen(function* () {
      yield* appSync({ current: accepted });
      const tel = captureTelemetry();
      const ctx = newContext(tel.sink, 0n);
      const realtime = yield* Effect.provide(Realtime, live());
      yield* realtime
        .publish('boards/b42', { x: 1 })
        .pipe(
          Effect.provideService(RequestContext, ctx),
          Effect.withParentSpan(rootSpan(ctx)),
          Effect.provide(observability),
        );
      const spans = tel.events.filter((e): e is Extract<TelemetryEvent, { t: 'span' }> => e.t === 'span');
      assert.deepStrictEqual(
        spans.map((s) => [s.op, s.name, s.status]),
        [['realtime.publish', 'boards/*', 'ok']],
      );
    }),
  );

  it.effect('refuses channels the app did not declare, or malformed ones', () =>
    Effect.gen(function* () {
      const calls = yield* appSync({ current: accepted });
      const realtime = yield* Effect.provide(Realtime, live());
      assert.match(
        defect(yield* Effect.exit(realtime.publish('other', {}))),
        /isn't declared under realtime\.channels/,
      );
      assert.match(
        defect(yield* Effect.exit(realtime.publish('boards/*', {}))),
        /no wildcards when publishing/,
      );
      assert.match(defect(yield* Effect.exit(realtime.publish('Boards/x', {}))), /Invalid realtime channel/);
      assert.match(defect(yield* Effect.exit(realtime.publish('board', undefined))), /must be JSON/);
      assert.match(
        defect(yield* Effect.exit(realtime.publish('board', 'x'.repeat(240 * 1024)))),
        /AppSync's limit/,
      );
      assert.lengthOf(calls, 0);
    }),
  );

  it.effect('says how to enable realtime when the app has none', () =>
    Effect.gen(function* () {
      const realtime = yield* Effect.provide(Realtime, live(null));
      assert.match(defect(yield* Effect.exit(realtime.publish('board', {}))), /Add a `realtime` block/);
    }),
  );

  it.effect('reports what AppSync refused', () =>
    Effect.gen(function* () {
      const answer = { current: accepted };
      yield* appSync(answer);
      const realtime = yield* Effect.provide(Realtime, live());
      answer.current = () =>
        Response.json(
          { errors: [{ errorType: 'UnauthorizedException', message: 'You are not authorized' }] },
          { status: 401 },
        );
      assert.match(
        defect(yield* Effect.exit(realtime.publish('board', {}))),
        /AppSync answered 401 UnauthorizedException: You are not authorized/,
      );
      answer.current = () => Response.json({ successful: [], failed: [{ identifier: 'x', index: 0 }] });
      assert.match(defect(yield* Effect.exit(realtime.publish('board', {}))), /rejected 1 of 1 events/);
      answer.current = () => new Response('upstream broke', { status: 502 });
      assert.match(defect(yield* Effect.exit(realtime.publish('board', {}))), /502 upstream broke/);
    }),
  );

  it.effect('encodes events with the channel’s schema', () =>
    Effect.gen(function* () {
      const published: Array<{ path: string; events: ReadonlyArray<string> }> = [];
      const transport = Layer.succeed(
        RealtimeTransport,
        RealtimeTransport.of({
          publish: (_r, path, events) => Effect.sync(() => void published.push({ path, events })),
        }),
      );
      const realtime = yield* Effect.provide(
        Realtime,
        Realtime.layerNoDeps.pipe(
          Layer.provide(transport),
          Layer.provide(Layer.succeed(Bindings, testBindings({ realtime: realtimeBindings }))),
        ),
      );
      const Stroke = Schema.Struct({ at: Schema.DateTimeUtcFromString });
      const app = defineApp({
        name: 'draw',
        web: { server: 'src/server.ts' },
        realtime: {
          channels: { 'boards/*': channel(Stroke), board: channel(Schema.Struct({ n: Schema.Finite })) },
        },
      });
      yield* realtime.publish('boards/b1', { at: DateTime.makeUnsafe(0) }).pipe(withPayloads(app));
      yield* realtime.publish('board', { n: 1 }).pipe(withPayloads(app));
      assert.deepStrictEqual(published, [
        { path: '/draw--prod/boards/b1', events: ['{"at":"1970-01-01T00:00:00.000Z"}'] },
        { path: '/draw--prod/board', events: ['{"n":1}'] },
      ]);
      assert.match(
        defect(yield* Effect.exit(realtime.publish('board', { n: 'one' }).pipe(withPayloads(app)))),
        /the event doesn't match its schema/,
      );
    }),
  );
});

describe(REALTIME_TOKEN_PATH, () => {
  const ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_rt';
  const JWKS = `${ISSUER}/.well-known/jwks.json`;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let jwk: Record<string, unknown>;
  const idToken = () =>
    new SignJWT({ token_use: 'id', email: 'a@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('client-rt')
      .setSubject('user-7')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .sign(privateKey);
  const bindingsFor = (subscribe: 'public' | 'signed-in' | undefined) => ({
    url: 'https://notes.example.com',
    app: 'notes',
    stage: 'prod',
    auth: {
      mode: 'cognito' as const,
      userPoolId: 'us-east-1_rt',
      clientId: 'client-rt',
      issuer: ISSUER,
      jwksUri: JWKS,
      loginUrl: 'https://login.example.com',
      required: false,
    },
    ...(subscribe ? { realtime: { ...realtimeBindings, namespace: 'notes--prod', subscribe } } : {}),
  });
  /** The server wrapper on a stage with `subscribe`, with Cognito's keys at JWKS. */
  const serving = (subscribe: 'public' | 'signed-in' | undefined) =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) =>
            String(input instanceof Request ? input.url : input) === JWKS
              ? Response.json({ keys: [jwk] })
              : realFetch(input, init);
        }),
        () => Effect.sync(() => void (globalThis.fetch = realFetch)),
      );
      const { fetch } = yield* PlatformTest.fetch(() => new Response('app'), {
        bindings: bindingsFor(subscribe),
      });
      return (token?: string, method = 'GET') =>
        Effect.promise(() =>
          fetch(
            new Request(`https://notes.example.com${REALTIME_TOKEN_PATH}`, {
              method,
              headers: token ? { authorization: `Bearer ${token}` } : {},
            }),
          ),
        );
    });

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  });

  it.live('issues a short-lived token for the signed-in user', () =>
    Effect.gen(function* () {
      const get = yield* serving('signed-in');
      const before = Math.floor(Date.now() / 1000);
      const res = yield* get(yield* Effect.promise(idToken));
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers.get('cache-control'), 'no-store');
      const body = (yield* Effect.promise(() => res.json())) as RealtimeToken;
      const claims = yield* Effect.promise(() =>
        verifyRealtimeToken(testBindings().stageKey!, body.token, before),
      );
      assert.include(claims, { a: 'notes', s: 'prod', u: 'user-7' });
      assert.strictEqual(body.expiresAt, claims!.e * 1000);
      assert.isAtLeast(claims!.e - before, 15 * 60);
      assert.isAtMost(claims!.e - before, 15 * 60 + 2);
    }),
  );

  it.live('answers 401 signed out, 405 for other methods, 404 without signed-in realtime', () =>
    Effect.gen(function* () {
      const token = yield* Effect.promise(idToken);
      const signedIn = yield* serving('signed-in');
      assert.strictEqual((yield* signedIn()).status, 401);
      assert.strictEqual((yield* signedIn(token, 'POST')).status, 405);
      assert.strictEqual((yield* (yield* serving('public'))(token)).status, 404);
      assert.strictEqual((yield* (yield* serving(undefined))(token)).status, 404);
    }),
  );
});

describe('Realtime in memory', () => {
  it.effect('records publishes as subscribers would receive them', () =>
    Effect.gen(function* () {
      const rt = yield* Realtime;
      yield* rt.publish('board', { at: new Date(0) });
      yield* rt.publishMany('boards/b1', [{ n: 1 }, { n: 2 }]);
      const memory = yield* Platform.Memory;
      assert.deepStrictEqual(yield* memory.realtime, [
        { channel: 'board', event: { at: '1970-01-01T00:00:00.000Z' } },
        { channel: 'boards/b1', event: { n: 1 } },
        { channel: 'boards/b1', event: { n: 2 } },
      ]);
    }).pipe(Effect.provide(Platform.layerMemory({ realtime: { channels: ['board', 'boards/*'] } }))),
  );

  it.effect('treats an undeclared or malformed channel as a defect, like the deployed app', () =>
    Effect.gen(function* () {
      const publish = (channelName: string, layer: ReturnType<typeof Platform.layerMemory>) =>
        Effect.exit(
          Effect.flatMap(Realtime, (rt) => rt.publish(channelName, {})).pipe(Effect.provide(layer)),
        );
      const declared = Platform.layerMemory({ realtime: { channels: ['board'] } });
      assert.match(defect(yield* publish('elsewhere', declared)), /isn't declared under realtime\.channels/);
      // Without the declared channels it can only check the name.
      assert.strictEqual((yield* publish('anything', Platform.layerMemory()))._tag, 'Success');
      assert.match(defect(yield* publish('Bad Channel', Platform.layerMemory())), /Invalid realtime channel/);
    }),
  );
});
