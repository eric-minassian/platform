import {
  CreateWebFunctionCommand,
  CreateWebFunctionEndpointCommand,
  CreateWebFunctionRevisionCommand,
  DeleteResourcePolicyCommand,
  DeleteWebFunctionCommand,
  DeleteWebFunctionEndpointCommand,
  DeleteWebFunctionRevisionCommand,
  GetResourcePolicyCommand,
  GetWebFunctionCommand,
  GetWebFunctionEndpointCommand,
  GetWebFunctionRevisionCommand,
  ListWebFunctionEndpointsCommand,
  ListWebFunctionRevisionsCommand,
  PutResourcePolicyCommand,
  UpdateWebFunctionEndpointCommand,
} from '@aws-sdk/client-lambda-web';
import { Effect, Schema } from 'effect';
import { send } from '../aws.ts';
import { ignoreNotFound, isReason, ResourceFailed } from '../errors.ts';
import type { S3Location } from '../index.ts';
import { backoff, waitFor } from '../util.ts';

/**
 * Lambda Web Functions (launched 2026-10), a stage's server in instance mode:
 * a function holds immutable revisions; an endpoint routes traffic to up to
 * two revisions by weight.
 *
 * The engine gives each stage two endpoints and pins each to one revision
 * (100%). A route record names an endpoint, so the route flip switches
 * static files and server together at each edge: edges still on the old
 * route keep reaching the old revision through the other endpoint until
 * they pick up the new one. That also makes rollback to the previous
 * deployment a route write only.
 */

export interface RevisionSpec {
  functionName: string;
  code: S3Location;
  runtime: string;
  roleArn: string;
  env: Record<string, string>;
  timeoutSeconds: number;
  maxConcurrency: number;
  logGroup: string;
  description?: string;
}

function revisionConfig(spec: RevisionSpec) {
  return {
    description: spec.description,
    buildConfig: {
      codeConfig: {
        s3Object: { bucket: spec.code.bucket, key: spec.code.key, versionId: spec.code.versionId },
      },
      runtimeConfig: { runtime: spec.runtime },
    },
    serviceConfig: {
      executionRoleArn: spec.roleArn,
      timeoutSeconds: spec.timeoutSeconds,
      maxConcurrencyPerEnvironment: spec.maxConcurrency,
      environmentVariables: spec.env,
      // WARN drops the runtime's per-minute `platform.invokeSummary` and its init, invoke and
      // spin-down records: the SDK's own `env` and `req` lines carry the same facts, and nothing
      // reads the runtime's beyond showing them in the logs.
      telemetryConfig: { loggingConfig: { logGroup: spec.logGroup, systemLogLevel: 'WARN' as const } },
    },
  };
}

/** A just-created execution role isn't assumable yet (IAM eventual consistency): 15 tries, 2 s apart at first. */
const ROLE_PROPAGATING = {
  while: isReason('RolePropagation'),
  schedule: backoff({ attempts: 15, delay: '2 seconds' }),
};

/**
 * Ensure the function exists. AWS only creates a Web Function together with
 * its first revision and endpoint, so a missing function is created from
 * `initial`; the returned `initialRevisionId` is then the revision to route
 * to (no separate CreateWebFunctionRevision needed).
 */
export const ensureWebFunction = Effect.fn('ensureWebFunction')(
  function* (spec: {
    name: string;
    tags?: Record<string, string>;
    initial: { revision: RevisionSpec; endpointName: string; maxEnvironments?: number };
  }) {
    const existing = yield* ignoreNotFound(
      send('lambdaWeb', new GetWebFunctionCommand({ functionName: spec.name })),
    );
    if (existing?.functionArn) return { arn: existing.functionArn };
    const { maxEnvironments } = spec.initial;
    const res = yield* send(
      'lambdaWeb',
      new CreateWebFunctionCommand({
        functionName: spec.name,
        tags: spec.tags,
        revisionConfig: revisionConfig(spec.initial.revision),
        endpointConfig: {
          endpointName: spec.initial.endpointName,
          endpointType: 'HomeRegion',
          authType: 'IamAuth',
          // Traffic moves only when the engine sets weights, so rollback stays explicit.
          autoDeploymentMode: 'Disabled',
          ...(maxEnvironments ? { scalingConfig: { maxEnvironments } } : {}),
        },
      }),
    ).pipe(Effect.retry(ROLE_PROPAGATING));
    yield* Effect.logInfo('created web function');
    const revisionId = res.revision?.revisionId;
    if (revisionId) yield* waitRevisionActive(spec.name, revisionId);
    return { arn: res.functionArn!, ...(revisionId ? { initialRevisionId: revisionId } : {}) };
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `web-function ${spec.name}` }),
);

