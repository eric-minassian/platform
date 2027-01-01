import { describe, expect, it } from '@effect/vitest';
import {
  agentPath,
  EDGE_SESSION_MIN_SDK,
  edgeSessionKey,
  encodeHeaderChunks,
  HEADERS_FILE,
  headerSetFingerprint,
  headersKvsKey,
  names,
  pinnable,
  type PlatformRuntimeConfig,
  platformNames,
  REALTIME_KVS_KEY,
  type RouteRecord,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { Clock, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { agentBundle } from '../src/agent-bundle.ts';
import { COMPILE_CACHE_FUNCTION } from '../src/compile-cache/build.ts';
import { ensureRealtimePlatform } from '../src/drivers/appsync.ts';
import { deleteKey, putKey, syncPlatformEntry } from '../src/drivers/kvs.ts';
import { ensureFunction } from '../src/drivers/lambda.ts';
import { publishRequestFunction } from '../src/drivers/request-function.ts';
import {
  type DeployStageInput,
  type DeployStageResult,
  LOCAL_VAULT_PATH,
  StageEngine,
  vaultUrlFor,
} from '../src/index.ts';
import { deployStage, destroyStage, rollbackStage } from '../src/stage.ts';
import { cacheControlFor, IMMUTABLE } from '../src/static.ts';
import { backoff, ROLE_PROPAGATION, waitFor } from '../src/util.ts';
import { asCommand, fakeAws as testAws, finish, rejection, runToEnd, until } from './support.ts';

const ACCT = '111122223333';
const KVS = 'arn:aws:cloudfront::111122223333:key-value-store/routes';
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
  kvsArn: KVS,
  ...over,
});

type Input = Record<string, unknown>;
const notFound = (name = 'ResourceNotFoundException') => Object.assign(new Error('not found'), { name });

/**
 * One AWS account in memory, as far as a stage deploy touches it: functions
 * (versions, aliases, reserved concurrency, tags), a table that stays
 * CREATING until `activateTable`, the route store (ETag-checked writes),
 * parameters and the sites bucket. Every command is recorded in order;
 * unknown reads are "not found", lists are empty and other writes succeed.
 */
