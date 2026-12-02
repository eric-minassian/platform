import { assert, describe, it } from '@effect/vitest';
import {
  type AppRecord,
  type OrgRecord,
  type AppSummary,
  type InvokePayload,
  invokePayload,
  jobPayloadBytes,
  type LogLine,
  MIN_SDK_VERSION,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { Conflict } from '@ericminassian/platform-core/platform-api';
import { captureTelemetry } from '@ericminassian/platform/testing';
import { Effect, Ref, Stream } from 'effect';
import { SignJWT } from 'jose';
import { beforeEach } from 'vitest';
import { AwsError } from '../src/aws.ts';
import { WorkerJobFailed } from '../src/jobs/call.ts';
import type { DeploymentItem, StageItem } from '../src/store.ts';
import {
  api,
  ciToken,
  githubApp,
  memoryStore,
  platform,
  type TestServices,
  testServices,
  type SeedApp,
} from './support.ts';

// The API as Lambda runs it: the platform's server wrapper over `toFetchHandler`,
// routing, schemas, `Authenticated` and the handlers, on in-memory services.

/** What the API's server wrapper writes in the current test (`setup` hands it to `api`). */
let telemetry: ReturnType<typeof captureTelemetry>;
beforeEach(() => {
  telemetry = captureTelemetry({ bindings: { app: 'platform', stage: 'prod' } });
});
const errorEvents = () => telemetry.events.filter((e) => e.t === 'err');

const shop: SeedApp = {
  name: 'shop',
  repo: 'bob/shop',
  owners: ['bob'],
  createdBy: 'bob',
  createdAt: '2026-11-01T00:00:00.000Z',
};

const prodStage = (over: Partial<StageItem> = {}): StageItem => ({
  app: 'shop',
  stage: 'prod',
  host: 'shop.example.com',
  url: 'https://shop.example.com',
  status: 'active',
  preview: false,
  currentDeployment: 'd1',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  route: { v: 1, app: 'shop', stage: 'prod', d: 'd1', o: 'internal.lambda-url.example' },
  up: true,
  ...over,
});

/** The deployment live on shop's prod, with `manifest` fields over an app that declares nothing. */
const liveDeployment = (manifest: Partial<ResolvedManifest> = {}): DeploymentItem => ({
  id: 'd1',
  app: 'shop',
  stage: 'prod',
  status: 'succeeded',
  actor: 'bob',
  events: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  manifest: {
    name: 'shop',
    listed: true,
    auth: { enabled: false, required: false, account: false, native: [] },
    flags: {},
    db: false,
    queues: {},
    events: [],
    eventOptions: {},
    crons: {},
    storage: [],
    storageOptions: {},
    secrets: [],
    env: {},
    ...manifest,
  },
});

/** A succeeded deployment of shop whose plat.config.ts is `config`. */
const configuredDeployment = (
  id: string,
  config: Record<string, unknown>,
  stage = 'prod',
): DeploymentItem => ({
  id,
  app: 'shop',
  stage,
  status: 'succeeded',
  actor: 'bob',
  events: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  manifest: parseManifestSync({ name: 'shop', ...config }),
});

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
        store: memoryStore({ apps: [shop] }),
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
        store: memoryStore({ apps: [shop], stages: [prodStage({ up: false })] }),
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

describe('errors', () => {
  it.effect('answers requests that fail their schema with 400 and a readable message', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({ store: memoryStore({ apps: [shop] }) });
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
          '/v1/apps/shop/errors/fp',
          { method: 'PATCH', headers: bob, json: { status: 'gone' } },
          'status: Expected "open" | "resolved" | "ignored"',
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
        store: memoryStore({ apps: [shop, { ...shop, name: 'blog', repo: 'bob/blog' }] }),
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
        store: memoryStore({ apps: [shop] }),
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

describe('orgs', () => {
  /** The test platform with cy, a member, beside ada (admin) and bob. */
  const withCy = {
    settings: {
      platform: { ...platform, members: [...platform.members, { github: 'cy', role: 'member' as const }] },
    },
  };
  const errorOf = (res: Response) =>
    Effect.map(json(res), (b) => (b as { error: { code: string; message: string } }).error);

  it.effect('shares an org’s apps with its members, who owners add, and keeps an owner', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({ store: memoryStore({ apps: [shop] }), ...withCy });
      const [ada, bob, cy] = [yield* signIn('ada'), yield* signIn('bob'), yield* signIn('cy')];
      const call = (headers: Record<string, string>, path: string, method = 'GET', body?: unknown) =>
        request(path, { method, headers, ...(body === undefined ? {} : { json: body }) });

      // cy sees nothing of bob's until bob shares it.
      assert.strictEqual((yield* call(cy, '/v1/apps/shop')).status, 404);
      assert.strictEqual((yield* call(cy, '/v1/orgs/bob')).status, 404);

      const created = yield* call(bob, '/v1/orgs', 'POST', { name: 'team', description: ' The team ' });
      assert.strictEqual(created.status, 201);
      const team = (yield* json(created)) as OrgRecord;
      assert.deepStrictEqual(
        [team.name, team.description, team.members.map((m) => [m.github, m.role]), team.apps],
        ['team', 'The team', [['bob', 'owner']], []],
      );
      assert.strictEqual((yield* call(bob, '/v1/orgs', 'POST', { name: 'team' })).status, 409);
      // Another member's personal org's name is theirs.
      const squat = yield* call(bob, '/v1/orgs', 'POST', { name: 'cy' });
      assert.deepStrictEqual([squat.status, (yield* errorOf(squat)).code], [403, 'reserved']);

      // Only platform members join, only an admin adds an admin, and only owners add anyone.
      const stranger = yield* call(bob, '/v1/orgs/team/members/mallory', 'PUT', { role: 'member' });
      assert.deepStrictEqual(
        [stranger.status, (yield* errorOf(stranger)).code],
        [400, 'not_a_platform_member'],
      );
      const admin = yield* call(bob, '/v1/orgs/team/members/ada', 'PUT', { role: 'member' });
      assert.deepStrictEqual([admin.status, (yield* errorOf(admin)).code], [403, 'admins_only']);
      const added = (yield* json(
        yield* call(bob, '/v1/orgs/team/members/CY', 'PUT', { role: 'member' }),
      )) as OrgRecord;
      // As platform.config.ts spells it, added by bob.
      assert.deepStrictEqual(
        added.members.map((m) => [m.github, m.role, m.addedBy]),
        [
          ['bob', 'owner', 'bob'],
          ['cy', 'member', 'bob'],
        ],
      );
      const notOwner = yield* call(cy, '/v1/orgs/team/members/bob', 'PUT', { role: 'member' });
      assert.deepStrictEqual([notOwner.status, (yield* errorOf(notOwner)).code], [403, 'owners_only']);
      const alone = yield* call(bob, '/v1/orgs/team/members/bob', 'PUT', { role: 'member' });
      assert.deepStrictEqual([alone.status, (yield* errorOf(alone)).code], [409, 'last_owner']);

      // Moving shop needs an owner of its org; then the team's members manage it.
      const moved = yield* call(bob, '/v1/apps/shop', 'PATCH', { org: 'team' });
      const record = (yield* json(moved)) as AppRecord;
      assert.deepStrictEqual([record.org, record.owners], ['team', ['bob', 'cy']]);
      assert.strictEqual((yield* call(cy, '/v1/apps/shop')).status, 200);
      assert.deepStrictEqual(
        ((yield* json(yield* call(cy, '/v1/apps'))) as Array<{ app: AppRecord }>).map((s) => s.app.name),
        ['shop'],
      );
      assert.deepStrictEqual(((yield* json(yield* call(bob, '/v1/orgs/team'))) as OrgRecord).apps, ['shop']);
      assert.deepStrictEqual(((yield* json(yield* call(bob, '/v1/orgs/bob'))) as OrgRecord).apps, []);
      // cy is a member, not an owner, of team, so can't take shop out of it.
      yield* call(cy, '/v1/orgs', 'POST', { name: 'cy' });
      const out = yield* call(cy, '/v1/apps/shop', 'PATCH', { org: 'cy' });
      assert.deepStrictEqual([out.status, (yield* errorOf(out)).code], [403, 'owners_only']);
      // Nor can bob move it into an org he isn't in.
      const notIn = yield* call(bob, '/v1/apps/shop', 'PATCH', { org: 'cy' });
      assert.strictEqual(notIn.status, 404);

      // The orgs each sees: their own; admins every one.
      const names = (headers: Record<string, string>) =>
        Effect.map(call(headers, '/v1/orgs'), (res) => res).pipe(
          Effect.flatMap(json),
          Effect.map((l) => (l as OrgRecord[]).map((o) => o.name)),
        );
      assert.deepStrictEqual(yield* names(cy), ['cy', 'team']);
      assert.deepStrictEqual(yield* names(ada), ['bob', 'cy', 'team']);

      // An org with apps stays; leaving and removing keep an owner.
      const busy = yield* call(bob, '/v1/orgs/team', 'DELETE');
      assert.deepStrictEqual([busy.status, (yield* errorOf(busy)).code], [409, 'has_apps']);
      assert.strictEqual((yield* call(cy, '/v1/orgs/team/members/cy', 'DELETE')).status, 204);
      assert.strictEqual((yield* call(cy, '/v1/apps/shop')).status, 404);
      const last = yield* call(bob, '/v1/orgs/team/members/bob', 'DELETE');
      assert.deepStrictEqual([last.status, (yield* errorOf(last)).code], [409, 'last_owner']);

      assert.strictEqual((yield* call(bob, '/v1/apps/shop', 'PATCH', { org: 'bob' })).status, 200);
      assert.strictEqual((yield* call(bob, '/v1/orgs/team', 'DELETE')).status, 204);
      assert.strictEqual((yield* call(bob, '/v1/orgs/team')).status, 404);
    }),
  );

  it.effect('registers apps in a named org its members belong to', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({ store: memoryStore(), ...withCy });
      const [bob, cy] = [yield* signIn('bob'), yield* signIn('cy')];
      yield* request('/v1/orgs', { method: 'POST', headers: bob, json: { name: 'team' } });
      const create = (headers: Record<string, string>, name: string, org?: string) =>
        request('/v1/apps', {
          method: 'POST',
          headers,
          json: { name, repo: `x/${name}`, ...(org ? { org } : {}) },
        });
      // cy isn't in team: as far as cy can tell, there's no such org.
      assert.strictEqual((yield* create(cy, 'notes', 'team')).status, 404);
      const made = (yield* json(yield* create(bob, 'notes', 'team'))) as AppRecord;
      assert.deepStrictEqual([made.org, made.owners], ['team', ['bob']]);
      assert.strictEqual((yield* create(bob, 'other', 'nowhere')).status, 404);
    }),
  );

  it.effect('lists platform members, and lets owners link a GitHub account CI deploys from', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [{ ...shop, repo: 'acme-inc/shop' }] }),
        artifacts: {
          uploadForms: (_ref, files) =>
            Effect.succeed(Object.fromEntries(files.map((f) => [f, { url: 'https://s3', fields: {} }]))),
        },
      });
      const bob = yield* signIn('bob');
      assert.deepStrictEqual(yield* json(yield* request('/v1/members', { headers: bob })), [
        { github: 'ada', role: 'admin' },
        { github: 'bob', role: 'member' },
      ]);

      const ci = bearer(
        yield* ciToken({
          repository: 'acme-inc/shop',
          repository_owner: 'acme-inc',
          ref: 'refs/heads/main',
          event_name: 'push',
        }),
      );
      const deploy = () =>
        request('/v1/apps/shop/deployments', {
          method: 'POST',
          headers: ci,
          json: {
            stage: 'prod',
            manifest: { name: 'shop', web: { static: 'dist' } },
            files: ['static.zip'],
            sdk: SDK,
          },
        });
      assert.strictEqual((yield* deploy()).status, 403);

      const linked = yield* request('/v1/orgs/bob', {
        method: 'PATCH',
        headers: bob,
        json: { github: 'acme-inc' },
      });
      assert.strictEqual(((yield* json(linked)) as OrgRecord).github, 'acme-inc');
      assert.strictEqual((yield* deploy()).status, 201);

      const unlinked = yield* request('/v1/orgs/bob', {
        method: 'PATCH',
        headers: bob,
        json: { github: null },
      });
      assert.strictEqual(((yield* json(unlinked)) as OrgRecord).github, undefined);
      assert.strictEqual((yield* deploy()).status, 403);
    }),
  );
});

