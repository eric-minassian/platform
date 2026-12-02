import { describe, expect, it } from '@effect/vitest';
import {
  agentPath,
  agentSitesKey,
  type Bindings,
  names,
  type PlatformRuntimeConfig,
  type RouteRecord,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { Effect } from 'effect';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { agentBundle } from '../src/agent-bundle.ts';
import { policies } from '../src/index.ts';
import { deployStage, destroyStage } from '../src/stage.ts';
import { IMMUTABLE } from '../src/static.ts';
import type { PolicyDocument } from '../src/util.ts';
import { asCommand, fakeAws as testAws, rejection } from './support.ts';

const ACCT = '111122223333';
const platform = (over: Partial<PlatformRuntimeConfig> = {}): PlatformRuntimeConfig => ({
  v: 1,
  target: 'aws',
  accountId: ACCT,
  region: 'us-east-1',
  domain: 'example.com',
  publicScheme: 'https',
  artifactsBucket: 'artifacts',
  sitesBucket: 'sites',
  storageBucket: 'store',
  stateTable: 'platform',
  telemetryTable: 'platform-telemetry',
  kvsArn: 'arn:kvs/routes',
  analytics: { replayBucket: 'replays' },
  ...over,
});

const BUILD = zipSync({
  'index.html': strToU8('<!doctype html><html><head><title>Site</title></head><body></body></html>'),
  'docs/guide/index.html': strToU8('<html><body><p>guide</p></body></html>'),
  '404.html': strToU8('<p>missing</p>'),
  'assets/index-Ab12Cd34.js': strToU8('console.log(1);'),
  'assets/index-Ab12Cd34.js.map': strToU8('{"version":3,"sources":[],"mappings":""}'),
  'robots.txt': strToU8('User-agent: *'),
});

/**
 * Everything a static stage's deploy and destroy touch, in memory: unknown
 * reads are "not found", lists are empty, and every write is recorded.
 */
function fakeAws(opts: { existing?: string[]; logGroups?: string[] } = {}) {
  const objects = new Map<
    string,
    { body: Uint8Array | string; contentType?: string; cacheControl?: string }
  >();
  for (const key of opts.existing ?? []) objects.set(key, { body: '' });
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const state = { route: undefined as RouteRecord | undefined };
  const notFound = () => Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
  const handlers: Record<string, (input: Record<string, unknown>) => unknown> = {
    GetObjectCommand: () => ({ Body: { transformToByteArray: async () => BUILD } }),
    HeadObjectCommand: ({ Bucket, Key }) => {
      if (!objects.has(`${String(Bucket)}/${String(Key)}`))
        throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
      return {};
    },
    PutObjectCommand: ({ Bucket, Key, Body, ContentType, CacheControl }) => {
      objects.set(`${String(Bucket)}/${String(Key)}`, {
        body: Body as Uint8Array | string,
        ...(ContentType ? { contentType: ContentType as string } : {}),
        ...(CacheControl ? { cacheControl: CacheControl as string } : {}),
      });
      return {};
    },
    PutKeyCommand: ({ Value }) => {
      state.route = JSON.parse(String(Value)) as RouteRecord;
      return {};
    },
    DescribeKeyValueStoreCommand: () => ({ ETag: 'e1' }),
    GetResourcesCommand: () => ({ ResourceTagMappingList: [] }),
    CreateRoleCommand: () => ({ Role: { Arn: `arn:aws:iam::${ACCT}:role/platform/apps/site--prod` } }),
    CreateEventBusCommand: () => ({ EventBusArn: 'arn:bus' }),
    DescribeLogGroupsCommand: ({ logGroupNamePrefix }) => ({
      logGroups: (opts.logGroups ?? [])
        .filter((g) => g.startsWith(String(logGroupNamePrefix)))
        .map((logGroupName) => ({ logGroupName })),
    }),
  };
  const send = async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = cmd.constructor.name;
    calls.push({ name, input: cmd.input });
    const handler = handlers[name];
    if (handler) return handler(cmd.input);
    if (/^(Get|Describe|Head)/.test(name)) throw notFound();
    return {};
  };
  const ctx = testAws((call) => send(asCommand(call)), {
    accountId: ACCT,
    onLog: (e) => logs.push(`${e.level} ${e.msg}`),
  });
  const logs: string[] = [];
  const sent = (name: string) => calls.filter((c) => c.name === name).map((c) => c.input);
  const text = (key: string) => {
    const b = objects.get(key)?.body;
    return typeof b === 'string' ? b : b ? strFromU8(b) : undefined;
  };
  return { ctx, calls, sent, objects, state, logs, text };
}

const manifest = (config: Record<string, unknown>) =>
  parseManifestSync({ name: 'site', web: { static: 'dist' }, ...config });

