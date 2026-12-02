import { describe, expect, it } from '@effect/vitest';
import type { PlatformRuntimeConfig, RouteRecord } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import {
  aliasForVersion,
  functionUrlDomain,
  publishRequestFunction,
  pruneVersions,
} from '../src/drivers/request-function.ts';
import { createRevision, ensureEndpoint } from '../src/drivers/web-function.ts';
import { rollbackStage, setStageAccess } from '../src/stage.ts';
import { asCommand, fakeAws as testAws, rejection } from './support.ts';

const FUNCTION = 'shop--prod--web';
const ALIASES = ['live', 'live-b'] as const;
const domain = (alias: string) => `${alias}-url.lambda-url.us-east-1.on.aws`;

type Input = Record<string, unknown> & {
  FunctionName?: string;
  Qualifier?: string;
  Name?: string;
  FunctionVersion?: string;
  StatementId?: string;
  Value?: string;
};

/**
 * An in-memory request-mode function (versions, aliases, URLs and their
 * policies) with a route store and sites bucket, behind fake clients.
 * Records every command sent.
 */
function fakeAws(
  opts: {
    versions?: string[];
    aliases?: Record<string, string>;
    route?: RouteRecord;
    staticFiles?: boolean;
    /** Answer a create or code update with `$LATEST`, as if `Publish` weren't there. */
    ignorePublish?: boolean;
  } = {},
) {
  const calls: Array<{ name: string; input: Input }> = [];
  const notFound = () => Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
  const state = {
    exists: opts.versions !== undefined,
    versions: [...(opts.versions ?? [])],
    aliases: new Map(Object.entries(opts.aliases ?? {})),
    urls: new Set(Object.keys(opts.aliases ?? {})),
    policies: new Map<string, Array<Record<string, unknown>>>(),
    route: opts.route,
  };
  const arn = `arn:aws:lambda:us-east-1:111122223333:function:${FUNCTION}`;
  const publish = () => {
    const v = String(Math.max(0, ...state.versions.map(Number)) + 1);
    state.versions.push(v);
    return v;
  };
  const handlers: Record<string, (input: Input) => unknown> = {
    GetFunctionConfigurationCommand: ({ Qualifier }) => {
      if (!state.exists || (Qualifier && !state.versions.includes(Qualifier))) throw notFound();
      return { FunctionArn: arn, State: 'Active', LastUpdateStatus: 'Successful' };
    },
    CreateFunctionCommand: (input) => {
      state.exists = true;
      return { FunctionArn: arn, Version: input.Publish && !opts.ignorePublish ? publish() : '$LATEST' };
    },
    UpdateFunctionCodeCommand: (input) => ({
      Version: input.Publish && !opts.ignorePublish ? publish() : '$LATEST',
    }),
    UpdateFunctionConfigurationCommand: () => ({}),
    TagResourceCommand: () => ({}),
    PublishVersionCommand: () => ({ Version: publish() }),
    GetAliasCommand: ({ Name }) => {
      const v = state.aliases.get(Name!);
      if (!v) throw notFound();
      return { FunctionVersion: v };
    },
    CreateAliasCommand: ({ Name, FunctionVersion }) => state.aliases.set(Name!, FunctionVersion!),
    UpdateAliasCommand: ({ Name, FunctionVersion }) => state.aliases.set(Name!, FunctionVersion!),
    GetFunctionUrlConfigCommand: ({ Qualifier }) => {
      if (!state.urls.has(Qualifier!)) throw notFound();
      return {
        FunctionUrl: `https://${domain(Qualifier!)}/`,
        AuthType: 'NONE',
        InvokeMode: 'RESPONSE_STREAM',
      };
    },
    CreateFunctionUrlConfigCommand: ({ Qualifier }) => {
      state.urls.add(Qualifier!);
      return { FunctionUrl: `https://${domain(Qualifier!)}/` };
    },
    GetPolicyCommand: ({ Qualifier }) => {
      const statements = state.policies.get(Qualifier!);
      if (!statements) throw notFound();
      return { Policy: JSON.stringify({ Statement: statements }) };
    },
    AddPermissionCommand: (input) => {
      const list = state.policies.get(input.Qualifier!) ?? [];
      list.push({ Sid: input.StatementId, ...input });
      state.policies.set(input.Qualifier!, list);
      return {};
    },
    ListVersionsByFunctionCommand: () => ({
      Versions: [{ Version: '$LATEST' }, ...state.versions.map((Version) => ({ Version }))],
    }),
    DeleteFunctionCommand: ({ Qualifier }) => {
      if ([...state.aliases.values()].includes(Qualifier!))
        throw Object.assign(new Error('in use'), { name: 'ResourceConflictException' });
      state.versions = state.versions.filter((v) => v !== Qualifier);
      return {};
    },
    ListObjectsV2Command: () => ({ KeyCount: opts.staticFiles === false ? 0 : 1 }),
    GetKeyCommand: () => {
      if (!state.route) throw notFound();
      return { Value: JSON.stringify(state.route) };
    },
    DescribeKeyValueStoreCommand: () => ({ ETag: 'e1' }),
    PutKeyCommand: ({ Value }) => {
      state.route = JSON.parse(Value!) as RouteRecord;
      return {};
    },
  };
  const client = {
    send: async (cmd: { constructor: { name: string }; input: Input }) => {
      const name = cmd.constructor.name;
      calls.push({ name, input: cmd.input });
      const handler = handlers[name];
      if (!handler) throw new Error(`unexpected ${name}`);
      return handler(cmd.input);
    },
  };
  const ctx = testAws((call) => client.send(asCommand(call)));
  const sent = (name: string) => calls.filter((c) => c.name === name).map((c) => c.input);
  const pinned = () => Object.fromEntries(state.aliases);
  return { ctx, calls, sent, state, pinned };
}