function fakeAccount(
  opts: {
    route?: RouteRecord;
    etag?: string;
    /** Functions that exist already, with their tags. */
    functions?: Record<string, Record<string, string>>;
    /** Static deployment prefixes already in the sites bucket. */
    prefixes?: string[];
    params?: Record<string, string>;
    tableActive?: boolean;
    /** Fail this command. */
    fail?: string;
    /** Answer these commands instead. */
    handlers?: Record<string, (input: Input) => unknown>;
  } = {},
) {
  const calls: Array<{ name: string; input: Input }> = [];
  const params = new Map(Object.entries(opts.params ?? {}));
  const kvs = { etag: opts.etag ?? 'e1', n: 1, keys: new Map<string, string>() };
  if (opts.route) kvs.keys.set(`${opts.route.app}.example.com`, JSON.stringify(opts.route));
  const fns = new Map(
    Object.entries(opts.functions ?? {}).map(([name, tags]) => [
      name,
      { tags, versions: [] as string[], concurrency: undefined as number | undefined },
    ]),
  );
  const aliases = new Map<string, string>();
  const endpoints = new Map<string, string>();
  const table = { exists: false, active: opts.tableActive ?? true };
  const prefixes = new Set(opts.prefixes ?? []);
  const deleted: string[] = [];
  const arn = (name: string) => `arn:aws:lambda:us-east-1:${ACCT}:function:${name}`;
  const publish = (name: string) => {
    const fn = fns.get(name)!;
    const v = String(fn.versions.length + 1);
    fn.versions.push(v);
    return v;
  };
  const writeKvs = (input: Input, apply: () => void) => {
    if (input.IfMatch !== kvs.etag)
      throw Object.assign(new Error('etag mismatch'), { name: 'ConflictException' });
    apply();
    kvs.etag = `e${++kvs.n}`;
    return { ETag: kvs.etag };
  };
  const handlers: Record<string, (input: Input) => unknown> = {
    // Parameters
    GetParameterCommand: ({ Name }) => {
      const value = params.get(String(Name));
      if (value === undefined) throw notFound('ParameterNotFound');
      return { Parameter: { Value: value } };
    },
    PutParameterCommand: ({ Name, Value }) => params.set(String(Name), String(Value)),
    // The route store
    GetKeyCommand: ({ Key }) => {
      const value = kvs.keys.get(String(Key));
      if (value === undefined) throw notFound();
      return { Value: value };
    },
    DescribeKeyValueStoreCommand: () => ({ ETag: kvs.etag }),
    PutKeyCommand: (input) => writeKvs(input, () => kvs.keys.set(String(input.Key), String(input.Value))),
    UpdateKeysCommand: (input) =>
      writeKvs(input, () => {
        for (const p of (input.Puts as Array<{ Key: string; Value: string }> | undefined) ?? [])
          kvs.keys.set(p.Key, p.Value);
        for (const d of (input.Deletes as Array<{ Key: string }> | undefined) ?? []) kvs.keys.delete(d.Key);
      }),
    DeleteKeyCommand: (input) => {
      if (!kvs.keys.has(String(input.Key))) throw notFound();
      return writeKvs(input, () => kvs.keys.delete(String(input.Key)));
    },
    // The table
    DescribeTableCommand: ({ TableName }) => {
      if (!table.exists) throw notFound();
      return {
        Table: {
          TableName,
          TableArn: `arn:aws:dynamodb:us-east-1:${ACCT}:table/${String(TableName)}`,
          TableStatus: table.active ? 'ACTIVE' : 'CREATING',
          GlobalSecondaryIndexes: ['gsi1', 'gsi2', 'gsi3'].map((IndexName) => ({
            IndexName,
            IndexStatus: table.active ? 'ACTIVE' : 'CREATING',
          })),
        },
      };
    },
    CreateTableCommand: ({ TableName }) => {
      table.exists = true;
      return {
        TableDescription: { TableArn: `arn:aws:dynamodb:us-east-1:${ACCT}:table/${String(TableName)}` },
      };
    },
    DescribeTimeToLiveCommand: () => ({ TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED' } }),
    DescribeContinuousBackupsCommand: () => ({}),
    // Identity, messaging
    CreateUserPoolClientCommand: () => ({ UserPoolClient: { ClientId: 'client-1' } }),
    CreateRoleCommand: ({ RoleName }) => ({ Role: { Arn: `arn:aws:iam::${ACCT}:role/${String(RoleName)}` } }),
    CreateQueueCommand: ({ QueueName }) => ({ QueueUrl: `https://sqs/${String(QueueName)}` }),
    GetQueueAttributesCommand: () => ({ Attributes: { QueueArn: 'arn:aws:sqs:dead' } }),
    CreateEventBusCommand: () => ({ EventBusArn: 'arn:aws:events:bus' }),
    PutRuleCommand: ({ Name }) => ({ RuleArn: `arn:aws:events:rule/${String(Name)}` }),
    ListTargetsByRuleCommand: () => ({ Targets: [] }),
    CreateScheduleGroupCommand: () => ({ ScheduleGroupArn: 'arn:aws:scheduler:group' }),
    // Functions
    GetFunctionConfigurationCommand: ({ FunctionName, Qualifier }) => {
      const fn = fns.get(String(FunctionName));
      if (!fn || (typeof Qualifier === 'string' && !fn.versions.includes(Qualifier))) throw notFound();
      return { FunctionArn: arn(String(FunctionName)), State: 'Active', LastUpdateStatus: 'Successful' };
    },
    CreateFunctionCommand: ({ FunctionName, Tags, Publish }) => {
      fns.set(String(FunctionName), {
        tags: Tags as Record<string, string>,
        versions: [],
        concurrency: undefined,
      });
      return {
        FunctionArn: arn(String(FunctionName)),
        Version: Publish ? publish(String(FunctionName)) : '$LATEST',
      };
    },
    UpdateFunctionCodeCommand: ({ FunctionName, Publish }) => ({
      Version: Publish ? publish(String(FunctionName)) : '$LATEST',
    }),
    GetFunctionConcurrencyCommand: ({ FunctionName }) => ({
      ReservedConcurrentExecutions: fns.get(String(FunctionName))?.concurrency,
    }),
    PutFunctionConcurrencyCommand: ({ FunctionName, ReservedConcurrentExecutions }) => {
      fns.get(String(FunctionName))!.concurrency = ReservedConcurrentExecutions as number;
      return {};
    },
    DeleteFunctionConcurrencyCommand: ({ FunctionName }) => {
      fns.get(String(FunctionName))!.concurrency = undefined;
      return {};
    },
    ListEventSourceMappingsCommand: () => ({ EventSourceMappings: [] }),
    DescribeLogGroupsCommand: () => ({ logGroups: [] }),
    GetAliasCommand: ({ FunctionName, Name }) => {
      const v = aliases.get(`${String(FunctionName)}:${String(Name)}`);
      if (!v) throw notFound();
      return { FunctionVersion: v };
    },
    CreateAliasCommand: ({ FunctionName, Name, FunctionVersion }) =>
      aliases.set(`${String(FunctionName)}:${String(Name)}`, String(FunctionVersion)),
    UpdateAliasCommand: ({ FunctionName, Name, FunctionVersion }) =>
      aliases.set(`${String(FunctionName)}:${String(Name)}`, String(FunctionVersion)),
    CreateFunctionUrlConfigCommand: ({ Qualifier }) => ({
      FunctionUrl: `https://${String(Qualifier)}.lambda-url.us-east-1.on.aws/`,
    }),
    ListVersionsByFunctionCommand: ({ FunctionName }) => ({
      Versions: [
        { Version: '$LATEST' },
        ...(fns.get(String(FunctionName))?.versions ?? []).map((Version) => ({ Version })),
      ],
    }),
    DeleteFunctionCommand: ({ FunctionName, Qualifier }) => {
      if (Qualifier) {
        const fn = fns.get(String(FunctionName))!;
        fn.versions = fn.versions.filter((v) => v !== Qualifier);
      } else {
        if (!fns.delete(String(FunctionName))) throw notFound();
        deleted.push(String(FunctionName));
      }
      return {};
    },
    GetResourcesCommand: ({ TagFilters }) => ({
      ResourceTagMappingList: [...fns]
        .filter(([, fn]) =>
          (TagFilters as Array<{ Key: string; Values: string[] }>).every((f) =>
            f.Values.includes(fn.tags?.[f.Key] ?? ''),
          ),
        )
        .map(([name]) => ({ ResourceARN: arn(name) })),
    }),
    // A Web Function (instance mode): created with its first revision and endpoint.
    CreateWebFunctionCommand: ({ endpointConfig }) => {
      const { endpointName } = endpointConfig as { endpointName: string };
      endpoints.set(endpointName, 'r1');
      return { functionArn: 'arn:web', revision: { revisionId: 'r1' } };
    },
    GetWebFunctionRevisionCommand: () => ({ state: 'Active' }),
    GetWebFunctionEndpointCommand: ({ endpointName }) => {
      const revisionId = endpoints.get(String(endpointName));
      if (!revisionId) throw notFound();
      return {
        state: 'Active',
        endpointArn: `arn:web/${String(endpointName)}`,
        domainName: `${String(endpointName)}.web.example`,
        revisionWeights: [{ revisionId, weight: 100 }],
      };
    },
    ListWebFunctionRevisionsCommand: () => ({ revisions: [] }),
    // AppSync's public key: one, far from expiry.
    ListApiKeysCommand: () => ({
      apiKeys: [
        {
          id: 'key1',
          description: platformNames.realtimePublicKey,
          expires: Date.now() / 1000 + 360 * 86_400,
        },
      ],
    }),
    // The sites bucket
    GetObjectCommand: () => ({
      Body: {
        transformToByteArray: async () =>
          zipSync({ 'index.html': strToU8('<!doctype html>'), 'assets/app-Ab12Cd34.js': strToU8('1') }),
      },
    }),
    ListObjectsV2Command: ({ Delimiter, Prefix }) =>
      Delimiter
        ? {
            CommonPrefixes: [...prefixes]
              .filter((p) => p.startsWith(String(Prefix)))
              .map((p) => ({ Prefix: p })),
          }
        : { KeyCount: [...prefixes].some((p) => p.startsWith(String(Prefix))) ? 1 : 0 },
    ListObjectVersionsCommand: ({ Prefix }) => {
      if (prefixes.delete(String(Prefix))) deleted.push(String(Prefix));
      return {};
    },
  };
  const send = async (cmd: { constructor: { name: string }; input: Input }) => {
    const name = cmd.constructor.name;
    calls.push({ name, input: cmd.input });
    if (name === opts.fail) throw Object.assign(new Error(`${name} failed`), { name: 'ServiceException' });
    const handler = opts.handlers?.[name] ?? handlers[name];
    if (handler) return handler(cmd.input);
    if (/^(Get|Describe|Head)/.test(name)) throw notFound();
    return {};
  };
  const logs: string[] = [];
  // The test layer's clients are real ones sending here, so URLs can be presigned with S3's.
  const ctx = testAws((call) => send(asCommand(call)), {
    accountId: ACCT,
    onLog: (e) => logs.push(`${e.level} ${e.msg}`),
  });
  const index = (name: string, match: (input: Input) => boolean = () => true) =>
    calls.findIndex((c) => c.name === name && match(c.input));
  const count = (name: string) => calls.filter((c) => c.name === name).length;
  /** Calls to the route store's API, every one billed. */
  const kvsCalls = () =>
    calls.filter((c) =>
      /^(GetKey|PutKey|UpdateKeys|DeleteKey|ListKeys|DescribeKeyValueStore)Command$/.test(c.name),
    ).length;
  return {
    ctx,
    calls,
    logs,
    params,
    kvs,
    fns,
    deleted,
    index,
    count,
    kvsCalls,
    activateTable: () => {
      table.active = true;
    },
    sent: (name: string) => calls.filter((c) => c.name === name).map((c) => c.input),
  };
}

const remembered = (etag: string) => ({
  [platformNames.routeStoreETagParameter]: JSON.stringify({ arn: KVS, etag }),
});

const artifacts = {
  server: { bucket: 'artifacts', key: 'shop/prod/d2/server.zip' },
  worker: { bucket: 'artifacts', key: 'shop/prod/d2/worker.zip' },
  static: { bucket: 'artifacts', key: 'shop/prod/d2/static.zip' },
};
const route = (d: string, over: Partial<RouteRecord> = {}): RouteRecord => ({
  v: 1,
  app: 'shop',
  stage: 'prod',
  d,
  o: 'live.lambda-url.us-east-1.on.aws',
  c: 'r',
  k: 'secret',
  s: `shop/prod/${d}`,
  r: ['/api/'],
  spa: 1,
  ...over,
});
const tags = { 'platform:managed': 'true', 'platform:app': 'shop', 'platform:stage': 'prod' };

const deployInput = (
  config: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
): DeployStageInput => ({
  manifest: parseManifestSync({ name: 'shop', web: { server: 'src/server.ts', static: 'dist' }, ...config }),
  stage: 'prod',
  deploymentId: 'd2',
  platform: platform(),
  artifacts,
  webMode: 'function',
  webCompute: 'request',
  ...over,
});

const deploy = (
  aws: ReturnType<typeof fakeAccount>,
  config: Record<string, unknown> = {},
  over: Record<string, unknown> = {},
) => aws.ctx.run(deployStage(deployInput(config, over)));

describe('response headers', () => {
  const csp = "default-src 'self'";
  const headers = { 'Content-Security-Policy': csp, 'Permissions-Policy': 'camera=()' };
  const stored = (aws: ReturnType<typeof fakeAccount>) =>
    [...aws.kvs.keys.keys()].filter((k) => k.includes('#h')).toSorted();

  it.effect('writes the route and its header pieces in one billed call, and the 404 page’s copy', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ route: route('d1'), params: remembered('e1') });
      const result = yield* deploy(
        aws,
        { web: { server: 'src/server.ts', static: 'dist', headers } },
        { liveRoute: route('d1') },
      );
      expect(aws.kvsCalls()).toBe(1);
      expect(result.route?.h).toBe(1);
      // With the set's fingerprint, so a later deploy that changes it isn't pinned.
      expect(result.route?.hs).toBe(headerSetFingerprint(encodeHeaderChunks(result.responseHeaders!)));
      // A same-origin app needs nothing more of its CSP than frame-ancestors' default.
      expect(result.responseHeaders).toEqual({
        'content-security-policy': `${csp}; frame-ancestors 'self'`,
        'permissions-policy': 'camera=()',
      });
      expect(JSON.parse(aws.kvs.keys.get('shop.example.com')!)).toMatchObject({ d: 'd2', h: 1 });
      expect(JSON.parse(aws.kvs.keys.get(headersKvsKey('shop.example.com', 0))!)).toEqual(
        result.responseHeaders,
      );
      const file = aws.sent('PutObjectCommand').find((p) => p.Key === `shop/prod/d2/${HEADERS_FILE}`);
      expect(JSON.parse(String(file?.Body))).toEqual(result.responseHeaders);
    }),
  );

  it.effect('adds what the stage’s storage and sign-in need, from its bindings', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1') });
      const result = yield* deploy(
        aws,
        {
          web: {
            server: 'src/server.ts',
            static: 'dist',
            headers: { 'Content-Security-Policy': "default-src 'self'; form-action 'self'" },
          },
          storage: ['receipts'],
          auth: true,
        },
        {
          liveRoute: null,
          platform: platform({ userPoolId: 'pool', loginUrl: 'https://login.example.com' }),
        },
      );
      expect(result.responseHeaders?.['content-security-policy']).toBe(
        [
          "default-src 'self'",
          "form-action 'self' https://login.example.com",
          "connect-src 'self' https://store.s3.us-east-1.amazonaws.com",
          "img-src 'self' https://store.s3.us-east-1.amazonaws.com",
          "media-src 'self' https://store.s3.us-east-1.amazonaws.com",
          "frame-ancestors 'self'",
        ].join('; '),
      );
    }),
  );

  it.effect('names the agent’s scripts on every origin prod serves, its hosts aliases too', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1') });
      const result = yield* deploy(
        aws,
        {
          web: { static: 'dist', headers: { 'Content-Security-Policy': "script-src 'sha256-x='" } },
          analytics: { replay: true },
        },
        {
          liveRoute: null,
          artifacts: { static: artifacts.static },
          platform: platform({
            hosts: { 'www.example.com': { app: 'shop' } },
            analytics: { replayBucket: 'replays' },
          }),
        },
      );
      const scripts = [agentPath(agentBundle.agent.hash), agentPath(agentBundle.recorder.hash)];
      expect(result.responseHeaders?.['content-security-policy']).toBe(
        `script-src 'sha256-x=' ${['https://shop.example.com', 'https://www.example.com']
          .flatMap((o) => scripts.map((p) => `${o}${p}`))
          .join(' ')}; frame-ancestors 'self'`,
      );
    }),
  );

  it.effect(
    'drops the pieces a smaller set no longer names once the route is written, and a set that went',
    () =>
      Effect.gen(function* () {
        const aws = fakeAccount({ route: route('d1', { h: 3 }), params: remembered('e1') });
        for (const i of [0, 1, 2]) aws.kvs.keys.set(headersKvsKey('shop.example.com', i), 'x');
        const result = yield* deploy(aws, {}, { liveRoute: route('d1', { h: 3 }) });
        expect(result.route?.h).toBeUndefined();
        expect(result.responseHeaders).toBeUndefined();
        expect(stored(aws)).toEqual([]);
        expect(aws.index('PutKeyCommand')).toBeLessThan(aws.index('DeleteKeyCommand'));
      }),
  );

  it.effect('writes a rollback target’s headers back with its route, and a destroy deletes them', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        route: route('d2'),
        params: remembered('e1'),
        functions: { 'shop--prod--web': tags },
        prefixes: ['shop/prod/d1/', 'shop/prod/d2/'],
      });
      aws.fns.get('shop--prod--web')!.versions.push('1', '2');
      const written = yield* aws.ctx.run(
        rollbackStage({
          app: 'shop',
          stage: 'prod',
          platform: platform(),
          // As recorded at its deploy, before a later deploy's set replaced its pieces.
          route: route('d1', { h: 1 }),
          version: '1',
          liveRoute: route('d2'),
          responseHeaders: { 'permissions-policy': 'camera=()' },
        }),
      );
      expect([written.h, written.hs]).toEqual([
        1,
        headerSetFingerprint(['{"permissions-policy":"camera=()"}']),
      ]);
      expect(aws.kvs.keys.get(headersKvsKey('shop.example.com', 0))).toBe(
        '{"permissions-policy":"camera=()"}',
      );

      yield* aws.ctx.run(
        destroyStage({
          app: 'shop',
          stage: 'prod',
          platform: platform(),
          liveRoute: written,
          keepData: true,
        }),
      );
      expect(stored(aws)).toEqual([]);
      expect(aws.kvs.keys.has('shop.example.com')).toBe(false);
    }),
  );
});

