import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, describe, expect, it } from '@effect/vitest';
import {
  ACCESS_COOKIE,
  DEPLOYMENT_HEADER,
  type DeploymentRecord,
  type DeploymentStatus,
  type PresignedPost,
} from '@ericminassian/platform-core';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Api } from '../src/api.ts';
import { Credentials } from '../src/credentials.ts';
import {
  followDeployment,
  presignedPostForm,
  uploadPresignedPost,
  waitForDeployment,
} from '../src/deploy.ts';
import { EDGE_CONFIRMATIONS } from '../src/edge.ts';
import { createProgram } from '../src/main.ts';
import type { TestIo } from '../src/runtime/stdio.ts';
import { CliError, EXIT, Output } from '../src/util/output.ts';
import { type Answer, fakeFetch, type Sent, tempDir } from './helpers.ts';

const AT = '2026-12-01T10:00:00.000Z';

describe('presigned uploads', () => {
  it('puts policy fields first and the file last', async () => {
    const form = presignedPostForm(
      {
        url: 'https://bucket.s3.amazonaws.com',
        fields: { key: 'a/b/server.zip', Policy: 'p', 'X-Amz-Signature': 's' },
      },
      new Uint8Array([1, 2, 3]),
      'server.zip',
    );
    const entries = [...form.entries()];
    expect(entries.map(([k]) => k)).toEqual(['key', 'Policy', 'X-Amz-Signature', 'file']);
    const file = entries.at(-1)![1] as File;
    expect(file.name).toBe('server.zip');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });
});

/** A deployment record as the API answers it. */
const record = (d: Partial<DeploymentRecord> & { status: DeploymentStatus }): DeploymentRecord => ({
  id: 'd1',
  app: 'shop',
  stage: 'prod',
  actor: 'bob',
  events: [],
  createdAt: AT,
  ...d,
});

/**
 * The API at https://api.test answering the deployment's polls with
 * `responses` in turn (repeating the last), and access token requests with
 * `token`; `edge` for every other host.
 */
function network(responses: Array<DeploymentRecord | (() => Response)>, edge?: Answer, token?: Answer) {
  let i = 0;
  const sent: Sent[] = [];
  const answer: Answer = (request) => {
    if (request.url.host !== 'api.test') return edge ? edge(request) : new Response(null, { status: 404 });
    if (token && request.url.pathname.endsWith('/access/tokens')) return token(request);
    const next = responses[Math.min(i++, responses.length - 1)]!;
    return typeof next === 'function' ? next() : Response.json(next);
  };
  const io: TestIo = { out: '', err: '' };
  const layer = Layer.mergeAll(
    Api.layer({ baseUrl: 'https://api.test', token: 'tok' }),
    Output.layerTest({ json: false }, io),
  ).pipe(
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(Credentials.layerTest({ current: undefined })),
    Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fakeFetch(answer, sent))),
  );
  /** The polls the API got. */
  const polls = () => sent.filter((s) => s.url.host === 'api.test');
  return { layer, sent, polls, io };
}