const spec = {
  name: FUNCTION,
  roleArn: 'arn:aws:iam::111122223333:role/platform/apps/shop--prod',
  code: { bucket: 'artifacts', key: 'shop/prod/d1/server.zip' },
  env: { PLATFORM_BINDINGS: '{}' },
  memoryMb: 1024,
  timeoutSeconds: 30,
  logGroup: '/platform/apps/shop/prod/web',
  deploymentId: 'd1',
  description: 'shop/prod server (d1)',
};

describe('publishRequestFunction', () => {
  it.effect('creates an arm64 handler function with quiet JSON logs, published as its first version', () =>
    Effect.gen(function* () {
      const aws = fakeAws();
      expect(yield* aws.ctx.run(publishRequestFunction(spec))).toMatchObject({ version: '1' });
      expect(aws.sent('CreateFunctionCommand')[0]).toMatchObject({
        FunctionName: FUNCTION,
        Handler: 'index.handler',
        Runtime: 'nodejs24.x',
        Architectures: ['arm64'],
        MemorySize: 1024,
        LoggingConfig: {
          LogFormat: 'JSON',
          SystemLogLevel: 'WARN',
          LogGroup: '/platform/apps/shop/prod/web',
        },
        Publish: true,
      });
      expect(aws.sent('PublishVersionCommand')).toEqual([]);
    }),
  );

  it.effect('updates the settings, then the code, which publishes the version', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ versions: ['1'] });
      expect(yield* aws.ctx.run(publishRequestFunction({ ...spec, deploymentId: 'd2' }))).toMatchObject({
        version: '2',
      });
      const order = aws.calls.map((c) => c.name).filter((n) => /Update|Publish|Create/.test(n));
      expect(order).toEqual(['UpdateFunctionConfigurationCommand', 'UpdateFunctionCodeCommand']);
      expect(aws.sent('UpdateFunctionCodeCommand')[0]).toMatchObject({ Publish: true });
      // The function was ready, and the published version is waited for, not the function again.
      expect(aws.calls.filter((c) => c.name === 'GetFunctionConfigurationCommand').length).toBe(3);
    }),
  );

  it.effect('publishes a version itself when the update answers with $LATEST', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ versions: ['1'], ignorePublish: true });
      expect(yield* aws.ctx.run(publishRequestFunction({ ...spec, deploymentId: 'd2' }))).toMatchObject({
        version: '2',
      });
      expect(aws.sent('PublishVersionCommand')).toEqual([{ FunctionName: FUNCTION, Description: 'd2' }]);
    }),
  );
});

