import type { ApiKey, ChannelNamespace } from '@aws-sdk/client-appsync';
import type { Tag } from '@aws-sdk/client-sesv2';
import { describe, expect, it } from '@effect/vitest';
import {
  hostRecords,
  names,
  type PlatformRuntimeConfig,
  platformNames,
  REALTIME_KVS_KEY,
  type RouteRecord,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { Effect } from 'effect';
import { fixTimestamps } from '../src/compat.ts';
import {
  ensureChannelNamespace,
  ensurePublicApiKey,
  ensureRealtimePlatform,
  namespaceAuthModes,
} from '../src/drivers/appsync.ts';
import { ensureHostRecords } from '../src/drivers/kvs.ts';
import { snapRetention } from '../src/drivers/logs.ts';
import {
  deleteTenant,
  ensureConfigurationSet,
  ensureMessageEvents,
  ensureTenant,
  ensureTenantResources,
} from '../src/drivers/ses.ts';
import { endpointForRevision } from '../src/drivers/web-function.ts';
import { cacheControlFor, contentTypeFor, hostFor, policies, type ResourceRef } from '../src/index.ts';
import {
  deployStage,
  destroyStage,
  reconcileStageEmail,
  rollbackStage,
  staleStaticPrefixes,
} from '../src/stage.ts';
import type { PolicyDocument } from '../src/util.ts';
import { asCommand, fakeAws as testAws, rejection } from './support.ts';

const platform = (over: Partial<PlatformRuntimeConfig> = {}): PlatformRuntimeConfig => ({
  v: 1,
  target: 'aws',
  accountId: '111122223333',
  region: 'us-east-1',
  domain: 'example.com',
  publicScheme: 'https',
  artifactsBucket: 'a',
  sitesBucket: 's',
  storageBucket: 'store',
  stateTable: 'platform',
  telemetryTable: 'platform-telemetry',
  ...over,
});

/** IAM wildcard match: `*` is any run, `?` one character. Actions match case-insensitively. */
const iamMatch = (pattern: string, value: string, flags = '') => {
  const literal = pattern.replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`);
  return new RegExp('^' + literal.replaceAll('*', '.*').replaceAll('?', '.') + '$', flags).test(value);
};

/** Whether an unconditional Allow in `doc` grants `action` on `resource`. */
const allows = (doc: PolicyDocument, action: string, resource: string) =>
  doc.Statement.some(
    (s) =>
      s.Effect === 'Allow' &&
      !s.Condition &&
      [s.Action].flat().some((a) => iamMatch(a, action, 'i')) &&
      [s.Resource ?? []].flat().some((r) => iamMatch(r, resource)),
  );

describe('stage role policy', () => {
  const manifest = parseManifestSync({
    name: 'todo',
    db: true,
    queues: { emails: {} },
    storage: ['uploads'],
    crons: { nightly: '0 3 * * *' },
  });
  const doc = policies.stageRolePolicy({
    app: 'todo',
    stage: 'prod',
    region: 'us-east-1',
    accountId: '111122223333',
    manifest,
    platform: platform(),
  });
  const bySid = Object.fromEntries(doc.Statement.map((s) => [s.Sid ?? '', s] as const));

  it('scopes every grant to this stage', () => {
    expect(bySid.Db?.Resource).toEqual([
      'arn:aws:dynamodb:us-east-1:111122223333:table/todo--prod',
      'arn:aws:dynamodb:us-east-1:111122223333:table/todo--prod/index/*',
    ]);
    expect(bySid.Jobs?.Resource).toBe('arn:aws:sqs:us-east-1:111122223333:todo--prod--*');
    expect(bySid.JobSchedules?.Resource).toBe(
      'arn:aws:scheduler:us-east-1:111122223333:schedule/todo--prod/_*',
    );
    expect(bySid.JobSchedulesRole).toMatchObject({
      Action: 'iam:PassRole',
      Resource: 'arn:aws:iam::111122223333:role/platform/apps/todo--prod',
      Condition: { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } },
    });
    expect(bySid.Events?.Resource).toBe('arn:aws:events:us-east-1:111122223333:event-bus/todo--prod');
    expect(bySid.StorageObjects?.Resource).toEqual(['arn:aws:s3:::store/todo/prod/*']);
    expect(bySid.StorageList?.Condition).toEqual({ StringLike: { 's3:prefix': ['todo/prod/*'] } });
    expect(bySid.InvokeWorker?.Resource).toBe(
      'arn:aws:lambda:us-east-1:111122223333:function:todo--prod--worker',
    );
    expect(bySid.Secrets?.Resource).toContain(
      'arn:aws:ssm:us-east-1:111122223333:parameter/platform/apps/todo/_shared/secrets/*',
    );
  });

  it('adds the public prefix only for public stores', () => {
    const files = policies.stageRolePolicy({
      app: 'atlas',
      stage: 'pr-3',
      region: 'us-east-1',
      accountId: '111122223333',
      manifest: parseManifestSync({ name: 'atlas', storage: { uploads: {}, snapshots: { public: true } } }),
      platform: platform(),
    });
    const sids = Object.fromEntries(files.Statement.map((s) => [s.Sid ?? '', s] as const));
    expect(sids.StorageObjects?.Resource).toEqual([
      'arn:aws:s3:::store/atlas/pr-3/*',
      'arn:aws:s3:::store/_public/atlas/pr-3/*',
    ]);
    expect(sids.StorageList?.Condition).toEqual({
      StringLike: { 's3:prefix': ['atlas/pr-3/*', '_public/atlas/pr-3/*'] },
    });
  });

  it("can't create log groups, so none outlives a destroyed stage", () => {
    const boundary = policies.boundaryPolicy({ region: 'us-east-1', accountId: '1', storageBucket: 'st' });
    for (const d of [doc, boundary]) {
      expect(d.Statement.flatMap((s) => [s.Action].flat())).not.toContain('logs:CreateLogGroup');
    }
    expect(bySid.Logs?.Action).toEqual(['logs:CreateLogStream', 'logs:PutLogEvents']);
  });

  it('lets the SDK and Scheduler invoke the worker and each handler’s own function', () => {
    const own = policies.stageRolePolicy({
      app: 'atlas',
      stage: 'prod',
      region: 'us-east-1',
      accountId: '1',
      manifest: parseManifestSync({
        name: 'atlas',
        queues: { ais: { memoryMb: 256 } },
        events: { 'ship.seen': { memoryMb: 256 } },
        crons: { tick: 'rate(1 minute)', listen: { schedule: 'rate(1 minute)', timeoutSeconds: 90 } },
      }),
      platform: platform(),
    });
    // Queue sends, events' and crons' retries all invoke the function the handler runs in.
    expect(own.Statement.find((x) => x.Sid === 'InvokeWorker')?.Resource).toEqual([
      'arn:aws:lambda:us-east-1:1:function:atlas--prod--worker',
      'arn:aws:lambda:us-east-1:1:function:atlas--prod--worker--queue-ais',
      'arn:aws:lambda:us-east-1:1:function:atlas--prod--worker--event-ship_seen',
      'arn:aws:lambda:us-east-1:1:function:atlas--prod--worker--cron-listen',
    ]);
  });

  it('bounds invokes to stage functions, handlers’ own (hashed ones too) included', () => {
    const boundary = policies.boundaryPolicy({ region: 'us-east-1', accountId: '1', storageBucket: 'st' });
    const fn = (name: string) => `arn:aws:lambda:us-east-1:1:function:${name}`;
    const long = names.handlerFunction('a'.repeat(30), 'b'.repeat(20), 'cron', 'c'.repeat(20));
    for (const name of [
      'atlas--prod--worker',
      names.handlerFunction('atlas', 'prod', 'cron', 'listen'),
      long,
    ]) {
      expect(allows(boundary, 'lambda:InvokeFunction', fn(name)), name).toBe(true);
    }
    expect(long).not.toContain('--worker--');
    expect(allows(boundary, 'lambda:InvokeFunction', fn(platformNames.realtimeAuthorizer))).toBe(false);
  });

  it('omits grants for features the app does not use', () => {
    const minimal = policies.stageRolePolicy({
      app: 'site',
      stage: 'pr-1',
      region: 'us-east-1',
      accountId: '1',
      manifest: parseManifestSync({ name: 'site', web: { static: 'dist' } }),
      platform: platform(),
    });
    const sids = minimal.Statement.map((s) => s.Sid);
    expect(sids).not.toContain('Db');
    expect(sids).not.toContain('Queues');
    expect(sids).not.toContain('StorageObjects');
    expect(sids).not.toContain('InvokeWorker');
  });

  it('trusts Lambda and Scheduler', () => {
    expect(policies.stageTrustPolicy().Statement[0]?.Principal).toEqual({
      Service: ['lambda.amazonaws.com', 'scheduler.amazonaws.com'],
    });
  });

  it('only lets the control plane create roles that carry the boundary', () => {
    const cp = policies.controlPlanePolicy({
      region: 'us-east-1',
      accountId: '1',
      runtime: { artifactsBucket: 'a', sitesBucket: 's', storageBucket: 'st', boundaryPolicyArn: 'arn:b' },
    });
    const create = cp.Statement.find((s) => s.Sid === 'StageRoles');
    expect(create?.Condition).toEqual({ StringEquals: { 'iam:PermissionsBoundary': 'arn:b' } });
    expect(create?.Resource).toBe('arn:aws:iam::1:role/platform/apps/*');
  });

  it("lets the control plane run the edge floor's own web ACL on the router, and nothing else", () => {
    const runtime = { artifactsBucket: 'a', sitesBucket: 's', storageBucket: 'st' };
    const distribution = 'arn:aws:cloudfront::1:distribution/E1';
    const cp = policies.controlPlanePolicy({
      region: 'us-east-1',
      accountId: '1',
      runtime: { ...runtime, distributionArn: distribution },
    });
    const floor = 'arn:aws:wafv2:us-east-1:1:global/webacl/platform-edge-floor/abc';
    for (const action of ['CreateWebACL', 'GetWebACL', 'UpdateWebACL', 'DeleteWebACL', 'GetSampledRequests'])
      expect(allows(cp, `wafv2:${action}`, floor)).toBe(true);
    // Not the stack's old always-on web ACL, nor any other.
    expect(
      allows(cp, 'wafv2:DeleteWebACL', 'arn:aws:wafv2:us-east-1:1:global/webacl/platform-edge/abc'),
    ).toBe(false);
    expect(allows(cp, 'cloudfront:UpdateDistribution', distribution)).toBe(true);
    expect(allows(cp, 'cloudfront:UpdateDistribution', 'arn:aws:cloudfront::1:distribution/E2')).toBe(false);
    expect(allows(cp, 'cloudfront:CreateInvalidation', distribution)).toBe(true);
    expect(
      allows(cp, 'cloudwatch:DescribeAlarms', 'arn:aws:cloudwatch:us-east-1:1:alarm:platform-edge-floor'),
    ).toBe(true);
    expect(
      allows(cp, 'cloudwatch:PutMetricAlarm', 'arn:aws:cloudwatch:us-east-1:1:alarm:platform-edge-floor'),
    ).toBe(false);
    const local = policies.controlPlanePolicy({ region: 'us-east-1', accountId: '1', runtime });
    expect(local.Statement.some((st) => st.Sid?.startsWith('EdgeFloor'))).toBe(false);
  });

  it('lets the control plane create tagged secrets, list and delete them', () => {
    const cp = policies.controlPlanePolicy({
      region: 'us-east-1',
      accountId: '1',
      runtime: { artifactsBucket: 'a', sitesBucket: 's', storageBucket: 'st' },
    });
    const secret = 'arn:aws:ssm:us-east-1:1:parameter/platform/apps/atlas/_shared/secrets/API_KEY';
    // PutParameter with Tags is authorized as both actions.
    for (const action of [
      'ssm:PutParameter',
      'ssm:AddTagsToResource',
      'ssm:GetParametersByPath',
      'ssm:DeleteParameter',
    ]) {
      expect(allows(cp, action, secret), action).toBe(true);
    }
    expect(allows(cp, 'ssm:AddTagsToResource', 'arn:aws:ssm:us-east-1:1:parameter/other/KEY')).toBe(false);
  });
});

describe('static assets', () => {
  it('caches hashed files forever and revalidates the rest', () => {
    expect(cacheControlFor('assets/index-BRmjjcSz.js')).toMatch(/immutable/);
    expect(cacheControlFor('/assets/logo.svg')).toMatch(/immutable/);
    expect(cacheControlFor('chunk.a1b2c3d4.css')).toMatch(/immutable/);
    // Astro's build output: hashes with `-` and `_`, and fonts named by their hash alone.
    expect(cacheControlFor('_astro/Layout.Bx-3kQ_a.css')).toMatch(/immutable/);
    expect(cacheControlFor('_astro/fonts/6e9eb6a43d052e14.woff2')).toMatch(/immutable/);
    expect(cacheControlFor('index.html')).toMatch(/must-revalidate/);
    expect(cacheControlFor('robots.txt')).toMatch(/must-revalidate/);
    expect(cacheControlFor('my-component.js')).toMatch(/must-revalidate/);
  });
  it('knows common content types', () => {
    expect(contentTypeFor('a/b/index.html')).toBe('text/html; charset=utf-8');
    expect(contentTypeFor('x.woff2')).toBe('font/woff2');
    expect(contentTypeFor('unknown.bin')).toBe('application/octet-stream');
  });
});

describe('host entries', () => {
  /** A route store holding `entries`, recording what's put and deleted. */
  function store(entries: Record<string, unknown>) {
    const state = new Map(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)]));
    const put: string[] = [];
    const deleted: string[] = [];
    const handlers: Record<string, (i: Record<string, string>) => unknown> = {
      ListKeysCommand: () => ({ Items: [...state].map(([Key, Value]) => ({ Key, Value })) }),
      DescribeKeyValueStoreCommand: () => ({ ETag: 'e1' }),
      PutKeyCommand: ({ Key, Value }) => {
        state.set(Key!, Value!);
        put.push(Key!);
        return {};
      },
      DeleteKeyCommand: ({ Key }) => {
        state.delete(Key!);
        deleted.push(Key!);
        return {};
      },
    };
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, string> }) =>
        handlers[cmd.constructor.name]!(cmd.input),
    };
    const ctx = testAws((call) => client.send(asCommand(call) as never));
    return { ctx, state, put, deleted };
  }

  const app: RouteRecord = { v: 1, app: 'shop', stage: 'prod', d: 'd1', s: 'shop/prod/d1', spa: 1 };

  it.effect('writes new and changed hosts, deletes removed ones, and leaves everything else alone', () =>
    Effect.gen(function* () {
      const s = store({
        'shop.example.com': app,
        '__platform/realtime': { v: 1, o: 'rt', h: 'http', k: 'key' },
        'example.com': { v: 1, x: 'www.example.com' },
        'www.example.com': { v: 1, a: 'old.example.com' },
        'gone.example.com': { v: 1, a: 'shop.example.com' },
      });
      const changed = yield* s.ctx.run(
        ensureHostRecords('arn:kvs', {
          'example.com': { v: 1, x: 'www.example.com' },
          'www.example.com': { v: 1, a: 'shop.example.com' },
        }),
      );
      expect(changed).toEqual(['www.example.com', 'gone.example.com']);
      expect([s.put, s.deleted]).toEqual([['www.example.com'], ['gone.example.com']]);
      expect(JSON.parse(s.state.get('www.example.com')!)).toEqual({ v: 1, a: 'shop.example.com' });
      expect(s.state.has('shop.example.com') && s.state.has('__platform/realtime')).toBe(true);
      expect(
        yield* s.ctx.run(
          ensureHostRecords('arn:kvs', hostRecords({ 'www.example.com': { app: 'shop' } }, 'example.com')),
        ),
      ).toEqual(['example.com']);
    }),
  );

  it.effect('refuses a host an app already serves under its own name', () =>
    Effect.gen(function* () {
      const s = store({ 'shop.example.com': app });
      expect(
        yield* rejection(
          s.ctx.run(ensureHostRecords('arn:kvs', { 'shop.example.com': { v: 1, x: 'www.example.com' } })),
        ),
      ).toThrow(/already route somewhere else: shop.example.com/);
      expect(s.put).toEqual([]);
    }),
  );
});

describe('misc', () => {
  it('fixes emulator epoch timestamps', () => {
    const fixed = JSON.parse(
      fixTimestamps('{"createdAt":1794686149,"nested":[{"updatedAt":1794686149000}],"n":5}'),
    ) as { createdAt: string; nested: [{ updatedAt: string }]; n: number };
    expect(fixed.createdAt).toBe('2026-11-14T19:55:49.000Z');
    expect(fixed.nested[0].updatedAt).toBe('2026-11-14T19:55:49.000Z');
    expect(fixed.n).toBe(5);
    expect(fixTimestamps('not json')).toBe('not json');
  });
  it('uses <app>.localhost for the local stage', () => {
    expect(hostFor(platform({ target: 'emulator', domain: 'localhost' }), 'todo', 'local')).toBe(
      'todo.localhost',
    );
    expect(hostFor(platform(), 'todo', 'prod')).toBe('todo.example.com');
    expect(hostFor(platform(), 'todo', 'pr-3')).toBe('todo--pr-3.example.com');
  });
  it('snaps log retention to allowed values', () => {
    expect(snapRetention(7)).toBe(7);
    expect(snapRetention(10)).toBe(14);
    expect(snapRetention(99999)).toBe(3653);
  });
});

describe('static garbage collection', () => {
  const p = (d: string) => `shop/prod/${d}/`;

  it('keeps the newest deployments and the new one', () => {
    const all = ['d1', 'd2', 'd3', 'd4', 'd5'].map(p);
    expect(staleStaticPrefixes(all, ['shop/prod/d5'])).toEqual([p('d2'), p('d1')]);
  });

  it('keeps the previously live deployment even when it is older', () => {
    // Rolled back to d1, then deployed d5: edges still on d1's route keep serving it.
    const all = ['d1', 'd2', 'd3', 'd4', 'd5'].map(p);
    expect(staleStaticPrefixes(all, ['shop/prod/d5', 'shop/prod/d1'])).toEqual([p('d2')]);
  });
});

/**
 * In-memory Web Function endpoints, resource policy, route store and sites
 * bucket behind fake clients. Records every command name sent.
 */
function fakeAws(
  opts: { endpoints?: Record<string, string>; route?: RouteRecord; staticFiles?: boolean } = {},
) {
  const calls: string[] = [];
  const endpoints = new Map<string, { revisionId: string }>(
    Object.entries(opts.endpoints ?? {}).map(([name, revisionId]) => [name, { revisionId }]),
  );
  const state = { route: opts.route, policy: undefined as string | undefined };
  const domain = (name: string) => `${name}.fn.example`;
  const arn = (name: string) => `arn:fn/shop--prod/endpoint/${name}`;
  const notFound = () => Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
  type Input = {
    endpointName: string;
    revisionWeights: Array<{ revisionId: string }>;
    policy: string;
    Value: string;
  };
  const handlers: Record<string, (input: Input) => unknown> = {
    GetWebFunctionCommand: () => ({ functionArn: 'arn:fn/shop--prod' }),
    GetWebFunctionRevisionCommand: () => ({ state: 'Active' }),
    GetWebFunctionEndpointCommand: ({ endpointName }) => {
      const e = endpoints.get(endpointName);
      if (!e) throw notFound();
      return {
        endpointArn: arn(endpointName),
        domainName: domain(endpointName),
        state: 'Active',
        updateStatus: 'Successful',
        revisionWeights: [{ revisionId: e.revisionId, weight: 100 }],
      };
    },
    CreateWebFunctionEndpointCommand: ({ endpointName, revisionWeights }) => {
      endpoints.set(endpointName, { revisionId: revisionWeights[0]!.revisionId });
      return {};
    },
    UpdateWebFunctionEndpointCommand: ({ endpointName, revisionWeights }) => {
      endpoints.set(endpointName, { revisionId: revisionWeights[0]!.revisionId });
      return {};
    },
    GetResourcePolicyCommand: () => {
      if (!state.policy) throw notFound();
      return { policy: state.policy, revisionId: 'p1' };
    },
    PutResourcePolicyCommand: ({ policy }) => {
      state.policy = policy;
      return {};
    },
    ListObjectsV2Command: () => ({ KeyCount: opts.staticFiles === false ? 0 : 1 }),
    GetKeyCommand: () => {
      if (!state.route) throw notFound();
      return { Value: JSON.stringify(state.route) };
    },
    DescribeKeyValueStoreCommand: () => ({ ETag: 'e1' }),
    PutKeyCommand: ({ Value }) => {
      state.route = JSON.parse(Value) as RouteRecord;
      return {};
    },
  };
  const client = {
    send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = cmd.constructor.name;
      calls.push(name);
      const handler = handlers[name];
      if (!handler) throw new Error(`unexpected ${name}`);
      return handler(cmd.input as Input);
    },
  };
  const ctx = testAws((call) => client.send(asCommand(call)));
  const pinned = () => Object.fromEntries([...endpoints].map(([n, e]) => [n, e.revisionId]));
  const routerArns = () =>
    (JSON.parse(state.policy ?? '{"Statement":[]}') as { Statement: Array<{ Resource?: string | string[] }> })
      .Statement[0]?.Resource ?? [];
  return { ctx, calls, state, pinned, routerArns, domain };
}

const routeTo = (d: string, o?: string): RouteRecord => ({
  v: 1,
  app: 'shop',
  stage: 'prod',
  d,
  ...(o ? { o } : {}),
  s: `shop/prod/${d}`,
  r: ['/api/'],
  spa: 1,
});

describe('endpointForRevision', () => {
  const spec = (revisionId: string, liveDomain?: string) => ({
    functionName: 'shop--prod',
    functionArn: 'arn:fn/shop--prod',
    endpointNames: ['live', 'live-b'] as const,
    revisionId,
    distributionArn: 'arn:cloudfront::dist/E1',
    ...(liveDomain ? { liveDomain } : {}),
  });

  it.effect('uses the endpoint a new function was created with for its first revision', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ endpoints: { live: 'r1' } });
      const r = yield* aws.ctx.run(endpointForRevision(spec('r1')));
      expect(r).toEqual({ domainName: aws.domain('live'), pinned: ['r1'] });
      expect(aws.calls).not.toContain('UpdateWebFunctionEndpointCommand');
      expect(aws.routerArns()).toBe('arn:fn/shop--prod/endpoint/live');
    }),
  );

  it.effect('puts a new revision on the endpoint the live route does not use', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ endpoints: { live: 'r1' } });
      const r = yield* aws.ctx.run(endpointForRevision(spec('r2', aws.domain('live'))));
      expect(r).toEqual({ domainName: aws.domain('live-b'), pinned: ['r1', 'r2'] });
      expect(aws.pinned()).toEqual({ live: 'r1', 'live-b': 'r2' });
      expect(aws.routerArns()).toEqual([
        'arn:fn/shop--prod/endpoint/live',
        'arn:fn/shop--prod/endpoint/live-b',
      ]);

      const next = yield* aws.ctx.run(endpointForRevision(spec('r3', aws.domain('live-b'))));
      expect(next.domainName).toBe(aws.domain('live'));
      expect(aws.pinned()).toEqual({ live: 'r3', 'live-b': 'r2' });
    }),
  );
});

describe('rollbackStage', () => {
  const rollback = (aws: ReturnType<typeof fakeAws>, target: RouteRecord, revisionId: string) =>
    aws.ctx.run(
      rollbackStage({
        app: 'shop',
        stage: 'prod',
        platform: platform({ kvsArn: 'arn:kvs/x', distributionArn: 'arn:cloudfront::dist/E1' }),
        route: target,
        revisionId,
      }),
    );

  it.effect('only writes the route when an endpoint still serves the previous revision', () =>
    Effect.gen(function* () {
      const aws = fakeAws({
        endpoints: { live: 'r1', 'live-b': 'r2' },
        route: routeTo('d2', 'live-b.fn.example'),
      });
      // The target's recorded endpoint is stale on purpose: the engine finds the right one.
      const route = yield* rollback(aws, routeTo('d1', 'stale.fn.example'), 'r1');
      expect(route).toEqual({ ...routeTo('d1', aws.domain('live')), pk: route.pk });
      expect(route.pk).toBeTypeOf('string');
      expect(aws.state.route).toEqual(route);
      expect(aws.calls).not.toContain('UpdateWebFunctionEndpointCommand');
      expect(aws.calls).not.toContain('CreateWebFunctionEndpointCommand');
    }),
  );

  it.effect('repoints the endpoint the live route does not use for an older revision', () =>
    Effect.gen(function* () {
      const aws = fakeAws({
        endpoints: { live: 'r2', 'live-b': 'r3' },
        route: routeTo('d3', 'live-b.fn.example'),
      });
      const route = yield* rollback(aws, routeTo('d1', 'live.fn.example'), 'r1');
      expect(aws.pinned()).toEqual({ live: 'r1', 'live-b': 'r3' });
      expect(route.o).toBe(aws.domain('live'));
    }),
  );

  it.effect('migrates a stage that has only one endpoint', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ endpoints: { live: 'r2' }, route: routeTo('d2', 'live.fn.example') });
      const route = yield* rollback(aws, routeTo('d1', 'live.fn.example'), 'r1');
      expect(aws.pinned()).toEqual({ live: 'r2', 'live-b': 'r1' });
      expect(route.o).toBe(aws.domain('live-b'));
    }),
  );

  it.effect('refuses a deployment whose static files were cleaned up, before changing anything', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ staticFiles: false, route: routeTo('d2', 'live.fn.example') });
      expect(yield* rejection(rollback(aws, routeTo('d1', 'live.fn.example'), 'r1'))).toThrow(
        "deployment d1 can't be rolled back to: its static files have been cleaned up",
      );
      expect(aws.calls).toEqual(['ListObjectsV2Command']);
    }),
  );
});

describe('realtime', () => {
  const rt = { apiId: 'api1', httpDomain: 'h.appsync.example', realtimeDomain: 'r.appsync.example' };
  const now = 1_800_000_000;
  const day = 86_400;

  /** AppSync API keys and namespaces, plus the route store, behind one fake client. */
  function fakeRealtime(
    opts: {
      keys?: ApiKey[];
      namespaces?: Record<string, ChannelNamespace>;
      quota?: boolean;
      kvs?: string;
    } = {},
  ) {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const keys = [...(opts.keys ?? [])];
    const namespaces = new Map(Object.entries(opts.namespaces ?? {}));
    const state = { kvs: opts.kvs };
    const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundException' });
    const handlers: Record<string, (input: Record<string, unknown>) => unknown> = {
      ListApiKeysCommand: () => ({ apiKeys: keys }),
      CreateApiKeyCommand: (i) => {
        const key = {
          id: `da2-new${keys.length}`,
          description: i.description as string,
          expires: i.expires as number,
        };
        keys.push(key);
        return { apiKey: key };
      },
      UpdateApiKeyCommand: (i) => {
        const key = keys.find((k) => k.id === i.id)!;
        key.expires = i.expires as number;
        return { apiKey: key };
      },
      GetChannelNamespaceCommand: (i) => {
        const ns = namespaces.get(i.name as string);
        if (!ns) throw notFound();
        return { channelNamespace: ns };
      },
      CreateChannelNamespaceCommand: (i) => {
        if (opts.quota) throw Object.assign(new Error('quota'), { name: 'ServiceQuotaExceededException' });
        const ns = { ...i, channelNamespaceArn: `arn:ns/${i.name as string}` } as ChannelNamespace;
        namespaces.set(i.name as string, ns);
        return { channelNamespace: ns };
      },
      UpdateChannelNamespaceCommand: (i) => {
        namespaces.set(i.name as string, { ...namespaces.get(i.name as string), ...i });
        return {};
      },
      GetKeyCommand: () => {
        if (!state.kvs) throw notFound();
        return { Value: state.kvs };
      },
      DescribeKeyValueStoreCommand: () => ({ ETag: 'e1' }),
      PutKeyCommand: (i) => {
        state.kvs = i.Value as string;
        return {};
      },
    };
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        calls.push({ name: cmd.constructor.name, input: cmd.input });
        const handler = handlers[cmd.constructor.name];
        if (!handler) throw new Error(`unexpected ${cmd.constructor.name}`);
        return handler(cmd.input);
      },
    };
    const ctx = testAws((call) => client.send(asCommand(call)));
    const sent = (name: string) => calls.filter((c) => c.name === name);
    return { ctx, sent, keys, namespaces, state };
  }

  const publicKey = (expires: number, id = 'da2-live'): ApiKey => ({
    id,
    description: platformNames.realtimePublicKey,
    expires,
  });

  describe('public subscribe key', () => {
    it.effect('creates one valid for just under a year', () =>
      Effect.gen(function* () {
        const f = fakeRealtime();
        expect(yield* f.ctx.run(ensurePublicApiKey('api1', now))).toBe('da2-new0');
        expect(f.sent('CreateApiKeyCommand')[0]?.input).toEqual({
          apiId: 'api1',
          description: platformNames.realtimePublicKey,
          expires: now + 364 * day,
        });
      }),
    );

    it.effect('leaves a key with most of its life alone', () =>
      Effect.gen(function* () {
        const f = fakeRealtime({ keys: [publicKey(now + 340 * day)] });
        expect(yield* f.ctx.run(ensurePublicApiKey('api1', now))).toBe('da2-live');
        expect(f.sent('UpdateApiKeyCommand')).toEqual([]);
        expect(f.sent('CreateApiKeyCommand')).toEqual([]);
      }),
    );

    it.effect('extends the same key (same value) once under 335 days remain', () =>
      Effect.gen(function* () {
        const f = fakeRealtime({ keys: [publicKey(now + 300 * day)] });
        expect(yield* f.ctx.run(ensurePublicApiKey('api1', now))).toBe('da2-live');
        expect(f.keys[0]?.expires).toBe(now + 364 * day);
      }),
    );

    it.effect('replaces an expired key and ignores keys it does not own', () =>
      Effect.gen(function* () {
        const f = fakeRealtime({
          keys: [
            publicKey(now - day, 'da2-old'),
            { id: 'da2-other', description: 'someone else', expires: now + 300 * day },
          ],
        });
        expect(yield* f.ctx.run(ensurePublicApiKey('api1', now))).toBe('da2-new2');
      }),
    );
  });

  describe('channel namespaces', () => {
    it('lets only IAM publish, and picks how browsers subscribe beside it', () => {
      expect(namespaceAuthModes('public')).toEqual({
        publishAuthModes: [{ authType: 'AWS_IAM' }],
        subscribeAuthModes: [{ authType: 'API_KEY' }, { authType: 'AWS_IAM' }],
      });
      // The public key opens no signed-in stage.
      expect(namespaceAuthModes('signed-in').subscribeAuthModes).toEqual([
        { authType: 'AWS_LAMBDA' },
        { authType: 'AWS_IAM' },
      ]);
    });

    it.effect('creates a namespace, then only updates it when the subscribe mode changes', () =>
      Effect.gen(function* () {
        const f = fakeRealtime();
        const spec = { apiId: 'api1', name: 'draw--prod', subscribe: 'public' as const, tags: { a: 'b' } };
        expect(yield* f.ctx.run(ensureChannelNamespace(spec))).toEqual({
          name: 'draw--prod',
          arn: 'arn:ns/draw--prod',
        });
        expect(f.sent('CreateChannelNamespaceCommand')[0]?.input.tags).toEqual({ a: 'b' });
        yield* f.ctx.run(ensureChannelNamespace(spec));
        expect(f.sent('UpdateChannelNamespaceCommand')).toEqual([]);
        yield* f.ctx.run(ensureChannelNamespace({ ...spec, subscribe: 'signed-in' }));
        expect(f.sent('UpdateChannelNamespaceCommand')[0]?.input.subscribeAuthModes).toEqual([
          { authType: 'AWS_LAMBDA' },
          { authType: 'AWS_IAM' },
        ]);
      }),
    );

    it.effect('names the quota to raise when the API is full', () =>
      Effect.gen(function* () {
        const f = fakeRealtime({ quota: true });
        expect(
          yield* rejection(
            f.ctx.run(
              ensureChannelNamespace({ apiId: 'api1', name: 'x--pr-9', subscribe: 'public', tags: {} }),
            ),
          ),
        ).toThrow(/Channel namespaces per API.*default 50/s);
      }),
    );
  });

  describe('ensureRealtimePlatform', () => {
    it.effect('does nothing on a platform without realtime', () =>
      Effect.gen(function* () {
        const f = fakeRealtime();
        expect(yield* f.ctx.run(ensureRealtimePlatform(platform()))).toBeUndefined();
      }),
    );

    it.effect('writes the router entry only when it changes', () =>
      Effect.gen(function* () {
        const f = fakeRealtime({ keys: [publicKey(now + 1000 * day)] });
        const p = platform({ realtime: rt, kvsArn: 'arn:kvs' });
        const entry = yield* f.ctx.run(ensureRealtimePlatform(p));
        expect(entry).toEqual({ v: 1, o: 'r.appsync.example', h: 'h.appsync.example', k: 'da2-live' });
        expect(JSON.parse(f.state.kvs!)).toEqual(entry);
        yield* f.ctx.run(ensureRealtimePlatform(p));
        expect(f.sent('PutKeyCommand')).toHaveLength(1);
        expect(f.sent('GetKeyCommand')[0]?.input.Key).toBe(REALTIME_KVS_KEY);
      }),
    );

    it.effect('only reports the entry where there is no route store (plat dev)', () =>
      Effect.gen(function* () {
        const f = fakeRealtime({ keys: [publicKey(now + 1000 * day)] });
        expect((yield* f.ctx.run(ensureRealtimePlatform(platform({ realtime: rt }))))?.k).toBe('da2-live');
        expect(f.sent('PutKeyCommand')).toEqual([]);
      }),
    );
  });

  describe('policies', () => {
    const manifest = parseManifestSync({
      name: 'draw',
      web: { server: 'src/server.ts' },
      realtime: { channels: { board: {} } },
    });
    const stagePolicy = (p: PlatformRuntimeConfig, m = manifest) =>
      policies.stageRolePolicy({
        app: 'draw',
        stage: 'pr-3',
        region: 'us-east-1',
        accountId: '1',
        manifest: m,
        platform: p,
      });

    it('lets a stage publish to its own namespace and nothing else', () => {
      const s = stagePolicy(platform({ realtime: rt })).Statement.find((x) => x.Sid === 'Realtime');
      expect(s).toEqual({
        Sid: 'Realtime',
        Effect: 'Allow',
        Action: 'appsync:EventPublish',
        Resource: 'arn:aws:appsync:us-east-1:1:apis/api1/channelNamespace/draw--pr-3',
      });
      expect(
        stagePolicy(
          platform({ realtime: rt }),
          parseManifestSync({ name: 'draw', web: { server: 'x' } }),
        ).Statement.map((x) => x.Sid),
      ).not.toContain('Realtime');
    });

    it('bounds publishing to stage namespaces and lets the control plane manage them', () => {
      const boundary = policies.boundaryPolicy({
        region: 'us-east-1',
        accountId: '1',
        storageBucket: 's',
        realtimeApiId: 'api1',
      });
      expect(boundary.Statement.find((x) => x.Sid === 'StageRealtime')?.Resource).toBe(
        'arn:aws:appsync:us-east-1:1:apis/api1/channelNamespace/*--*',
      );
      expect(
        policies
          .boundaryPolicy({ region: 'us-east-1', accountId: '1', storageBucket: 's' })
          .Statement.map((x) => x.Sid),
      ).not.toContain('StageRealtime');
      const cp = policies.controlPlanePolicy({
        region: 'us-east-1',
        accountId: '1',
        runtime: { artifactsBucket: 'a', sitesBucket: 's', storageBucket: 'st', realtime: { apiId: 'api1' } },
      });
      const manage = cp.Statement.find((x) => x.Sid === 'Realtime');
      expect(manage?.Resource).toEqual([
        'arn:aws:appsync:us-east-1:1:apis/api1',
        'arn:aws:appsync:us-east-1:1:apis/api1/*',
      ]);
      expect(manage?.Action).toContain('appsync:UpdateApiKey');
    });

    it('lets the control plane listen and publish on stage namespaces, and no stage role listen', () => {
      const cp = policies.controlPlanePolicy({
        region: 'us-east-1',
        accountId: '1',
        runtime: { artifactsBucket: 'a', sitesBucket: 's', storageBucket: 'st', realtime: { apiId: 'api1' } },
      });
      const api = 'arn:aws:appsync:us-east-1:1:apis/api1';
      expect(allows(cp, 'appsync:EventConnect', api)).toBe(true);
      for (const action of ['appsync:EventSubscribe', 'appsync:EventPublish']) {
        expect(allows(cp, action, `${api}/channelNamespace/draw--pr-3`), action).toBe(true);
        expect(allows(cp, action, 'arn:aws:appsync:us-east-1:1:apis/api2/channelNamespace/draw--pr-3')).toBe(
          false,
        );
      }
      const stage = stagePolicy(platform({ realtime: rt }));
      const boundary = policies.boundaryPolicy({
        region: 'us-east-1',
        accountId: '1',
        storageBucket: 's',
        realtimeApiId: 'api1',
      });
      for (const doc of [stage, boundary]) {
        expect(allows(doc, 'appsync:EventConnect', api)).toBe(false);
        expect(allows(doc, 'appsync:EventSubscribe', `${api}/channelNamespace/draw--pr-3`)).toBe(false);
      }
    });
  });

  describe('a store that changes visibility', () => {
    /** Answers the live route and whether a prefix has files; any other call fails. */
    const fake = (live: RouteRecord | undefined, filesUnder: string[]) => {
      const calls: Array<[string, Record<string, unknown>]> = [];
      const send = async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const name = cmd.constructor.name;
        calls.push([name, cmd.input]);
        if (name === 'GetKeyCommand') {
          if (!live) throw Object.assign(new Error('missing'), { name: 'ResourceNotFoundException' });
          return { Value: JSON.stringify(live) };
        }
        if (name === 'ListObjectsV2Command') {
          const prefix = String(cmd.input.Prefix);
          return { KeyCount: filesUnder.some((f) => f.startsWith(prefix)) ? 1 : 0 };
        }
        throw new Error(`stopped at ${name}`);
      };
      const ctx = testAws((call) => send(asCommand(call)), { accountId: '1' });
      return { ctx, calls };
    };
    const deploy = (storage: Record<string, { public?: boolean }>) =>
      deployStage({
        manifest: parseManifestSync({ name: 'atlas', web: { static: 'dist' }, storage }),
        stage: 'prod',
        deploymentId: 'd2',
        platform: platform({ kvsArn: 'arn:kvs/x' }),
        artifacts: {},
      });
    const live = (p?: string[]): RouteRecord => ({
      v: 1,
      app: 'atlas',
      stage: 'prod',
      d: 'd1',
      s: 'atlas/prod/d1',
      ...(p ? { p } : {}),
    });

    it.effect('is refused when it has private files, before anything changes', () =>
      Effect.gen(function* () {
        const aws = fake(live(), ['atlas/prod/snapshots/a.json']);
        expect(yield* rejection(aws.ctx.run(deploy({ snapshots: { public: true } })))).toThrow(
          /store "snapshots" has files from when it was private, and a store with files can't become public/,
        );
        expect(aws.calls.map(([name]) => name)).toEqual(['GetKeyCommand', 'ListObjectsV2Command']);
        expect(aws.calls[1]?.[1]).toMatchObject({ Bucket: 'store', Prefix: 'atlas/prod/snapshots/' });
      }),
    );

    it.effect('is refused when it has public files', () =>
      Effect.gen(function* () {
        const aws = fake(live(['snapshots']), ['_public/atlas/prod/snapshots/a.json']);
        expect(yield* rejection(aws.ctx.run(deploy({ snapshots: {} })))).toThrow(
          /when it was public.*become private/,
        );
      }),
    );

    it.effect('goes ahead when the store has no files where it was', () =>
      Effect.gen(function* () {
        // Files of another store, and a store whose visibility doesn't change, don't matter.
        const aws = fake(live(['tiles']), ['atlas/prod/uploads/a.json', '_public/atlas/prod/tiles/t.png']);
        expect(
          yield* rejection(
            aws.ctx.run(deploy({ snapshots: { public: true }, tiles: { public: true }, uploads: {} })),
          ),
        ).toThrow(/stopped at/);
        expect(
          aws.calls.filter(([name]) => name === 'ListObjectsV2Command').map(([, i]) => i.Prefix),
        ).toEqual(['atlas/prod/snapshots/']);
      }),
    );

    it.effect('treats every store as private before the stage has a route', () =>
      Effect.gen(function* () {
        const aws = fake(undefined, ['atlas/prod/snapshots/a.json']);
        expect(yield* rejection(aws.ctx.run(deploy({ snapshots: { public: true } })))).toThrow(
          /when it was private/,
        );
      }),
    );
  });

  it.effect('refuses a realtime app on a platform that predates realtime, before creating anything', () =>
    Effect.gen(function* () {
      const ctx = testAws(() => Promise.reject(new Error('no AWS calls expected')), { accountId: '1' });
      expect(
        yield* rejection(
          ctx.run(
            deployStage({
              manifest: parseManifestSync({
                name: 'draw',
                web: { static: 'dist' },
                realtime: { channels: { board: {} } },
              }),
              stage: 'prod',
              deploymentId: 'd1',
              platform: platform(),
              artifacts: {},
            }),
          ),
        ),
      ).toThrow(/no realtime API yet/);
    }),
  );
});

describe('email', () => {
  const acct = '111122223333';
  const mail = {
    domain: 'mail.example.com',
    identityArn: `arn:aws:ses:us-east-1:${acct}:identity/mail.example.com`,
  };
  const csArn = (name: string) => `arn:aws:ses:us-east-1:${acct}:configuration-set/${name}`;
  const tags = { 'platform:app': 'todo', 'platform:stage': 'prod' };
  const tagList = (t: Record<string, string>): Tag[] =>
    Object.entries(t).map(([Key, Value]) => ({ Key, Value }));

  interface FakeTenant {
    id: string;
    scope: 'ACCOUNT' | 'TENANT';
    reasons: string[];
    tags: Tag[];
    resources: string[];
  }

  /**
   * SES configuration sets, tenants and their associations behind one fake client. Other
   * services (destroy's other steps) report nothing left: lists are empty, everything else is
   * already gone.
   */
  function fakeSes(
    opts: {
      configurationSets?: Record<string, { metrics: boolean; tags: Tag[] }>;
      destinations?: Record<string, Record<string, object>>;
      tenants?: Record<string, Partial<FakeTenant>>;
    } = {},
  ) {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const logs: Array<{ level: string; msg: string }> = [];
    const configurationSets = new Map(Object.entries(opts.configurationSets ?? {}));
    /** Each configuration set's event destinations, by name. */
    const destinations = new Map(Object.entries(opts.destinations ?? {}));
    let ids = 0;
    const tenant = (t: Partial<FakeTenant>): FakeTenant => ({
      id: `tn-${++ids}`,
      scope: 'ACCOUNT',
      reasons: [],
      tags: [],
      resources: [],
      ...t,
    });
    const tenants = new Map(Object.entries(opts.tenants ?? {}).map(([n, t]) => [n, tenant(t)]));
    const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundException' });
    const tenantOut = (name: string, t: FakeTenant) => ({
      TenantName: name,
      TenantId: t.id,
      TenantArn: `arn:aws:ses:us-east-1:${acct}:tenant/${name}/${t.id}`,
      Tags: t.tags,
      SuppressionAttributes: { SuppressionScope: t.scope, SuppressedReasons: t.reasons },
    });
    const get = (name: unknown) => {
      const t = tenants.get(name as string);
      if (!t) throw notFound();
      return t;
    };
    type In = Record<string, unknown>;
    const putDestination = (i: In) => {
      const set = i.ConfigurationSetName as string;
      const name = i.EventDestinationName as string;
      destinations.set(set, { ...destinations.get(set), [name]: i.EventDestination as object });
      return {};
    };
    const handlers: Record<string, (i: In) => unknown> = {
      GetConfigurationSetCommand: (i) => {
        const cs = configurationSets.get(i.ConfigurationSetName as string);
        if (!cs) throw notFound();
        return {
          ConfigurationSetName: i.ConfigurationSetName,
          ReputationOptions: { ReputationMetricsEnabled: cs.metrics },
          Tags: cs.tags,
        };
      },
      CreateConfigurationSetCommand: (i) => {
        configurationSets.set(i.ConfigurationSetName as string, {
          metrics: Boolean(
            (i.ReputationOptions as { ReputationMetricsEnabled?: boolean }).ReputationMetricsEnabled,
          ),
          tags: i.Tags as Tag[],
        });
        return {};
      },
      PutConfigurationSetReputationOptionsCommand: (i) => {
        configurationSets.get(i.ConfigurationSetName as string)!.metrics =
          i.ReputationMetricsEnabled as boolean;
        return {};
      },
      GetConfigurationSetEventDestinationsCommand: (i) => {
        const set = i.ConfigurationSetName as string;
        if (!configurationSets.has(set)) throw notFound();
        return {
          EventDestinations: Object.entries(destinations.get(set) ?? {}).map(([Name, d]) => ({
            Name,
            ...d,
          })),
        };
      },
      CreateConfigurationSetEventDestinationCommand: putDestination,
      UpdateConfigurationSetEventDestinationCommand: putDestination,
      DeleteConfigurationSetCommand: (i) => {
        if (!configurationSets.delete(i.ConfigurationSetName as string)) throw notFound();
        return {};
      },
      GetTenantCommand: (i) => ({ Tenant: tenantOut(i.TenantName as string, get(i.TenantName)) }),
      CreateTenantCommand: (i) => {
        const s = i.SuppressionAttributes as { SuppressionScope: 'TENANT'; SuppressedReasons: string[] };
        const t = tenant({
          scope: s.SuppressionScope,
          reasons: [...s.SuppressedReasons],
          tags: i.Tags as Tag[],
        });
        tenants.set(i.TenantName as string, t);
        return tenantOut(i.TenantName as string, t);
      },
      PutTenantSuppressionAttributesCommand: (i) => {
        const t = get(i.TenantName);
        t.scope = i.SuppressionScope as 'TENANT';
        t.reasons = [...(i.SuppressedReasons as string[])];
        return {};
      },
      ListTenantResourcesCommand: (i) => ({
        TenantResources: get(i.TenantName).resources.map((ResourceArn) => ({ ResourceArn })),
      }),
      CreateTenantResourceAssociationCommand: (i) => {
        const t = get(i.TenantName);
        if (t.resources.includes(i.ResourceArn as string))
          throw Object.assign(new Error('already associated'), { name: 'AlreadyExistsException' });
        t.resources.push(i.ResourceArn as string);
        return {};
      },
      DeleteTenantResourceAssociationCommand: (i) => {
        const t = get(i.TenantName);
        t.resources = t.resources.filter((r) => r !== i.ResourceArn);
        return {};
      },
      DeleteTenantCommand: (i) => {
        get(i.TenantName);
        tenants.delete(i.TenantName as string);
        return {};
      },
      TagResourceCommand: (i) => {
        const arn = i.ResourceArn as string;
        const name = arn.split('/')[1]!;
        const target = arn.includes(':tenant/') ? get(name) : configurationSets.get(name)!;
        const added = i.Tags as Tag[];
        target.tags = [...target.tags.filter((t) => !added.some((a) => a.Key === t.Key)), ...added];
        return {};
      },
    };
    const client = {
      send: async (cmd: { constructor: { name: string }; input: In }) => {
        const name = cmd.constructor.name;
        calls.push({ name, input: cmd.input });
        const handler = handlers[name];
        if (handler) return handler(cmd.input);
        if (/^(List|DescribeLogGroups)/.test(name)) return {};
        throw notFound();
      },
    };
    const ctx = testAws((call) => client.send(asCommand(call)), {
      accountId: acct,
      onLog: (e) => logs.push({ level: e.level, msg: e.msg }),
    });
    const sent = (name: string) => calls.filter((c) => c.name === name);
    const sesCalls = () => calls.filter((c) => c.name in handlers).map((c) => c.name);
    return { ctx, calls, sent, sesCalls, logs, configurationSets, destinations, tenants };
  }

  describe('policies', () => {
    const manifest = parseManifestSync({
      name: 'todo',
      web: { server: 'src/server.ts' },
      email: { name: 'Todo' },
    });
    const stagePolicy = (stage: string, p = platform({ email: mail }), m = manifest) =>
      policies.stageRolePolicy({
        app: 'todo',
        stage,
        region: 'us-east-1',
        accountId: acct,
        manifest: m,
        platform: p,
      });
    const sid = (doc: ReturnType<typeof stagePolicy>, id: string) => doc.Statement.find((s) => s.Sid === id);

    it('lets a stage send only from its address, as its tenant, through its configuration set', () => {
      expect(sid(stagePolicy('prod'), 'Email')).toEqual({
        Sid: 'Email',
        Effect: 'Allow',
        Action: 'ses:SendEmail',
        Resource: [mail.identityArn, csArn('todo--prod')],
        Condition: {
          StringEquals: {
            'ses:FromAddress': 'todo@mail.example.com',
            'ses:TenantName': 'todo--prod',
            'ses:ApiVersion': '2',
          },
        },
      });
      const preview = sid(stagePolicy('pr-3'), 'Email');
      expect(preview?.Resource).toEqual([mail.identityArn, csArn('todo--pr-3')]);
      expect(preview?.Condition?.StringEquals).toMatchObject({
        'ses:FromAddress': 'todo--pr-3@mail.example.com',
        'ses:TenantName': 'todo--pr-3',
      });
    });

    it("lets a stage count its own sends and no one else's", () => {
      expect(sid(stagePolicy('pr-3'), 'EmailUsage')).toEqual({
        Sid: 'EmailUsage',
        Effect: 'Allow',
        Action: 'dynamodb:UpdateItem',
        Resource: `arn:aws:dynamodb:us-east-1:${acct}:table/platform-telemetry`,
        Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['mail#todo#pr-3'] } },
      });
    });

    it('lets a stage write the bodies it keeps, and read none', () => {
      const storage = platform({ email: mail, storageBucket: 'files' });
      const web = { server: 'src/server.ts' };
      const keeps = parseManifestSync({ name: 'todo', web, email: { keepBodies: true } });
      const doc = stagePolicy('pr-3', storage, keeps);
      const body = 'arn:aws:s3:::files/_email/todo/pr-3/0100.json';
      expect(allows(doc, 's3:PutObject', body)).toBe(true);
      expect(allows(doc, 's3:GetObject', body)).toBe(false);
      expect(allows(doc, 's3:PutObject', 'arn:aws:s3:::files/_email/todo/prod/0100.json')).toBe(false);
      expect(allows(stagePolicy('pr-3', storage), 's3:PutObject', body)).toBe(false);
    });

    it('grants nothing for email unless the app declares it and the platform has a mail domain', () => {
      const without = parseManifestSync({ name: 'todo', web: { server: 'src/server.ts' } });
      for (const doc of [
        stagePolicy('prod', platform({ email: mail }), without),
        stagePolicy('prod', platform()),
      ]) {
        const sids = doc.Statement.map((s) => s.Sid);
        expect(sids).not.toContain('Email');
        expect(sids).not.toContain('EmailUsage');
      }
    });

    it('bounds stage roles to sending as a stage tenant and to usage rows', () => {
      const boundary = policies.boundaryPolicy({
        region: 'us-east-1',
        accountId: acct,
        storageBucket: 's',
        email: { identityArn: mail.identityArn, usageTable: 'platform-telemetry' },
      });
      expect(boundary.Statement.filter((s) => s.Sid?.startsWith('StageEmail'))).toEqual([
        {
          Sid: 'StageEmail',
          Effect: 'Allow',
          Action: 'ses:SendEmail',
          Resource: [mail.identityArn, csArn('*--*')],
          Condition: { StringLike: { 'ses:TenantName': '*--*' } },
        },
        {
          Sid: 'StageEmailUsage',
          Effect: 'Allow',
          Action: 'dynamodb:UpdateItem',
          Resource: `arn:aws:dynamodb:us-east-1:${acct}:table/platform-telemetry`,
          Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['mail#*#*'] } },
        },
      ]);
      // Every stage's grant fits inside the boundary's patterns.
      expect(sid(stagePolicy('pr-3'), 'Email')?.Condition?.StringEquals?.['ses:TenantName']).toMatch(
        /^.+--.+$/,
      );
      expect(
        policies
          .boundaryPolicy({ region: 'us-east-1', accountId: acct, storageBucket: 's' })
          .Statement.map((s) => s.Sid),
      ).not.toContain('StageEmail');
    });

    it('lets the control plane manage stage tenants but never send', () => {
      const runtime = { artifactsBucket: 'a', sitesBucket: 's', storageBucket: 'st' };
      const cp = policies.controlPlanePolicy({
        region: 'us-east-1',
        accountId: acct,
        runtime: { ...runtime, email: { identityArn: mail.identityArn } },
      });
      const manage = cp.Statement.find((s) => s.Sid === 'Email');
      expect(manage?.Resource).toEqual([
        `arn:aws:ses:us-east-1:${acct}:tenant/*--*`,
        `arn:aws:ses:us-east-1:${acct}:configuration-set/*--*`,
      ]);
      expect(manage?.Action).toEqual(
        expect.arrayContaining([
          'ses:CreateTenant',
          'ses:DeleteTenant',
          'ses:PutTenantSuppressionAttributes',
          'ses:ListTenantResources',
          'ses:CreateConfigurationSet',
          'ses:DeleteConfigurationSet',
          'ses:GetConfigurationSetEventDestinations',
          'ses:CreateConfigurationSetEventDestination',
          'ses:UpdateConfigurationSetEventDestination',
          'ses:GetReputationEntity',
          'ses:UpdateReputationEntityCustomerManagedStatus',
          'ses:ListSuppressedDestinations',
          'ses:PutSuppressedDestination',
          'ses:DeleteSuppressedDestination',
        ]),
      );
      expect(cp.Statement.find((s) => s.Sid === 'EmailDomain')).toEqual({
        Sid: 'EmailDomain',
        Effect: 'Allow',
        Action: ['ses:CreateTenantResourceAssociation', 'ses:DeleteTenantResourceAssociation'],
        Resource: mail.identityArn,
      });
      expect(cp.Statement.find((s) => s.Sid === 'EmailDomainRecords')).toEqual({
        Sid: 'EmailDomainRecords',
        Effect: 'Allow',
        Action: 'ses:GetEmailIdentity',
        Resource: mail.identityArn,
      });
      const actions = cp.Statement.flatMap((s) => [s.Action].flat());
      expect(actions.filter((a) => a.startsWith('ses:Send'))).toEqual([]);
      expect(actions.filter((a) => a.startsWith('ses:') && a.endsWith('*'))).toEqual([]);
      expect(
        policies
          .controlPlanePolicy({ region: 'us-east-1', accountId: acct, runtime })
          .Statement.map((s) => s.Sid),
      ).not.toContain('Email');
    });
  });

  describe('drivers', () => {
    it.effect('creates a configuration set with reputation metrics, then leaves it alone', () =>
      Effect.gen(function* () {
        const f = fakeSes();
        expect(yield* f.ctx.run(ensureConfigurationSet({ name: 'todo--prod', tags }))).toEqual({
          name: 'todo--prod',
          arn: csArn('todo--prod'),
        });
        expect(f.sent('CreateConfigurationSetCommand')[0]?.input).toEqual({
          ConfigurationSetName: 'todo--prod',
          ReputationOptions: { ReputationMetricsEnabled: true },
          Tags: tagList(tags),
        });
        yield* f.ctx.run(ensureConfigurationSet({ name: 'todo--prod', tags }));
        expect(f.sesCalls()).toEqual([
          'GetConfigurationSetCommand',
          'CreateConfigurationSetCommand',
          'GetConfigurationSetCommand',
        ]);
      }),
    );

    it.effect('turns metrics back on and restores missing tags on an existing set', () =>
      Effect.gen(function* () {
        const f = fakeSes({
          configurationSets: { 'todo--prod': { metrics: false, tags: [{ Key: 'x', Value: '1' }] } },
        });
        yield* f.ctx.run(ensureConfigurationSet({ name: 'todo--prod', tags }));
        expect(f.configurationSets.get('todo--prod')).toEqual({
          metrics: true,
          tags: [{ Key: 'x', Value: '1' }, ...tagList(tags)],
        });
        expect(f.sent('CreateConfigurationSetCommand')).toEqual([]);
      }),
    );

    it.effect('publishes what becomes of messages to the default bus, once', () =>
      Effect.gen(function* () {
        const f = fakeSes({ configurationSets: { 'todo--prod': { metrics: true, tags: [] } } });
        yield* f.ctx.run(ensureMessageEvents('todo--prod'));
        const destination = {
          Enabled: true,
          MatchingEventTypes: ['SEND', 'DELIVERY', 'DELIVERY_DELAY', 'BOUNCE', 'COMPLAINT', 'REJECT'],
          EventBridgeDestination: { EventBusArn: `arn:aws:events:us-east-1:${acct}:event-bus/default` },
        };
        expect(f.destinations.get('todo--prod')).toEqual({ platform: destination });
        yield* f.ctx.run(ensureMessageEvents('todo--prod'));
        expect(f.sesCalls()).toEqual([
          'GetConfigurationSetEventDestinationsCommand',
          'CreateConfigurationSetEventDestinationCommand',
          'GetConfigurationSetEventDestinationsCommand',
        ]);
      }),
    );

    it.effect('corrects a destination that reports less, and leaves others alone', () =>
      Effect.gen(function* () {
        const own = { Enabled: true, MatchingEventTypes: ['SEND'], SnsDestination: { TopicArn: 'arn:t' } };
        const f = fakeSes({
          configurationSets: { 'todo--prod': { metrics: true, tags: [] } },
          destinations: {
            'todo--prod': { own, platform: { Enabled: false, MatchingEventTypes: ['BOUNCE'] } },
          },
        });
        yield* f.ctx.run(ensureMessageEvents('todo--prod'));
        expect(f.sent('UpdateConfigurationSetEventDestinationCommand')).toHaveLength(1);
        expect(f.destinations.get('todo--prod')).toMatchObject({ own, platform: { Enabled: true } });
      }),
    );

    it.effect('creates a tenant on its own suppression list', () =>
      Effect.gen(function* () {
        const f = fakeSes();
        const t = yield* f.ctx.run(ensureTenant({ name: 'todo--prod', tags }));
        expect(t).toEqual({
          name: 'todo--prod',
          id: 'tn-1',
          arn: `arn:aws:ses:us-east-1:${acct}:tenant/todo--prod/tn-1`,
        });
        expect(f.sent('CreateTenantCommand')[0]?.input).toEqual({
          TenantName: 'todo--prod',
          Tags: tagList(tags),
          SuppressionAttributes: { SuppressedReasons: ['BOUNCE', 'COMPLAINT'], SuppressionScope: 'TENANT' },
        });
        yield* f.ctx.run(ensureTenant({ name: 'todo--prod', tags }));
        expect(f.sesCalls()).toEqual(['GetTenantCommand', 'CreateTenantCommand', 'GetTenantCommand']);
      }),
    );

    it.effect('moves an existing tenant off the account list in place (same id, same history)', () =>
      Effect.gen(function* () {
        const f = fakeSes({ tenants: { 'todo--prod': { tags: tagList(tags) } } });
        const t = yield* f.ctx.run(ensureTenant({ name: 'todo--prod', tags }));
        expect(t.id).toBe('tn-1');
        expect(f.tenants.get('todo--prod')).toMatchObject({
          scope: 'TENANT',
          reasons: ['BOUNCE', 'COMPLAINT'],
        });
        expect(f.sesCalls()).toEqual(['GetTenantCommand', 'PutTenantSuppressionAttributesCommand']);
      }),
    );

    it.effect('associates the domain and the configuration set once, and drops strays', () =>
      Effect.gen(function* () {
        const stray = `arn:aws:ses:us-east-1:${acct}:identity/mail.old.example.com`;
        const f = fakeSes({ tenants: { 'todo--prod': { resources: [stray] } } });
        const wanted = [mail.identityArn, csArn('todo--prod')];
        yield* f.ctx.run(ensureTenantResources('todo--prod', wanted));
        expect(f.tenants.get('todo--prod')?.resources).toEqual(wanted);
        yield* f.ctx.run(ensureTenantResources('todo--prod', wanted));
        expect(f.sent('CreateTenantResourceAssociationCommand')).toHaveLength(2);
        expect(f.sent('DeleteTenantResourceAssociationCommand').map((c) => c.input.ResourceArn)).toEqual([
          stray,
        ]);
      }),
    );

    it.effect("removes a tenant's associations before the tenant, and tolerates a missing one", () =>
      Effect.gen(function* () {
        const f = fakeSes({
          tenants: { 'todo--prod': { resources: [mail.identityArn, csArn('todo--prod')] } },
        });
        expect(yield* f.ctx.run(deleteTenant('todo--prod'))).toBe(true);
        expect(f.sesCalls()).toEqual([
          'ListTenantResourcesCommand',
          'DeleteTenantResourceAssociationCommand',
          'DeleteTenantResourceAssociationCommand',
          'DeleteTenantCommand',
        ]);
        expect(yield* f.ctx.run(deleteTenant('todo--prod'))).toBe(false);
      }),
    );
  });

  describe('stages', () => {
    const reconcile = (
      f: ReturnType<typeof fakeSes>,
      over: { stage?: string; email?: unknown; platform?: PlatformRuntimeConfig } = {},
    ) => {
      const resources: ResourceRef[] = [];
      const stage = over.stage ?? 'prod';
      const manifest = parseManifestSync({
        name: 'todo',
        web: { server: 'src/server.ts' },
        ...(over.email === undefined ? { email: { name: 'Todo', dailyLimit: 500 } } : { email: over.email }),
      });
      return f.ctx
        .run(
          reconcileStageEmail({
            app: 'todo',
            stage,
            manifest,
            platform: over.platform ?? platform({ email: mail }),
            tags,
            resources,
          }),
        )
        .pipe(Effect.map((bindings) => ({ bindings, resources })));
    };

    it.effect('binds a prod stage to its tenant, address and declared limit', () =>
      Effect.gen(function* () {
        const f = fakeSes();
        const { bindings, resources } = yield* reconcile(f);
        expect(bindings).toEqual({
          mode: 'ses',
          from: 'todo@mail.example.com',
          name: 'Todo',
          tenant: 'todo--prod',
          dailyLimit: 500,
          usageTable: 'platform-telemetry',
        });
        expect(f.tenants.get('todo--prod')).toMatchObject({
          scope: 'TENANT',
          resources: [mail.identityArn, csArn('todo--prod')],
        });
        expect(f.configurationSets.get('todo--prod')?.metrics).toBe(true);
        expect(Object.keys(f.destinations.get('todo--prod') ?? {})).toEqual(['platform']);
        expect(resources.map((r) => `${r.type}:${r.name}`)).toEqual([
          'email-tenant:todo--prod',
          'configuration-set:todo--prod',
        ]);
        // Tenant, then configuration set, each ready before the association that names it.
        expect(f.sesCalls().indexOf('CreateTenantResourceAssociationCommand')).toBeGreaterThan(
          f.sesCalls().indexOf('CreateTenantCommand'),
        );
      }),
    );

    it.effect('caps previews, defaults the limit, and keeps mail local in the emulator', () =>
      Effect.gen(function* () {
        const preview = yield* reconcile(fakeSes(), { stage: 'pr-3' });
        expect(preview.bindings).toMatchObject({
          from: 'todo--pr-3@mail.example.com',
          tenant: 'todo--pr-3',
          dailyLimit: 50,
        });
        const emulated = fakeSes();
        const local = yield* reconcile(emulated, {
          stage: 'local',
          email: { keepBodies: true },
          platform: platform({ target: 'emulator', email: { ...mail, domain: 'mail.localhost' } }),
        });
        expect(local.bindings).toEqual({
          mode: 'local',
          from: 'todo--local@mail.localhost',
          tenant: 'todo--local',
          dailyLimit: 50,
          usageTable: 'platform-telemetry',
        });
        // Its mail never reaches SES, so there's nothing for SES to report.
        expect(emulated.destinations.size).toBe(0);
        const prod = yield* reconcile(fakeSes(), { email: true });
        expect(prod.bindings?.dailyLimit).toBe(200);
        expect(prod.bindings).not.toHaveProperty('name');
      }),
    );

    it.effect('names the bucket for bodies only when the app keeps them', () =>
      Effect.gen(function* () {
        const p = platform({ email: mail, storageBucket: 'files' });
        const kept = yield* reconcile(fakeSes(), { email: { keepBodies: true }, platform: p });
        expect(kept.bindings?.bodies).toBe('files');
        expect((yield* reconcile(fakeSes(), { email: true, platform: p })).bindings).not.toHaveProperty(
          'bodies',
        );
      }),
    );

    it.effect('keeps the tenant and its configuration set when email leaves the config', () =>
      Effect.gen(function* () {
        const f = fakeSes({
          configurationSets: { 'todo--prod': { metrics: true, tags: [] } },
          tenants: { 'todo--prod': { scope: 'TENANT', resources: [mail.identityArn, csArn('todo--prod')] } },
        });
        const { bindings, resources } = yield* reconcile(f, { email: false });
        expect(bindings).toBeUndefined();
        expect(resources).toEqual([]);
        expect(f.sesCalls()).toEqual(['GetTenantCommand']);
        expect(f.logs).toContainEqual({ level: 'warn', msg: expect.stringMatching(/keeping it/) as unknown });
        // Nothing to warn about for an app that never sent.
        const fresh = fakeSes();
        yield* reconcile(fresh, { email: false });
        expect(fresh.logs).toEqual([]);
      }),
    );

    it.effect('leaves SES alone on a platform without a mail domain', () =>
      Effect.gen(function* () {
        const f = fakeSes();
        expect((yield* reconcile(f, { email: false, platform: platform() })).bindings).toBeUndefined();
        expect(f.calls).toEqual([]);
      }),
    );

    it.effect('refuses an email app on a platform that predates email, before creating anything', () =>
      Effect.gen(function* () {
        const f = fakeSes();
        expect(
          yield* rejection(
            f.ctx.run(
              deployStage({
                manifest: parseManifestSync({ name: 'todo', web: { static: 'dist' }, email: true }),
                stage: 'prod',
                deploymentId: 'd1',
                platform: platform(),
                artifacts: {},
              }),
            ),
          ),
        ).toThrow(/no mail domain yet.*deploy the platform's foundation first/);
        expect(f.calls).toEqual([]);
      }),
    );

    it.effect('deletes the tenant (associations first) and the configuration set with the stage', () =>
      Effect.gen(function* () {
        const f = fakeSes({
          configurationSets: { 'todo--pr-3': { metrics: true, tags: [] } },
          tenants: { 'todo--pr-3': { scope: 'TENANT', resources: [mail.identityArn, csArn('todo--pr-3')] } },
        });
        yield* f.ctx.run(destroyStage({ app: 'todo', stage: 'pr-3', platform: platform({ email: mail }) }));
        expect(f.tenants.size).toBe(0);
        expect(f.configurationSets.size).toBe(0);
        expect(f.sesCalls()).toEqual([
          'ListTenantResourcesCommand',
          'DeleteTenantResourceAssociationCommand',
          'DeleteTenantResourceAssociationCommand',
          'DeleteTenantCommand',
          'DeleteConfigurationSetCommand',
        ]);
      }),
    );
  });
});