describe('waitForDeployment', () => {
  it.live('streams new events and stops at a terminal status', () =>
    Effect.gen(function* () {
      const e = (msg: string) => ({ ts: 1, level: 'info' as const, msg });
      const net = network([
        record({ status: 'running', events: [e('a')] }),
        record({ status: 'running', events: [e('a'), e('b')] }),
        record({ status: 'succeeded', events: [e('a'), e('b'), e('c')], url: 'https://shop.example.com' }),
      ]);
      const seen: string[] = [];
      const d = yield* waitForDeployment('d1', {
        timeoutMs: 5_000,
        pollMs: 1,
        onEvent: (ev) => Effect.sync(() => seen.push(ev.msg)),
      }).pipe(Effect.provide(net.layer));
      assert.strictEqual(d.status, 'succeeded');
      assert.deepStrictEqual(seen, ['a', 'b', 'c']);
      const first = net.polls()[0]!;
      assert.strictEqual(
        `${first.method} ${first.url.href} ${first.headers.get('authorization')}`,
        'GET https://api.test/v1/deployments/d1 Bearer tok',
      );
    }),
  );

  it.live('reports the URL once, as soon as the deployer records it (its route is written)', () =>
    Effect.gen(function* () {
      const url = 'https://shop.example.com';
      const net = network([
        record({ status: 'running' }),
        record({ status: 'running', url }),
        record({ status: 'running', url }),
        record({ status: 'succeeded', url }),
      ]);
      const seen: Array<[string, number, string | undefined]> = [];
      const d = yield* waitForDeployment('d1', {
        timeoutMs: 5_000,
        pollMs: 1,
        onUrl: (u, rec) => Effect.sync(() => seen.push([u, net.polls().length, rec.status])),
      }).pipe(Effect.provide(net.layer));
      assert.strictEqual(d.status, 'succeeded');
      // On the poll that first saw it, while the deployment still ran.
      assert.deepStrictEqual(seen, [[url, 2, 'running']]);
    }),
  );

  it.live('hands over the record with the URL, which says when its host is answered elsewhere', () =>
    Effect.gen(function* () {
      const url = 'https://orbit.example.com';
      const servedElsewhere = 'orbit.example.com is delegated to other name servers';
      const net = network([
        record({ status: 'running', url, servedElsewhere }),
        record({ status: 'succeeded', url, servedElsewhere }),
      ]);
      const seen: Array<string | undefined> = [];
      yield* waitForDeployment('d1', {
        timeoutMs: 5_000,
        pollMs: 1,
        onUrl: (_url, d) => Effect.sync(() => seen.push(d.servedElsewhere)),
      }).pipe(Effect.provide(net.layer));
      // So `plat deploy` never starts checking an edge that isn't the one answering it.
      assert.deepStrictEqual(seen, [servedElsewhere]);
    }),
  );

  it.live('times out, as a failed deployment', () =>
    Effect.gen(function* () {
      const net = network([record({ status: 'running' })]);
      const err = yield* waitForDeployment('d1', { timeoutMs: 5, pollMs: 2 }).pipe(
        Effect.provide(net.layer),
        Effect.flip,
      );
      assert.instanceOf(err, CliError);
      assert.strictEqual(err.message, 'timed out waiting for deployment d1 (status running)');
      assert.strictEqual(err.exitCode, EXIT.deployFailed);
    }),
  );

  it.live('asks again after the API fails or is unreachable, while the deployment goes on', () =>
    Effect.gen(function* () {
      const net = network([
        () => Response.json({ error: { message: 'the API is restarting' } }, { status: 503 }),
        () => {
          throw new TypeError('fetch failed');
        },
        record({ status: 'succeeded' }),
      ]);
      const d = yield* waitForDeployment('d1', { timeoutMs: 10_000, pollMs: 1 }).pipe(
        Effect.provide(net.layer),
      );
      assert.strictEqual(d.status, 'succeeded');
      assert.lengthOf(net.polls(), 3);
    }),
  );

  it.live('stops at once on a refusal', () =>
    Effect.gen(function* () {
      const net = network([
        () => Response.json({ error: { code: 'not_found', message: 'no deployment d1' } }, { status: 404 }),
      ]);
      const err = yield* waitForDeployment('d1', { timeoutMs: 10_000, pollMs: 1 }).pipe(
        Effect.provide(net.layer),
        Effect.flip,
      );
      assert.strictEqual(err._tag, 'NotFound');
      assert.lengthOf(net.polls(), 1);
    }),
  );
});

