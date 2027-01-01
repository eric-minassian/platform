import { assert, describe, it } from '@effect/vitest';
import {
  type AppRecord,
  type AppSummary,
  documentMapper,
  type LogLine,
  MIN_SDK_VERSION,
  names,
} from '@ericminassian/platform-core';
import { captureTelemetry } from '@ericminassian/platform/testing';
import { Effect, Stream } from 'effect';
import { SignJWT } from 'jose';
import { beforeEach } from 'vitest';
import { AwsError } from '../src/aws/error.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import {
  api,
  ciToken,
  dataOver,
  githubApp,
  liveDeployment,
  memoryState,
  platform,
  prodStage,
  seedDefinition,
  shop,
  type TestServices,
  testServices,
} from './support.ts';

// The API as Lambda runs it: the platform's server wrapper over `toFetchHandler`,
// routing, schemas, `Authenticated` and the handlers, on in-memory services.

/** What the API's server wrapper writes in the current test (`setup` hands it to `api`). */
let telemetry: ReturnType<typeof captureTelemetry>;
beforeEach(() => {
  telemetry = captureTelemetry({ bindings: { app: 'platform', stage: 'prod' } });
});
const errorEvents = () => telemetry.events.filter((e) => e.t === 'err');

const json = (res: Response) => Effect.promise(() => res.json());
const text = (res: Response) => Effect.promise(() => res.text());
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** The API on test services, and a platform token for `github` (from `plat login`, through the API). */
const setup = (options: TestServices = {}) =>
  Effect.gen(function* () {
    const request = yield* api(testServices(options), { telemetry });
    const signIn = Effect.fnUntraced(function* (github: string) {
      const res = yield* request('/v1/auth/cli', { method: 'POST', json: { githubToken: github } });
      assert.strictEqual(res.status, 200);
      return bearer(((yield* json(res)) as { token: string }).token);
    });
    return { request, signIn };
  });

/** A CLI that sends the SDK version every deployment needs. */
const SDK = MIN_SDK_VERSION;