describe('apps', () => {
  it.effect('registers, lists, updates and removes apps', () =>
    Effect.gen(function* () {
      const store = memoryStore();
      const { request, signIn } = yield* setup({
        store,
        telemetry: {
          cost: (app) => Effect.succeed({ app, currency: 'USD', days: [], monthToDateUsd: 1.25 }),
        },
      });
      const bob = yield* signIn('bob');

      const created = yield* request('/v1/apps', {
        method: 'POST',
        headers: bob,
        json: { name: ' shop ', repo: 'bob/shop', description: 'd'.repeat(300) },
      });
      assert.strictEqual(created.status, 201);
      const record = (yield* json(created)) as AppRecord;
      assert.strictEqual(record.name, 'shop');
      assert.strictEqual(record.description?.length, 200);
      // In bob's personal org, made for it.
      assert.deepStrictEqual([record.org, record.owners], ['bob', ['bob']]);

      const list = (yield* json(yield* request('/v1/apps', { headers: bob }))) as Array<{
        app: AppRecord;
        costMonthToDateUsd: number;
        health: null;
      }>;
      assert.deepStrictEqual(
        list.map((s) => [s.app.name, s.costMonthToDateUsd, s.health]),
        [['shop', 1.25, null]],
      );

      const updated = yield* request('/v1/apps/shop', {
        method: 'PATCH',
        headers: bob,
        json: { description: 'Shop' },
      });
      const changed = (yield* json(updated)) as AppRecord;
      assert.deepStrictEqual([changed.description, changed.org], ['Shop', 'bob']);

      const removed = yield* request('/v1/apps/shop', { method: 'DELETE', headers: bob });
      assert.strictEqual(removed.status, 204);
      assert.strictEqual(yield* text(removed), '');
      assert.deepStrictEqual(yield* json(yield* request('/v1/apps', { headers: bob })), []);
    }),
  );

  it.effect('lets admins adopt a name the root zone answers elsewhere, and nobody else', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        settings: {
          platform: {
            ...platform,
            reservedAppNames: ['www', 'orbit', 'orbit-beta'],
            hosts: { 'home.example.com': { app: 'shop' } },
          },
        },
        // orbit.example.com is delegated to the account it's moving from.
        dns: {
          resolveNs: async (host) => (host === 'orbit.example.com' ? ['ns-1.awsdns-01.org'] : []),
        },
      });
      const [ada, bob] = [yield* signIn('ada'), yield* signIn('bob')];
      const create = (headers: Record<string, string>, name: string, adopt?: boolean) =>
        request('/v1/apps', {
          method: 'POST',
          headers,
          json: { name, repo: `owner/${name}`, ...(adopt === undefined ? {} : { adopt }) },
        });
      const message = (res: Response) =>
        Effect.map(json(res), (b) => (b as { error: { message: string } }).error.message);

      // Without adopting, the reserved name and the delegation both refuse it, for admins too.
      const reserved = yield* create(ada, 'orbit');
      assert.strictEqual(reserved.status, 400);
      assert.strictEqual(yield* message(reserved), '"orbit" is reserved');
      const members = yield* create(bob, 'orbit', true);
      assert.strictEqual(members.status, 403);
      assert.strictEqual(yield* message(members), 'only platform admins can adopt a name');
      // Names the platform or `hosts` use stay refused.
      for (const name of ['platform', 'home'])
        assert.strictEqual((yield* create(ada, name, true)).status, 400);

      const adopted = yield* create(ada, 'orbit', true);
      assert.strictEqual(adopted.status, 201);
      const record = (yield* json(adopted)) as AppRecord;
      assert.deepStrictEqual([record.name, record.adopted, record.org], ['orbit', true, 'ada']);
      // The beta name stays reserved, and a plain registration doesn't mark itself adopted.
      assert.strictEqual((yield* create(bob, 'orbit-beta')).status, 400);
      const plain = (yield* json(yield* create(bob, 'notes'))) as AppRecord;
      assert.strictEqual(plain.adopted, undefined);
    }),
  );

  it.effect('refuses to remove an app that still has stages', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop], stages: [prodStage()] }),
      });
      const res = yield* request('/v1/apps/shop', { method: 'DELETE', headers: yield* signIn('bob') });
      assert.strictEqual(res.status, 409);
      assert.deepStrictEqual(yield* json(res), {
        error: { code: 'has_stages', message: 'destroy stages first: prod' },
      });
    }),
  );
});

