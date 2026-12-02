import {
  AddPermissionCommand,
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  DeleteEventSourceMappingCommand,
  DeleteFunctionCommand,
  DeleteFunctionConcurrencyCommand,
  type FunctionConfiguration,
  GetFunctionConcurrencyCommand,
  GetFunctionConfigurationCommand,
  GetPolicyCommand,
  ListEventSourceMappingsCommand,
  ListFunctionsCommand,
  PutFunctionConcurrencyCommand,
  PutFunctionEventInvokeConfigCommand,
  RemovePermissionCommand,
  type Runtime,
  TagResourceCommand,
  UpdateEventSourceMappingCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda';
import { GetResourcesCommand } from '@aws-sdk/client-resource-groups-tagging-api';
import { Effect, Schema } from 'effect';
import { send } from '../aws.ts';
import { type AwsError, DeployRejected, ignoreNotFound, isReason, ResourceFailed } from '../errors.ts';
import type { S3Location } from '../index.ts';
import { backoff, RETRY, ROLE_PROPAGATION, waitFor } from '../util.ts';

export interface FunctionSpec {
  name: string;
  roleArn: string;
  runtime: string;
  handler: string;
  architecture: 'arm64' | 'x86_64';
  memoryMb: number;
  timeoutSeconds: number;
  code: S3Location;
  env: Record<string, string>;
  logGroup?: string;
  description?: string;
  tags?: Record<string, string>;
  /**
   * The zip's SHA-256, base64 (`objectSha256`), as Lambda reports a
   * function's: one already running it keeps its code. Unknown, the code is
   * updated.
   */
  codeSha256?: string | undefined;
}

export interface FunctionState {
  name: string;
  arn: string;
  created: boolean;
}

/** IAM is eventually consistent: a new role can take seconds to be assumable by Lambda. */
export const isRolePropagation = isReason('RolePropagation');
/** Lambda refuses a change while another runs on the function. */
export const isUpdateInProgress = (e: AwsError) => e.code === 'ResourceConflictException';
/** Lambda checks a grant on the role (a destination's, a queue's) that IAM may still be propagating. */
const isGrantPropagation = (e: AwsError, pattern: RegExp) =>
  e.code === 'InvalidParameterValueException' && pattern.test(e.message);

/** Whether a function read back is ready for its next change (Lambda refuses one while another runs). */
export const isReady = (c: { State?: string; LastUpdateStatus?: string }) =>
  c.State === 'Active' && c.LastUpdateStatus !== 'InProgress';

/** What the engine sets with UpdateFunctionConfiguration. */
export interface FunctionSettings {
  Role: string;
  Runtime: string;
  Handler: string;
  MemorySize: number;
  Timeout: number;
  Description?: string | undefined;
  Environment: { Variables: Record<string, string> };
  LoggingConfig?: { LogFormat: 'JSON'; LogGroup: string; SystemLogLevel: 'WARN' } | undefined;
}

/**
 * Whether a function (as GetFunctionConfiguration reads it) already has
 * every setting in `wanted`: then updating them would only cost a round of
 * Lambda's updates, seconds each. Settings `wanted` leaves out aren't
 * compared, as an update wouldn't change them either.
 */
export function hasSettings(current: FunctionConfiguration, wanted: FunctionSettings): boolean {
  const vars = (v: Record<string, string> | undefined) =>
    JSON.stringify(Object.entries(v ?? {}).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const log = wanted.LoggingConfig;
  return (
    current.Role === wanted.Role &&
    current.Runtime === wanted.Runtime &&
    current.Handler === wanted.Handler &&
    current.MemorySize === wanted.MemorySize &&
    current.Timeout === wanted.Timeout &&
    (wanted.Description === undefined || (current.Description ?? '') === wanted.Description) &&
    vars(current.Environment?.Variables) === vars(wanted.Environment.Variables) &&
    (!log ||
      (current.LoggingConfig?.LogFormat === log.LogFormat &&
        current.LoggingConfig.LogGroup === log.LogGroup &&
        current.LoggingConfig.SystemLogLevel === log.SystemLogLevel))
  );
}

/** Whether a function already runs the zip whose SHA-256 is `codeSha256`, on `architecture`. */
export function hasCode(
  current: FunctionConfiguration,
  codeSha256: string | undefined,
  architecture: string,
): boolean {
  return (
    codeSha256 !== undefined &&
    current.CodeSha256 === codeSha256 &&
    (current.Architectures ?? ['x86_64']).join() === architecture
  );
}

/**
 * Create the function, or bring it to `spec`: its configuration, then its
 * code (each update has to finish before the next starts), skipping either
 * when it already matches. Configuration goes first: between the two,
 * whatever invokes the function meanwhile runs the old code with the new
 * bindings, which only add to what it knows, rather than new code with
 * bindings it may not find its resources in.
 */
export const ensureFunction = Effect.fn('ensureFunction')(
  function* (spec: FunctionSpec) {
    const existing = yield* ignoreNotFound(
      send('lambda', new GetFunctionConfigurationCommand({ FunctionName: spec.name })),
    );
    const config = {
      Role: spec.roleArn,
      Runtime: spec.runtime,
      Handler: spec.handler,
      MemorySize: spec.memoryMb,
      Timeout: spec.timeoutSeconds,
      Description: spec.description,
      Environment: { Variables: spec.env },
      // WARN drops Lambda's own START/END/REPORT lines: the SDK's `job` and `env` lines carry the same
      // facts, and every line is ingestion billed per GB.
      LoggingConfig: spec.logGroup
        ? { LogFormat: 'JSON' as const, LogGroup: spec.logGroup, SystemLogLevel: 'WARN' as const }
        : undefined,
    } satisfies FunctionSettings;

    if (!existing) {
      const res = yield* send(
        'lambda',
        new CreateFunctionCommand({
          FunctionName: spec.name,
          ...config,
          Runtime: config.Runtime as Runtime,
          Architectures: [spec.architecture],
          Code: { S3Bucket: spec.code.bucket, S3Key: spec.code.key, S3ObjectVersion: spec.code.versionId },
          Tags: spec.tags,
        }),
      ).pipe(Effect.retry({ while: isRolePropagation, schedule: ROLE_PROPAGATION }));
      yield* Effect.logInfo('created function');
      yield* waitReady(spec.name);
      return { name: spec.name, arn: res.FunctionArn!, created: true } satisfies FunctionState;
    }

    const current = isReady(existing) ? existing : yield* waitReady(spec.name);
    const settings = !hasSettings(current, config);
    const code = !hasCode(current, spec.codeSha256, spec.architecture);
    if (settings) {
      yield* send(
        'lambda',
        new UpdateFunctionConfigurationCommand({
          FunctionName: spec.name,
          ...config,
          Runtime: config.Runtime as Runtime,
        }),
      ).pipe(
        Effect.retry({
          while: (e) => isUpdateInProgress(e) || isRolePropagation(e),
          schedule: ROLE_PROPAGATION,
        }),
      );
      yield* waitReady(spec.name);
    }
    if (code) {
      yield* send(
        'lambda',
        new UpdateFunctionCodeCommand({
          FunctionName: spec.name,
          S3Bucket: spec.code.bucket,
          S3Key: spec.code.key,
          S3ObjectVersion: spec.code.versionId,
          Architectures: [spec.architecture],
        }),
      ).pipe(Effect.retry({ while: isUpdateInProgress, schedule: RETRY }));
      yield* waitReady(spec.name);
    }
    if (spec.tags)
      yield* send('lambda', new TagResourceCommand({ Resource: existing.FunctionArn, Tags: spec.tags }));
    const what = settings && code ? 'settings and code' : settings ? 'settings' : code ? 'code' : undefined;
    yield* Effect.logInfo(what ? `updated function ${what}` : 'function unchanged');
    return { name: spec.name, arn: existing.FunctionArn!, created: false } satisfies FunctionState;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `function ${spec.name}` }),
);

/** Wait until the function is Active and no update is in progress; answers its configuration then. */
export const waitReady = Effect.fn('waitReady')(function* (name: string) {
  return yield* waitFor(
    `function ${name} ready`,
    Effect.gen(function* () {
      const c = yield* send('lambda', new GetFunctionConfigurationCommand({ FunctionName: name }));
      if (c.State === 'Failed')
        return yield* new ResourceFailed({ message: `function ${name} failed: ${c.StateReason}` });
      if (c.LastUpdateStatus === 'Failed')
        return yield* new ResourceFailed({
          message: `function ${name} update failed: ${c.LastUpdateStatusReason}`,
        });
      return isReady(c) ? c : undefined;
    }),
    { timeout: '5 minutes' },
  );
});

/** Whether a function exists (read consistently, unlike the tagging API's listing). */
export const functionExists = Effect.fn('functionExists')(function* (name: string) {
  const fn = yield* ignoreNotFound(
    send('lambda', new GetFunctionConfigurationCommand({ FunctionName: name })),
  );
  return fn !== undefined;
});

export const deleteFunction = Effect.fn('deleteFunction')(
  function* (name: string) {
    const res = yield* ignoreNotFound(send('lambda', new DeleteFunctionCommand({ FunctionName: name })));
    if (res) yield* Effect.logInfo('deleted function');
    return res !== undefined;
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `function ${name}` }),
);