describe('authentication', () => {
  it.effect('answers 401 with the error body when there are no credentials', () =>
    Effect.gen(function* () {
      const { request } = yield* setup();
      const res = yield* request('/v1/apps');
      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(yield* json(res), {
        error: { code: 'unauthenticated', message: 'sign in at the console or run `plat login`' },
      });
    }),
  );

  it.effect('rejects malformed, forged and non-member tokens', () =>
    Effect.gen(function* () {
      const { request } = yield* setup();
      const malformed = yield* request('/v1/me', { headers: bearer('nope') });
      assert.deepStrictEqual(yield* json(malformed), {
        error: { code: 'unauthenticated', message: 'malformed bearer token' },
      });

      const forged = yield* Effect.promise(() =>
        new SignJWT({ use: 'cli' })
          .setProtectedHeader({ alg: 'HS256' })
          .setIssuer('platform')
          .setAudience('platform-cli')
          .setSubject('ada')
          .sign(new TextEncoder().encode('some-other-key-that-is-32-chars-long')),
      );
      const res = yield* request('/v1/me', { headers: bearer(forged) });
      assert.strictEqual(res.status, 401);
      assert.deepStrictEqual(yield* json(res), {
        error: { code: 'unauthenticated', message: 'invalid or expired platform token; run `plat login`' },
      });

      const stranger = yield* request('/v1/auth/cli', { method: 'POST', json: { githubToken: 'mallory' } });
      assert.strictEqual(stranger.status, 403);
      assert.deepStrictEqual(yield* json(stranger), {
        error: {
          code: 'not_a_member',
          message: 'mallory is not invited. Ask an admin to add you to platform.config.ts.',
        },
      });
    }),
  );

  it.effect('answers a member with their role', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup();
      const res = yield* request('/v1/me', { headers: yield* signIn('bob') });
      assert.deepStrictEqual(yield* json(res), { github: 'bob', role: 'member' });
    }),
  );

  it.effect('signs the console in with GitHub, and needs the CSRF header for cookie writes', () =>
    Effect.gen(function* () {
      const { request } = yield* setup({ settings: { githubApp: Effect.succeedSome(githubApp) } });

      const login = yield* request('/auth/github/login?redirect=%2Fapps%2Fshop');
      assert.strictEqual(login.status, 302);
      const authorize = new URL(login.headers.get('location') ?? '');
      assert.strictEqual(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
      assert.strictEqual(
        authorize.searchParams.get('redirect_uri'),
        'https://platform.example.com/auth/github/callback',
      );
      const state = authorize.searchParams.get('state') ?? '';
      const oauthCookie = login.headers.get('set-cookie') ?? '';
      assert.match(
        oauthCookie,
        /^__plat_oauth=[^;]+; Max-Age=600; Path=\/auth\/github; HttpOnly; Secure; SameSite=Lax/,
      );

      const cookie = oauthCookie.split(';')[0] ?? '';
      const tampered = yield* request('/auth/github/callback?state=wrong&code=ada', { headers: { cookie } });
      assert.strictEqual(tampered.status, 400);
      assert.strictEqual(yield* text(tampered), 'Sign-in expired or was tampered with. Try again.');
      assert.match(tampered.headers.get('set-cookie') ?? '', /^__plat_oauth=; Max-Age=0;/);

      // The mock GitHub hands back the code as the user's token, and the token as their login.
      const callback = yield* request(`/auth/github/callback?state=${state}&code=ada`, {
        headers: { cookie },
      });
      assert.strictEqual(callback.status, 302);
      assert.strictEqual(callback.headers.get('location'), '/apps/shop');
      const session = callback.headers
        .getSetCookie()
        .find((c) => c.startsWith('__plat_console='))
        ?.split(';')[0];
      assert.isDefined(session);
      const consoleCookie = { cookie: session ?? '' };

      assert.deepStrictEqual(yield* json(yield* request('/v1/me', { headers: consoleCookie })), {
        github: 'ada',
        role: 'admin',
      });
      const create = { method: 'POST', json: { name: 'shop', repo: 'ada/shop' } } as const;
      const forged = yield* request('/v1/apps', { ...create, headers: consoleCookie });
      assert.strictEqual(forged.status, 403);
      assert.deepStrictEqual(yield* json(forged), {
        error: { code: 'csrf', message: 'cookie-authenticated writes need the x-platform-csrf header' },
      });
      const fromConsole = yield* request('/v1/apps', {
        ...create,
        headers: { ...consoleCookie, 'x-platform-csrf': '1' },
      });
      assert.strictEqual(fromConsole.status, 201);

      const logout = yield* request('/auth/logout', { method: 'POST' });
      assert.strictEqual(logout.status, 204);
      assert.match(logout.headers.get('set-cookie') ?? '', /^__plat_console=; Max-Age=0;.*Path=\//);
    }),
  );

  it.effect('only returns to same-origin paths after sign-in', () =>
    Effect.gen(function* () {
      const { request } = yield* setup({ settings: { githubApp: Effect.succeedSome(githubApp) } });
      for (const redirect of ['//evil.com', 'https://evil.com', '/\\evil.com']) {
        const login = yield* request(`/auth/github/login?redirect=${encodeURIComponent(redirect)}`);
        const state = new URL(login.headers.get('location') ?? '').searchParams.get('state');
        const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
        const callback = yield* request(`/auth/github/callback?state=${state}&code=bob`, {
          headers: { cookie },
        });
        assert.strictEqual(callback.headers.get('location'), '/', redirect);
      }
      const login = yield* request('/auth/github/login');
      const state = new URL(login.headers.get('location') ?? '').searchParams.get('state');
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const denied = yield* request(`/auth/github/callback?state=${state}&code=mallory`, {
        headers: { cookie },
      });
      assert.strictEqual(denied.headers.get('location'), '/login?denied=mallory');
    }),
  );

  it.effect('says when GitHub sign-in is not configured', () =>
    Effect.gen(function* () {
      const { request } = yield* setup();
      const res = yield* request('/auth/github/login');
      assert.strictEqual(res.status, 503);
      assert.strictEqual(yield* text(res), 'GitHub sign-in is not configured yet (see docs/SETUP.md).');
    }),
  );

  it.effect('keeps CI runs to member-less endpoints and to the stages their ref may deploy', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop] }),
        artifacts: {
          uploadForms: (_ref, files) =>
            Effect.succeed(Object.fromEntries(files.map((f) => [f, { url: 'https://s3', fields: {} }]))),
        },
      });
      const ci = bearer(
        yield* ciToken({
          repository: 'bob/shop',
          repository_owner: 'bob',
          ref: 'refs/heads/main',
          event_name: 'push',
          sha: 'abc123',
          repository_visibility: 'public',
        }),
      );
      const me = yield* request('/v1/me', { headers: ci });
      assert.strictEqual(me.status, 403);
      assert.deepStrictEqual(yield* json(me), {
        error: { code: 'members_only', message: 'this endpoint needs a member token' },
      });

      const deploy = (stage: string) =>
        request('/v1/apps/shop/deployments', {
          method: 'POST',
          headers: ci,
          json: {
            stage,
            manifest: { name: 'shop', web: { static: 'dist' } },
            files: ['static.zip'],
            sdk: SDK,
          },
        });
      const prod = yield* deploy('prod');
      assert.strictEqual(prod.status, 201);
      const created = (yield* json(prod)) as {
        deployment: { actor: string; commit: string };
        uploads: object;
      };
      assert.strictEqual(created.deployment.actor, 'ci:bob/shop');
      assert.strictEqual(created.deployment.commit, 'abc123');
      assert.deepStrictEqual(Object.keys(created.uploads).toSorted(), ['manifest.json', 'static.zip']);
      // The token says the repo is public, which the public directory links; another repo's is unknown.
      const bob = yield* signIn('bob');
      const summary = (yield* json(yield* request('/v1/apps/shop', { headers: bob }))) as { app: AppRecord };
      assert.strictEqual(summary.app.repoVisibility, 'public');

      const staging = yield* deploy('staging');
      assert.strictEqual(staging.status, 403);
      assert.deepStrictEqual(yield* json(staging), {
        error: { code: 'forbidden', message: 'stage staging can only be deployed with a member token' },
      });

      const moved = yield* request('/v1/apps/shop', {
        method: 'PATCH',
        headers: bob,
        json: { repo: 'bob/store' },
      });
      assert.strictEqual(((yield* json(moved)) as AppRecord).repoVisibility, undefined);
    }),
  );

  it.effect('keeps the admin overview to admins', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage({ up: false })] }),
        telemetry: { cost: () => Effect.die(new Error('no cost yet')) },
      });
      const member = yield* request('/v1/admin/overview', { headers: yield* signIn('bob') });
      assert.strictEqual(member.status, 403);
      assert.deepStrictEqual(yield* json(member), {
        error: { code: 'admins_only', message: 'this endpoint is for platform admins' },
      });
      const admin = yield* request('/v1/admin/overview', { headers: yield* signIn('ada') });
      assert.deepStrictEqual(yield* json(admin), {
        members: [
          { github: 'ada', role: 'admin' },
          { github: 'bob', role: 'member' },
        ],
        limits: { appsPerMember: 2, stagesPerApp: 3, emailsPerDay: 2000 },
        apps: 1,
        stages: 1,
        previews: 0,
        down: ['shop'],
        cost: { total: null, shared: null },
      });
    }),
  );
});