describe('stages and deployments', () => {
  it.effect('creates, starts and lists a deployment', () =>
    Effect.gen(function* () {
      const jobs = yield* Ref.make<ReadonlyArray<{ name: string; payload: unknown }>>([]);
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop] }),
        jobs,
        artifacts: {
          uploadForms: (_ref, files) =>
            Effect.succeed(
              Object.fromEntries(files.map((f) => [f, { url: 'https://s3', fields: { key: f } }])),
            ),
          locate: (ref, file) =>
            Effect.succeedSome({ bucket: 'artifacts', key: `${ref.deployment}/${file}` }),
        },
      });
      const bob = yield* signIn('bob');

      const invalid = yield* request('/v1/apps/shop/deployments', {
        method: 'POST',
        headers: bob,
        json: { stage: 'prod', manifest: { name: 'shop', queues: { BAD: {} } } },
      });
      assert.strictEqual(invalid.status, 422);
      assert.strictEqual(
        ((yield* json(invalid)) as { error: { code: string } }).error.code,
        'invalid_manifest',
      );

      // Bundles built by an SDK older than 0.4.0 can't run on today's bindings and jobs.
      for (const sdk of [undefined, '0.3.0']) {
        const old = yield* request('/v1/apps/shop/deployments', {
          method: 'POST',
          headers: bob,
          json: { stage: 'prod', manifest: { name: 'shop' }, ...(sdk ? { sdk } : {}) },
        });
        assert.strictEqual(old.status, 400);
        assert.match(
          ((yield* json(old)) as { error: { message: string } }).error.message,
          /needs 0\.4\.0 or later\. Upgrade @ericminassian\/platform and @ericminassian\/plat/,
        );
      }

      // Long-running services were removed in 0.5.0; a manifest from an older CLI that declares them is refused.
      const withServices = yield* request('/v1/apps/shop/deployments', {
        method: 'POST',
        headers: bob,
        json: { stage: 'prod', manifest: { name: 'shop', services: { a: { entry: 'a.ts' } } }, sdk: SDK },
      });
      assert.strictEqual(withServices.status, 422);
      const refused = (yield* json(withServices)) as { error: { code: string; message: string } };
      assert.strictEqual(refused.error.code, 'invalid_manifest');
      assert.match(refused.error.message, /removed in 0\.5\.0/);

      // Account routes' tokens act on users' accounts on every app: an admin must own the app.
      const account = yield* request('/v1/apps/shop/deployments', {
        method: 'POST',
        headers: bob,
        json: {
          stage: 'prod',
          manifest: { name: 'shop', web: { server: 'src/server.ts' }, auth: { account: true } },
          sdk: SDK,
        },
      });
      assert.strictEqual(account.status, 403);
      const refusal = (yield* json(account)) as { error: { code: string; message: string } };
      assert.strictEqual(refusal.error.code, 'admin_owner_required');
      assert.match(
        refusal.error.message,
        /^auth\.account needs shop to belong to an org a platform admin is in/,
      );

      const created = yield* request('/v1/apps/shop/deployments', {
        method: 'POST',
        headers: bob,
        json: {
          stage: 'prod',
          manifest: { name: 'shop', web: { server: 'src/server.ts' } },
          files: ['server.zip', 'manifest.json'],
          sdk: SDK,
          commit: 'c0ffee',
          message: 'first',
        },
      });
      assert.strictEqual(created.status, 201);
      const { deployment, uploads } = (yield* json(created)) as {
        deployment: { id: string; status: string; actor: string; commit: string; manifest: { web: object } };
        uploads: Record<string, unknown>;
      };
      assert.strictEqual(deployment.status, 'awaiting_upload');
      assert.strictEqual(deployment.actor, 'bob');
      assert.deepStrictEqual(Object.keys(uploads).toSorted(), ['manifest.json', 'server.zip']);
      assert.deepStrictEqual(deployment.manifest.web, {
        server: 'src/server.ts',
        spa: true,
        serverRoutes: ['/api/'],
        timeoutSeconds: 30,
        concurrency: 64,
        compute: 'auto',
        memoryMb: 1024,
      });

      const started = yield* request(`/v1/deployments/${deployment.id}/start`, {
        method: 'POST',
        headers: bob,
        json: {},
      });
      assert.strictEqual(started.status, 202);
      assert.strictEqual(((yield* json(started)) as { status: string }).status, 'queued');
      assert.deepStrictEqual(yield* Ref.get(jobs), [{ name: 'deploy', payload: { id: deployment.id } }]);
      const again = yield* request(`/v1/deployments/${deployment.id}/start`, {
        method: 'POST',
        headers: bob,
      });
      assert.deepStrictEqual(yield* json(again), {
        error: { code: 'already_started', message: 'deployment is queued' },
      });

      const stages = (yield* json(yield* request('/v1/apps/shop/stages', { headers: bob }))) as StageItem[];
      assert.deepStrictEqual(
        stages.map((s) => [s.stage, s.status, s.url]),
        [['prod', 'deploying', 'https://shop.example.com']],
      );

      const listed = (yield* json(
        yield* request('/v1/apps/shop/deployments?stage=prod', { headers: bob }),
      )) as Array<{
        id: string;
        events: unknown[];
        manifest?: unknown;
      }>;
      assert.deepStrictEqual(
        listed.map((d) => [d.id, d.events, d.manifest]),
        [[deployment.id, [], undefined]],
      );
      const one = (yield* json(yield* request(`/v1/deployments/${deployment.id}`, { headers: bob }))) as {
        message: string;
      };
      assert.strictEqual(one.message, 'first');
    }),
  );

  it.effect('refuses an email.dailyLimit above the platform’s limits.emailsPerDay', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop] }),
        artifacts: { uploadForms: () => Effect.succeed({}) },
      });
      const bob = yield* signIn('bob');
      const deploy = (email: unknown) =>
        request('/v1/apps/shop/deployments', {
          method: 'POST',
          headers: bob,
          json: { stage: 'prod', manifest: { name: 'shop', email }, sdk: SDK },
        });

      const over = yield* deploy({ dailyLimit: 2001 });
      assert.strictEqual(over.status, 429);
      assert.deepStrictEqual(yield* json(over), {
        error: {
          code: 'limit',
          message:
            "email.dailyLimit is 2001, above the platform's ceiling of 2000 recipients a day (limits.emailsPerDay in platform.config.ts)",
        },
      });
      assert.strictEqual((yield* deploy({ dailyLimit: 2000 })).status, 201);
      // `email: true` takes the default limit.
      const created = yield* deploy(true);
      assert.strictEqual(created.status, 201);
      assert.deepStrictEqual(
        ((yield* json(created)) as { deployment: { manifest: { email: unknown } } }).deployment.manifest
          .email,
        { dailyLimit: 200 },
      );
    }),
  );

  it.effect('destroys stages: prod only when confirmed, 200 when nothing is left', () =>
    Effect.gen(function* () {
      const jobs = yield* Ref.make<ReadonlyArray<{ name: string; payload: unknown }>>([]);
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop], stages: [prodStage()] }),
        jobs,
      });
      const bob = yield* signIn('bob');

      const unconfirmed = yield* request('/v1/apps/shop/stages/prod', { method: 'DELETE', headers: bob });
      assert.deepStrictEqual(yield* json(unconfirmed), {
        error: { code: 'bad_request', message: 'destroying prod needs ?confirm=shop' },
      });

      const destroying = yield* request('/v1/apps/shop/stages/prod?confirm=shop', {
        method: 'DELETE',
        headers: bob,
      });
      assert.strictEqual(destroying.status, 202);
      assert.deepStrictEqual(yield* json(destroying), { status: 'destroying' });
      assert.deepStrictEqual(yield* Ref.get(jobs), [
        { name: 'destroy', payload: { app: 'shop', stage: 'prod' } },
      ]);

      const nothing = yield* request('/v1/apps/shop/stages/pr-4', { method: 'DELETE', headers: bob });
      assert.strictEqual(nothing.status, 200);
      assert.deepStrictEqual(yield* json(nothing), { status: 'destroyed' });
    }),
  );

  it.effect('lists stages without their routes', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [prodStage({ emailPaused: true, emailChangedAt: '2026-11-02T00:00:00.000Z' })],
        }),
      });
      const [stage] = (yield* json(
        yield* request('/v1/apps/shop/stages', { headers: yield* signIn('bob') }),
      )) as Array<Record<string, unknown>>;
      assert.deepStrictEqual(Object.keys(stage ?? {}).toSorted(), [
        'app',
        'createdAt',
        'currentDeployment',
        'host',
        'preview',
        'stage',
        'status',
        'updatedAt',
        'url',
      ]);
    }),
  );

  it.effect('shows a deployment’s pin to its deploy’s caller alone', () =>
    Effect.gen(function* () {
      const pinned = { ...liveDeployment(), pin: 'd1.1700000000.internal.lambda-url.example.sig' };
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop], stages: [prodStage()], deployments: [pinned] }),
      });
      const read = (github: string) =>
        Effect.gen(function* () {
          const res = yield* request('/v1/deployments/d1', { headers: yield* signIn(github) });
          assert.strictEqual(res.status, 200);
          return (yield* json(res)) as Record<string, unknown>;
        });
      assert.strictEqual((yield* read('bob')).pin, pinned.pin);
      // An admin sees the deployment, not its pin.
      assert.notProperty(yield* read('ada'), 'pin');
      const listed = (yield* json(
        yield* request('/v1/apps/shop/deployments', { headers: yield* signIn('bob') }),
      )) as Array<Record<string, unknown>>;
      assert.notProperty(listed[0], 'pin');
      const app = (yield* json(yield* request('/v1/apps/shop', { headers: yield* signIn('bob') }))) as {
        lastDeployment: Record<string, unknown>;
      };
      assert.notProperty(app.lastDeployment, 'pin');
    }),
  );

  it.effect('serves a deployment recorded with long-running services, without them', () =>
    Effect.gen(function* () {
      // Its manifest was stored before services were removed in 0.5.0.
      const recorded = liveDeployment({ services: { ais: { entry: 'src/ais.ts' } } } as never);
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop], stages: [prodStage()], deployments: [recorded] }),
      });
      const res = yield* request('/v1/deployments/d1', { headers: yield* signIn('bob') });
      assert.strictEqual(res.status, 200);
      const { manifest } = (yield* json(res)) as { manifest: Record<string, unknown> };
      assert.strictEqual(manifest.name, 'shop');
      assert.notProperty(manifest, 'services');
    }),
  );

  it.effect('rolls back on the worker, answering 409 when it refuses', () =>
    Effect.gen(function* () {
      const calls: Array<[string, unknown]> = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop], stages: [prodStage()] }),
        call: (name, payload) => {
          calls.push([name, payload]);
          const to = (payload as { deploymentId?: string }).deploymentId;
          return to === 'd0' || to === undefined
            ? Effect.succeed({ currentDeployment: 'd0', url: 'https://shop.example.com' })
            : Effect.fail(new WorkerJobFailed({ message: `${to} is already live` }));
        },
      });
      const bob = yield* signIn('bob');
      const ok = yield* request('/v1/apps/shop/stages/prod/rollback', {
        method: 'POST',
        headers: bob,
        json: { deploymentId: 'd0' },
      });
      assert.deepStrictEqual(yield* json(ok), { currentDeployment: 'd0', url: 'https://shop.example.com' });
      const refused = yield* request('/v1/apps/shop/stages/prod/rollback', {
        method: 'POST',
        headers: bob,
        json: { deploymentId: 'd1' },
      });
      assert.strictEqual(refused.status, 409);
      assert.deepStrictEqual(yield* json(refused), {
        error: { code: 'rollback_failed', message: 'd1 is already live' },
      });
      assert.deepStrictEqual(calls[0], ['rollback', { app: 'shop', stage: 'prod', deploymentId: 'd0' }]);
      // No body rolls back to the previous deployment.
      const previous = yield* request('/v1/apps/shop/stages/prod/rollback', { method: 'POST', headers: bob });
      assert.deepStrictEqual(yield* json(previous), {
        currentDeployment: 'd0',
        url: 'https://shop.example.com',
      });
      assert.deepStrictEqual(calls.at(-1), ['rollback', { app: 'shop', stage: 'prod' }]);
    }),
  );
});