describe('followDeployment', () => {
  const url = 'https://shop.example.com';
  const pin = 'd-new.1700003600.fn-b.example.sig';
  const records = (withPin: boolean): DeploymentRecord[] => [
    record({ id: 'd-new', status: 'running' }),
    record({ id: 'd-new', status: 'running', url, ...(withPin ? { pin } : {}) }),
    record({ id: 'd-new', status: 'succeeded', url, ...(withPin ? { pin } : {}) }),
  ];
  /**
   * An edge where requests with the pin get the new deployment at once, and the public route
   * switches on the `switchAfter`th request without it.
   */
  const edge = (switchAfter: number) => {
    const asked: Array<string | null> = [];
    let publicAsks = 0;
    const answer: Answer = ({ headers }) => {
      const sent = headers.get(DEPLOYMENT_HEADER);
      asked.push(sent);
      const revision = sent === pin || ++publicAsks >= switchAfter ? 'd-new' : 'd-old';
      return Response.json({ ok: true, app: 'shop', stage: 'prod', revision });
    };
    return { answer, asked };
  };
  const follow = (deployments: DeploymentRecord[], sendsPin: boolean, e: ReturnType<typeof edge>) =>
    followDeployment('d-new', {
      stage: 'prod',
      checks: { health: true },
      sendsPin,
      timeoutMs: 5_000,
      pollMs: 1,
      edgeTimeoutMs: 2_000,
      edgeIntervalMs: 1,
    }).pipe(Effect.provide(network(deployments, e.answer).layer));

  it.live(
    'returns once requests with the pin are served the deployment, not waiting for the public route',
    () =>
      Effect.gen(function* () {
        const e = edge(Number.POSITIVE_INFINITY);
        const r = yield* follow(records(true), true, e);
        assert.strictEqual(r.url, url);
        assert.strictEqual(r.pin, pin);
        assert.strictEqual(r.deployment.status, 'succeeded');
        assert.isAbove(e.asked.length, 0);
        assert.deepStrictEqual(new Set(e.asked), new Set([pin]));
      }),
  );

  it.live('waits for the public route when what runs next does not send the pin', () =>
    Effect.gen(function* () {
      const e = edge(3);
      const r = yield* follow(records(true), false, e);
      assert.isUndefined(r.pin);
      assert.deepStrictEqual(
        e.asked,
        Array.from({ length: 2 + EDGE_CONFIRMATIONS }, () => null),
      );
    }),
  );

  it.live('waits for the public route for a deployment without a pin', () =>
    Effect.gen(function* () {
      const e = edge(2);
      const r = yield* follow(records(false), true, e);
      assert.isUndefined(r.pin);
      assert.deepStrictEqual(
        e.asked,
        Array.from({ length: 1 + EDGE_CONFIRMATIONS }, () => null),
      );
    }),
  );

  it.live("opens a protected stage's pages with a token it mints for the deployment's app and stage", () =>
    Effect.gen(function* () {
      const index = '<!doctype html><title>shop</title>';
      const cookie = `${ACCESS_COOKIE}=1767225600.sig`;
      const minted: Sent[] = [];
      const net = network(
        records(false),
        ({ url: asked, headers }) => {
          if (asked.pathname === '/__platform/health') {
            return Response.json({ ok: true, app: 'shop', stage: 'prod', revision: 'd-new' });
          }
          return headers.get('cookie') === cookie
            ? new Response(index, { headers: { 'content-type': 'text/html' } })
            : new Response('Sign in to open shop.example.com.', { status: 401 });
        },
        (request) => {
          minted.push(request);
          return Response.json(
            {
              app: 'shop',
              stage: 'prod',
              url,
              cookie,
              value: '1767225600.sig',
              expiresAt: '2026-01-01T00:00:00.000Z',
            },
            { status: 201 },
          );
        },
      );
      const r = yield* followDeployment('d-new', {
        stage: 'prod',
        checks: { health: true, indexHtml: Buffer.from(index) },
        sendsPin: false,
        timeoutMs: 5_000,
        pollMs: 1,
        edgeTimeoutMs: 2_000,
        edgeIntervalMs: 1,
      }).pipe(Effect.provide(net.layer));
      assert.strictEqual(r.deployment.status, 'succeeded');
      assert.deepStrictEqual(
        minted.map((m) => [`${m.method} ${m.url.pathname}${m.url.search}`, m.body]),
        [['POST /v1/apps/shop/access/tokens?stage=prod', { seconds: 900 }]],
      );
    }),
  );

  it.live('checks no edge while its host is answered elsewhere, and hands back no pin to send', () =>
    Effect.gen(function* () {
      const servedElsewhere = 'shop.example.com is delegated to other name servers';
      const e = edge(Number.POSITIVE_INFINITY);
      const r = yield* follow(
        records(true).map((d) => (d.url ? { ...d, servedElsewhere } : d)),
        true,
        e,
      );
      // That edge is the old distribution's: neither the public route nor a pin reaches the platform.
      assert.strictEqual(r.url, url);
      assert.strictEqual(r.deployment.status, 'succeeded');
      assert.strictEqual(r.deployment.servedElsewhere, servedElsewhere);
      assert.isUndefined(r.pin);
      assert.deepStrictEqual(e.asked, []);
    }),
  );

  it.live('fails a deployment that failed, with its error, and stops checking the edge', () =>
    Effect.gen(function* () {
      const e = edge(Number.POSITIVE_INFINITY);
      const failed = [
        record({ id: 'd-new', status: 'running', url }),
        record({ id: 'd-new', status: 'failed', url, error: 'table shop--prod: limit exceeded' }),
      ];
      const err = yield* follow(failed, false, e).pipe(Effect.flip);
      assert.instanceOf(err, CliError);
      assert.strictEqual(err.message, 'deployment d-new failed: table shop--prod: limit exceeded');
      assert.strictEqual(err.hint, 'see `plat logs --stage prod` and the events above');
      assert.strictEqual(err.exitCode, EXIT.deployFailed);
      const asked = e.asked.length;
      yield* Effect.sleep(20);
      assert.strictEqual(e.asked.length, asked);
    }),
  );
});