const deploy = (
  aws: ReturnType<typeof fakeAws>,
  config: Record<string, unknown>,
  over: Record<string, unknown> = {},
) =>
  aws.ctx.run(
    deployStage({
      manifest: manifest(config),
      stage: 'prod',
      deploymentId: 'd2',
      platform: platform(),
      artifacts: { static: { bucket: 'artifacts', key: 'site/prod/d2/static.zip' } },
      ...over,
    }),
  );

describe('deploying a stage with analytics', () => {
  const config = {
    analytics: { events: { signup: {} }, replay: 0.5 },
    flags: { 'new-board': {}, pricing: { variants: ['control', 'cheap'] } },
  };

  it.effect('puts the agent’s tag in every page, for this deployment and with the flags’ defaults', () =>
    Effect.gen(function* () {
      const aws = fakeAws();
      yield* deploy(aws, config);
      const tag = `<script async src="${agentPath(agentBundle.agent.hash)}" data-rev="d2" data-flags="{&quot;new-board&quot;:false,&quot;pricing&quot;:&quot;control&quot;}"></script>`;
      expect(aws.text('sites/site/prod/d2/index.html')).toBe(
        `<!doctype html><html><head><title>Site</title>${tag}</head><body></body></html>`,
      );
      expect(aws.text('sites/site/prod/d2/docs/guide/index.html')).toBe(
        `<html><body>${tag}<p>guide</p></body></html>`,
      );
      // A fragment has nowhere to put it (core `injectAgentTag`).
      expect(aws.text('sites/site/prod/d2/404.html')).toBe('<p>missing</p>');
      expect(aws.text('sites/site/prod/d2/assets/index-Ab12Cd34.js')).toBe('console.log(1);');
      expect(aws.text('sites/site/prod/d2/robots.txt')).toBe('User-agent: *');
    }),
  );

  it.effect('keeps source maps out of the sites bucket, where the ingest reads them', () =>
    Effect.gen(function* () {
      const aws = fakeAws();
      yield* deploy(aws, config);
      expect(aws.objects.has('sites/site/prod/d2/assets/index-Ab12Cd34.js.map')).toBe(false);
      const key = names.sourceMapKey('site', 'prod', 'd2', 'assets/index-Ab12Cd34.js.map');
      expect(key).toBe('site/prod/d2/maps/assets/index-Ab12Cd34.js.map');
      expect(aws.text(`artifacts/${key}`)).toContain('"version":3');
    }),
  );

  it.effect('uploads the agent and its recorder once, immutable, where the router serves them', () =>
    Effect.gen(function* () {
      const aws = fakeAws();
      yield* deploy(aws, config);
      for (const file of [agentBundle.agent, agentBundle.recorder]) {
        expect(aws.objects.get(`sites/${agentSitesKey(file.hash)}`)).toEqual({
          body: file.code,
          contentType: 'text/javascript; charset=utf-8',
          cacheControl: IMMUTABLE,
        });
      }
      const again = fakeAws({
        existing: [agentBundle.agent, agentBundle.recorder].map((f) => `sites/${agentSitesKey(f.hash)}`),
      });
      yield* deploy(again, config);
      expect(again.sent('PutObjectCommand').map((i) => i.Key)).not.toContain(
        agentSitesKey(agentBundle.agent.hash),
      );
    }),
  );

  it.effect(
    'routes beacons for the stage, with its replay share, and binds the agent and the flags table',
    () =>
      Effect.gen(function* () {
        const aws = fakeAws();
        const result = yield* deploy(aws, config);
        expect(aws.state.route?.an).toEqual({ r: 0.5 });
        expect(result.route?.an).toEqual({ r: 0.5 });
        const b: Bindings = result.bindings;
        // Flags' defaults stay out of the environment (Lambda's 4 KB); static pages carry them.
        // The recorder's path too, which a CSP names beside the agent's.
        expect(b.analytics).toEqual({
          agent: agentPath(agentBundle.agent.hash),
          replay: 0.5,
          recorder: agentPath(agentBundle.recorder.hash),
        });
        expect(b.flags).toEqual({ table: 'platform-telemetry' });

        const plain = fakeAws();
        const r2 = yield* deploy(plain, { analytics: true });
        expect(plain.state.route?.an).toEqual({});
        expect(r2.bindings.analytics).toEqual({ agent: agentPath(agentBundle.agent.hash) });
        expect(r2.bindings.flags).toBeUndefined();
      }),
  );

  it.effect('keeps raw browser lines for the analytics retention, prod or not', () =>
    Effect.gen(function* () {
      const retention = Effect.fnUntraced(function* (stage: string, over: Record<string, unknown> = {}) {
        const aws = fakeAws();
        yield* deploy(aws, config, { stage, ...over });
        const group = names.logGroup('site', stage, 'browser');
        expect(aws.sent('CreateLogGroupCommand').map((i) => i.logGroupName)).toContain(group);
        return aws.sent('PutRetentionPolicyCommand').find((i) => i.logGroupName === group)?.retentionInDays;
      });
      expect(yield* retention('prod')).toBe(90);
      expect(yield* retention('pr-3')).toBe(7);
      expect(yield* retention('prod', { analyticsRetentionDays: 30 })).toBe(30);
    }),
  );

  it.effect('refuses analytics on a platform that predates it, before creating anything', () =>
    Effect.gen(function* () {
      const aws = fakeAws();
      expect(yield* rejection(deploy(aws, config, { platform: platform({ analytics: undefined }) }))).toThrow(
        /no analytics ingest yet/,
      );
      expect(aws.calls).toEqual([]);
    }),
  );
});