describe('aliasForVersion', () => {
  const put = (aws: ReturnType<typeof fakeAws>, version: string, liveDomain?: string) =>
    aws.ctx.run(
      aliasForVersion({
        functionName: FUNCTION,
        aliasNames: ALIASES,
        version,
        ...(liveDomain ? { liveDomain } : {}),
      }),
    );

  it.effect('gives a first version an alias with a public, streaming function URL', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ versions: ['1'] });
      expect(yield* put(aws, '1')).toEqual({ domainName: domain('live'), pinned: ['1'] });
      expect(aws.sent('CreateFunctionUrlConfigCommand')).toEqual([
        { FunctionName: FUNCTION, Qualifier: 'live', AuthType: 'NONE', InvokeMode: 'RESPONSE_STREAM' },
      ]);
      // Both grants a URL without IAM auth needs, on the alias.
      expect(aws.sent('AddPermissionCommand')).toEqual([
        {
          FunctionName: FUNCTION,
          Qualifier: 'live',
          Principal: '*',
          StatementId: 'FunctionUrlPublic',
          Action: 'lambda:InvokeFunctionUrl',
          FunctionUrlAuthType: 'NONE',
        },
        {
          FunctionName: FUNCTION,
          Qualifier: 'live',
          Principal: '*',
          StatementId: 'FunctionUrlInvoke',
          Action: 'lambda:InvokeFunction',
          InvokedViaFunctionUrl: true,
        },
      ]);
    }),
  );

  it.effect('puts each new version on the alias the live route does not use', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ versions: ['1', '2'], aliases: { live: '1' } });
      expect(yield* put(aws, '2', domain('live'))).toEqual({
        domainName: domain('live-b'),
        pinned: ['1', '2'],
      });
      expect(aws.pinned()).toEqual({ live: '1', 'live-b': '2' });

      aws.state.versions.push('3');
      expect((yield* put(aws, '3', domain('live-b'))).domainName).toBe(domain('live'));
      expect(aws.pinned()).toEqual({ live: '3', 'live-b': '2' });
      // An alias that already has its URL and grants keeps them.
      expect(aws.sent('CreateFunctionUrlConfigCommand').map((i) => i.Qualifier)).toEqual(['live-b']);
      expect(aws.sent('AddPermissionCommand').map((i) => i.Qualifier)).toEqual([
        'live-b',
        'live-b',
        'live',
        'live',
      ]);
    }),
  );

  it('reads the route’s domain out of a function URL', () => {
    expect(functionUrlDomain('https://abc.lambda-url.us-east-1.on.aws/')).toBe(
      'abc.lambda-url.us-east-1.on.aws',
    );
  });
});

describe('pruneVersions', () => {
  it.effect('keeps the newest versions and every one an alias points at', () =>
    Effect.gen(function* () {
      const aws = fakeAws({
        versions: ['1', '2', '3', '4', '5', '6'],
        aliases: { live: '6', 'live-b': '2' },
      });
      yield* aws.ctx.run(pruneVersions(FUNCTION, { keepNewest: 3, keep: ['6', '2'] }));
      expect(aws.state.versions).toEqual(['2', '4', '5', '6']);
    }),
  );
});