describe('deployStage and the route store', () => {
  it.effect('makes a single billed call when told the live route and the store’s ETag is remembered', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ route: route('d1'), params: remembered('e1') });
      yield* deploy(aws, {}, { liveRoute: route('d1') });
      expect(aws.kvsCalls()).toBe(1);
      expect(aws.sent('PutKeyCommand')).toMatchObject([{ Key: 'shop.example.com', IfMatch: 'e1' }]);
      // The next write starts from the ETag this one left.
      expect(JSON.parse(aws.params.get(platformNames.routeStoreETagParameter)!)).toEqual({
        arn: KVS,
        etag: 'e2',
      });
    }),
  );

  it.effect('reads the route and the ETag when nobody passes or remembers them, as before', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ route: route('d1') });
      yield* deploy(aws);
      expect(aws.calls.map((c) => c.name).filter((n) => /Key|KeyValueStore/.test(n))).toEqual([
        'GetKeyCommand',
        'DescribeKeyValueStoreCommand',
        'PutKeyCommand',
      ]);
    }),
  );

  it.effect('takes `null` for a stage that serves nothing yet', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1') });
      yield* deploy(aws, {}, { liveRoute: null });
      expect(aws.kvsCalls()).toBe(1);
    }),
  );

  it.effect('reads the store’s ETag and writes again when another writer moved it on', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ etag: 'e7', params: remembered('e1') });
      yield* aws.ctx.run(putKey(KVS, 'shop.example.com', '{}'));
      expect(aws.calls.map((c) => c.name).filter((n) => /Key/.test(n))).toEqual([
        'PutKeyCommand',
        'DescribeKeyValueStoreCommand',
        'PutKeyCommand',
      ]);
      expect(aws.kvs.keys.get('shop.example.com')).toBe('{}');
    }),
  );

  it.effect('never takes another store’s remembered ETag', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        params: { [platformNames.routeStoreETagParameter]: JSON.stringify({ arn: 'arn:other', etag: 'e1' }) },
      });
      yield* aws.ctx.run(putKey(KVS, 'a', '1'));
      expect(aws.calls.map((c) => c.name).filter((n) => /Key/.test(n))).toEqual([
        'DescribeKeyValueStoreCommand',
        'PutKeyCommand',
      ]);
    }),
  );

  it.effect('lets concurrent writers each land', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1') });
      yield* aws.ctx.run(
        Effect.all(
          ['a', 'b', 'c'].map((k) => putKey(KVS, `${k}.example.com`, k)),
          { concurrency: 'unbounded' },
        ),
      );
      expect([...aws.kvs.keys.keys()].toSorted()).toEqual([
        'a.example.com',
        'b.example.com',
        'c.example.com',
      ]);
    }),
  );

  it.effect('deletes with one call, and leaves the ETag alone when there was nothing to delete', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ route: route('d1'), params: remembered('e1') });
      yield* aws.ctx.run(deleteKey(KVS, 'shop.example.com'));
      yield* aws.ctx.run(deleteKey(KVS, 'shop.example.com'));
      expect(aws.calls.map((c) => c.name).filter((n) => /Key/.test(n))).toEqual([
        'DeleteKeyCommand',
        'DeleteKeyCommand',
      ]);
      expect(JSON.parse(aws.params.get(platformNames.routeStoreETagParameter)!) as unknown).toMatchObject({
        etag: 'e2',
      });
    }),
  );

  it.effect('gives a stage’s first route a pin key, and each later one the same', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1'), functions: { 'shop--prod--web': tags } });
      const first = (yield* deploy(aws, {}, { liveRoute: null })).route!;
      expect(first.pk).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(JSON.parse(aws.kvs.keys.get('shop.example.com')!)).toEqual(first);
      const second = (yield* deploy(aws, {}, { liveRoute: first, deploymentId: 'd3' })).route!;
      expect(second).toMatchObject({ d: 'd3', s: 'shop/prod/d3', pk: first.pk });
      // It differs only in its build, so the deployer can pin it.
      expect(pinnable([first], second)).toBe(true);
      const routes = { web: { server: 'src/server.ts', static: 'dist', serverRoutes: ['/api/', '/rpc/'] } };
      const third = (yield* deploy(aws, routes, { liveRoute: second, deploymentId: 'd4' })).route!;
      expect(third.pk).toBe(first.pk);
      expect(pinnable([second], third)).toBe(false);
    }),
  );

  it.effect('leaves the pin key out of a route the store has no room left for', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1'), functions: { 'shop--prod--web': tags } });
      // 1,010 bytes without the key, 1,040 with it.
      const serverRoutes = Array.from(
        { length: 38 },
        (_, i) => `/route-number-${String(i).padStart(4, '0')}/`,
      );
      const { route: written } = yield* deploy(
        aws,
        { web: { server: 'src/server.ts', static: 'dist', serverRoutes } },
        { liveRoute: null },
      );
      expect(written?.r).toHaveLength(38);
      expect(written).not.toHaveProperty('pk');
      const stored = aws.kvs.keys.get('shop.example.com') ?? '';
      expect(new TextEncoder().encode(stored).length).toBeLessThanOrEqual(1024);
    }),
  );

  it.effect('rolls back with a new pin key, revoking pins issued before it', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        route: route('d2', { pk: 'stage-key' }),
        params: remembered('e1'),
        functions: { 'shop--prod--web': tags },
        prefixes: ['shop/prod/d1/', 'shop/prod/d2/'],
      });
      aws.fns.get('shop--prod--web')!.versions.push('1', '2');
      const written = yield* aws.ctx.run(
        rollbackStage({
          app: 'shop',
          stage: 'prod',
          platform: platform(),
          route: route('d1', { pk: 'stage-key' }),
          version: '1',
          liveRoute: route('d2', { pk: 'stage-key' }),
        }),
      );
      expect(written.pk).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(written.pk).not.toBe('stage-key');
      expect((JSON.parse(aws.kvs.keys.get('shop.example.com')!) as RouteRecord).pk).toBe(written.pk);
    }),
  );

  it.effect('rolls back with one call when told the live route', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        route: route('d2'),
        params: remembered('e1'),
        functions: { 'shop--prod--web': tags },
        prefixes: ['shop/prod/d1/', 'shop/prod/d2/'],
      });
      aws.fns.get('shop--prod--web')!.versions.push('1', '2');
      yield* aws.ctx.run(
        rollbackStage({
          app: 'shop',
          stage: 'prod',
          platform: platform(),
          route: route('d1'),
          version: '1',
          liveRoute: route('d2'),
        }),
      );
      expect(aws.kvsCalls()).toBe(1);
    }),
  );
});