describe('deploying a stage without analytics', () => {
  it.effect(
    'leaves pages and maps alone, takes beacons nowhere, and keeps an earlier browser log group',
    () =>
      Effect.gen(function* () {
        const aws = fakeAws({ logGroups: [names.logGroup('site', 'prod', 'browser')] });
        const result = yield* deploy(aws, {});
        expect(aws.text('sites/site/prod/d2/index.html')).not.toContain('<script');
        expect(aws.objects.has('sites/site/prod/d2/assets/index-Ab12Cd34.js.map')).toBe(true);
        expect(aws.state.route).not.toHaveProperty('a');
        expect(result.bindings.analytics).toBeUndefined();
        expect(aws.sent('PutObjectCommand').map((i) => i.Key)).not.toContain(
          agentSitesKey(agentBundle.agent.hash),
        );
        expect(aws.calls.map((c) => c.name)).not.toContain('DeleteLogGroupCommand');
        expect(aws.logs).toContain(
          'warn analytics is off in plat.config.ts but the browser log group still exists; keeping it (data)',
        );
      }),
  );
});

describe('destroying a stage with analytics', () => {
  it.effect('deletes its replays with its browser log group', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ logGroups: [names.logGroup('site', 'prod', 'browser')] });
      yield* aws.ctx.run(destroyStage({ app: 'site', stage: 'prod', platform: platform(), keepData: true }));
      expect(aws.sent('ListObjectVersionsCommand')).toContainEqual(
        expect.objectContaining({ Bucket: 'replays', Prefix: names.replayPrefix('site', 'prod') }),
      );
      expect(aws.sent('DeleteLogGroupCommand')).toContainEqual({
        logGroupName: '/platform/apps/site/prod/browser',
      });
    }),
  );
});

describe('analytics policies', () => {
  const bySid = (doc: PolicyDocument) =>
    Object.fromEntries(doc.Statement.map((s) => [s.Sid ?? '', s] as const));

  it('lets a stage with flags read its own flags row, and nothing else of the table', () => {
    const doc = policies.stageRolePolicy({
      app: 'site',
      stage: 'pr-3',
      region: 'us-east-1',
      accountId: ACCT,
      manifest: manifest({ analytics: true, flags: { beta: {} } }),
      platform: platform(),
    });
    expect(bySid(doc).Flags).toEqual({
      Sid: 'Flags',
      Effect: 'Allow',
      Action: 'dynamodb:GetItem',
      Resource: `arn:aws:dynamodb:us-east-1:${ACCT}:table/platform-telemetry`,
      Condition: {
        'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [telemetryKeys.flags('site', 'pr-3')] },
      },
    });
    const none = policies.stageRolePolicy({
      app: 'site',
      stage: 'pr-3',
      region: 'us-east-1',
      accountId: ACCT,
      manifest: manifest({ analytics: true }),
      platform: platform(),
    });
    expect(bySid(none).Flags).toBeUndefined();
  });

  it('bounds stage roles to flags rows, and lets the control plane read replays', () => {
    const boundary = policies.boundaryPolicy({
      region: 'us-east-1',
      accountId: ACCT,
      storageBucket: 'store',
      telemetryTable: 'platform-telemetry',
    });
    expect(bySid(boundary).StageFlags).toMatchObject({
      Action: 'dynamodb:GetItem',
      Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['flags#*#*'] } },
    });
    const cp = policies.controlPlanePolicy({
      region: 'us-east-1',
      accountId: ACCT,
      runtime: {
        artifactsBucket: 'artifacts',
        sitesBucket: 'sites',
        storageBucket: 'store',
        analytics: { replayBucket: 'replays' },
      },
    });
    expect(bySid(cp).PlatformBuckets?.Resource).toEqual(
      expect.arrayContaining(['arn:aws:s3:::replays', 'arn:aws:s3:::replays/*']),
    );
  });
});