describe('rollbackStage in request mode', () => {
  const routeTo = (d: string, alias: string): RouteRecord => ({
    v: 1,
    app: 'shop',
    stage: 'prod',
    d,
    o: domain(alias),
    c: 'r',
    k: 'secret',
    s: `shop/prod/${d}`,
    r: ['/api/'],
    spa: 1,
  });
  const platform: PlatformRuntimeConfig = {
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
    kvsArn: 'arn:kvs/x',
  };
  const rollback = (aws: ReturnType<typeof fakeAws>, route: RouteRecord, version?: string) =>
    aws.ctx.run(
      rollbackStage({ app: 'shop', stage: 'prod', platform, route, ...(version ? { version } : {}) }),
    );

  it.effect('only writes the route when an alias still serves the previous version', () =>
    Effect.gen(function* () {
      const aws = fakeAws({
        versions: ['1', '2'],
        aliases: { live: '1', 'live-b': '2' },
        route: routeTo('d2', 'live-b'),
      });
      const route = yield* rollback(aws, { ...routeTo('d1', 'stale'), pk: 'old-key' }, '1');
      // With a new pin key: pins issued before the rollback stop working.
      expect(route).toEqual({ ...routeTo('d1', 'live'), pk: route.pk });
      expect(route.pk).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(route.pk).not.toBe('old-key');
      expect(aws.state.route).toEqual(route);
      expect(aws.sent('UpdateAliasCommand')).toEqual([]);
    }),
  );

  it.effect('repoints the alias the live route does not use for an older version', () =>
    Effect.gen(function* () {
      const aws = fakeAws({
        versions: ['1', '2', '3'],
        aliases: { live: '2', 'live-b': '3' },
        route: routeTo('d3', 'live-b'),
      });
      const route = yield* rollback(aws, routeTo('d1', 'live'), '1');
      expect(aws.pinned()).toEqual({ live: '1', 'live-b': '3' });
      expect(route.o).toBe(domain('live'));
    }),
  );

  it.effect('keeps the access key in force, never the one recorded with the deployment', () =>
    Effect.gen(function* () {
      const aws = fakeAws({
        versions: ['1', '2'],
        aliases: { live: '1', 'live-b': '2' },
        route: { ...routeTo('d2', 'live-b'), g: 'key-now' },
      });
      const kept = yield* rollback(aws, { ...routeTo('d1', 'live'), g: 'key-then' }, '1');
      expect(kept.g).toBe('key-now');
      // Named by the caller: a new key, or none for a stage no longer protected.
      const named = yield* aws.ctx.run(
        rollbackStage({
          app: 'shop',
          stage: 'prod',
          platform,
          route: routeTo('d1', 'live'),
          version: '1',
          accessKey: null,
        }),
      );
      expect(named.g).toBeUndefined();
    }),
  );

  it.effect('puts an access key on the live route, writing only a change', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ versions: ['1'], aliases: { live: '1' }, route: routeTo('d1', 'live') });
      const set = (accessKey: string | null) =>
        aws.ctx.run(setStageAccess({ app: 'shop', stage: 'prod', platform, accessKey }));
      expect(yield* set('k1')).toEqual({ ...routeTo('d1', 'live'), g: 'k1' });
      expect(aws.state.route).toEqual({ ...routeTo('d1', 'live'), g: 'k1' });
      yield* set('k1');
      expect(aws.sent('PutKeyCommand')).toHaveLength(1);
      expect(yield* set(null)).toEqual(routeTo('d1', 'live'));
      expect(aws.sent('PutKeyCommand')).toHaveLength(2);
      // A stage with nothing routed has nothing to protect.
      expect(
        yield* fakeAws().ctx.run(setStageAccess({ app: 'shop', stage: 'pr-1', platform, accessKey: 'k' })),
      ).toBeUndefined();
    }),
  );

  it.effect('refuses a deployment whose version was cleaned up, before changing anything', () =>
    Effect.gen(function* () {
      const aws = fakeAws({ versions: ['4', '5'], aliases: { live: '5' }, route: routeTo('d5', 'live') });
      expect(yield* rejection(rollback(aws, routeTo('d1', 'live'), '1'))).toThrow(
        "deployment d1 can't be rolled back to: its server version has been cleaned up",
      );
      expect(yield* rejection(rollback(aws, routeTo('d1', 'live')))).toThrow(
        'its server version was not recorded',
      );
      expect(aws.sent('PutKeyCommand')).toEqual([]);
      expect(aws.sent('UpdateAliasCommand')).toEqual([]);
    }),
  );
});

