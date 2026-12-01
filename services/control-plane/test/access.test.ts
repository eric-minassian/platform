import { createHmac } from 'node:crypto';
import { assert, describe, it } from '@effect/vitest';
import {
  type AppAccess,
  type AppRecord,
  type RouteRecord,
  signAccessGrant,
} from '@ericminassian/platform-core';
import type { SetStageAccessInput } from '@ericminassian/platform-engine';
import { resetPlatform, useTestBindings } from '@ericminassian/platform/testing';
import { Effect } from 'effect';
import { afterEach, beforeEach } from 'vitest';
import { accessKeyFor, membersFingerprint } from '../src/access.ts';
import { canOpenStage } from '../src/authz.ts';
import type { StageItem } from '../src/store.ts';
import {
  api,
  githubApp,
  memoryStore,
  platform,
  type SeedApp,
  type TestServices,
  testServices,
} from './support.ts';

beforeEach(() => useTestBindings({ app: 'platform', stage: 'prod' }));
afterEach(() => resetPlatform());

const shop: SeedApp = {
  name: 'shop',
  repo: 'bob/shop',
  owners: ['bob'],
  createdBy: 'bob',
  createdAt: '2026-11-01T00:00:00.000Z',
};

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

describe('access', () => {
  it.effect('protects the stages a policy names, at once, and keeps the console open', () =>
    Effect.gen(function* () {
      const writes: SetStageAccessInput[] = [];
      const store = memoryStore({ apps: [shop], stages: [stageOf('prod'), stageOf('pr-1')] });
      const { request, signIn } = yield* setup({ store, routeWrites: writes });
      const bob = yield* signIn('bob');

      const set = yield* request(
        '/v1/apps/shop/access',
        put(bob, {
          protect: 'previews',
          members: ['ADA', 'ada'],
          emails: [' Friend@Example.com ', '@team.example'],
        }),
      );
      assert.strictEqual(set.status, 200);
      assert.deepStrictEqual(yield* json(set), {
        protect: 'previews',
        // As platform.config.ts spells them, once each; addresses lowercased.
        members: ['ada'],
        emails: ['friend@example.com', '@team.example'],
      });
      // Only the preview's route gets a key; prod stays open.
      assert.deepStrictEqual(
        writes.map((w) => [w.stage, typeof w.accessKey]),
        [['pr-1', 'string']],
      );
      const summary = (yield* json(yield* request('/v1/apps/shop', { headers: bob }))) as {
        app: AppRecord;
        stages: Array<{ stage: string }>;
      };
      assert.deepStrictEqual(summary.app.access?.protect, 'previews');
      assert.notProperty(summary.app, 'accessEpoch');

      // The same policy again changes nothing; another one gives every protected stage a new key.
      yield* request(
        '/v1/apps/shop/access',
        put(bob, { protect: 'previews', members: ['ada'], emails: ['friend@example.com', '@team.example'] }),
      );
      assert.strictEqual(writes.length, 1);
      const first = writes[0]?.accessKey;
      yield* request('/v1/apps/shop/access', put(bob, { protect: 'all', members: [], emails: [] }));
      assert.deepStrictEqual(
        writes
          .slice(1)
          .map((w) => w.stage)
          .toSorted(),
        ['pr-1', 'prod'],
      );
      assert.notStrictEqual(writes.find((w, i) => i > 0 && w.stage === 'pr-1')?.accessKey, first);

      // Only platform members, and nobody can close the console's own app.
      const stranger = yield* request(
        '/v1/apps/shop/access',
        put(bob, { protect: 'all', members: ['mallory'], emails: [] }),
      );
      assert.strictEqual(stranger.status, 400);
      assert.strictEqual(
        ((yield* json(stranger)) as { error: { code: string } }).error.code,
        'not_a_platform_member',
      );
      const bad = yield* request(
        '/v1/apps/shop/access',
        put(bob, { protect: 'all', members: [], emails: ['nope'] }),
      );
      assert.strictEqual(bad.status, 400);
    }),
  );

  it.effect('refuses to close the console’s app', () =>
    Effect.gen(function* () {
      const { request, signIn } = yield* setup({
        store: memoryStore({ apps: [{ ...shop, name: 'platform', owners: ['ada'] }] }),
      });
      const ada = yield* signIn('ada');
      const res = yield* request(
        '/v1/apps/platform/access',
        put(ada, { protect: 'all', members: [], emails: [] }),
      );
      assert.strictEqual(res.status, 403);
      assert.strictEqual(((yield* json(res)) as { error: { code: string } }).error.code, 'console');
    }),
  );

  it.effect('skips a stage a deploy has, and new keys follow someone leaving the org or a move', () =>
    Effect.gen(function* () {
      const writes: SetStageAccessInput[] = [];
      const store = memoryStore({
        apps: [shop],
        stages: [stageOf('prod'), stageOf('pr-1', { routePending: 'd-next' })],
      });
      const cy = {
        settings: {
          githubApp: Effect.succeedSome(githubApp),
          platform: {
            ...platform,
            members: [...platform.members, { github: 'cy', role: 'member' as const }],
          },
        },
      };
      const { request, signIn } = yield* setup({ store, routeWrites: writes, ...cy });
      const bob = yield* signIn('bob');
      yield* request('/v1/apps/shop/access', put(bob, { protect: 'all', members: [], emails: [] }));
      // pr-1's deploy converges it once it's done.
      assert.deepStrictEqual(
        writes.map((w) => w.stage),
        ['prod'],
      );

      // Someone leaving the org ends cookies for its protected stages.
      yield* request('/v1/orgs/bob/members/cy', { method: 'PUT', headers: bob, json: { role: 'member' } });
      const before = writes.length;
      assert.strictEqual(
        (yield* request('/v1/orgs/bob/members/cy', { method: 'DELETE', headers: bob })).status,
        204,
      );
      assert.deepStrictEqual(
        writes.slice(before).map((w) => w.stage),
        ['prod'],
      );
      assert.notStrictEqual(writes.at(-1)?.accessKey, writes[0]?.accessKey);

      // So does moving the app to another org.
      yield* request('/v1/orgs', { method: 'POST', headers: bob, json: { name: 'team' } });
      const moved = writes.length;
      yield* request('/v1/apps/shop', { method: 'PATCH', headers: bob, json: { org: 'team' } });
      assert.deepStrictEqual(
        writes.slice(moved).map((w) => w.stage),
        ['prod'],
      );
    }),
  );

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
        const { request } = yield* setup({ store: memoryStore({ apps: [protectedShop], stages }) });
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
          store: memoryStore({ apps: [protectedShop], stages }),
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
        const { request } = yield* setup({ store: memoryStore({ apps: [protectedShop], stages }) });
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
        const { request } = yield* setup({ store: memoryStore({ apps: [protectedShop], stages }) });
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