describe('observability', () => {
  const line: LogLine = { ts: '2026-11-15T10:00:00.000Z', stream: 'web', message: 'hello' };

  it.effect('streams the log tail as server-sent events, ending with the error that stopped it', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop] }),
        logs: {
          tail: () =>
            Stream.make(line).pipe(
              Stream.concat(
                Stream.fail(
                  new AwsError({
                    code: 'ResourceNotFoundException',
                    message: 'The specified log group does not exist.',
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

  it.effect('reads realtime activity for the live manifest’s namespace', () =>
    Effect.gen(function* () {
      const seen: Array<{ stage: string; realtime: unknown; res: string }> = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [prodStage()],
          deployments: [
            {
              id: 'd1',
              app: 'shop',
              stage: 'prod',
              status: 'succeeded',
              actor: 'bob',
              events: [],
              createdAt: '2026-11-01T00:00:00.000Z',
              manifest: {
                name: 'shop',
                listed: true,
                auth: { enabled: false, required: false, account: false, native: [] },
                flags: {},
                db: false,
                queues: {},
                events: [],
                eventOptions: {},
                crons: {},
                storage: [],
                storageOptions: {},
                secrets: [],
                env: {},
                realtime: { subscribe: 'public', channels: ['board'] },
              },
            },
          ],
        }),
        realtime: {
          stats: (app, stage, realtime, range) =>
            Effect.sync(() => {
              seen.push({ stage, realtime, res: range.res });
              return {
                app,
                stage,
                enabled: true,
                subscribe: 'public' as const,
                channels: ['board'],
                res: range.res,
                totals: { events: 3, publishes: 2, subscribes: 1, errors: 0 },
                points: [],
              };
            }),
        },
      });
      const res = yield* request('/v1/apps/shop/realtime?range=1h', { headers: yield* signIn('bob') });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(((yield* json(res)) as { totals: unknown }).totals, {
        events: 3,
        publishes: 2,
        subscribes: 1,
        errors: 0,
      });
      assert.deepStrictEqual(seen, [
        { stage: 'prod', realtime: { subscribe: 'public', channels: ['board'] }, res: '1m' },
      ]);
    }),
  );

  it.effect('reads custom metrics for a member’s stage', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop], stages: [prodStage()] }),
        telemetry: {
          customMetrics: (app, stage, range) =>
            Effect.succeed({
              app,
              stage,
              res: range.res === '1m' ? ('1h' as const) : range.res,
              metrics: [{ name: 'signups', unit: 'count', count: 2, sum: 5, points: [] }],
            }),
        },
      });
      const res = yield* request('/v1/apps/shop/custom-metrics?range=24h', { headers: yield* signIn('bob') });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(yield* json(res), {
        app: 'shop',
        stage: 'prod',
        res: '1h',
        metrics: [{ name: 'signups', unit: 'count', count: 2, sum: 5, points: [] }],
      });
    }),
  );

  it.effect('shows the edge floor to admins only', () =>
    Effect.gen(function* () {
      const ranges: string[] = [];
      const { request, signIn } = yield* setup({
        edge: {
          stats: (range) =>
            Effect.sync(() => {
              ranges.push(range.res);
              return {
                enabled: true,
                state: { on: true, since: '2026-11-16T10:02:00.000Z', why: 'a flood' },
                limit: 1000,
                threshold: 1000,
                res: range.res,
                totals: { blocked: 4, allowed: 100 },
                points: [],
                samples: [],
              };
            }),
        },
      });
      const admin = yield* request('/v1/admin/edge', { headers: yield* signIn('ada') });
      assert.strictEqual(admin.status, 200);
      const body = (yield* json(admin)) as { totals: unknown; state: unknown };
      assert.deepStrictEqual(body.totals, { blocked: 4, allowed: 100 });
      assert.deepStrictEqual(body.state, { on: true, since: '2026-11-16T10:02:00.000Z', why: 'a flood' });
      // 24 hours by default.
      assert.deepStrictEqual(ranges, ['1h']);
      const member = yield* request('/v1/admin/edge', { headers: yield* signIn('bob') });
      assert.strictEqual(member.status, 403);
    }),
  );

  it.effect('reads rate limit checks for a member’s stage', () =>
    Effect.gen(function* () {
      const seen: Array<{ app: string; stage: string; res: string }> = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop], stages: [prodStage()] }),
        telemetry: {
          limits: (app, stage, range) =>
            Effect.sync(() => {
              seen.push({ app, stage, res: range.res });
              return {
                app,
                stage,
                res: '1h' as const,
                limits: [{ name: 'signups', allowed: 3, denied: 9, points: [] }],
              };
            }),
        },
      });
      const res = yield* request('/v1/apps/shop/limits?stage=pr-4&range=7d', {
        headers: yield* signIn('bob'),
      });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(yield* json(res), {
        app: 'shop',
        stage: 'pr-4',
        res: '1h',
        limits: [{ name: 'signups', allowed: 3, denied: 9, points: [] }],
      });
      assert.deepStrictEqual(seen, [{ app: 'shop', stage: 'pr-4', res: '1h' }]);
      assert.strictEqual((yield* request('/v1/apps/shop/limits')).status, 401);
    }),
  );

  it.effect('reads email for the live manifest’s tenant', () =>
    Effect.gen(function* () {
      const seen: Array<{ stage: string; email: unknown; res: string }> = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [prodStage()],
          deployments: [liveDeployment({ email: { name: 'Shop', dailyLimit: 300 } })],
        }),
        email: {
          stats: (app, stage, email, range) =>
            Effect.sync(() => {
              seen.push({ stage, email, res: range.res });
              return {
                app,
                stage,
                enabled: email !== undefined,
                res: range.res,
                totals: { sends: 4, deliveries: 3, bounces: 1, complaints: 0 },
                points: [],
              };
            }),
        },
      });
      const bob = yield* signIn('bob');
      const res = yield* request('/v1/apps/shop/email?range=7d', { headers: bob });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(((yield* json(res)) as { totals: unknown }).totals, {
        sends: 4,
        deliveries: 3,
        bounces: 1,
        complaints: 0,
      });
      // A stage that was never deployed has no manifest to declare email.
      const preview = yield* request('/v1/apps/shop/email?stage=pr-2', { headers: bob });
      assert.strictEqual(((yield* json(preview)) as { enabled: boolean }).enabled, false);
      assert.deepStrictEqual(seen, [
        { stage: 'prod', email: { name: 'Shop', dailyLimit: 300 }, res: '1h' },
        { stage: 'pr-2', email: undefined, res: '1h' },
      ]);
    }),
  );

  it.effect('prices the servers of stages that run all the time next to the cost history', () =>
    Effect.gen(function* () {
      const estimate = {
        at: '2026-11-16T07:30:00.000Z',
        request: { monthlyUsd: 0.02, coldStartsPerMonth: 100 },
        instance: { monthlyUsd: 2.4, environmentHoursPerMonth: 40 },
        requestsPerMonth: 1000,
        days: 3,
      };
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [
            prodStage({ computeEstimate: estimate }),
            prodStage({ stage: 'pr-4', preview: true, currentDeployment: 'd2' }),
            prodStage({ stage: 'staging', status: 'destroyed', currentDeployment: 'd3' }),
          ],
          deployments: [
            configuredDeployment('d1', { web: { server: 'src/server.ts' } }),
            configuredDeployment('d2', { web: { server: 'src/server.ts' } }, 'pr-4'),
            configuredDeployment('d3', { web: { server: 'src/server.ts' } }, 'staging'),
          ],
        }),
        telemetry: {
          cost: (app) => Effect.succeed({ app, currency: 'USD' as const, days: [], monthToDateUsd: 1.5 }),
        },
      });
      const res = yield* request('/v1/apps/shop/cost', { headers: yield* signIn('bob') });
      assert.deepStrictEqual(yield* json(res), {
        app: 'shop',
        currency: 'USD',
        days: [],
        monthToDateUsd: 1.5,
        // Prod's server, as the route says it runs, with the chooser's estimate; not the
        // preview's (request mode) or the destroyed stage's.
        compute: [{ stage: 'prod', setting: 'auto', compute: 'instance', estimate }],
      });
    }),
  );

  it.effect('lists and triages error groups', () =>
    Effect.gen(function* () {
      const group = {
        fingerprint: 'fp1',
        stage: 'prod',
        name: 'TypeError',
        message: 'x is undefined',
        source: 'http',
        count: 3,
        firstSeen: '2026-11-15T09:00:00.000Z',
        lastSeen: '2026-11-15T10:00:00.000Z',
        status: 'open' as const,
        sample: {},
      };
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop] }),
        telemetry: {
          errors: () => Effect.succeed([group, { ...group, fingerprint: 'fp2', status: 'ignored' as const }]),
          setErrorStatus: (_app, _stage, fingerprint) => Effect.succeed(fingerprint === 'fp1'),
        },
      });
      const bob = yield* signIn('bob');
      const open = (yield* json(
        yield* request('/v1/apps/shop/errors?status=open', { headers: bob }),
      )) as Array<{
        fingerprint: string;
      }>;
      assert.deepStrictEqual(
        open.map((g) => g.fingerprint),
        ['fp1'],
      );
      const resolved = yield* request('/v1/apps/shop/errors/fp1', {
        method: 'PATCH',
        headers: bob,
        json: { status: 'resolved' },
      });
      assert.deepStrictEqual(yield* json(resolved), { status: 'resolved' });
      const missing = yield* request('/v1/apps/shop/errors/nope', {
        method: 'PATCH',
        headers: bob,
        json: { status: 'resolved' },
      });
      assert.strictEqual(missing.status, 404);
    }),
  );
});

