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
import type { S3Location } from '../index.ts';
import {
  type EngineContext,
  errorMessage,
  errorName,
  ignoreNotFound,
  isNotImplemented,
  ROLE_PROPAGATION,
  retry,
  waitFor,
} from '../util.ts';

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
export const isRolePropagation = (e: unknown) =>
  errorName(e) === 'InvalidParameterValueException' && /role|assume/i.test(errorMessage(e));
export const isUpdateInProgress = (e: unknown) => errorName(e) === 'ResourceConflictException';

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
export async function ensureFunction(ctx: EngineContext, spec: FunctionSpec): Promise<FunctionState> {
  const lambda = ctx.clients.lambda;
  const existing = await ignoreNotFound(
    lambda.send(new GetFunctionConfigurationCommand({ FunctionName: spec.name })),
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
    const res = await retry(
      () =>
        lambda.send(
          new CreateFunctionCommand({
            FunctionName: spec.name,
            ...config,
            Runtime: config.Runtime as Runtime,
            Architectures: [spec.architecture],
            Code: { S3Bucket: spec.code.bucket, S3Key: spec.code.key, S3ObjectVersion: spec.code.versionId },
            Tags: spec.tags,
          }),
        ),
      { when: isRolePropagation, ...ROLE_PROPAGATION },
    );
    ctx.log('info', 'created function', `function ${spec.name}`);
    await waitReady(ctx, spec.name);
    return { name: spec.name, arn: res.FunctionArn!, created: true };
  }

  const current = isReady(existing) ? existing : await waitReady(ctx, spec.name);
  const settings = !hasSettings(current, config);
  const code = !hasCode(current, spec.codeSha256, spec.architecture);
  if (settings) {
    await retry(
      () =>
        lambda.send(
          new UpdateFunctionConfigurationCommand({
            FunctionName: spec.name,
            ...config,
            Runtime: config.Runtime as Runtime,
          }),
        ),
      { when: (e) => isUpdateInProgress(e) || isRolePropagation(e), ...ROLE_PROPAGATION },
    );
    await waitReady(ctx, spec.name);
  }
  if (code) {
    await retry(
      () =>
        lambda.send(
          new UpdateFunctionCodeCommand({
            FunctionName: spec.name,
            S3Bucket: spec.code.bucket,
            S3Key: spec.code.key,
            S3ObjectVersion: spec.code.versionId,
            Architectures: [spec.architecture],
          }),
        ),
      { when: isUpdateInProgress },
    );
    await waitReady(ctx, spec.name);
  }
  if (spec.tags)
    await lambda.send(new TagResourceCommand({ Resource: existing.FunctionArn, Tags: spec.tags }));
  const what = settings && code ? 'settings and code' : settings ? 'settings' : code ? 'code' : undefined;
  ctx.log('info', what ? `updated function ${what}` : 'function unchanged', `function ${spec.name}`);
  return { name: spec.name, arn: existing.FunctionArn!, created: false };
}

/** Wait until the function is Active and no update is in progress; answers its configuration then. */
export async function waitReady(ctx: EngineContext, name: string): Promise<FunctionConfiguration> {
  return waitFor(
    `function ${name} ready`,
    async () => {
      const c = await ctx.clients.lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name }));
      if (c.State === 'Failed') throw new Error(`function ${name} failed: ${c.StateReason}`);
      if (c.LastUpdateStatus === 'Failed')
        throw new Error(`function ${name} update failed: ${c.LastUpdateStatusReason}`);
      return isReady(c) ? c : undefined;
    },
    { timeoutMs: 300_000 },
  );
}

/** Whether a function exists (read consistently, unlike the tagging API's listing). */
export async function functionExists(ctx: EngineContext, name: string): Promise<boolean> {
  const fn = await ignoreNotFound(
    ctx.clients.lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name })),
  );
  return fn !== undefined;
}

export async function deleteFunction(ctx: EngineContext, name: string): Promise<boolean> {
  const res = await ignoreNotFound(
    ctx.clients.lambda.send(new DeleteFunctionCommand({ FunctionName: name })),
  );
  if (res) ctx.log('info', 'deleted function', `function ${name}`);
  return res !== undefined;
}

/** Functions whose names start with `prefix`. Lambda can't filter by name, so this pages through all of them. */
export async function listFunctions(
  ctx: EngineContext,
  prefix: string,
): Promise<Array<{ name: string; arn: string }>> {
  const out: Array<{ name: string; arn: string }> = [];
  let Marker: string | undefined;
  do {
    const res = await ctx.clients.lambda.send(new ListFunctionsCommand({ Marker }));
    for (const f of res.Functions ?? []) {
      if (f.FunctionName?.startsWith(prefix) && f.FunctionArn)
        out.push({ name: f.FunctionName, arn: f.FunctionArn });
    }
    Marker = res.NextMarker;
  } while (Marker);
  return out;
}