/** Functions whose names start with `prefix`. Lambda can't filter by name, so this pages through all of them. */
export const listFunctions = Effect.fn('listFunctions')(function* (prefix: string) {
  const out: Array<{ name: string; arn: string }> = [];
  let Marker: string | undefined;
  do {
    const res = yield* send('lambda', new ListFunctionsCommand({ Marker }));
    for (const f of res.Functions ?? []) {
      if (f.FunctionName?.startsWith(prefix) && f.FunctionArn)
        out.push({ name: f.FunctionName, arn: f.FunctionArn });
    }
    Marker = res.NextMarker;
  } while (Marker);
  return out;
});

/**
 * Functions carrying all of `tags` whose names start with `prefix`, from the
 * tagging API: one call for a stage's functions (the engine tags each with
 * its app and stage), where `listFunctions` pages through every function in
 * the account. Tags show up eventually, so a function made moments ago can be
 * missing: fit for finding what to clean up, which the next deploy finishes.
 * Where the tagging API isn't served (the emulator's may not be), this lists.
 */
export const listTaggedFunctions = Effect.fn('listTaggedFunctions')(function* (
  tags: Record<string, string>,
  prefix: string,
) {
  const tagged = Effect.gen(function* () {
    const out: Array<{ name: string; arn: string }> = [];
    let PaginationToken: string | undefined;
    do {
      const res = yield* send(
        'tagging',
        new GetResourcesCommand({
          TagFilters: Object.entries(tags).map(([Key, value]) => ({ Key, Values: [value] })),
          ResourceTypeFilters: ['lambda:function'],
          ...(PaginationToken ? { PaginationToken } : {}),
        }),
      );
      for (const r of res.ResourceTagMappingList ?? []) {
        const arn = r.ResourceARN;
        // arn:aws:lambda:<region>:<account>:function:<name>
        const name = arn?.split(':')[6];
        if (arn && name?.startsWith(prefix)) out.push({ name, arn });
      }
      PaginationToken = res.PaginationToken || undefined;
    } while (PaginationToken);
    return out;
  });
  return yield* tagged.pipe(Effect.catchReason('AwsError', 'NotImplemented', () => listFunctions(prefix)));
});