describe('logs, traces and Logs Insights', () => {
  it.effect('passes structured filters and checks them before a tail opens', () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop] }),
        logs: {
          search: (options) => Effect.sync(() => (seen.push(options.filters), { lines: [] })),
          tail: () => Stream.empty,
        },
      });
      const bob = yield* signIn('bob');
      const f = encodeURIComponent(JSON.stringify({ levels: ['error'], status: ['5xx'] }));
      const res = yield* request(`/v1/apps/shop/logs?f=${f}`, { headers: bob });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(seen, [{ levels: ['error'], status: ['5xx'] }]);

      const badRoute = encodeURIComponent(JSON.stringify({ routes: ['no-slash'] }));
      const tail = yield* request(`/v1/apps/shop/logs/tail?f=${badRoute}`, { headers: bob });
      assert.strictEqual(tail.status, 400);
      const badStream = encodeURIComponent(JSON.stringify({ streams: ['nope'] }));
      const tail2 = yield* request(`/v1/apps/shop/logs/tail?f=${badStream}`, { headers: bob });
      assert.deepStrictEqual(yield* json(tail2), {
        error: { code: 'bad_request', message: 'stream must be web, worker or browser' },
      });
    }),
  );

  it.effect('reads context lines around a line, 50 each side unless asked', () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop] }),
        logs: {
          context: ({ app: _a, ...options }) =>
            Effect.sync(() => (seen.push(options), { lines: [], anchor: 0 })),
        },
      });
      const bob = yield* signIn('bob');
      const ok = yield* request('/v1/apps/shop/logs/context?stream=web&ts=1794823200000', { headers: bob });
      assert.strictEqual(ok.status, 200);
      yield* request(
        '/v1/apps/shop/logs/context?stage=pr-1&stream=worker&ts=2026-11-16T10:00:00Z&before=0&after=200',
        {
          headers: bob,
        },
      );
      assert.deepStrictEqual(seen, [
        { stage: 'prod', stream: 'web', ts: 1794823200000, before: 50, after: 50 },
        { stage: 'pr-1', stream: 'worker', ts: Date.parse('2026-11-16T10:00:00Z'), before: 0, after: 200 },
      ]);
      const badTs = yield* request('/v1/apps/shop/logs/context?stream=web&ts=yesterday', { headers: bob });
      assert.strictEqual(badTs.status, 400);
      const tooMany = yield* request('/v1/apps/shop/logs/context?stream=web&ts=1&after=201', {
        headers: bob,
      });
      assert.deepStrictEqual(yield* json(tooMany), {
        error: { code: 'bad_request', message: 'before and after count lines, up to 200' },
      });
    }),
  );

  it.effect('runs Logs Insights on the stage the request names, over the last hour by default', () =>
    Effect.gen(function* () {
      const seen: Array<{ stage: string; query: string; span: number }> = [];
      const ops: SeedApp = { ...shop, name: 'ops', repo: 'ada/ops', owners: ['ada'], createdBy: 'ada' };
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop, ops] }),
        logs: {
          insights: ({ stage, query, from, to }) =>
            Effect.sync(() => {
              seen.push({ stage, query, span: to - from });
              return {
                columns: ['n'],
                rows: [['1']],
                recordsMatched: 1,
                recordsScanned: 1,
                bytesScanned: 10,
              };
            }),
        },
      });
      const bob = yield* signIn('bob');
      const res = yield* request('/v1/apps/shop/insights', {
        method: 'POST',
        headers: bob,
        json: { stage: 'pr-1', query: 'stats count(*) as n' },
      });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(yield* json(res), {
        columns: ['n'],
        rows: [['1']],
        recordsMatched: 1,
        recordsScanned: 1,
        bytesScanned: 10,
      });
      assert.deepStrictEqual(seen, [{ stage: 'pr-1', query: 'stats count(*) as n', span: 3_600_000 }]);
      // Members only read their apps' logs.
      const other = yield* request('/v1/apps/ops/insights', {
        method: 'POST',
        headers: bob,
        json: { query: 'fields @message' },
      });
      assert.strictEqual(other.status, 404);
    }),
  );

  it.effect('lists traces and an error’s occurrences for the range', () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [shop] }),
        logs: {
          traces: ({ filters, limit, from, to }) =>
            Effect.sync(
              () => (seen.push({ filters, limit, span: to - from }), { traces: [], truncated: false }),
            ),
          errorOccurrences: ({ fingerprint, from, to }) =>
            Effect.sync(
              () => (
                seen.push({ fingerprint, span: to - from }),
                { res: '1h' as const, timestamps: [], counts: [], revs: [] }
              ),
            ),
        },
      });
      const bob = yield* signIn('bob');
      const f = encodeURIComponent(JSON.stringify({ outcome: 'error', minMs: 500 }));
      assert.strictEqual(
        (yield* request(`/v1/apps/shop/traces?range=1h&f=${f}&limit=50`, { headers: bob })).status,
        200,
      );
      assert.strictEqual(
        (yield* request('/v1/apps/shop/errors/0a1b2c3d/occurrences', { headers: bob })).status,
        200,
      );
      assert.deepStrictEqual(seen, [
        { filters: { outcome: 'error', minMs: 500 }, limit: 50, span: 3_600_000 },
        { fingerprint: '0a1b2c3d', span: 7 * 86_400_000 },
      ]);
    }),
  );
});