describe('documents', () => {
  it.effect('takes a partition’s values as URL-encoded pairs, as published CLIs send them', () =>
    Effect.gen(function* () {
      const notes = { name: 'notes', partition: ['owner', 'kind.of'], sort: ['id'], indexes: [] };
      const db = memoryDynamo();
      const note = (owner: string, id: string) => ({ owner, 'kind.of': 'a=b', id });
      for (const n of [note('u 1', '1'), note('u 1', '2'), note('u2', '3')])
        db.put(names.table('shop', 'prod'), documentMapper(notes).toItem(n));
      seedDefinition(db, notes);
      const { request, signIn } = yield* setup({
        data: dataOver(db),
        store: memoryState({ apps: [shop], stages: [prodStage()] }, db),
      });
      const headers = yield* signIn('bob');
      const read = (pairs: string) =>
        request(`/v1/apps/shop/data/items?collection=notes&partition=${encodeURIComponent(pairs)}`, {
          headers,
        });

      const found = yield* read('owner=u+1&kind.of=a%3Db');
      assert.strictEqual(found.status, 200);
      const { items } = (yield* json(found)) as { items: ReadonlyArray<{ id: string; _key: unknown }> };
      assert.deepStrictEqual(
        items.map((i) => [i.id, i._key]),
        [
          ['1', { pk: 'notes#u 1#a=b', sk: '1' }],
          ['2', { pk: 'notes#u 1#a=b', sk: '2' }],
        ],
      );

      for (const [pairs, message] of [
        ['owner=u2', 'a query of notes takes a value for owner, kind.of'],
        ['owner=u2&kind.of=a&id=3', 'a query of notes takes a value for owner, kind.of, and none for id'],
        ['owner=u2&owner=u3', 'partition has more than one value for owner'],
      ] as const) {
        const refused = yield* read(pairs);
        assert.strictEqual(refused.status, 400, pairs);
        assert.deepStrictEqual(yield* json(refused), { error: { code: 'bad_request', message } });
      }
    }),
  );
});