// ------------------------------------------------------------------ async invocations

/**
 * How Lambda treats an async invocation whose run crashed or timed out (a
 * handler's own failure never reaches Lambda: the SDK retries or
 * dead-letters it): two more tries, events kept up to six hours while the
 * function is throttled, then the record goes to `deadLetterArn`.
 */
export const ensureAsyncConfig = Effect.fn('ensureAsyncConfig')(function* (spec: {
  functionName: string;
  deadLetterArn: string;
}) {
  // A destination is checked against the role's sqs:SendMessage grant, which IAM may still be
  // propagating for a new role.
  yield* send(
    'lambda',
    new PutFunctionEventInvokeConfigCommand({
      FunctionName: spec.functionName,
      MaximumRetryAttempts: 2,
      MaximumEventAgeInSeconds: 21_600,
      DestinationConfig: { OnFailure: { Destination: spec.deadLetterArn } },
    }),
  ).pipe(
    Effect.retry({
      while: (e) => isUpdateInProgress(e) || isGrantPropagation(e, /permission|role|destination/i),
      schedule: ROLE_PROPAGATION,
    }),
  );
});

/**
 * Cap a function's concurrent runs, which also keeps that many for it alone
 * (`undefined` removes the cap). Reserved concurrency comes out of the
 * account's pool, which must keep 100 (or, on a new account, all of its 10)
 * unreserved, so Lambda may refuse it. `setting` names what asked for it in
 * plat.config.ts, for that refusal.
 */