describe('manage', () => {
  it.effect('lists secrets against the live manifest and sets them', () =>
    Effect.gen(function* () {
      const set: Array<[string, string, string | undefined]> = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [prodStage()],
          deployments: [
            {
              id: 'd1',
              app: 'shop',
              stage: 'prod',
              status: 'succeeded',
              actor: 'bob',
              events: [],
              createdAt: '2026-11-01T00:00:00.000Z',
              manifest: {
                name: 'shop',
                listed: true,
                auth: { enabled: false, required: false, account: false, native: [] },
                flags: {},
                db: false,
                queues: {},
                events: [],
                eventOptions: {},
                crons: {},
                storage: [],
                storageOptions: {},
                secrets: ['STRIPE_KEY', 'MAIL_KEY'],
                env: {},
              },
            },
          ],
        }),
        secrets: {
          list: () => Effect.succeed([{ name: 'STRIPE_KEY', scope: 'shared' as const }]),
          put: (_app, name, _value, stage) =>
            Effect.sync(() => {
              set.push([name, _value, stage]);
            }),
        },
      });
      const bob = yield* signIn('bob');
      assert.deepStrictEqual(yield* json(yield* request('/v1/apps/shop/secrets', { headers: bob })), {
        secrets: [{ name: 'STRIPE_KEY', scope: 'shared' }],
        declared: ['STRIPE_KEY', 'MAIL_KEY'],
        missing: ['MAIL_KEY'],
      });

      const put = yield* request('/v1/apps/shop/secrets/MAIL_KEY?scope=shared', {
        method: 'PUT',
        headers: bob,
        json: { value: 's3cret' },
      });
      assert.strictEqual(put.status, 204);
      const staged = yield* request('/v1/apps/shop/secrets/MAIL_KEY?stage=pr-2', {
        method: 'PUT',
        headers: bob,
        json: { value: 'x' },
      });
      assert.strictEqual(staged.status, 204);
      assert.deepStrictEqual(set, [
        ['MAIL_KEY', 's3cret', undefined],
        ['MAIL_KEY', 'x', 'pr-2'],
      ]);

      const badName = yield* request('/v1/apps/shop/secrets/mail-key', {
        method: 'PUT',
        headers: bob,
        json: { value: 'x' },
      });
      assert.strictEqual(badName.status, 400);

      const cron = yield* request('/v1/apps/shop/crons/nightly/run', { method: 'POST', headers: bob });
      assert.deepStrictEqual(yield* json(cron), {
        error: { code: 'not_found', message: 'cron nightly on prod not found' },
      });
    }),
  );

  it.effect('runs an invoke handler for owners and admins, as `Jobs.invoke` does, and records who', () =>
    Effect.gen(function* () {
      const invoked: Array<[string, string, unknown]> = [];
      const ops: SeedApp = { ...shop, name: 'ops', repo: 'ada/ops', owners: ['ada'], createdBy: 'ada' };
      const worker = liveDeployment({
        worker: { entry: 'src/worker.ts', timeoutSeconds: 60, memoryMb: 512 },
      });
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop, ops],
          stages: [prodStage(), prodStage({ stage: 'pr-3', currentDeployment: 'd2' })],
          deployments: [worker, { ...liveDeployment(), id: 'd2', stage: 'pr-3' }],
        }),
        queues: {
          invokeJob: (app, stage, job) => Effect.sync(() => void invoked.push([app, stage, job])),
        },
      });
      const bob = yield* signIn('bob');
      const invoke = (path: string, headers: Record<string, string>, payload?: unknown) =>
        request(`/v1/apps/shop/jobs/${path}`, {
          method: 'POST',
          headers,
          json: payload === undefined ? {} : { payload },
        });

      const ran = yield* invoke('import/invoke', bob, { store: 'exports', key: 'a.json' });
      assert.strictEqual(ran.status, 202);
      const body = (yield* json(ran)) as { invoked: string; stage: string; trace: string; bytes: number };
      assert.strictEqual(body.invoked, 'import');
      assert.strictEqual(body.stage, 'prod');
      assert.match(body.trace, /^[0-9a-f]{32}$/);
      // Exactly the envelope `Jobs.invoke` sends, with the run's trace.
      const job = invokePayload('import', { store: 'exports', key: 'a.json' }, body.trace);
      assert.deepStrictEqual(invoked, [['shop', 'prod', job]]);
      assert.strictEqual(body.bytes, jobPayloadBytes(job));

      // No payload, as `Jobs.invoke(name, undefined)`.
      yield* invoke('update-webhooks/invoke', bob);
      const bare = invoked[1]?.[2] as InvokePayload;
      assert.deepStrictEqual(bare, invokePayload('update-webhooks', undefined, bare.trace ?? ''));

      const refusal = (res: Response) =>
        json(res) as Effect.Effect<{ error: { code: string; message: string } }>;
      // A stage whose live deployment has no worker, a name no handler could have, a payload too big.
      const noWorker = yield* request('/v1/apps/shop/jobs/import/invoke?stage=pr-3', {
        method: 'POST',
        headers: bob,
        json: {},
      });
      assert.strictEqual(noWorker.status, 404);
      assert.match((yield* refusal(noWorker)).error.message, /^shop\/pr-3 has no worker/);
      assert.strictEqual((yield* invoke('a%2Fb/invoke', bob)).status, 400);
      const big = yield* invoke('import/invoke', bob, 'x'.repeat(241 * 1024));
      assert.strictEqual(big.status, 400);
      assert.deepStrictEqual((yield* refusal(big)).error, {
        code: 'payload_too_large',
        message:
          'the job is 242 KB of JSON as the worker gets it, and a job is at most 240 KB: put a large payload in a store and pass its key',
      });
      assert.strictEqual(invoked.length, 2);

      // Members' tools: no CI tokens, and no one who doesn't own the app (admins do).
      const ci = bearer(
        yield* ciToken({
          repository: 'bob/shop',
          repository_owner: 'bob',
          ref: 'refs/heads/main',
          event_name: 'push',
        }),
      );
      assert.strictEqual((yield* invoke('import/invoke', ci)).status, 403);
      const notOwner = yield* request('/v1/apps/ops/jobs/import/invoke', {
        method: 'POST',
        headers: bob,
        json: {},
      });
      assert.strictEqual(notOwner.status, 404);
      assert.strictEqual((yield* invoke('import/invoke', yield* signIn('ada'))).status, 202);

      // The platform's logs are the record of who ran what.
      const records = telemetry.events
        .filter((e) => e.t === 'log' && e.msg === 'invoked a job')
        .map((e) => e as unknown as Record<string, unknown>);
      assert.deepStrictEqual(
        records.map((r) => [r.app, r.stage, r.job, r.actor]),
        [
          ['shop', 'prod', 'import', 'bob'],
          ['shop', 'prod', 'update-webhooks', 'bob'],
          ['shop', 'prod', 'import', 'ada'],
        ],
      );
      assert.strictEqual(records[0]?.trace, body.trace);
      assert.strictEqual(records[0]?.bytes, body.bytes);
    }),
  );

  it.effect('manages the suppression list and resumes sending on stages that send email', () =>
    Effect.gen(function* () {
      const calls: Array<[string, ...unknown[]]> = [];
      const options = (manifest: Partial<ResolvedManifest>): TestServices => ({
        store: memoryStore({ apps: [shop], stages: [prodStage()], deployments: [liveDeployment(manifest)] }),
        email: {
          suppressed: (_app, stage, next) =>
            Effect.sync(() => {
              calls.push(['suppressed', stage, next]);
              return {
                items: [{ address: 'a@x.com', reason: 'bounce' as const, since: '2026-11-14T00:00:00.000Z' }],
                next: 'tok-2',
              };
            }),
          unsuppress: (_app, stage, address) =>
            Effect.sync(() => {
              calls.push(['unsuppress', stage, address]);
            }),
          resume: (_app, stage) =>
            stage === 'prod'
              ? Effect.succeed({ status: 'enabled' as const })
              : Effect.fail(new Conflict({ code: 'paused_by_aws', message: 'AWS paused sending' })),
        },
      });

      const without = yield* setup(options({}));
      const off = yield* without.request('/v1/apps/shop/email/suppressed', {
        headers: yield* without.signIn('bob'),
      });
      assert.strictEqual(off.status, 404);
      assert.deepStrictEqual(yield* json(off), {
        error: {
          code: 'not_found',
          message: "shop/prod doesn't send email: its live deployment declares no `email` in plat.config.ts",
        },
      });

      const { request, signIn } = yield* setup(options({ email: { dailyLimit: 200 } }));
      const bob = yield* signIn('bob');
      const page = yield* request('/v1/apps/shop/email/suppressed?next=tok-1', { headers: bob });
      assert.deepStrictEqual(yield* json(page), {
        items: [{ address: 'a@x.com', reason: 'bounce', since: '2026-11-14T00:00:00.000Z' }],
        next: 'tok-2',
      });
      const removed = yield* request('/v1/apps/shop/email/suppressed/a%40x.com', {
        method: 'DELETE',
        headers: bob,
      });
      assert.strictEqual(removed.status, 204);
      const invalid = yield* request('/v1/apps/shop/email/suppressed/not-an-address', {
        method: 'DELETE',
        headers: bob,
      });
      assert.deepStrictEqual(yield* json(invalid), {
        error: { code: 'bad_request', message: '"not-an-address" is not an email address' },
      });
      const resumed = yield* request('/v1/apps/shop/email/resume', { method: 'POST', headers: bob });
      assert.deepStrictEqual(yield* json(resumed), { status: 'enabled' });
      assert.deepStrictEqual(calls, [
        ['suppressed', 'prod', 'tok-1'],
        ['unsuppress', 'prod', 'a@x.com'],
      ]);

      // Previews have no live deployment here, so they don't send email.
      const preview = yield* request('/v1/apps/shop/email/resume?stage=pr-2', {
        method: 'POST',
        headers: bob,
      });
      assert.strictEqual(preview.status, 404);
    }),
  );

  it.effect('answers 409 when only AWS can resume a stage’s email', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [prodStage()],
          deployments: [liveDeployment({ email: { dailyLimit: 200 } })],
        }),
        email: {
          resume: () => Effect.fail(new Conflict({ code: 'paused_by_aws', message: 'AWS paused sending' })),
        },
      });
      const res = yield* request('/v1/apps/shop/email/resume', {
        method: 'POST',
        headers: yield* signIn('bob'),
      });
      assert.strictEqual(res.status, 409);
      assert.deepStrictEqual(yield* json(res), {
        error: { code: 'paused_by_aws', message: 'AWS paused sending' },
      });
    }),
  );

  it.effect('lists stores with the public ones, and browses each where its files are', () =>
    Effect.gen(function* () {
      const asked: Array<{ store: string; public: boolean }> = [];
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [prodStage()],
          deployments: [
            {
              id: 'd1',
              app: 'shop',
              stage: 'prod',
              status: 'succeeded',
              actor: 'bob',
              events: [],
              createdAt: '2026-11-01T00:00:00.000Z',
              manifest: parseManifestSync({
                name: 'shop',
                storage: { uploads: {}, snapshots: { public: true } },
              }),
            },
          ],
        }),
        data: {
          storage: (o) =>
            Effect.sync(() => {
              asked.push({ store: o.store, public: o.public });
              return { objects: [] };
            }),
          downloadUrl: (o) =>
            Effect.succeed(`https://s3.example/${o.public ? 'public' : 'private'}/${o.key}`),
        },
      });
      const bob = yield* signIn('bob');
      assert.deepStrictEqual(yield* json(yield* request('/v1/apps/shop/storage', { headers: bob })), {
        stores: ['uploads', 'snapshots'],
        public: ['snapshots'],
      });
      yield* request('/v1/apps/shop/storage?store=snapshots', { headers: bob });
      yield* request('/v1/apps/shop/storage?store=uploads', { headers: bob });
      assert.deepStrictEqual(asked, [
        { store: 'snapshots', public: true },
        { store: 'uploads', public: false },
      ]);
      assert.deepStrictEqual(
        yield* json(yield* request('/v1/apps/shop/storage/url?store=snapshots&key=a.json', { headers: bob })),
        { url: 'https://s3.example/public/a.json' },
      );
    }),
  );
});

describe('app summary', () => {
  it.effect('carries the parts each live stage declares, and the list carries prod’s alone', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({
          apps: [shop],
          stages: [
            prodStage(),
            prodStage({ stage: 'pr-1', preview: true, currentDeployment: 'd2' }),
            prodStage({ stage: 'pr-2', preview: true, status: 'destroyed', currentDeployment: 'd3' }),
          ],
          deployments: [
            liveDeployment({ db: true }),
            configuredDeployment(
              'd2',
              { web: { server: 'src/server.ts' }, crons: { digest: '0 7 * * *' } },
              'pr-1',
            ),
            configuredDeployment('d3', { web: { server: 'src/server.ts' }, db: true }, 'pr-2'),
          ],
        }),
      });
      const bob = yield* signIn('bob');
      const one = (yield* json(yield* request('/v1/apps/shop', { headers: bob }))) as AppSummary;
      assert.deepStrictEqual(one.features, { prod: ['db'], 'pr-1': ['jobs'] });
      const all = (yield* json(yield* request('/v1/apps', { headers: bob }))) as AppSummary[];
      assert.deepStrictEqual(all[0]?.features, { prod: ['db'] });
    }),
  );
});