export const createRevision = Effect.fn('createRevision')(function* (spec: RevisionSpec) {
  const res = yield* send(
    'lambdaWeb',
    new CreateWebFunctionRevisionCommand({ functionName: spec.functionName, ...revisionConfig(spec) }),
  ).pipe(Effect.retry(ROLE_PROPAGATING));
  yield* waitRevisionActive(spec.functionName, res.revisionId!);
  return res.revisionId!;
});

/** A revision's state, or undefined if it (or its function) no longer exists. */
export const getRevisionState = Effect.fn('getRevisionState')(function* (
  functionName: string,
  revisionId: string,
) {
  const r = yield* ignoreNotFound(
    send('lambdaWeb', new GetWebFunctionRevisionCommand({ functionName, revisionId })),
  );
  return r?.state;
});

const waitRevisionActive = Effect.fnUntraced(
  function* (functionName: string, revisionId: string) {
    const final = yield* waitFor(
      `web function revision ${revisionId}`,
      Effect.map(send('lambdaWeb', new GetWebFunctionRevisionCommand({ functionName, revisionId })), (r) =>
        r.state === 'Pending' ? false : r,
      ),
      { timeout: '5 minutes' },
    );
    if (final.state !== 'Active') {
      const details = (final.errors ?? []).map((e) => `${e.attribute}: ${e.errorMessage}`).join('; ');
      return yield* new ResourceFailed({
        message:
          `web function revision ${revisionId} ${final.state}: ${final.stateReason ?? ''} ${details}`.trim(),
      });
    }
    yield* Effect.logInfo(`revision ${revisionId} active`);
    return undefined;
  },
  (effect, functionName) => Effect.annotateLogs(effect, { resource: `web-function ${functionName}` }),
);

export interface EndpointState {
  arn: string;
  domainName: string;
  revisionIds: string[];
}

/**
 * Ensure the endpoint exists and routes 100% to `revisionId`, with at most
 * `maxEnvironments` environments when given (left as it is otherwise).
 */
export const ensureEndpoint = Effect.fn('ensureEndpoint')(
  function* (spec: {
    functionName: string;
    endpointName: string;
    revisionId: string;
    maxEnvironments?: number;
  }) {
    const weights = [{ revisionId: spec.revisionId, weight: 100 }];
    const scaling = spec.maxEnvironments ? { scalingConfig: { maxEnvironments: spec.maxEnvironments } } : {};
    // Endpoints only accept updates while Active (a new one starts Pending).
    const existing = yield* waitEndpointSettled(spec.functionName, spec.endpointName);
    const routed =
      existing?.revisionWeights?.length === 1 &&
      existing.revisionWeights[0]?.revisionId === spec.revisionId &&
      existing.revisionWeights[0]?.weight === 100;
    const scaled = !spec.maxEnvironments || existing?.scalingConfig?.maxEnvironments === spec.maxEnvironments;
    if (!existing) {
      yield* send(
        'lambdaWeb',
        new CreateWebFunctionEndpointCommand({
          functionName: spec.functionName,
          endpointName: spec.endpointName,
          endpointType: 'HomeRegion',
          authType: 'IamAuth',
          autoDeploymentMode: 'Disabled',
          revisionWeights: weights,
          ...scaling,
        }),
      );
      yield* Effect.logInfo('created web function endpoint').pipe(
        Effect.annotateLogs({ resource: `web-function ${spec.functionName}/${spec.endpointName}` }),
      );
    } else if (!routed || !scaled) {
      yield* send(
        'lambdaWeb',
        new UpdateWebFunctionEndpointCommand({
          functionName: spec.functionName,
          endpointName: spec.endpointName,
          revisionWeights: weights,
          ...scaling,
        }),
      );
    }
    const ready = yield* waitFor(
      `endpoint ${spec.functionName}/${spec.endpointName}`,
      Effect.gen(function* () {
        const e = yield* getEndpoint(spec.functionName, spec.endpointName);
        if (!e) return false;
        if (e.state === 'Failed')
          return yield* new ResourceFailed({ message: `endpoint failed: ${e.stateReason}` });
        if (e.updateStatus === 'Failed')
          return yield* new ResourceFailed({ message: `endpoint update failed: ${e.updateStatusReason}` });
        return e.state === 'Active' && e.updateStatus !== 'InProgress' ? e : false;
      }),
      { timeout: '5 minutes' },
    );
    return {
      arn: ready.endpointArn!,
      domainName: ready.domainName!,
      revisionIds: (ready.revisionWeights ?? []).map((w) => w.revisionId!),
    } satisfies EndpointState;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `web-function ${spec.functionName}` }),
);