describe('the platform’s own route-store entries', () => {
  it.effect('skip the store while what they would write is what was last written, for a week', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1') });
      let synced = 0;
      const sync = (content: string, now: number) =>
        TestClock.setTime(now).pipe(
          Effect.andThen(
            aws.ctx.run(
              syncPlatformEntry(
                { kvsArn: KVS, entry: 'hosts', content },
                Effect.sync(() => {
                  synced++;
                }),
              ),
            ),
          ),
        );
      const day = 86_400_000;
      expect(yield* sync('a', 0)).toBe(true);
      expect(yield* sync('a', day)).toBe(false);
      expect(yield* sync('b', 2 * day)).toBe(true);
      expect(yield* sync('b', 8 * day)).toBe(false);
      // A week after it was last written, the store is checked again.
      expect(yield* sync('b', 9 * day + 1)).toBe(true);
      expect(synced).toBe(3);
    }),
  );

  it.effect('keep the nightly realtime run off the store while its entry is current', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1') });
      const realtime = platform({
        realtime: { apiId: 'api', httpDomain: 'http.example', realtimeDomain: 'rt.example' },
      });
      yield* aws.ctx.run(ensureRealtimePlatform(realtime));
      expect(aws.kvsCalls()).toBe(2);
      expect(JSON.parse(aws.kvs.keys.get(REALTIME_KVS_KEY)!)).toMatchObject({ k: 'key1' });
      yield* aws.ctx.run(ensureRealtimePlatform(realtime));
      yield* aws.ctx.run(ensureRealtimePlatform(realtime));
      expect(aws.kvsCalls()).toBe(2);
    }),
  );

  it.effect('skip listing the store for hosts that are what was last written', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1') });
      const hosts = platform({ hosts: { 'www.example.com': { app: 'shop' } } });
      yield* Effect.gen(function* () {
        const engine = yield* StageEngine;
        expect(yield* engine.ensureHosts(hosts)).toEqual(['www.example.com']);
        expect(yield* engine.ensureHosts(hosts)).toEqual([]);
      }).pipe(Effect.provide(StageEngine.layer.pipe(Layer.provide(aws.ctx.layer))));
      expect(aws.count('ListKeysCommand')).toBe(1);
    }),
  );
});

