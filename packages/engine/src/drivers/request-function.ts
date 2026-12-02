import {
  AddPermissionCommand,
  CreateAliasCommand,
  CreateFunctionCommand,
  CreateFunctionUrlConfigCommand,
  GetAliasCommand,
  GetFunctionConfigurationCommand,
  GetFunctionUrlConfigCommand,
  GetPolicyCommand,
  DeleteFunctionCommand,
  ListVersionsByFunctionCommand,
  PublishVersionCommand,
  type Runtime,
  TagResourceCommand,
  UpdateAliasCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
  UpdateFunctionUrlConfigCommand,
} from '@aws-sdk/client-lambda';
import { NODE_RUNTIME } from '@ericminassian/platform-core';
import { Effect, Schema } from 'effect';
import { send } from '../aws.ts';
import { ignoreNotFound, ResourceFailed } from '../errors.ts';
import type { S3Location } from '../index.ts';
import { RETRY, ROLE_PROPAGATION, waitFor } from '../util.ts';
import {
  hasCode,
  hasSettings,
  isReady,
  isRolePropagation,
  isUpdateInProgress,
  LambdaPolicy,
  waitReady,
} from './lambda.ts';

/**
 * A stage's server in request mode: a regular Lambda function (arm64) that
 * Lambda invokes once per request, through function URLs.
 *
 * It mirrors the Web Function's two endpoints: each deploy publishes a
 * version, and of the function's two aliases (each with its own function
 * URL) points the one the live route doesn't use at it. The route names that
 * URL, so the route flip switches static files and server together at each
 * edge, and rollback to the previous deployment is a route write.
 *
 * The URLs take requests from anyone (AuthType NONE): CloudFront's OAC to a
 * function URL would make every client hash POST bodies. The router sends
 * the stage's origin secret instead, and the SDK refuses requests without it.
 */

export interface RequestFunctionSpec {
  name: string;
  roleArn: string;
  code: S3Location;
  env: Record<string, string>;
  memoryMb: number;
  timeoutSeconds: number;
  logGroup: string;
  /** The deployment this version is, recorded on it. */
  deploymentId: string;
  description: string;
  tags?: Record<string, string>;
  /** The zip's SHA-256, base64 (`objectSha256`): a function already running it keeps its code. */
  codeSha256?: string | undefined;
}

/**
 * Create or update the function from `spec` and publish it as a version. An
 * update changes the configuration, then the code with `Publish`, so the
 * version comes out of the code update: two rounds of Lambda's updates
 * instead of three. Either is skipped when the function already has it; with
 * the code unchanged, PublishVersion makes the version, or answers the
 * newest one when nothing changed since it was published (the same build and
 * settings, so the same server).
 */