describe('Web Functions', () => {
  /** One Web Function endpoint and revision behind a fake client. */
  function fakeWeb(endpoint?: { revisionId: string; maxEnvironments?: number }) {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    let current = endpoint;
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        const name = cmd.constructor.name;
        sent.push({ name, input: cmd.input });
        switch (name) {
          case 'GetWebFunctionEndpointCommand':
            if (!current) throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
            return {
              endpointArn: 'arn:endpoint/live',
              domainName: 'live.fn.example',
              state: 'Active',
              updateStatus: 'Successful',
              revisionWeights: [{ revisionId: current.revisionId, weight: 100 }],
              ...(current.maxEnvironments
                ? { scalingConfig: { maxEnvironments: current.maxEnvironments } }
                : {}),
            };
          case 'CreateWebFunctionEndpointCommand':
          case 'UpdateWebFunctionEndpointCommand': {
            const weights = cmd.input.revisionWeights as Array<{ revisionId: string }>;
            const scaling = cmd.input.scalingConfig as { maxEnvironments?: number } | undefined;
            current = {
              revisionId: weights[0]!.revisionId,
              ...(scaling?.maxEnvironments ? { maxEnvironments: scaling.maxEnvironments } : {}),
            };
            return {};
          }
          case 'CreateWebFunctionRevisionCommand':
            return { revisionId: 'r2' };
          case 'GetWebFunctionRevisionCommand':
            return { state: 'Active' };
          default:
            throw new Error(`unexpected ${name}`);
        }
      },
    };
    const ctx = testAws((call) => client.send(asCommand(call)));
    return { ctx, sent, endpoint: () => current };
  }

  it.effect('caps an endpoint’s environments, and changes a cap that differs', () =>
    Effect.gen(function* () {
      const created = fakeWeb();
      yield* created.ctx.run(
        ensureEndpoint({
          functionName: 'shop--prod',
          endpointName: 'live',
          revisionId: 'r1',
          maxEnvironments: 10,
        }),
      );
      expect(created.sent.find((c) => c.name === 'CreateWebFunctionEndpointCommand')?.input).toMatchObject({
        scalingConfig: { maxEnvironments: 10 },
      });

      const capped = fakeWeb({ revisionId: 'r1', maxEnvironments: 10 });
      yield* capped.ctx.run(
        ensureEndpoint({
          functionName: 'shop--prod',
          endpointName: 'live',
          revisionId: 'r1',
          maxEnvironments: 10,
        }),
      );
      expect(capped.sent.map((c) => c.name)).not.toContain('UpdateWebFunctionEndpointCommand');
      yield* capped.ctx.run(
        ensureEndpoint({
          functionName: 'shop--prod',
          endpointName: 'live',
          revisionId: 'r1',
          maxEnvironments: 2,
        }),
      );
      expect(capped.endpoint()).toEqual({ revisionId: 'r1', maxEnvironments: 2 });
    }),
  );

  it.effect('logs only the runtime’s warnings', () =>
    Effect.gen(function* () {
      const web = fakeWeb();
      yield* web.ctx.run(
        createRevision({
          functionName: 'shop--prod',
          code: { bucket: 'a', key: 'k' },
          runtime: 'nodejs24.x',
          roleArn: 'arn:role',
          env: {},
          timeoutSeconds: 30,
          maxConcurrency: 64,
          logGroup: '/platform/apps/shop/prod/web',
        }),
      );
      expect(web.sent.find((c) => c.name === 'CreateWebFunctionRevisionCommand')?.input).toMatchObject({
        serviceConfig: {
          telemetryConfig: {
            loggingConfig: { logGroup: '/platform/apps/shop/prod/web', systemLogLevel: 'WARN' },
          },
        },
      });
    }),
  );
});
