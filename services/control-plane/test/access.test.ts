import { createHmac } from 'node:crypto';
import { assert, describe, it } from '@effect/vitest';
import { type AppAccess, type RouteRecord, signAccessGrant } from '@ericminassian/platform-core';
import { AppName, type CiPrincipal, StageName } from '@ericminassian/platform-core/platform-api';
import type { SetStageAccessInput } from '@ericminassian/platform-engine';
import { Clock, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { accessKeyFor, membersFingerprint } from '../src/access.ts';
import { canOpenStage } from '../src/authz.ts';
import type { StageItem } from '../src/records.ts';
import {
  api,
  apiTest,
  githubApp,
  memoryState,
  platform,
  refusal,
  type SeedApp,
  shop,
  type TestServices,
  testServices,
} from './support.ts';

const route = (stage: string, over: Partial<RouteRecord> = {}): RouteRecord => ({
  v: 1,
  app: 'shop',
  stage,
  d: `d-${stage}`,
  s: `shop/${stage}/d-${stage}`,
  spa: 1,
  ...over,
});

const stageOf = (stage: string, over: Partial<StageItem> = {}): StageItem => ({
  app: 'shop',
  stage,
  host: stage === 'prod' ? 'shop.example.com' : `shop--${stage}.example.com`,
  url: stage === 'prod' ? 'https://shop.example.com' : `https://shop--${stage}.example.com`,
  status: 'active',
  preview: stage !== 'prod',
  currentDeployment: `d-${stage}`,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  route: route(stage),
  ...over,
});

const json = (res: Response) => Effect.promise(() => res.json());
const text = (res: Response) => Effect.promise(() => res.text());
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** The API on test services, with platform tokens and console sessions for members. */
const setup = (options: TestServices = {}) =>
  Effect.gen(function* () {
    const request = yield* api(
      testServices({ settings: { githubApp: Effect.succeedSome(githubApp) }, ...options }),
    );
    const signIn = Effect.fnUntraced(function* (github: string) {
      const res = yield* request('/v1/auth/cli', { method: 'POST', json: { githubToken: github } });
      return bearer(((yield* json(res)) as { token: string }).token);
    });
    /** A console session's cookie, through GitHub sign-in (the mock GitHub takes the code as the login). */
    const consoleSession = Effect.fnUntraced(function* (github: string) {
      const login = yield* request('/auth/github/login');
      const state = new URL(login.headers.get('location') ?? '').searchParams.get('state');
      const flow = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const callback = yield* request(`/auth/github/callback?state=${state}&code=${github}`, {
        headers: { cookie: flow },
      });
      const session = callback.headers
        .getSetCookie()
        .find((c) => c.startsWith('__plat_console='))
        ?.split(';')[0];
      return { cookie: session ?? '' };
    });
    return { request, signIn, consoleSession };
  });

const put = (headers: Record<string, string>, access: AppAccess) =>
  ({ method: 'PUT', headers, json: access }) as const;

/** The API's handlers on test services, each member's client by login. */
const handlers = (options: TestServices = {}) => Effect.map(apiTest(testServices(options)), ({ as }) => as);

const shopAccess = (payload: AppAccess) => ({ params: { app: AppName.make('shop') }, payload });

describe('access', () => {
  it.effect(
    'reads a policy as written: logins as the platform spells them, addresses lowercased, each once',
    () =>
      Effect.gen(function* () {
        const store = memoryState({ apps: [shop], stages: [stageOf('prod'), stageOf('pr-1')] });
        const { request, signIn } = yield* setup({ store });
        const bob = yield* signIn('bob');
        const set = yield* request(
          '/v1/apps/shop/access',
          put(bob, {
            protect: 'previews',
            members: ['ADA', 'ada'],
            emails: [' Friend@Example.com ', '@team.example', 'friend@example.com'],
          }),
        );
        assert.strictEqual(set.status, 200);
        assert.deepStrictEqual(yield* json(set), {
          protect: 'previews',
          members: ['ada'],
          emails: ['friend@example.com', '@team.example'],
        });
        const bad = yield* request(
          '/v1/apps/shop/access',
          put(bob, { protect: 'all', members: [], emails: ['nope'] }),
        );
        assert.strictEqual(bad.status, 400);
      }),
  );

  it.effect('protects the stages a policy names, at once, and only to platform members', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00.000Z'));
      const writes: SetStageAccessInput[] = [];
      const store = memoryState({ apps: [shop], stages: [stageOf('prod'), stageOf('pr-1')] });
      const bob = (yield* handlers({ store, routeWrites: writes }))('bob');
      const policy: AppAccess = {
        protect: 'previews',
        members: ['ada'],
        emails: ['friend@example.com', '@team.example'],
      };
      assert.deepStrictEqual(yield* bob.apps.setAccess(shopAccess(policy)), policy);
      // Only the preview's route gets a key; prod stays open.
      assert.deepStrictEqual(
        writes.map((w) => [w.stage, typeof w.accessKey]),
        [['pr-1', 'string']],
      );
      const summary = yield* bob.apps.get({ params: { app: AppName.make('shop') } });
      assert.deepStrictEqual(summary.app.access?.protect, 'previews');
      assert.notProperty(summary.app, 'accessEpoch');

      // The same policy again changes nothing; another one gives every protected stage a new key.
      yield* bob.apps.setAccess(shopAccess(policy));
      assert.strictEqual(writes.length, 1);
      const first = writes[0]?.accessKey;
      yield* TestClock.adjust('1 minute');
      yield* bob.apps.setAccess(shopAccess({ protect: 'all', members: [], emails: [] }));
      const { events } = yield* bob.changes.activity({
        params: { app: AppName.make('shop') },
        query: { group: 'access' },
      });
      assert.deepStrictEqual(
        events.map((e) => [e.kind, e.actor, e.changes?.find((c) => c.path === 'protect')]),
        [
          ['access.update', 'bob', { path: 'protect', before: 'previews', after: 'all' }],
          ['access.update', 'bob', { path: 'protect', before: 'none', after: 'previews' }],
        ],
      );
      assert.deepStrictEqual(
        writes
          .slice(1)
          .map((w) => w.stage)
          .toSorted(),
        ['pr-1', 'prod'],
      );
      assert.notStrictEqual(writes.find((w, i) => i > 0 && w.stage === 'pr-1')?.accessKey, first);

      assert.deepStrictEqual(
        yield* refusal(bob.apps.setAccess(shopAccess({ protect: 'all', members: ['mallory'], emails: [] }))),
        ['BadRequest', 'not_a_platform_member'],
      );
    }),
  );

  it.effect('refuses to close the console’s app', () =>
    Effect.gen(function* () {
      const ada = (yield* handlers({
        store: memoryState({ apps: [{ ...shop, name: 'platform', owners: ['ada'] }] }),
      }))('ada');
      assert.deepStrictEqual(
        yield* refusal(
          ada.apps.setAccess({
            params: { app: AppName.make('platform') },
            payload: { protect: 'all', members: [], emails: [] },
          }),
        ),
        ['Forbidden', 'console'],
      );
    }),
  );

  it.effect('skips a stage a deploy has, and new keys follow someone leaving the org or a move', () =>
    Effect.gen(function* () {
      const writes: SetStageAccessInput[] = [];
      const store = memoryState({
        apps: [shop],
        stages: [stageOf('prod'), stageOf('pr-1', { routePending: 'd-next' })],
      });
      const cy = {
        settings: {
          platform: {
            ...platform,
            members: [...platform.members, { github: 'cy', role: 'member' as const }],
          },
        },
      };
      const bob = (yield* handlers({ store, routeWrites: writes, ...cy }))('bob');
      yield* bob.apps.setAccess(shopAccess({ protect: 'all', members: [], emails: [] }));
      // pr-1's deploy converges it once it's done.
      assert.deepStrictEqual(
        writes.map((w) => w.stage),
        ['prod'],
      );

      // Someone leaving the org ends cookies for its protected stages.
      yield* bob.orgs.setMember({ params: { org: 'bob', github: 'cy' }, payload: { role: 'member' } });
      const before = writes.length;
      yield* bob.orgs.removeMember({ params: { org: 'bob', github: 'cy' } });
      assert.deepStrictEqual(
        writes.slice(before).map((w) => w.stage),
        ['prod'],
      );
      assert.notStrictEqual(writes.at(-1)?.accessKey, writes[0]?.accessKey);

      // So does moving the app to another org.
      yield* bob.orgs.create({ payload: { name: 'team' } });
      const moved = writes.length;
      yield* bob.apps.update({ params: { app: AppName.make('shop') }, payload: { org: 'team' } });
      assert.deepStrictEqual(
        writes.slice(moved).map((w) => w.stage),
        ['prod'],
      );
    }),
  );

  describe('access tokens', () => {
    const shopApp = { params: { app: AppName.make('shop') } };
    const tokenFor = (stage: string, seconds?: number) => ({
      ...shopApp,
      query: { stage: StageName.make(stage) },
      payload: seconds === undefined ? {} : { seconds },
    });
    /** What the router checks a cookie against (cloudfront-function.ts `signed`). */
    const cookieOf = (key: string | null | undefined, exp: number) =>
      `${exp}.${createHmac('sha256', key ?? '')
        .update(`c.${exp}`)
        .digest('base64url')}`;

    it.effect('signs the cookie the router checks, with the key the stage’s route carries', () =>
      Effect.gen(function* () {
        const writes: SetStageAccessInput[] = [];
        const store = memoryState({ apps: [shop], stages: [stageOf('prod'), stageOf('pr-1')] });
        const bob = (yield* handlers({ store, routeWrites: writes }))('bob');
        assert.deepStrictEqual(yield* refusal(bob.stages.createAccessToken(tokenFor('prod'))), [
          'Conflict',
          'not_protected',
        ]);

        yield* bob.apps.setAccess(shopAccess({ protect: 'previews', members: [], emails: [] }));
        const key = writes.find((w) => w.stage === 'pr-1')?.accessKey;
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const token = yield* bob.stages.createAccessToken(tokenFor('pr-1', 600));
        assert.deepStrictEqual(token, {
          app: 'shop',
          stage: 'pr-1',
          url: 'https://shop--pr-1.example.com',
          cookie: `__Host-plat-access=${cookieOf(key, now + 600)}`,
          value: cookieOf(key, now + 600),
          expiresAt: new Date((now + 600) * 1000).toISOString(),
        });
        // An hour unless asked; prod is still open.
        const hour = yield* bob.stages.createAccessToken(tokenFor('pr-1'));
        assert.strictEqual(hour.value, cookieOf(key, now + 3600));
        assert.deepStrictEqual(yield* refusal(bob.stages.createAccessToken(tokenFor('prod'))), [
          'Conflict',
          'not_protected',
        ]);
        assert.deepStrictEqual(yield* refusal(bob.stages.createAccessToken(tokenFor('pr-9'))), [
          'NotFound',
          'not_found',
        ]);
      }),
    );

    it.effect(
      'mints for whoever may deploy the stage, CI included, and only while the route has its key',
      () =>
        Effect.gen(function* () {
          const store = memoryState({
            apps: [{ ...shop, access: { protect: 'all', members: [], emails: [] } }],
            // prod's route carries the key; pr-1's deploy hasn't written it yet.
            stages: [stageOf('prod'), stageOf('pr-1', { routePending: 'd-next' })],
          });
          const as = yield* handlers({
            store,
            settings: {
              platform: {
                ...platform,
                members: [...platform.members, { github: 'cy', role: 'member' as const }],
              },
            },
          });
          yield* as('bob').apps.rotateAccess(shopApp);
          // An admin manages every app.
          yield* as('ada').stages.createAccessToken(tokenFor('prod'));
          assert.deepStrictEqual(yield* refusal(as('cy').stages.createAccessToken(tokenFor('prod'))), [
            'NotFound',
            'not_found',
          ]);
          // A CI run of the app's repo deploys prod from main, so its browser tests may open it.
          const ci = (repository: string, ref = 'refs/heads/main'): CiPrincipal => ({
            kind: 'ci',
            repository,
            repositoryOwner: repository.split('/')[0]!,
            ref,
            eventName: 'push',
          });
          const run = yield* as(ci('bob/shop')).stages.createAccessToken(tokenFor('prod'));
          assert.strictEqual(run.stage, 'prod');
          assert.deepStrictEqual(
            yield* refusal(as(ci('mallory/shop')).stages.createAccessToken(tokenFor('prod'))),
            ['Forbidden', 'forbidden'],
          );
          assert.deepStrictEqual(
            yield* refusal(as(ci('bob/shop', 'refs/heads/topic')).stages.createAccessToken(tokenFor('prod'))),
            ['Forbidden', 'forbidden'],
          );
          assert.deepStrictEqual(yield* refusal(as('bob').stages.createAccessToken(tokenFor('pr-1'))), [
            'Conflict',
            'changed',
          ]);
        }),
    );

    it.effect('rotating gives every protected stage a new key, which ends the tokens signed before', () =>
      Effect.gen(function* () {
        const writes: SetStageAccessInput[] = [];
        const store = memoryState({ apps: [shop], stages: [stageOf('prod'), stageOf('pr-1')] });
        const bob = (yield* handlers({ store, routeWrites: writes }))('bob');
        // Nothing to rotate while every stage is open.
        yield* bob.apps.rotateAccess(shopApp);
        assert.strictEqual(writes.length, 0);

        yield* bob.apps.setAccess(shopAccess({ protect: 'all', members: [], emails: [] }));
        const before = yield* bob.stages.createAccessToken(tokenFor('prod'));
        yield* bob.apps.rotateAccess(shopApp);
        assert.deepStrictEqual(
          writes
            .slice(2)
            .map((w) => w.stage)
            .toSorted(),
          ['pr-1', 'prod'],
        );
        const key = writes.findLast((w) => w.stage === 'prod')?.accessKey;
        assert.notStrictEqual(key, writes.find((w) => w.stage === 'prod')?.accessKey);
        const exp = Number(before.value.split('.')[0]);
        assert.notStrictEqual(before.value, cookieOf(key, exp));
        const after = yield* bob.stages.createAccessToken(tokenFor('prod'));
        assert.strictEqual(after.value, cookieOf(key, exp));
        // The policy is as it was.
        const summary = yield* bob.apps.get(shopApp);
        assert.deepStrictEqual(summary.app.access, { protect: 'all', members: [], emails: [] });
      }),
    );
  });

  describe('signing in at the console', () => {
    const key = 'stage-key';
    const protectedShop: SeedApp = {
      ...shop,
      access: { protect: 'previews', members: [], emails: ['friend@example.com'] },
    };
    const stages = [stageOf('prod'), stageOf('pr-1', { route: route('pr-1', { g: key }) })];
    const to = 'https://shop--pr-1.example.com/notes?x=1';
    const gate = `/access?to=${encodeURIComponent(to)}`;

    it.effect('offers GitHub and email to someone signed in to neither', () =>
      Effect.gen(function* () {
        const { request } = yield* setup({ store: memoryState({ apps: [protectedShop], stages }) });
        const page = yield* request(gate);
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.headers.get('cache-control'), 'no-store');
        const body = yield* text(page);
        assert.include(body, 'shop--pr-1.example.com');
        assert.include(
          body,
          `href="/auth/github/login?redirect=${encodeURIComponent(gate).replace(/&/g, '&#38;')}"`,
        );
        assert.include(body, '/__platform/auth/login?redirect=');
      }),
    );

    it.effect('grants the org’s members, and people the policy names, a way back with the cookie', () =>
      Effect.gen(function* () {
        let user: string | undefined;
        const { request, consoleSession } = yield* setup({
          store: memoryState({ apps: [protectedShop], stages }),
          endUser: () => user,
        });
        const granted = (res: Response) => {
          assert.strictEqual(res.status, 302);
          const back = new URL(res.headers.get('location') ?? '');
          assert.strictEqual(back.origin + back.pathname, 'https://shop--pr-1.example.com/__platform/access');
          assert.strictEqual(back.searchParams.get('to'), '/notes?x=1');
          const [exp = '', sig] = (back.searchParams.get('g') ?? '').split('.');
          assert.strictEqual(
            sig,
            createHmac('sha256', key).update(`g.shop--pr-1.example.com.${exp}`).digest('base64url'),
          );
          assert.isAtMost(Number(exp) - Date.now() / 1000, 121);
        };
        granted(yield* request(gate, { headers: yield* consoleSession('bob') }));
        // An admin manages every app.
        granted(yield* request(gate, { headers: yield* consoleSession('ada') }));
        user = 'friend@example.com';
        granted(yield* request(gate));

        user = 'nobody@example.com';
        const denied = yield* request(gate);
        assert.strictEqual(denied.status, 403);
        const body = yield* text(denied);
        assert.include(body, 'Signed in as nobody@example.com');
        assert.include(body, '/__platform/auth/reauth?redirect=');
      }),
    );

    it.effect('sends people straight on to open stages, and refuses addresses it doesn’t serve', () =>
      Effect.gen(function* () {
        const { request } = yield* setup({ store: memoryState({ apps: [protectedShop], stages }) });
        const open = yield* request(`/access?to=${encodeURIComponent('https://shop.example.com/')}`);
        assert.deepStrictEqual(
          [open.status, open.headers.get('location')],
          [302, 'https://shop.example.com/'],
        );
        for (const target of ['https://evil.example/', 'http://shop--pr-1.example.com/', 'nope', ''])
          assert.strictEqual(
            (yield* request(`/access?to=${encodeURIComponent(target)}`)).status,
            400,
            target,
          );
      }),
    );

    it.effect('signs out of the console’s sessions', () =>
      Effect.gen(function* () {
        const { request } = yield* setup({ store: memoryState({ apps: [protectedShop], stages }) });
        const out = yield* request(`/access/signout?to=${encodeURIComponent(to)}`);
        assert.strictEqual(out.status, 200);
        const cleared = out.headers.getSetCookie().map((c) => c.split('=')[0]);
        assert.sameMembers(cleared, ['__plat_console', '__plat_id', '__plat_rt']);
        assert.include(yield* text(out), 'Sign in again');
      }),
    );
  });

  describe('rules', () => {
    const org = { members: [{ github: 'bob', role: 'owner' as const, addedAt: 'x', addedBy: 'bob' }] };
    const app = { access: { protect: 'all' as const, members: ['Cy'], emails: ['@team.example'] } };
    const member = (github: string, role: 'admin' | 'member' = 'member') =>
      ({ kind: 'member', github, role }) as const;

    it('admits the org’s members, admins, and those the policy names', () => {
      assert.isTrue(canOpenStage({ member: member('BOB') }, app, org));
      assert.isTrue(canOpenStage({ member: member('ada', 'admin') }, app, org));
      assert.isTrue(canOpenStage({ member: member('cy') }, app, org));
      assert.isFalse(canOpenStage({ member: member('dee') }, app, org));
      assert.isTrue(canOpenStage({ email: 'dee@team.example' }, app, org));
      assert.isFalse(canOpenStage({ email: 'dee@example.com' }, app, org));
      assert.isFalse(canOpenStage({}, app, org));
    });

    it('derives a key per stage, which a new epoch or a change to the members replaces', () => {
      const secret = new TextEncoder().encode('secret');
      const fp = membersFingerprint(platform);
      const shopAll = { name: 'shop', access: app.access };
      const prod = accessKeyFor(secret, shopAll, 'prod', fp);
      assert.match(prod ?? '', /^[A-Za-z0-9_-]{43}$/);
      assert.notStrictEqual(accessKeyFor(secret, shopAll, 'pr-1', fp), prod);
      assert.notStrictEqual(accessKeyFor(secret, { ...shopAll, accessEpoch: 1 }, 'prod', fp), prod);
      const fewer = membersFingerprint({ members: platform.members.slice(0, 1) });
      assert.notStrictEqual(accessKeyFor(secret, shopAll, 'prod', fewer), prod);
      assert.strictEqual(accessKeyFor(secret, shopAll, 'prod', fp), prod);
      assert.isNull(
        accessKeyFor(secret, { name: 'shop', access: { ...app.access, protect: 'previews' } }, 'prod', fp),
      );
      assert.isNull(accessKeyFor(secret, { name: 'shop' }, 'pr-1', fp));
    });

    it('signs grants the way the router checks them', async () => {
      const grant = await signAccessGrant('k', 'h.example.com', 1_900_000_000);
      assert.strictEqual(
        grant,
        `1900000000.${createHmac('sha256', 'k').update('g.h.example.com.1900000000').digest('base64url')}`,
      );
    });
  });
});