describe('errors', () => {
  it.effect('answers requests that fail their schema with 400 and a readable message', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({ store: memoryState({ apps: [shop] }) });
      const bob = yield* signIn('bob');
      const cases: Array<[string, RequestInit & { json?: unknown }, string]> = [
        ['/v1/auth/cli', { method: 'POST', json: {} }, 'githubToken is required'],
        ['/v1/auth/cli', { method: 'POST', json: { githubToken: '' } }, 'githubToken is required'],
        [
          '/v1/apps',
          { method: 'POST', headers: bob, json: { name: 'x', repo: 'nope' } },
          'repo must be "owner/name"',
        ],
        [
          '/v1/orgs/bob',
          { method: 'PATCH', headers: bob, json: { github: 'not an account' } },
          'a GitHub account is up to 39 letters, digits and hyphens',
        ],
        ['/v1/apps/shop/data/items', { headers: bob }, 'collection is required'],
        [
          '/v1/apps/shop/secrets/KEY',
          { method: 'PUT', headers: bob, json: { value: 'x'.repeat(5000) } },
          'secret values are limited to 4 KB',
        ],
        [
          '/v1/apps/shop/deployments?limit=many',
          { headers: bob },
          'limit: Expected a string representing a finite number',
        ],
        [
          '/v1/orgs/bob/members/jo-marsh',
          { method: 'PUT', headers: bob, json: { role: 'gone' } },
          'role: Expected "owner" | "member"',
        ],
        [
          '/v1/apps',
          { method: 'POST', headers: { ...bob, 'content-type': 'application/json' }, body: '{oops' },
          'Expected a valid JSON body',
        ],
      ];
      for (const [path, init, message] of cases) {
        const res = yield* request(path, init);
        assert.strictEqual(res.status, 400, path);
        assert.deepStrictEqual(yield* json(res), { error: { code: 'bad_request', message } }, path);
      }
      assert.deepStrictEqual(errorEvents(), []);
    }),
  );

  it.effect('answers a body that is not JSON with a 415 error body', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup();
      const res = yield* request('/v1/apps', {
        method: 'POST',
        headers: { ...(yield* signIn('bob')), 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=shop',
      });
      assert.strictEqual(res.status, 415);
      assert.deepStrictEqual(yield* json(res), {
        error: {
          code: 'unsupported_media_type',
          message: 'send the body as JSON (content-type: application/json)',
        },
      });
    }),
  );

  it.effect('checks credentials before the body', () =>
    Effect.gen(function* () {
      const { request } = yield* setup();
      const res = yield* request('/v1/apps', { method: 'POST', json: { nope: true } });
      assert.strictEqual(res.status, 401);
    }),
  );

  it.effect('answers unknown routes with a JSON 404 naming them', () =>
    Effect.gen(function* () {
      const { request } = yield* setup();
      for (const [method, path] of [
        ['GET', '/v1/nope'],
        ['DELETE', '/v1/apps'],
        ['GET', '/v2/whatever'],
      ] as const) {
        const res = yield* request(`${path}?x=1`, { method });
        assert.strictEqual(res.status, 404);
        assert.deepStrictEqual(yield* json(res), {
          error: { code: 'not_found', message: `no route for ${method} ${path}` },
        });
      }
    }),
  );

  it.effect('answers domain errors with their status and code', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop, { ...shop, name: 'blog', repo: 'bob/blog' }] }),
        settings: { platform: { ...platform, hosts: { 'home.example.com': { app: 'shop' } } } },
      });
      const bob = yield* signIn('bob');
      const create = (name: string) =>
        request('/v1/apps', { method: 'POST', headers: bob, json: { name, repo: `bob/${name}` } });

      const exists = yield* create('shop');
      assert.strictEqual(exists.status, 409);
      assert.deepStrictEqual(yield* json(exists), {
        error: { code: 'exists', message: 'app shop already exists' },
      });

      const reserved = yield* create('www');
      assert.strictEqual(reserved.status, 400);
      assert.strictEqual(((yield* json(reserved)) as { error: { code: string } }).error.code, 'bad_request');
      // `hosts` names it: its entry in the route store would shadow the app's.
      const aHost = yield* create('home');
      assert.strictEqual(aHost.status, 400);
      assert.match(((yield* json(aHost)) as { error: { message: string } }).error.message, /reserved/);

      const third = yield* create('notes');
      assert.strictEqual(third.status, 429);
      assert.deepStrictEqual(yield* json(third), {
        error: { code: 'limit', message: 'limit of 2 apps per member reached' },
      });

      const someoneElses = yield* request('/v1/apps/shop', { headers: yield* signIn('ada') });
      assert.strictEqual(someoneElses.status, 200, 'admins see every app');
      assert.deepStrictEqual(((yield* json(someoneElses)) as AppSummary).hosts, ['home.example.com']);
      const hidden = yield* request('/v1/apps/missing', { headers: bob });
      assert.deepStrictEqual(yield* json(hidden), {
        error: { code: 'not_found', message: 'app missing not found' },
      });
      assert.deepStrictEqual(errorEvents(), []);
    }),
  );

  it.effect('answers a defect with a 500 error body and records it', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop] }),
        telemetry: { errors: () => Effect.die(new Error('the telemetry table is gone')) },
      });
      const res = yield* request('/v1/apps/shop/errors', { headers: yield* signIn('bob') });
      assert.strictEqual(res.status, 500);
      assert.deepStrictEqual(yield* json(res), { error: { code: 'internal', message: 'internal error' } });
      const [recorded] = errorEvents();
      assert.strictEqual(recorded?.t === 'err' ? recorded.message : undefined, 'the telemetry table is gone');
    }),
  );
});