/** The endpoint once it is no longer Pending or mid-update (undefined if it doesn't exist). */
const waitEndpointSettled = Effect.fnUntraced(function* (functionName: string, endpointName: string) {
  const first = yield* getEndpoint(functionName, endpointName);
  if (!first) return undefined;
  const settled = (e: NonNullable<typeof first>) => e.state !== 'Pending' && e.updateStatus !== 'InProgress';
  if (settled(first)) return first;
  yield* Effect.logInfo('waiting for the web function endpoint to become active');
  return yield* waitFor(
    `endpoint ${functionName}/${endpointName}`,
    Effect.gen(function* () {
      const e = yield* getEndpoint(functionName, endpointName);
      if (!e) return false;
      if (e.state === 'Failed')
        return yield* new ResourceFailed({ message: `endpoint failed: ${e.stateReason}` });
      return settled(e) ? e : false;
    }),
    { timeout: '10 minutes' },
  );
});

export const getEndpoint = (functionName: string, endpointName: string) =>
  ignoreNotFound(send('lambdaWeb', new GetWebFunctionEndpointCommand({ functionName, endpointName })));

const pinnedTo = (
  e: { revisionWeights?: Array<{ revisionId?: string; weight?: number }> },
  revisionId: string,
) =>
  e.revisionWeights?.length === 1 &&
  e.revisionWeights[0]?.revisionId === revisionId &&
  e.revisionWeights[0]?.weight === 100;

export interface RevisionEndpoint {
  domainName: string;
  /** Every revision an endpoint routes to afterwards (keep these when pruning). */
  pinned: string[];
}

/**
 * An endpoint that routes 100% to `revisionId`, never changing the one the
 * live route uses (`liveDomain`): edges that haven't picked up a new route
 * keep reaching the revision they had. Reuses an endpoint already pinned to
 * the revision (a function's first revision, or a rollback to the previous
 * deployment), else repoints the other endpoint. Then lets the router invoke
 * every endpoint.
 */
export const endpointForRevision = Effect.fn('endpointForRevision')(
  function* (spec: {
    functionName: string;
    functionArn: string;
    endpointNames: readonly [string, string];
    revisionId: string;
    liveDomain?: string;
    distributionArn?: string;
    /** The endpoint's cap on environments; unchanged when absent. */
    maxEnvironments?: number;
  }) {
    const { functionName, revisionId } = spec;
    const read = Effect.forEach(
      spec.endpointNames,
      (name) => Effect.map(getEndpoint(functionName, name), (e) => ({ name, e })),
      { concurrency: 'unbounded' },
    );
    const before = yield* read;
    const reuse = before.find((c) => c.e && pinnedTo(c.e, revisionId))?.name;
    const live = before.find((c) => c.e?.domainName && c.e.domainName === spec.liveDomain)?.name;
    const endpointName = reuse ?? spec.endpointNames.find((n) => n !== live)!;
    const endpoint = yield* ensureEndpoint({
      functionName,
      endpointName,
      revisionId,
      ...(spec.maxEnvironments ? { maxEnvironments: spec.maxEnvironments } : {}),
    });
    if (!reuse) yield* Effect.logInfo(`endpoint ${endpointName} → revision ${revisionId}`);

    const after = (yield* read).flatMap((c) => (c.e ? [c.e] : []));
    if (spec.distributionArn) {
      yield* ensureRouterAccess({
        functionArn: spec.functionArn,
        endpointArns: after.map((e) => e.endpointArn!),
        distributionArn: spec.distributionArn,
      });
    }
    return {
      domainName: endpoint.domainName,
      pinned: after.flatMap((e) => (e.revisionWeights ?? []).map((w) => w.revisionId!)),
    } satisfies RevisionEndpoint;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `web-function ${spec.functionName}` }),
);