describe('uploads', () => {
  const post: PresignedPost = { url: 'https://bucket.s3.amazonaws.com', fields: { key: 'k', Policy: 'p' } };
  const upload = (answer: Answer, sent: Sent[] = []) =>
    uploadPresignedPost(post, writeTemp('static.zip', 'zip bytes'), 'static.zip').pipe(
      Effect.provide(
        FetchHttpClient.layer.pipe(
          Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fakeFetch(answer, sent))),
        ),
      ),
    );

  it.live('posts the form, and says why S3 refused it', () =>
    Effect.gen(function* () {
      const sent: Sent[] = [];
      yield* upload(() => new Response(null, { status: 204 }), sent);
      assert.deepStrictEqual(
        sent.map((s) => `${s.method} ${s.url.href} ${s.headers.get('authorization')}`),
        ['POST https://bucket.s3.amazonaws.com/ null'],
      );
      assert.deepStrictEqual([...(sent[0]!.body as FormData).keys()], ['key', 'Policy', 'file']);
      const err = yield* upload(() => new Response('<Error>EntityTooLarge</Error>', { status: 400 })).pipe(
        Effect.flip,
      );
      assert.strictEqual(err.message, 'upload of static.zip failed (HTTP 400)');
      assert.strictEqual(err.hint, '<Error>EntityTooLarge</Error>');
    }),
  );
});

function writeTemp(name: string, content: string): string {
  const path = join(tempDir(), name);
  writeFileSync(path, content);
  return path;
}

describe('plat deploy --pin', () => {
  it('can come from PLAT_DEPLOY_PIN, which a CLI from before it ignores', () => {
    const deploy = createProgram().commands.find((c) => c.name() === 'deploy');
    const pin = deploy?.options.find((o) => o.long === '--pin');
    expect(pin?.envVar).toBe('PLAT_DEPLOY_PIN');
    expect(pin?.isBoolean()).toBe(true);
  });
});