describe('validation messages', () => {
  it.effect('names what a path or query got wrong, in the words the console and CLI show', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage()] }),
      });
      const bob = yield* signIn('bob');
      const cases: ReadonlyArray<readonly [string, string]> = [
        [
          '/v1/apps/Shop!',
          '"Shop!" must be 3-30 chars of a-z, 0-9 and single hyphens, start with a letter and end with a letter or digit',
        ],
        [
          '/v1/apps/shop/metrics?stage=Prod!',
          'stage "Prod!" must be 2-20 chars of a-z, 0-9 and single hyphens, start with a letter',
        ],
        ['/v1/apps/shop/metrics?res=2m', 'res is one of 1m, 5m, 10m, 15m, 30m, 1h, 3h, 6h, 1d'],
        ['/v1/apps/shop/logs?stream=nope', 'stream must be web, worker or browser'],
        [
          `/v1/apps/shop/logs/tail?f=${encodeURIComponent(JSON.stringify({ streams: ['nope'] }))}`,
          'stream must be web, worker or browser',
        ],
      ];
      for (const [path, message] of cases) {
        const res = yield* request(path, { headers: bob });
        assert.strictEqual(res.status, 400, path);
        assert.deepStrictEqual(yield* json(res), { error: { code: 'bad_request', message } }, path);
      }
      // A reserved name reads fine in a path: an app of that name may exist (the platform's own).
      assert.strictEqual((yield* request('/v1/apps/platform', { headers: bob })).status, 404);
    }),
  );

  it.effect('reads a new app as written: its name trimmed and its description cut to 200 characters', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({ store: memoryState() });
      const created = yield* request('/v1/apps', {
        method: 'POST',
        headers: yield* signIn('bob'),
        json: { name: ' shop ', repo: 'bob/shop', description: 'd'.repeat(300) },
      });
      assert.strictEqual(created.status, 201);
      const record = (yield* json(created)) as AppRecord;
      assert.deepStrictEqual([record.name, record.description?.length], ['shop', 200]);
    }),
  );
});