describe('deployStage ordering', () => {
  it.effect('cleans up old versions and files only after the route is written, and says so first', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        route: route('d1'),
        params: remembered('e1'),
        functions: { 'shop--prod--web': tags },
        prefixes: ['shop/prod/d0a/', 'shop/prod/d0b/', 'shop/prod/d0c/', 'shop/prod/d1/'],
      });
      aws.fns.get('shop--prod--web')!.versions.push('1', '2', '3', '4');
      let routedAt = -1;
      const result = yield* deploy(
        aws,
        {},
        {
          liveRoute: route('d1'),
          onRouteWritten: (r: DeployStageResult) =>
            Effect.sync(() => {
              routedAt = aws.calls.length;
              expect(r.route?.d).toBe('d2');
            }),
        },
      );
      const put = aws.index('PutKeyCommand');
      expect(routedAt).toBeGreaterThan(put);
      // Old versions (beyond the newest three and the aliases') and static prefixes go after it.
      const pruned = aws.index('DeleteFunctionCommand', (i) => Boolean(i.Qualifier));
      const listed = aws.index('ListObjectsV2Command', (i) => Boolean(i.Delimiter));
      expect(pruned).toBeGreaterThanOrEqual(routedAt);
      expect(listed).toBeGreaterThanOrEqual(routedAt);
      expect(aws.deleted).toEqual(['shop/prod/d0a/']);
      expect(result.route?.d).toBe('d2');
    }),
  );

  it.effect('only warns when cleanup fails: the deployment is live', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ route: route('d1'), params: remembered('e1'), fail: 'ListObjectsV2Command' });
      yield* deploy(aws, {}, { liveRoute: route('d1') });
      expect(aws.kvs.keys.get('shop.example.com')).toContain('"d":"d2"');
      expect(aws.logs).toContainEqual(expect.stringMatching(/^warn could not clean up old static files/));
    }),
  );

  it.effect('leaves the route alone when something fails before it', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        route: route('d1'),
        params: remembered('e1'),
        fail: 'CreateFunctionUrlConfigCommand',
      });
      expect(yield* rejection(deploy(aws, {}, { liveRoute: route('d1') }))).toThrow(
        /CreateFunctionUrlConfigCommand failed/,
      );
      expect(aws.count('PutKeyCommand')).toBe(0);
      expect(JSON.parse(aws.kvs.keys.get('shop.example.com')!) as unknown).toMatchObject({ d: 'd1' });
    }),
  );

  it.effect('stops every other step when one fails, aborting their calls in flight', () =>
    Effect.gen(function* () {
      // The table never becomes ACTIVE, so the worker's chain waits on it; the static files fail.
      const aws = fakeAccount({ params: remembered('e1'), tableActive: false, fail: 'PutObjectCommand' });
      const error = yield* Effect.flip(
        deploy(aws, { db: true, crons: { tick: '*/5 * * * *' } }, { liveRoute: null }),
      );
      expect(error).toMatchObject({ _tag: 'AwsError', message: 'PutObjectCommand failed' });
      // Nothing runs on: the table's polls stopped with the deploy, and nothing was routed.
      const looks = aws.count('DescribeTableCommand');
      yield* TestClock.adjust('10 minutes');
      expect(aws.count('DescribeTableCommand')).toBe(looks);
      expect(aws.count('CreateScheduleCommand')).toBe(0);
      expect(aws.count('PutKeyCommand')).toBe(0);
    }),
  );

  it.effect(
    'builds a new stage’s worker while its table becomes ACTIVE, and points triggers at it only after',
    () =>
      Effect.gen(function* () {
        const aws = fakeAccount({ params: remembered('e1'), tableActive: false });
        const deployed = yield* Effect.forkChild(
          Effect.provide(
            deployStage(deployInput({ db: true, crons: { tick: '*/5 * * * *' } }, { liveRoute: null })),
            aws.ctx.layer,
          ),
        );
        yield* until(
          'the worker',
          () => aws.index('CreateFunctionCommand', (i) => i.FunctionName === 'shop--prod--worker') >= 0,
        );
        // A minute of the table's polls on: the worker is there, its triggers and the route aren't.
        yield* TestClock.adjust('1 minute');
        expect(aws.count('CreateScheduleCommand')).toBe(0);
        expect(aws.count('PutKeyCommand')).toBe(0);
        aws.activateTable();
        yield* finish(deployed);
        expect(aws.index('CreateScheduleCommand')).toBeGreaterThan(
          aws.index('CreateFunctionCommand', (i) => i.FunctionName === 'shop--prod--worker'),
        );
      }),
  );

  it.effect(
    'keeps a reachable worker off a new table until it is ACTIVE, even on a stage without a route',
    () =>
      Effect.gen(function* () {
        // A worker-only stage (crons, no route) turning `db` on. Its function hasn't shown up in the
        // tagging API yet, which a consistent read still finds.
        const aws = fakeAccount({
          params: remembered('e1'),
          tableActive: false,
          functions: { 'shop--prod--worker': {} },
        });
        const deployed = yield* Effect.forkChild(
          Effect.provide(
            deployStage({
              manifest: parseManifestSync({ name: 'shop', db: true, crons: { tick: '*/5 * * * *' } }),
              stage: 'prod',
              deploymentId: 'd2',
              platform: platform(),
              artifacts: { worker: artifacts.worker },
              liveRoute: null,
            }),
            aws.ctx.layer,
          ),
        );
        yield* until('the table', () => aws.count('CreateTableCommand') > 0);
        yield* until('a look at the table', () => aws.count('DescribeTableCommand') > 2);
        expect(aws.count('UpdateFunctionConfigurationCommand')).toBe(0);
        aws.activateTable();
        yield* finish(deployed);
        expect(aws.sent('UpdateFunctionConfigurationCommand')).toMatchObject([
          { FunctionName: 'shop--prod--worker' },
        ]);
      }),
  );

  it.effect('finds the stage’s worker functions by tag and deletes the undeclared after the route flip', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        route: route('d1'),
        params: remembered('e1'),
        functions: {
          'shop--prod--worker': tags,
          [names.handlerFunction('shop', 'prod', 'queue', 'gone')]: tags,
          'other--prod--worker': { ...tags, 'platform:app': 'other' },
        },
      });
      yield* deploy(aws, { queues: { jobs: {} } }, { liveRoute: route('d1') });
      expect(aws.count('ListFunctionsCommand')).toBe(0);
      expect(aws.deleted).toEqual([names.handlerFunction('shop', 'prod', 'queue', 'gone')]);
      expect(aws.index('DeleteFunctionCommand', (i) => !i.Qualifier)).toBeGreaterThan(
        aws.index('PutKeyCommand'),
      );
    }),
  );
});

it.effect('tells the SDK which payloads to keep out of the log, even when that’s none', () =>
  Effect.gen(function* () {
    const unlogged = (config: Record<string, unknown>) =>
      Effect.map(
        deploy(
          fakeAccount({ route: route('d1'), params: remembered('e1') }),
          { worker: { entry: 'src/worker.ts' }, ...config },
          { liveRoute: route('d1') },
        ),
        (result) => result.bindings.jobs?.unlogged,
      );
    expect(yield* unlogged({ queues: { jobs: {} } })).toEqual([]);
    expect(
      yield* unlogged({ queues: { jobs: {}, cards: { logPayload: false } }, events: { signup: {} } }),
    ).toEqual(['queue:cards']);
  }),
);