/** A function's resource policy, statements kept whole: the engine rewrites only its own. */
const ResourcePolicy = Schema.fromJsonString(
  Schema.Struct({
    Version: Schema.String,
    Statement: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);

/**
 * Allow only the platform's CloudFront distribution to invoke the endpoints
 * (OAC signs origin requests). A function has one resource policy, so this
 * is read-modify-write guarded by the policy revision id.
 */
export const ensureRouterAccess = Effect.fn('ensureRouterAccess')(function* (spec: {
  functionArn: string;
  endpointArns: string[];
  distributionArn: string;
}) {
  const sid = 'AllowPlatformRouter';
  const arns = spec.endpointArns.toSorted();
  const statement = {
    Sid: sid,
    Effect: 'Allow',
    Principal: { Service: 'cloudfront.amazonaws.com' },
    Action: 'lambda:InvokeWebFunctionEndpoint',
    Resource: arns.length === 1 ? arns[0] : arns,
    Condition: { StringEquals: { 'aws:SourceArn': spec.distributionArn } },
  };
  yield* Effect.gen(function* () {
    const current = yield* ignoreNotFound(
      send('lambdaWeb', new GetResourcePolicyCommand({ resourceArn: spec.functionArn })),
    );
    const doc = current?.policy
      ? yield* Effect.orDie(Schema.decodeUnknownEffect(ResourcePolicy)(current.policy))
      : { Version: '2012-10-17', Statement: [] };
    const others = doc.Statement.filter((s) => s.Sid !== sid);
    const next = { Version: '2012-10-17', Statement: [...others, statement] };
    if (
      current?.policy &&
      JSON.stringify(doc.Statement.find((s) => s.Sid === sid)) === JSON.stringify(statement)
    )
      return;
    yield* send(
      'lambdaWeb',
      new PutResourcePolicyCommand({
        resourceArn: spec.functionArn,
        policy: JSON.stringify(next),
        revisionId: current?.revisionId,
      }),
    );
  }).pipe(
    Effect.retry({ while: isReason('Conflict'), schedule: backoff({ attempts: 5, delay: '1 second' }) }),
  );
});

/** Delete revisions beyond the `keepNewest` most recent, never touching `keep`. */
export const pruneRevisions = Effect.fn('pruneRevisions')(
  function* (functionName: string, opts: { keepNewest: number; keep: string[] }) {
    const all: Array<{ id: string; createdAt: number }> = [];
    let nextToken: string | undefined;
    do {
      const res = yield* send('lambdaWeb', new ListWebFunctionRevisionsCommand({ functionName, nextToken }));
      for (const r of res.revisions ?? []) {
        if (r.revisionId) all.push({ id: r.revisionId, createdAt: r.createdAt?.getTime() ?? 0 });
      }
      nextToken = res.nextToken;
    } while (nextToken);
    all.sort((a, b) => b.createdAt - a.createdAt);
    for (const r of all.slice(opts.keepNewest)) {
      if (opts.keep.includes(r.id)) continue;
      const unsupported = yield* ignoreNotFound(
        send('lambdaWeb', new DeleteWebFunctionRevisionCommand({ functionName, revisionId: r.id })),
      ).pipe(
        Effect.as(false),
        // AWS Emulator v1.0.385 doesn't implement revision deletion; old revisions are harmless there.
        Effect.catchReason('AwsError', 'NotImplemented', () => Effect.succeed(true)),
      );
      if (unsupported) return;
      yield* Effect.logInfo(`deleted old revision ${r.id}`);
    }
  },
  (effect, functionName) => Effect.annotateLogs(effect, { resource: `web-function ${functionName}` }),
);

export const deleteWebFunction = Effect.fn('deleteWebFunction')(
  function* (name: string) {
    const fn = yield* ignoreNotFound(send('lambdaWeb', new GetWebFunctionCommand({ functionName: name })));
    if (!fn) return false;
    const endpoints = yield* ignoreNotFound(
      send('lambdaWeb', new ListWebFunctionEndpointsCommand({ functionName: name })),
    );
    for (const e of endpoints?.endpoints ?? []) {
      if (e.endpointName) {
        yield* ignoreNotFound(
          send(
            'lambdaWeb',
            new DeleteWebFunctionEndpointCommand({ functionName: name, endpointName: e.endpointName }),
          ),
        );
      }
    }
    if (fn.functionArn)
      yield* ignoreNotFound(
        send('lambdaWeb', new DeleteResourcePolicyCommand({ resourceArn: fn.functionArn })),
      );
    const revisions = yield* ignoreNotFound(
      send('lambdaWeb', new ListWebFunctionRevisionsCommand({ functionName: name })),
    );
    for (const r of revisions?.revisions ?? []) {
      if (r.revisionId) {
        yield* ignoreNotFound(
          send(
            'lambdaWeb',
            new DeleteWebFunctionRevisionCommand({ functionName: name, revisionId: r.revisionId }),
          ),
        );
      }
    }
    yield* ignoreNotFound(send('lambdaWeb', new DeleteWebFunctionCommand({ functionName: name }))).pipe(
      Effect.retry({ while: isReason('Conflict'), schedule: backoff({ attempts: 10, delay: '1 second' }) }),
    );
    yield* Effect.logInfo('deleted web function');
    return true;
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `web-function ${name}` }),
);