describe('streams and records', () => {
  const line: LogLine = { ts: '2026-11-15T10:00:00.000Z', stream: 'web', message: 'hello' };

  it.effect('streams the log tail as server-sent events, ending with the error that stopped it', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop] }),
        logs: {
          tail: () =>
            Stream.make(line).pipe(
              Stream.concat(
                Stream.fail(
                  new AwsError({
                    code: 'ResourceNotFoundException',
                    message: 'The specified log group does not exist.',
                    retryable: false,
                    cause: undefined,
                  }),
                ),
              ),
            ),
        },
      });
      const res = yield* request('/v1/apps/shop/logs/tail?stage=prod', { headers: yield* signIn('bob') });
      assert.strictEqual(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
      assert.strictEqual(
        yield* text(res),
        `event: line\ndata: ${JSON.stringify(line)}\n\n` +
          'event: error\ndata: ResourceNotFoundException: The specified log group does not exist.\n\n',
      );
    }),
  );

  it.effect('checks a tail’s filters before the stream opens', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop] }),
        logs: { tail: () => Stream.empty },
      });
      const badRoute = encodeURIComponent(JSON.stringify({ routes: ['no-slash'] }));
      const res = yield* request(`/v1/apps/shop/logs/tail?f=${badRoute}`, { headers: yield* signIn('bob') });
      assert.strictEqual(res.status, 400);
    }),
  );

  it.effect('records who invoked a job, with the trace its run is found by', () =>
    Effect.gen(function* () {
      const worker = liveDeployment({
        worker: { entry: 'src/worker.ts', timeoutSeconds: 60, memoryMb: 512 },
      });
      const { request, signIn } = yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage()], deployments: [worker] }),
        queues: { invokeJob: () => Effect.void },
      });
      const bob = yield* signIn('bob');
      const invoke = (headers: Record<string, string>) =>
        request('/v1/apps/shop/jobs/import/invoke', { method: 'POST', headers, json: { payload: { n: 1 } } });
      const ran = (yield* json(yield* invoke(bob))) as { trace: string; bytes: number };
      yield* invoke(yield* signIn('ada'));
      const page = (yield* json(yield* request('/v1/apps/shop/activity', { headers: bob }))) as {
        events: Array<Record<string, unknown>>;
      };
      const invoked = page.events.filter((e) => e.kind === 'job.invoke');
      assert.sameDeepMembers(
        invoked.map((e) => [e.app, e.stage, e.target, e.actor]),
        [
          ['shop', 'prod', 'import', 'bob'],
          ['shop', 'prod', 'import', 'ada'],
        ],
      );
      assert.strictEqual(invoked.find((e) => e.actor === 'bob')?.trace, ran.trace);
      assert.isAbove(ran.bytes, 0);
    }),
  );
});