describe('request-mode servers’ reserved concurrency', () => {
  it.effect('reserves `web.reservedConcurrency` for the server, and removes it once unset', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ route: route('d1'), params: remembered('e1') });
      const web = { server: 'src/server.ts', static: 'dist' };
      yield* deploy(
        aws,
        { web: { ...web, compute: 'request', reservedConcurrency: 50 } },
        { liveRoute: route('d1') },
      );
      expect(aws.fns.get('shop--prod--web')!.concurrency).toBe(50);
      expect(aws.index('PutFunctionConcurrencyCommand')).toBeLessThan(aws.index('PutKeyCommand'));
      yield* deploy(aws, { web }, { liveRoute: route('d1'), deploymentId: 'd3' });
      expect(aws.fns.get('shop--prod--web')!.concurrency).toBeUndefined();
      expect(aws.sent('DeleteFunctionConcurrencyCommand')).toEqual([{ FunctionName: 'shop--prod--web' }]);
    }),
  );
});

describe('the stage’s user pool client', () => {
  const pooled = {
    platform: platform({ userPoolId: 'us-east-1_pool', loginUrl: 'https://login.example.com' }),
  };
  const created = (aws: ReturnType<typeof fakeAccount>) => aws.sent('CreateUserPoolClientCommand').at(-1)!;

  it.effect(
    'signs in with passkeys and never lets an app without `auth.account` hold the account scope',
    () =>
      Effect.gen(function* () {
        const aws = fakeAccount({ route: route('d1'), params: remembered('e1') });
        const result = yield* deploy(aws, { auth: true }, { liveRoute: route('d1'), ...pooled });
        expect(created(aws)).toMatchObject({
          ExplicitAuthFlows: ['ALLOW_REFRESH_TOKEN_AUTH', 'ALLOW_USER_AUTH'],
          AllowedOAuthScopes: ['openid', 'email', 'profile'],
          CallbackURLs: ['https://shop.example.com/__platform/auth/callback'],
          LogoutURLs: ['https://shop.example.com/'],
        });
        expect(result.bindings.auth).not.toHaveProperty('account');
        expect(result.bindings.auth).not.toHaveProperty('native');
        expect(result.bindings.auth?.domain).toBe('example.com');
      }),
  );

  it.effect(
    'gives an `auth.required` route its edge session key, for a build whose server sets the cookie',
    () =>
      Effect.gen(function* () {
        const aws = fakeAccount({ route: route('d1'), params: remembered('e1') });
        const required = { auth: { required: true } };
        const sdk = EDGE_SESSION_MIN_SDK;
        const result = yield* deploy(aws, required, { liveRoute: route('d1'), ...pooled, sdk });
        const key = yield* Effect.promise(() => edgeSessionKey(result.bindings.stageKey!));
        expect(result.route?.u).toBe(key);
        expect(JSON.parse(aws.kvs.keys.get('shop.example.com')!)).toMatchObject({ u: key });
        // An older build, one that doesn't say, or an app that only offers sign-in: none.
        for (const [config, over] of [
          [required, { sdk: '0.12.1' }],
          [required, {}],
          [{ auth: true }, { sdk }],
        ] as const) {
          const other = yield* deploy(aws, config, { liveRoute: route('d1'), ...pooled, ...over });
          expect(other.route).not.toHaveProperty('u');
        }
      }),
  );

  it.effect('gives an `auth.account` app the account scope, and native callbacks on its own host', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ route: route('d1'), params: remembered('e1') });
      const native = { callbacks: ['com.example.shop:/callback', '/native/callback'] };
      const result = yield* deploy(
        aws,
        { auth: { account: true, native } },
        { liveRoute: route('d1'), ...pooled },
      );
      const urls = ['com.example.shop:/callback', 'https://shop.example.com/native/callback'];
      expect(created(aws)).toMatchObject({
        AllowedOAuthScopes: ['openid', 'email', 'profile', 'aws.cognito.signin.user.admin'],
        CallbackURLs: ['https://shop.example.com/__platform/auth/callback', ...urls],
        LogoutURLs: ['https://shop.example.com/', ...urls],
      });
      expect(result.bindings.auth).toMatchObject({ account: true, native: urls });
    }),
  );

  it.effect('deploys a preview without a login style when the pool is full, and no other stage', () =>
    Effect.gen(function* () {
      const handlers = {
        CreateManagedLoginBrandingCommand: () => {
          throw Object.assign(new Error('maximum quota of 20'), { name: 'LimitExceededException' });
        },
      };
      const preview = fakeAccount({ params: remembered('e1'), handlers });
      const result = yield* deploy(preview, { auth: true }, { stage: 'pr-7', liveRoute: null, ...pooled });
      expect(result.route?.d).toBe('d2');
      expect(result.bindings.auth?.clientId).toBe('client-1');
      expect(preview.logs).toContainEqual(expect.stringMatching(/^warn .*sign-in page can't open/));

      const prod = fakeAccount({ route: route('d1'), params: remembered('e1'), handlers });
      expect(yield* rejection(deploy(prod, { auth: true }, { liveRoute: route('d1'), ...pooled }))).toThrow(
        /sign-in page can't open/,
      );
      // What was live still is.
      expect(JSON.parse(prod.kvs.keys.get('shop.example.com')!)).toMatchObject({ d: 'd1' });
    }),
  );

  it.effect('goes with the stage, its login style first', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        handlers: {
          ListUserPoolClientsCommand: () => ({
            UserPoolClients: [
              { ClientName: 'shop--prod', ClientId: 'c1' },
              { ClientName: 'shop--pr-7', ClientId: 'c2' },
            ],
          }),
          DescribeManagedLoginBrandingByClientCommand: ({ ClientId }) => ({
            ManagedLoginBranding: { ManagedLoginBrandingId: `style-of-${String(ClientId)}` },
          }),
        },
      });
      yield* aws.ctx.run(destroyStage({ app: 'shop', stage: 'pr-7', ...pooled }));
      const pool = { UserPoolId: 'us-east-1_pool' };
      expect(aws.calls.filter((c) => /^Delete(ManagedLogin|UserPool)/.test(c.name))).toEqual([
        {
          name: 'DeleteManagedLoginBrandingCommand',
          input: { ...pool, ManagedLoginBrandingId: 'style-of-c2' },
        },
        { name: 'DeleteUserPoolClientCommand', input: { ...pool, ClientId: 'c2' } },
      ]);
    }),
  );
});

describe('an `e2ee` stage', () => {
  const page = '<!doctype html><html><head><title>Shop</title></head><body></body></html>';
  const withPage = {
    handlers: {
      GetObjectCommand: () => ({
        Body: { transformToByteArray: async () => zipSync({ 'index.html': strToU8(page) }) },
      }),
    },
  };
  const e2ePlatform = platform({
    userPoolId: 'us-east-1_pool',
    loginUrl: 'https://login.example.com',
    analytics: { replayBucket: 'replays' },
  });
  const html = (aws: ReturnType<typeof fakeAccount>) => {
    const body = aws.sent('PutObjectCommand').find((p) => p.Key === 'shop/prod/d2/index.html')?.Body;
    return body instanceof Uint8Array ? strFromU8(body) : String(body);
  };

  it.effect('binds the platform’s vault, and its pages’ replays record no text', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1'), ...withPage });
      const result = yield* deploy(
        aws,
        { auth: true, e2ee: true, analytics: { replay: true } },
        { liveRoute: null, platform: e2ePlatform },
      );
      expect(result.bindings.e2ee).toEqual({ vault: 'https://vault.example.com' });
      expect(result.bindings.analytics).toMatchObject({ maskText: true });
      expect(html(aws)).toContain(
        `<script async src="${agentPath(agentBundle.agent.hash)}" data-rev="d2" data-mask="text"></script>`,
      );
    }),
  );

  it.effect('leaves an app without `e2ee` as it was', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({ params: remembered('e1'), ...withPage });
      const result = yield* deploy(
        aws,
        { auth: true, analytics: { replay: true } },
        { liveRoute: null, platform: e2ePlatform },
      );
      expect(result.bindings).not.toHaveProperty('e2ee');
      expect(result.bindings.analytics).not.toHaveProperty('maskText');
      expect(html(aws)).not.toContain('data-mask');
    }),
  );

  it('points `plat dev`’s stages at its stand-in on their own origin', () => {
    const local = platform({
      target: 'emulator',
      domain: 'localhost',
      publicScheme: 'http',
      publicPort: 3000,
    });
    expect(vaultUrlFor(local, 'http://shop.localhost:3000')).toBe(
      `http://shop.localhost:3000${LOCAL_VAULT_PATH}`,
    );
    expect(vaultUrlFor(platform(), 'https://shop.example.com')).toBe('https://vault.example.com');
  });
});