export const ensureReservedConcurrency = Effect.fn('ensureReservedConcurrency')(
  function* (functionName: string, concurrency: number | undefined, setting = "a queue's `concurrency`") {
    const current = (yield* send('lambda', new GetFunctionConcurrencyCommand({ FunctionName: functionName })))
      .ReservedConcurrentExecutions;
    if (current === concurrency) return;
    if (concurrency === undefined) {
      yield* send('lambda', new DeleteFunctionConcurrencyCommand({ FunctionName: functionName }));
      yield* Effect.logInfo('removed reserved concurrency');
      return;
    }
    yield* send(
      'lambda',
      new PutFunctionConcurrencyCommand({
        FunctionName: functionName,
        ReservedConcurrentExecutions: concurrency,
      }),
    ).pipe(
      Effect.catchIf(
        (e) => e.code === 'InvalidParameterValueException' && /unreserved/i.test(e.message),
        (e) =>
          Effect.fail(
            new DeployRejected({
              message:
                `${setting} (${concurrency}) needs that much of the account's Lambda concurrency reserved, ` +
                `and the account doesn't have it to spare (${e.message}). Raise the account's ` +
                '"Concurrent executions" quota, or lower or remove it.',
              cause: e,
            }),
          ),
      ),
    );
    yield* Effect.logInfo(`reserved concurrency ${concurrency}`);
  },
  (effect, functionName) => Effect.annotateLogs(effect, { resource: `function ${functionName}` }),
);

// ------------------------------------------------------------------ event source mappings

export interface EventSourceMappingSpec {
  functionName: string;
  sourceArn: string;
  batchSize: number;
  maxConcurrency?: number;
}

export const ensureEventSourceMapping = Effect.fn('ensureEventSourceMapping')(function* (
  spec: EventSourceMappingSpec,
) {
  const list = yield* send(
    'lambda',
    new ListEventSourceMappingsCommand({ FunctionName: spec.functionName, EventSourceArn: spec.sourceArn }),
  );
  const existing = list.EventSourceMappings?.[0];
  const common = {
    BatchSize: spec.batchSize,
    FunctionResponseTypes: ['ReportBatchItemFailures' as const],
    ScalingConfig: spec.maxConcurrency ? { MaximumConcurrency: spec.maxConcurrency } : undefined,
    Enabled: true,
  };
  if (existing?.UUID) {
    yield* send('lambda', new UpdateEventSourceMappingCommand({ UUID: existing.UUID, ...common })).pipe(
      Effect.retry({ while: isUpdateInProgress, schedule: RETRY }),
    );
    return existing.UUID;
  }
  // The role's sqs:ReceiveMessage grant must be visible before Lambda accepts the mapping.
  const res = yield* send(
    'lambda',
    new CreateEventSourceMappingCommand({
      FunctionName: spec.functionName,
      EventSourceArn: spec.sourceArn,
      ...common,
    }),
  ).pipe(
    Effect.retry({ while: (e) => isGrantPropagation(e, /permission|role/i), schedule: ROLE_PROPAGATION }),
  );
  yield* Effect.logInfo('created event source mapping').pipe(
    Effect.annotateLogs({ resource: `esm ${spec.sourceArn.split(':').pop()}` }),
  );
  return res.UUID!;
});