export const publishRequestFunction = Effect.fn('publishRequestFunction')(
  function* (spec: RequestFunctionSpec) {
    const existing = yield* ignoreNotFound(
      send('lambda', new GetFunctionConfigurationCommand({ FunctionName: spec.name })),
    );
    const config = {
      Role: spec.roleArn,
      Runtime: NODE_RUNTIME as Runtime,
      Handler: 'index.handler',
      MemorySize: spec.memoryMb,
      Timeout: spec.timeoutSeconds,
      Description: spec.description,
      Environment: { Variables: spec.env },
      // JSON keeps the SDK's lines parseable like the worker's. WARN drops the runtime's own start
      // and report records of every invocation: the SDK's `req` lines carry the same facts.
      LoggingConfig: { LogFormat: 'JSON' as const, SystemLogLevel: 'WARN' as const, LogGroup: spec.logGroup },
    };
    const code = { S3Bucket: spec.code.bucket, S3Key: spec.code.key, S3ObjectVersion: spec.code.versionId };
    let arn: string;
    let published: string | undefined;
    if (!existing) {
      const res = yield* send(
        'lambda',
        new CreateFunctionCommand({
          FunctionName: spec.name,
          ...config,
          Architectures: ['arm64'],
          Code: code,
          Tags: spec.tags,
          Publish: true,
        }),
      ).pipe(Effect.retry({ while: isRolePropagation, schedule: ROLE_PROPAGATION }));
      arn = res.FunctionArn!;
      published = res.Version;
      yield* Effect.logInfo('created function');
    } else {
      arn = existing.FunctionArn!;
      const current = isReady(existing) ? existing : yield* waitReady(spec.name);
      if (!hasSettings(current, config)) {
        yield* send(
          'lambda',
          new UpdateFunctionConfigurationCommand({ FunctionName: spec.name, ...config }),
        ).pipe(
          Effect.retry({
            while: (e) => isUpdateInProgress(e) || isRolePropagation(e),
            schedule: ROLE_PROPAGATION,
          }),
        );
        yield* waitReady(spec.name);
      }
      if (!hasCode(current, spec.codeSha256, 'arm64')) {
        const res = yield* send(
          'lambda',
          new UpdateFunctionCodeCommand({
            FunctionName: spec.name,
            ...code,
            Architectures: ['arm64'],
            Publish: true,
          }),
        ).pipe(Effect.retry({ while: isUpdateInProgress, schedule: RETRY }));
        published = res.Version;
      }
      if (spec.tags) yield* send('lambda', new TagResourceCommand({ Resource: arn, Tags: spec.tags }));
    }
    // Both calls answer with the version they published; a `$LATEST` answer means none was. Without a
    // code update there was no call to publish with.
    let version = published && published !== '$LATEST' ? published : undefined;
    if (!version) {
      yield* waitReady(spec.name);
      const res = yield* send(
        'lambda',
        new PublishVersionCommand({ FunctionName: spec.name, Description: spec.deploymentId }),
      ).pipe(Effect.retry({ while: isUpdateInProgress, schedule: RETRY }));
      version = res.Version!;
    }
    const v = version;
    yield* waitFor(
      `function ${spec.name} version ${v}`,
      Effect.gen(function* () {
        const c = yield* ignoreNotFound(
          send('lambda', new GetFunctionConfigurationCommand({ FunctionName: spec.name, Qualifier: v })),
        );
        if (c?.State === 'Failed')
          return yield* new ResourceFailed({
            message: `function ${spec.name} version ${v} failed: ${c.StateReason}`,
          });
        if (c?.LastUpdateStatus === 'Failed')
          return yield* new ResourceFailed({
            message: `function ${spec.name} version ${v} update failed: ${c.LastUpdateStatusReason}`,
          });
        return c !== undefined && isReady(c);
      }),
      { timeout: '5 minutes' },
    );
    yield* Effect.logInfo(`published version ${version}`);
    return { arn, version };
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `function ${spec.name}` }),
);

/** A version's state, or undefined when it (or the function) no longer exists. */
export const getVersionState = Effect.fn('getVersionState')(function* (
  functionName: string,
  version: string,
) {
  const c = yield* ignoreNotFound(
    send('lambda', new GetFunctionConfigurationCommand({ FunctionName: functionName, Qualifier: version })),
  );
  if (c?.State === 'Failed')
    return yield* new ResourceFailed({
      message: `function ${functionName} version ${version} failed: ${c.StateReason}`,
    });
  return c?.State;
});

/** `abc.lambda-url.us-east-1.on.aws`: what the route's `o` holds (the emulator serves URLs under a path). */
export const functionUrlDomain = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/+$/, '');

export interface AliasUrl {
  domainName: string;
  /** Every version an alias points at afterwards (keep these when pruning). */
  pinned: string[];
}

/**
 * A function URL that serves `version`, never changing the alias the live
 * route uses (`liveDomain`): edges that haven't picked up a new route keep
 * reaching the version they had. Reuses an alias already on the version (a
 * rollback to the previous deployment), else repoints the other one.
 */
export const aliasForVersion = Effect.fn('aliasForVersion')(
  function* (spec: {
    functionName: string;
    aliasNames: readonly [string, string];
    version: string;
    liveDomain?: string;
  }) {
    const { functionName, version } = spec;
    const before = yield* Effect.forEach(
      spec.aliasNames,
      (name) =>
        Effect.gen(function* () {
          const alias = yield* getAlias(functionName, name);
          const url = yield* getFunctionUrl(functionName, name);
          return { name, version: alias?.FunctionVersion, url: url?.FunctionUrl };
        }),
      { concurrency: 'unbounded' },
    );
    const reuse = before.find((a) => a.version === version)?.name;
    const live = before.find((a) => a.url && functionUrlDomain(a.url) === spec.liveDomain)?.name;
    const aliasName = reuse ?? spec.aliasNames.find((n) => n !== live)!;
    const current = before.find((a) => a.name === aliasName);
    if (!current?.version) {
      yield* send(
        'lambda',
        new CreateAliasCommand({ FunctionName: functionName, Name: aliasName, FunctionVersion: version }),
      );
    } else if (current.version !== version) {
      yield* send(
        'lambda',
        new UpdateAliasCommand({ FunctionName: functionName, Name: aliasName, FunctionVersion: version }),
      );
    }
    if (!reuse) yield* Effect.logInfo(`alias ${aliasName} → version ${version}`);
    const url = yield* ensureFunctionUrl(functionName, aliasName);
    yield* ensurePublicInvoke(functionName, aliasName);
    return {
      domainName: functionUrlDomain(url),
      pinned: before.flatMap((a) => (a.name === aliasName ? [version] : a.version ? [a.version] : [])),
    } satisfies AliasUrl;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `function ${spec.functionName}` }),
);