/**
 * Functions carrying all of `tags` whose names start with `prefix`, from the
 * tagging API: one call for a stage's functions (the engine tags each with
 * its app and stage), where `listFunctions` pages through every function in
 * the account. Tags show up eventually, so a function made moments ago can be
 * missing: fit for finding what to clean up, which the next deploy finishes.
 * Where the tagging API isn't served (the emulator's may not be), this lists.
 */
export async function listTaggedFunctions(
  ctx: EngineContext,
  tags: Record<string, string>,
  prefix: string,
): Promise<Array<{ name: string; arn: string }>> {
  const out: Array<{ name: string; arn: string }> = [];
  let PaginationToken: string | undefined;
  try {
    do {
      const res = await ctx.clients.tagging.send(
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
  } catch (e) {
    if (isNotImplemented(e) || errorName(e) === 'UnknownOperationException')
      return listFunctions(ctx, prefix);
    throw e;
  }
  return out;
}

// ------------------------------------------------------------------ async invocations

/**
 * How Lambda treats an async invocation whose run crashed or timed out (a
 * handler's own failure never reaches Lambda: the SDK retries or
 * dead-letters it): two more tries, events kept up to six hours while the
 * function is throttled, then the record goes to `deadLetterArn`.
 */
export async function ensureAsyncConfig(
  ctx: EngineContext,
  spec: { functionName: string; deadLetterArn: string },
): Promise<void> {
  // A destination is checked against the role's sqs:SendMessage grant, which IAM may still be
  // propagating for a new role.
  await retry(
    () =>
      ctx.clients.lambda.send(
        new PutFunctionEventInvokeConfigCommand({
          FunctionName: spec.functionName,
          MaximumRetryAttempts: 2,
          MaximumEventAgeInSeconds: 21_600,
          DestinationConfig: { OnFailure: { Destination: spec.deadLetterArn } },
        }),
      ),
    {
      when: (e) =>
        isUpdateInProgress(e) ||
        (errorName(e) === 'InvalidParameterValueException' &&
          /permission|role|destination/i.test(errorMessage(e))),
      ...ROLE_PROPAGATION,
    },
  );
}

/**
 * Cap a function's concurrent runs, which also keeps that many for it alone
 * (`undefined` removes the cap). Reserved concurrency comes out of the
 * account's pool, which must keep 100 (or, on a new account, all of its 10)
 * unreserved, so Lambda may refuse it. `setting` names what asked for it in
 * plat.config.ts, for that refusal.
 */
export async function ensureReservedConcurrency(
  ctx: EngineContext,
  functionName: string,
  concurrency: number | undefined,
  setting = "a queue's `concurrency`",
): Promise<void> {
  const lambda = ctx.clients.lambda;
  const current = (await lambda.send(new GetFunctionConcurrencyCommand({ FunctionName: functionName })))
    .ReservedConcurrentExecutions;
  if (current === concurrency) return;
  if (concurrency === undefined) {
    await lambda.send(new DeleteFunctionConcurrencyCommand({ FunctionName: functionName }));
    ctx.log('info', 'removed reserved concurrency', `function ${functionName}`);
    return;
  }
  try {
    await lambda.send(
      new PutFunctionConcurrencyCommand({
        FunctionName: functionName,
        ReservedConcurrentExecutions: concurrency,
      }),
    );
  } catch (e) {
    if (errorName(e) === 'InvalidParameterValueException' && /unreserved/i.test(errorMessage(e)))
      throw new Error(
        `${setting} (${concurrency}) needs that much of the account's Lambda concurrency reserved, ` +
          `and the account doesn't have it to spare (${errorMessage(e)}). Raise the account's ` +
          '"Concurrent executions" quota, or lower or remove it.',
        { cause: e },
      );
    throw e;
  }
  ctx.log('info', `reserved concurrency ${concurrency}`, `function ${functionName}`);
}

// ------------------------------------------------------------------ event source mappings

export interface EventSourceMappingSpec {
  functionName: string;
  sourceArn: string;
  batchSize: number;
  maxConcurrency?: number;
}

export async function ensureEventSourceMapping(
  ctx: EngineContext,
  spec: EventSourceMappingSpec,
): Promise<string> {
  const lambda = ctx.clients.lambda;
  const list = await lambda.send(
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
    await retry(() => lambda.send(new UpdateEventSourceMappingCommand({ UUID: existing.UUID, ...common })), {
      when: isUpdateInProgress,
    });
    return existing.UUID;
  }
  // The role's sqs:ReceiveMessage grant must be visible before Lambda accepts the mapping.
  const res = await retry(
    () =>
      lambda.send(
        new CreateEventSourceMappingCommand({
          FunctionName: spec.functionName,
          EventSourceArn: spec.sourceArn,
          ...common,
        }),
      ),
    {
      when: (e) =>
        errorName(e) === 'InvalidParameterValueException' && /permission|role/i.test(errorMessage(e)),
      ...ROLE_PROPAGATION,
    },
  );
  ctx.log('info', 'created event source mapping', `esm ${spec.sourceArn.split(':').pop()}`);
  return res.UUID!;
}

/** A function's mappings, except those already being deleted (deletion takes a while, and they still list). */
export async function listEventSourceMappings(
  ctx: EngineContext,
  functionName: string,
): Promise<Array<{ uuid: string; sourceArn: string }>> {
  const out: Array<{ uuid: string; sourceArn: string }> = [];
  let Marker: string | undefined;
  do {
    const res = await ignoreNotFound(
      ctx.clients.lambda.send(new ListEventSourceMappingsCommand({ FunctionName: functionName, Marker })),
    );
    if (!res) return out;
    for (const m of res.EventSourceMappings ?? []) {
      if (m.UUID && m.EventSourceArn && m.State !== 'Deleting')
        out.push({ uuid: m.UUID, sourceArn: m.EventSourceArn });
    }
    Marker = res.NextMarker;
  } while (Marker);
  return out;
}

export async function deleteEventSourceMapping(ctx: EngineContext, uuid: string): Promise<void> {
  // A mapping that is still Creating/Updating refuses deletion with ResourceInUseException.
  await ignoreNotFound(
    retry(() => ctx.clients.lambda.send(new DeleteEventSourceMappingCommand({ UUID: uuid })), {
      when: (e) => isUpdateInProgress(e) || errorName(e) === 'ResourceInUseException',
      attempts: 30,
      delayMs: 1_000,
    }),
  );
}

// ------------------------------------------------------------------ resource policy

export interface PermissionSpec {
  functionName: string;
  statementId: string;
  principal: string;
  action: string;
  sourceArn?: string;
}

/** Add a resource-policy statement; replaces a same-id statement that differs. */
export async function ensurePermission(ctx: EngineContext, spec: PermissionSpec): Promise<void> {
  const lambda = ctx.clients.lambda;
  const current = await ignoreNotFound(
    lambda.send(new GetPolicyCommand({ FunctionName: spec.functionName })),
  );
  if (current?.Policy) {
    const doc = JSON.parse(current.Policy) as {
      Statement: Array<{
        Sid: string;
        Principal?: { Service?: string };
        Action?: string;
        Condition?: { ArnLike?: { 'AWS:SourceArn'?: string } };
      }>;
    };
    const st = doc.Statement.find((s) => s.Sid === spec.statementId);
    if (st) {
      const same =
        st.Principal?.Service === spec.principal &&
        st.Action === spec.action &&
        (st.Condition?.ArnLike?.['AWS:SourceArn'] ?? undefined) === spec.sourceArn;
      if (same) return;
      await lambda.send(
        new RemovePermissionCommand({ FunctionName: spec.functionName, StatementId: spec.statementId }),
      );
    }
  }
  try {
    await lambda.send(
      new AddPermissionCommand({
        FunctionName: spec.functionName,
        StatementId: spec.statementId,
        Principal: spec.principal,
        Action: spec.action,
        SourceArn: spec.sourceArn,
      }),
    );
  } catch (e) {
    // Statement already present (e.g. GetPolicy returned a stale view).
    if (errorName(e) !== 'ResourceConflictException') throw e;
  }
}

export async function removePermission(
  ctx: EngineContext,
  functionName: string,
  statementId: string,
): Promise<void> {
  await ignoreNotFound(
    ctx.clients.lambda.send(
      new RemovePermissionCommand({ FunctionName: functionName, StatementId: statementId }),
    ),
  );
}

export async function listPermissionIds(ctx: EngineContext, functionName: string): Promise<string[]> {
  const current = await ignoreNotFound(
    ctx.clients.lambda.send(new GetPolicyCommand({ FunctionName: functionName })),
  );
  if (!current?.Policy) return [];
  return (JSON.parse(current.Policy) as { Statement: Array<{ Sid: string }> }).Statement.map((s) => s.Sid);
}