/** A function's mappings, except those already being deleted (deletion takes a while, and they still list). */
export const listEventSourceMappings = Effect.fn('listEventSourceMappings')(function* (functionName: string) {
  const out: Array<{ uuid: string; sourceArn: string }> = [];
  let Marker: string | undefined;
  do {
    const res = yield* ignoreNotFound(
      send('lambda', new ListEventSourceMappingsCommand({ FunctionName: functionName, Marker })),
    );
    if (!res) return out;
    for (const m of res.EventSourceMappings ?? []) {
      if (m.UUID && m.EventSourceArn && m.State !== 'Deleting')
        out.push({ uuid: m.UUID, sourceArn: m.EventSourceArn });
    }
    Marker = res.NextMarker;
  } while (Marker);
  return out;
});

export const deleteEventSourceMapping = Effect.fn('deleteEventSourceMapping')(function* (uuid: string) {
  // A mapping that is still Creating/Updating refuses deletion with ResourceInUseException.
  yield* ignoreNotFound(
    send('lambda', new DeleteEventSourceMappingCommand({ UUID: uuid })).pipe(
      Effect.retry({
        while: (e) => isUpdateInProgress(e) || e.code === 'ResourceInUseException',
        schedule: backoff({ attempts: 30, delay: '1 second' }),
      }),
    ),
  );
});

// ------------------------------------------------------------------ resource policy

/** A Lambda function's resource policy, as GetPolicy answers it (the parts the engine reads). */
export const LambdaPolicy = Schema.fromJsonString(
  Schema.Struct({
    Statement: Schema.Array(
      Schema.Struct({
        Sid: Schema.String,
        Principal: Schema.optional(
          Schema.Union([Schema.String, Schema.Struct({ Service: Schema.optional(Schema.String) })]),
        ),
        Action: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
        Condition: Schema.optional(
          Schema.Struct({
            ArnLike: Schema.optional(Schema.Struct({ 'AWS:SourceArn': Schema.optional(Schema.String) })),
          }),
        ),
      }),
    ),
  }),
);
const decodeLambdaPolicy = Schema.decodeUnknownEffect(LambdaPolicy);

export interface PermissionSpec {
  functionName: string;
  statementId: string;
  principal: string;
  action: string;
  sourceArn?: string;
}

/** Add a resource-policy statement; replaces a same-id statement that differs. */
export const ensurePermission = Effect.fn('ensurePermission')(function* (spec: PermissionSpec) {
  const current = yield* ignoreNotFound(
    send('lambda', new GetPolicyCommand({ FunctionName: spec.functionName })),
  );
  if (current?.Policy) {
    const doc = yield* Effect.orDie(decodeLambdaPolicy(current.Policy));
    const st = doc.Statement.find((s) => s.Sid === spec.statementId);
    if (st) {
      const same =
        typeof st.Principal === 'object' &&
        st.Principal.Service === spec.principal &&
        st.Action === spec.action &&
        (st.Condition?.ArnLike?.['AWS:SourceArn'] ?? undefined) === spec.sourceArn;
      if (same) return;
      yield* send(
        'lambda',
        new RemovePermissionCommand({ FunctionName: spec.functionName, StatementId: spec.statementId }),
      );
    }
  }
  yield* send(
    'lambda',
    new AddPermissionCommand({
      FunctionName: spec.functionName,
      StatementId: spec.statementId,
      Principal: spec.principal,
      Action: spec.action,
      SourceArn: spec.sourceArn,
    }),
  ).pipe(
    // Statement already present (e.g. GetPolicy returned a stale view).
    Effect.catchIf(
      (e) => e.code === 'ResourceConflictException',
      () => Effect.void,
    ),
  );
});

export const removePermission = Effect.fn('removePermission')(function* (
  functionName: string,
  statementId: string,
) {
  yield* ignoreNotFound(
    send('lambda', new RemovePermissionCommand({ FunctionName: functionName, StatementId: statementId })),
  );
});

export const listPermissionIds = Effect.fn('listPermissionIds')(function* (functionName: string) {
  const current = yield* ignoreNotFound(send('lambda', new GetPolicyCommand({ FunctionName: functionName })));
  if (!current?.Policy) return [];
  return (yield* Effect.orDie(decodeLambdaPolicy(current.Policy))).Statement.map((s) => s.Sid);
});