const getAlias = (functionName: string, name: string) =>
  ignoreNotFound(send('lambda', new GetAliasCommand({ FunctionName: functionName, Name: name })));

const getFunctionUrl = (functionName: string, alias: string) =>
  ignoreNotFound(
    send('lambda', new GetFunctionUrlConfigCommand({ FunctionName: functionName, Qualifier: alias })),
  );

/** The alias's URL: no IAM auth, responses streamed (a body larger than 6 MB, server-sent events). */
const ensureFunctionUrl = Effect.fnUntraced(function* (functionName: string, alias: string) {
  const wanted = { AuthType: 'NONE' as const, InvokeMode: 'RESPONSE_STREAM' as const };
  const existing = yield* getFunctionUrl(functionName, alias);
  if (!existing) {
    const created = yield* send(
      'lambda',
      new CreateFunctionUrlConfigCommand({ FunctionName: functionName, Qualifier: alias, ...wanted }),
    );
    yield* Effect.logInfo(`created function URL for ${alias}`);
    return created.FunctionUrl!;
  }
  if (existing.AuthType !== wanted.AuthType || existing.InvokeMode !== wanted.InvokeMode) {
    yield* send(
      'lambda',
      new UpdateFunctionUrlConfigCommand({ FunctionName: functionName, Qualifier: alias, ...wanted }),
    );
  }
  return existing.FunctionUrl!;
});

/**
 * Function URLs without IAM auth need two grants on the alias (since October
 * 2025): invoking the URL, and invoking the function, the latter only
 * through a URL.
 */
const PUBLIC_INVOKE = [
  {
    StatementId: 'FunctionUrlPublic',
    Action: 'lambda:InvokeFunctionUrl',
    FunctionUrlAuthType: 'NONE' as const,
  },
  { StatementId: 'FunctionUrlInvoke', Action: 'lambda:InvokeFunction', InvokedViaFunctionUrl: true },
];

const ensurePublicInvoke = Effect.fnUntraced(function* (functionName: string, alias: string) {
  const current = yield* ignoreNotFound(
    send('lambda', new GetPolicyCommand({ FunctionName: functionName, Qualifier: alias })),
  );
  const sids = new Set(
    current?.Policy
      ? (yield* Effect.orDie(Schema.decodeUnknownEffect(LambdaPolicy)(current.Policy))).Statement.map(
          (s) => s.Sid,
        )
      : [],
  );
  for (const grant of PUBLIC_INVOKE) {
    if (sids.has(grant.StatementId)) continue;
    yield* send(
      'lambda',
      new AddPermissionCommand({ FunctionName: functionName, Qualifier: alias, Principal: '*', ...grant }),
    ).pipe(
      // Already there (GetPolicy can lag an earlier add).
      Effect.catchIf(
        (e) => e.code === 'ResourceConflictException',
        () => Effect.void,
      ),
    );
  }
});

/** Delete published versions beyond the `keepNewest` most recent, never touching `keep`. */
export const pruneVersions = Effect.fn('pruneVersions')(
  function* (functionName: string, opts: { keepNewest: number; keep: string[] }) {
    const versions: number[] = [];
    let Marker: string | undefined;
    do {
      const res = yield* send(
        'lambda',
        new ListVersionsByFunctionCommand({ FunctionName: functionName, Marker }),
      );
      for (const v of res.Versions ?? [])
        if (v.Version && v.Version !== '$LATEST') versions.push(Number(v.Version));
      Marker = res.NextMarker;
    } while (Marker);
    for (const v of versions.toSorted((a, b) => b - a).slice(opts.keepNewest)) {
      if (opts.keep.includes(String(v))) continue;
      yield* ignoreNotFound(
        send('lambda', new DeleteFunctionCommand({ FunctionName: functionName, Qualifier: String(v) })),
      );
      yield* Effect.logInfo(`deleted old version ${v}`);
    }
  },
  (effect, functionName) => Effect.annotateLogs(effect, { resource: `function ${functionName}` }),
);