describe('static files’ caching', () => {
  it('lets the edge keep every file of a deployment, and browsers revalidate those without a hash', () => {
    expect(cacheControlFor('index.html')).toBe('public, max-age=0, s-maxage=31536000, must-revalidate');
    expect(cacheControlFor('docs/guide/index.html')).toBe(
      'public, max-age=0, s-maxage=31536000, must-revalidate',
    );
    expect(cacheControlFor('robots.txt')).toBe('public, max-age=0, s-maxage=31536000, must-revalidate');
    expect(cacheControlFor('assets/index-Ab12Cd34.js')).toBe(IMMUTABLE);
  });
});

describe('waiting and retrying', () => {
  /** When `effect` ran, by the test clock, for `runs` runs that fail or answer nothing until the last. */
  const times = Effect.fnUntraced(function* (
    run: (probe: Effect.Effect<boolean>) => Effect.Effect<unknown, unknown>,
    runs: number,
  ) {
    const at: number[] = [];
    yield* runToEnd(
      run(
        Effect.map(Clock.currentTimeMillis, (now) => {
          at.push(now);
          return at.length >= runs;
        }),
      ),
    );
    return at.slice(1).map((t, i) => t - at[i]!);
  });

  it.effect('polls every 400 ms for the first 30 s, then backs off to 5 s apart', () =>
    Effect.gen(function* () {
      const gaps = yield* times((probe) => waitFor('ready', probe, { timeout: '10 minutes' }), 95);
      // 30 s of 400 ms polls (the one at 30 s included), then ×1.5 apart.
      expect(gaps.slice(0, 76)).toEqual(Array.from({ length: 76 }, () => 400));
      expect(gaps.slice(76, 81)).toEqual([600, 900, 1350, 2025, 3037.5]);
      expect(gaps.slice(-3)).toEqual([5000, 5000, 5000]);
    }),
  );

  it.effect('gives up after its timeout, naming what it waited for', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        runToEnd(waitFor('the table', Effect.succeed(false), { timeout: '2 minutes' })),
      );
      expect(error).toMatchObject({ _tag: 'ResourceFailed', message: 'Timed out waiting for the table' });
    }),
  );

  it.effect('retries ×1.5 apart, capped at the schedule’s maximum, as many times as it allows', () =>
    Effect.gen(function* () {
      const failing = (probe: Effect.Effect<boolean>) =>
        Effect.flatMap(probe, (done) => (done ? Effect.void : Effect.fail('later')));
      const gaps = yield* times(
        (probe) =>
          Effect.retry(failing(probe), {
            schedule: backoff({ attempts: 10, delay: '1 second', maxDelay: '3 seconds' }),
          }),
        6,
      );
      expect(gaps).toEqual([1000, 1500, 2250, 3000, 3000]);
      const exhausted = yield* Effect.flip(
        runToEnd(
          Effect.retry(Effect.fail('never'), { schedule: backoff({ attempts: 3, delay: '1 second' }) }),
        ),
      );
      expect(exhausted).toBe('never');
      expect(
        yield* times((probe) => Effect.retry(failing(probe), { schedule: ROLE_PROPAGATION }), 4),
      ).toEqual([1000, 1500, 1500]);
    }),
  );
});

describe('updating a function only where it differs', () => {
  const settings = {
    Role: 'arn:aws:iam::111122223333:role/platform/apps/shop--prod',
    Runtime: 'nodejs24.x',
    Handler: 'index.handler',
    MemorySize: 512,
    Timeout: 60,
    Description: 'shop/prod worker (d1)',
    Environment: { Variables: { A: '1', B: '2' } },
    LoggingConfig: { LogFormat: 'JSON', LogGroup: '/platform/apps/shop/prod/worker', SystemLogLevel: 'WARN' },
    Architectures: ['arm64'],
    CodeSha256: 'sha-old',
  };
  /** One function as Lambda reads it back, with every change it's sent applied. */
  const fakeLambda = () => {
    const calls: Array<{ name: string; input: Input }> = [];
    let current: Record<string, unknown> = { ...settings, ApplicationLogLevel: 'INFO' };
    let versions = 3;
    const handlers: Record<string, (input: Input) => unknown> = {
      GetFunctionConfigurationCommand: () => ({
        FunctionArn: 'arn:fn',
        State: 'Active',
        LastUpdateStatus: 'Successful',
        ...current,
      }),
      UpdateFunctionConfigurationCommand: ({ FunctionName: _, ...input }) => {
        current = { ...current, ...input };
        return {};
      },
      UpdateFunctionCodeCommand: ({ Publish }) => {
        current = { ...current, CodeSha256: 'sha-new' };
        return { Version: Publish ? String(++versions) : '$LATEST' };
      },
      PublishVersionCommand: () => ({ Version: String(++versions) }),
    };
    const send = async (cmd: { constructor: { name: string }; input: Input }) => {
      calls.push({ name: cmd.constructor.name, input: cmd.input });
      return handlers[cmd.constructor.name]?.(cmd.input) ?? {};
    };
    const ctx = testAws((call) => send(asCommand(call)), { accountId: ACCT });
    const updates = () => calls.map((c) => c.name).filter((n) => /Update|Publish/.test(n));
    return { ctx, updates };
  };
  const worker = (over: Record<string, unknown> = {}) => ({
    name: 'shop--prod--worker',
    roleArn: settings.Role,
    runtime: 'nodejs24.x',
    handler: 'index.handler',
    architecture: 'arm64' as const,
    memoryMb: 512,
    timeoutSeconds: 60,
    code: { bucket: 'artifacts', key: 'shop/prod/d1/worker.zip' },
    env: { B: '2', A: '1' },
    logGroup: '/platform/apps/shop/prod/worker',
    description: 'shop/prod worker (d1)',
    codeSha256: 'sha-old',
    ...over,
  });

  it.effect('leaves a worker function alone that already has its settings and code', () =>
    Effect.gen(function* () {
      const aws = fakeLambda();
      yield* aws.ctx.run(ensureFunction(worker()));
      expect(aws.updates()).toEqual([]);
    }),
  );

  it.effect('updates only the settings, or only the code, that changed', () =>
    Effect.gen(function* () {
      const settingsOnly = fakeLambda();
      yield* settingsOnly.ctx.run(ensureFunction(worker({ env: { A: '1', B: '3' } })));
      expect(settingsOnly.updates()).toEqual(['UpdateFunctionConfigurationCommand']);
      const codeOnly = fakeLambda();
      yield* codeOnly.ctx.run(ensureFunction(worker({ codeSha256: 'sha-new' })));
      expect(codeOnly.updates()).toEqual(['UpdateFunctionCodeCommand']);
      // Without the bundle's hash it can't tell, so the code goes up.
      const unknown = fakeLambda();
      yield* unknown.ctx.run(ensureFunction(worker({ codeSha256: undefined, memoryMb: 1024 })));
      expect(unknown.updates()).toEqual(['UpdateFunctionConfigurationCommand', 'UpdateFunctionCodeCommand']);
    }),
  );

  const server = (over: Record<string, unknown> = {}) => ({
    name: 'shop--prod--web',
    roleArn: settings.Role,
    code: { bucket: 'artifacts', key: 'shop/prod/d2/server.zip' },
    env: { A: '1', B: '2' },
    memoryMb: 512,
    timeoutSeconds: 60,
    logGroup: '/platform/apps/shop/prod/worker',
    deploymentId: 'd2',
    description: 'shop/prod worker (d1)',
    codeSha256: 'sha-old',
    ...over,
  });

  it.effect('publishes a request-mode server’s new settings as a version when its code is the same', () =>
    Effect.gen(function* () {
      const aws = fakeLambda();
      expect(
        yield* aws.ctx.run(publishRequestFunction(server({ description: 'shop/prod server (d2)' }))),
      ).toMatchObject({
        version: '4',
      });
      expect(aws.updates()).toEqual(['UpdateFunctionConfigurationCommand', 'PublishVersionCommand']);
    }),
  );

  it.effect('publishes the code update as the version, and only that when the settings are the same', () =>
    Effect.gen(function* () {
      const aws = fakeLambda();
      expect(yield* aws.ctx.run(publishRequestFunction(server({ codeSha256: 'sha-new' })))).toMatchObject({
        version: '4',
      });
      expect(aws.updates()).toEqual(['UpdateFunctionCodeCommand']);
    }),
  );
});

describe('request mode’s reserved concurrency follows the mode', () => {
  it.effect(
    'releases the idle request-mode server’s reservation once the stage serves from its Web Function',
    () =>
      Effect.gen(function* () {
        const aws = fakeAccount({
          route: route('d1'),
          params: remembered('e1'),
          functions: { 'shop--prod--web': tags },
        });
        aws.fns.get('shop--prod--web')!.concurrency = 50;
        const web = { server: 'src/server.ts', static: 'dist', compute: 'instance' };
        yield* deploy(aws, { web }, { liveRoute: route('d1'), webCompute: 'instance' });
        expect(aws.fns.get('shop--prod--web')!.concurrency).toBeUndefined();
        expect(aws.index('DeleteFunctionConcurrencyCommand')).toBeGreaterThan(aws.index('PutKeyCommand'));
      }),
  );

  it.effect('moves with a rollback across modes', () =>
    Effect.gen(function* () {
      const aws = fakeAccount({
        route: route('d2', { c: undefined, k: undefined, o: 'endpoint.example' }),
        params: remembered('e1'),
        functions: { 'shop--prod--web': tags },
        prefixes: ['shop/prod/d1/', 'shop/prod/d2/', 'shop/prod/d3/'],
      });
      aws.fns.get('shop--prod--web')!.versions.push('1');
      const rollback = (to: RouteRecord, over: Record<string, unknown>) =>
        aws.ctx.run(rollbackStage({ app: 'shop', stage: 'prod', platform: platform(), route: to, ...over }));
      yield* rollback(route('d1'), { version: '1', reservedConcurrency: 50 });
      expect(aws.fns.get('shop--prod--web')!.concurrency).toBe(50);
      expect(aws.index('PutFunctionConcurrencyCommand')).toBeLessThan(aws.index('PutKeyCommand'));
      yield* rollback(route('d3', { c: undefined, k: undefined, o: 'endpoint.example' }), {});
      expect(aws.fns.get('shop--prod--web')!.concurrency).toBeUndefined();
    }),
  );
});

describe('the bundles a deploy ships', () => {
  /**
   * An account with the compile cache builder, which writes each bundle back with a cache: the
   * artifacts bucket holds a zip per key (distinct, so each bundle has a hash of its own), and
   * what the builder's presigned PUTs wrote.
   */
  const withBuilder = (answer: 'builds' | 'fails') => {
    const written = new Map<string, Uint8Array>();
    const invoked: string[] = [];
    const aws = fakeAccount({
      params: remembered('e1'),
      functions: { [COMPILE_CACHE_FUNCTION]: {} },
      handlers: {
        GetObjectCommand: ({ Key }) => {
          const key = String(Key);
          if (key.startsWith('compile-cache/') && !written.has(key)) throw notFound('NoSuchKey');
          const bytes =
            written.get(key) ?? zipSync({ 'index.html': strToU8('<!doctype html>'), [key]: strToU8(key) });
          return { Body: { transformToByteArray: async () => bytes }, VersionId: `v-${key}` };
        },
        InvokeCommand: ({ FunctionName, Payload }) => {
          invoked.push(String(FunctionName));
          const { target } = JSON.parse(new TextDecoder().decode(Payload as Uint8Array)) as {
            target: string;
          };
          const key = decodeURIComponent(new URL(target).pathname.slice(1));
          if (answer === 'fails') return { FunctionError: 'Unhandled', Payload: strToU8('{}') };
          written.set(key, strToU8(`cached ${key}`));
          const result = { ok: true, tag: 'v24-arm64-1c717fce-993', modules: 3, bytes: 9000, ms: 120 };
          return { Payload: strToU8(JSON.stringify(result)) };
        },
      },
    });
    return { aws, invoked, written };
  };

  it.effect('deploys the worker and the server with their compile caches when the builder makes them', () =>
    Effect.gen(function* () {
      const { aws, invoked, written } = withBuilder('builds');
      yield* deploy(aws, { queues: { jobs: {} }, worker: { entry: 'src/worker.ts' } }, { liveRoute: null });
      expect(invoked).toEqual([COMPILE_CACHE_FUNCTION, COMPILE_CACHE_FUNCTION]);
      const keys = [...written.keys()].toSorted();
      expect(keys).toHaveLength(2);
      for (const key of keys) expect(key).toMatch(/^compile-cache\/[0-9a-f]{64}\/unknown\.zip$/);
      const deployed = [
        ...aws
          .sent('CreateFunctionCommand')
          .map((i) => (i.Code as { S3Key: string; S3ObjectVersion: string }).S3Key),
        ...aws.sent('UpdateFunctionCodeCommand').map((i) => String(i.S3Key)),
      ];
      expect(deployed.toSorted()).toEqual(keys);
      expect(
        aws.sent('CreateFunctionCommand').map((i) => (i.Code as { S3ObjectVersion: string }).S3ObjectVersion),
      ).toEqual(expect.arrayContaining([`v-${keys[0]}`]));
    }),
  );

  it.effect('deploys them as built when the builder fails', () =>
    Effect.gen(function* () {
      const { aws, invoked } = withBuilder('fails');
      yield* deploy(aws, { queues: { jobs: {} }, worker: { entry: 'src/worker.ts' } }, { liveRoute: null });
      expect(invoked).toHaveLength(2);
      expect(
        aws
          .sent('CreateFunctionCommand')
          .map((i) => (i.Code as { S3Key: string }).S3Key)
          .toSorted(),
      ).toEqual([artifacts.server.key, artifacts.worker.key]);
      expect(aws.logs.filter((l) => l.includes('compile cache'))).toHaveLength(2);
    }),
  );
});
