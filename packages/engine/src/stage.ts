import { randomBytes } from 'node:crypto';
import { DescribeEventBusCommand } from '@aws-sdk/client-eventbridge';
import { GetRoleCommand } from '@aws-sdk/client-iam';
import { GetWebFunctionCommand } from '@aws-sdk/client-lambda-web';
import {
  ANALYTICS_RETENTION_DAYS,
  AUTH_ROUTES,
  agentPath,
  agentScriptTag,
  agentSitesKey,
  appHost,
  BINDINGS_ENV,
  type Bindings,
  cognitoIssuer,
  cognitoJwksUri,
  nativeCallbackUrl,
  DEFAULT_ATTEMPTS,
  type DeadLetter,
  type EmailBindings,
  edgeResponseHeaders,
  emailDailyLimit,
  emailFromAddress,
  encodeBindings,
  encodeHeaderChunks,
  flagDefaults,
  type HandlerKind,
  HEADERS_FILE,
  handlerFunctionName,
  handlerKey,
  handlerSettings,
  headerNeeds,
  headerSetFingerprint,
  hostsOf,
  IAM_APP_PATH,
  injectAgentTag,
  isJobSchedule,
  JOB_MARKER,
  LOCAL_STAGE,
  LOG_RETENTION_DAYS,
  NODE_RUNTIME,
  names,
  newId,
  newPinKey,
  originSecret,
  ownFunctionHandlers,
  type PlatformRuntimeConfig,
  PROD_STAGE,
  platformNames,
  publicStores,
  publicUrl,
  RESOURCE_KEY_PATTERN,
  type ResolvedManifest,
  type RouteRecord,
  realtimeEndpoints,
  stageHost,
  toSchedulerExpression,
  validateStageName,
  type WebCompute,
  workerHandlers,
  webMaxEnvironments,
} from '@ericminassian/platform-core';
import { agentBundle } from './agent-bundle.ts';
import { type CompileCacheJob, compileCacheJob } from './compile-cache/deploy.ts';
import {
  deleteChannelNamespace,
  ensureChannelNamespace,
  ensureRealtimePlatform,
  findEventApi,
  getChannelNamespace,
} from './drivers/appsync.ts';
import { deleteUserPoolClient, ensureLoginBranding, ensureUserPoolClient } from './drivers/cognito.ts';
import { deleteTable, describeTable, ensureTable, stageTableSpec } from './drivers/dynamodb.ts';
import { deleteEventBus, deleteRule, ensureEventBus, ensureRule, listRules } from './drivers/events.ts';
import { deleteRole, ensureRole } from './drivers/iam.ts';
import { deleteHeaderChunks, deleteRoute, getRoute, putRoute } from './drivers/kvs.ts';
import {
  deleteEventSourceMapping,
  deleteFunction,
  ensureAsyncConfig,
  ensureEventSourceMapping,
  ensureFunction,
  ensurePermission,
  functionExists,
  type FunctionState,
  listEventSourceMappings,
  listFunctions,
  listTaggedFunctions,
  ensureReservedConcurrency,
  listPermissionIds,
  removePermission,
} from './drivers/lambda.ts';
import { deleteLogGroup, ensureLogGroup, listLogGroups } from './drivers/logs.ts';
import {
  aliasForVersion,
  getVersionState,
  publishRequestFunction,
  pruneVersions,
} from './drivers/request-function.ts';
import {
  deleteObjectsOlderThan,
  deletePrefix,
  hasObjects,
  listChildPrefixes,
  objectExists,
  publishStaticZip,
  putObject,
} from './drivers/s3.ts';
import {
  deleteSchedule,
  deleteScheduleGroup,
  ensureSchedule,
  ensureScheduleGroup,
  listSchedules,
} from './drivers/scheduler.ts';
import {
  deleteConfigurationSet,
  deleteTenant,
  ensureConfigurationSet,
  ensureTenant,
  ensureTenantResources,
  getConfigurationSet,
  getTenant,
} from './drivers/ses.ts';
import {
  deleteQueue,
  ensureQueue,
  listQueues,
  moveMessages,
  queueDepth,
  setQueueAttributes,
} from './drivers/sqs.ts';
import { deleteParameter, deleteParametersByPath, ensureParameterOnce } from './drivers/ssm.ts';
import {
  createRevision,
  deleteWebFunction,
  endpointForRevision,
  ensureWebFunction,
  getRevisionState,
  pruneRevisions,
} from './drivers/web-function.ts';
import type {
  DeployStageInput,
  DeployStageResult,
  DestroyStageInput,
  ExpireStorageInput,
  ResourceRef,
  RollbackStageInput,
  SetStageAccessInput,
  S3Location,
} from './index.ts';
import { loginBranding } from './login-branding.ts';
import { configurationSetArn, stageRolePolicy, stageTrustPolicy } from './policy.ts';
import { IMMUTABLE } from './static.ts';
import { type EngineContext, errorMessage, ignoreNotFound, mapLimit, settleAll, stageTags } from './util.ts';

/**
 * Deployments whose static files and server revision are kept per stage (the
 * newest ones, plus whatever the routes still use), so rollback can reach them.
 */
const DEPLOYMENTS_KEPT = 3;

/**
 * Public host of a stage. Under `plat dev` the `local` stage is simply
 * `<app>.localhost`; everything else follows `stageHost`.
 */
export function hostFor(platform: PlatformRuntimeConfig, app: string, stage: string): string {
  if (platform.target === 'emulator' && stage === LOCAL_STAGE) return `${app}.${platform.domain}`;
  return stageHost(app, stage, platform.domain);
}

function statementId(prefix: string, name: string): string {
  return `${prefix}-${name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100);
}

/**
 * Reconcile one stage with its manifest, then flip the route. Steps start as
 * soon as what they need exists, so a deploy takes about as long as its
 * longest chain; the old deployment keeps serving until every chain is done,
 * and nothing after the route write can fail the deploy:
 *
 *   static files ─────────────────────────────────────────────────┐
 *   table (until ACTIVE), schedule group ───────── triggers ──────┤
 *   log groups, queue, bus, role, auth,  ─┬─ worker functions ─┘  ├─ route ─ cleanup
 *   stage key, realtime, email            └─ server build ────────┘
 */
export async function deployStage(ctx: EngineContext, input: DeployStageInput): Promise<DeployStageResult> {
  const { manifest: m, stage, platform, deploymentId } = input;
  const app = m.name;
  const stageError = validateStageName(stage);
  if (stageError) throw new Error(stageError);

  const acct = await ctx.accountId();
  const region = platform.region;
  const webMode = input.webMode ?? 'function';
  const prod = stage === PROD_STAGE;
  const tags = stageTags(app, stage);
  const host = hostFor(platform, app, stage);
  const url = publicUrl(platform, host);
  // What the app calls itself: prod's host in platform.config.ts `hosts`, an alias of this route,
  // if it has one. The route, and everything checking that a deploy is served, stay on `host`.
  const ownHost = appHost(platform, app, stage, host);
  const ownUrl = publicUrl(platform, ownHost);
  const retention = input.logRetentionDays ?? LOG_RETENTION_DAYS[prod ? 'prod' : 'other'];
  const hasWeb = Boolean(m.web?.server) && webMode === 'function';
  const hasWorker = Boolean(m.worker);
  const workerName = names.workerFunction(app, stage);
  const servedStores = publicStores(m);

  if (hasWorker && !input.artifacts.worker)
    throw new Error('manifest declares a worker but no worker artifact was provided');
  if (hasWeb && !input.artifacts.server)
    throw new Error('manifest declares web.server but no server artifact was provided');
  if (m.realtime && !platform.realtime)
    throw new Error(
      "plat.config.ts declares realtime, but this platform has no realtime API yet (its foundation predates it): deploy the platform's foundation first",
    );
  if (m.email && !platform.email)
    throw new Error(
      "plat.config.ts declares email, but this platform has no mail domain yet (its foundation predates it): deploy the platform's foundation first",
    );
  if (m.analytics && !platform.analytics)
    throw new Error(
      "plat.config.ts declares analytics, but this platform has no analytics ingest yet (its foundation predates it): deploy the platform's foundation first",
    );

  ctx.log('info', `deploying ${app}/${stage} (${deploymentId})`);

  // The route the edge serves now. The new server build goes where it doesn't point, cleanup keeps
  // its static files (edges keep serving it until they pick up the new route), and its public
  // stores are the ones whose files live under the public prefix. The control plane passes the
  // one it recorded, sparing a billed read of the route store.
  const liveRoute =
    input.liveRoute !== undefined
      ? (input.liveRoute ?? undefined)
      : webMode === 'function' && platform.kvsArn
        ? await getRoute(ctx, platform.kvsArn, host)
        : undefined;

  // 0. Checked before anything changes.
  await assertStoreVisibility(ctx, { app, stage, manifest: m, platform, liveRoute });

  const webLogGroup = names.logGroup(app, stage, 'web');
  const workerLogGroup = names.logGroup(app, stage, 'worker');
  const tableName = names.table(app, stage);
  const busName = names.eventBus(app, stage);
  const scheduleGroup = names.scheduleGroup(app, stage);
  // Analytics: the agent every page loads, by content hash. The deployment's pages name this
  // version, so they and their agent roll back together.
  const agent = m.analytics ? agentPath(agentBundle.agent.hash) : undefined;
  // Flags' defaults go in static pages' tags only, never the bindings: Lambda caps a function's
  // whole environment at 4 KB, which a hundred flags' defaults would pass.
  const declaredFlags = Object.keys(m.flags).length ? flagDefaults(m.flags) : undefined;
  const staticPrefix = input.artifacts.static ? names.sitePrefix(app, stage, deploymentId) : undefined;

  // Started at once and awaited where they're needed. Every one is in the settleAll below, so none
  // runs on, or fails unheard, after another fails.
  //
  // The table: a new one takes ~20 s to become ACTIVE, which only what can reach it waits for (the
  // worker's triggers and, through the route, the server). Without `db` an existing table stays.
  const tableReady: Promise<{ name: string; arn: string } | undefined> = m.db
    ? ensureTable(ctx, stageTableSpec(tableName, { prod, tags }))
    : describeTable(ctx, tableName).then((t) => {
        if (t)
          ctx.log(
            'warn',
            'db is off in plat.config.ts but the table still exists; keeping it (data)',
            `table ${tableName}`,
          );
        return undefined;
      });
  // Static files: a new prefix per deployment, which nothing serves until the route flips. With
  // analytics every page gets the agent's tag, and source maps stay private: the ingest maps
  // browser stacks with them.
  const staticPublished = staticPrefix
    ? publishStaticZip(ctx, {
        source: input.artifacts.static!,
        bucket: platform.sitesBucket,
        prefix: staticPrefix,
        ...(agent
          ? {
              html: (html: string) =>
                injectAgentTag(
                  html,
                  agentScriptTag({
                    path: agent,
                    rev: deploymentId,
                    ...(declaredFlags ? { flags: declaredFlags } : {}),
                  }),
                ),
              maps: {
                bucket: platform.artifactsBucket,
                key: (path: string) => names.sourceMapKey(app, stage, deploymentId, path),
              },
            }
          : {}),
      })
    : Promise.resolve(0);
  const agentUploaded = m.analytics ? uploadAgent(ctx, platform.sitesBucket) : Promise.resolve();
  // The schedule group holds crons, jobs' retries and delayed sends, so it exists whenever there's a
  // worker. Creating one takes seconds.
  const scheduleGroupReady = hasWorker
    ? ensureScheduleGroup(ctx, { name: scheduleGroup, tags })
    : Promise.resolve();
  // What's there to clean up: the stage's worker functions, and queues from before jobs were pushed
  // (the ones that still hold messages drain through their event source mappings).
  const existingFunctions = listWorkerFunctions(ctx, app, stage, 'tagged');
  const legacyQueues = listLegacyQueues(ctx, { app, stage, manifest: m, region, accountId: acct });
  // The bundles, each with its V8 compile cache when that's ready in time, and their hashes, to leave
  // alone a function that already runs one: a redeploy that changed only the server, or only the
  // files, skips the worker's code update (seconds per function).
  const workerCode = compileCacheJob(ctx, {
    artifact: hasWorker ? input.artifacts.worker : undefined,
    resource: `function ${workerName}`,
  });
  const serverCode = compileCacheJob(ctx, {
    artifact: hasWeb ? input.artifacts.server : undefined,
    resource:
      input.webCompute === 'request'
        ? `function ${names.requestFunction(app, stage)}`
        : `web-function ${names.webFunction(app, stage)}`,
  });

  const built = (async () => {
    const s = await setUpStage(ctx, {
      app,
      stage,
      manifest: m,
      platform,
      accountId: acct,
      ownUrl,
      url,
      tags,
      retention,
      hasWeb,
      hasWorker,
      ...(input.roleArn ? { roleArn: input.roleArn } : {}),
      ...(input.analyticsRetentionDays !== undefined
        ? { analyticsRetentionDays: input.analyticsRetentionDays }
        : {}),
    });

    // Bindings.
    const jobs: Bindings['jobs'] = s.deadLetters
      ? {
          queues: Object.keys(m.queues),
          fns: Object.fromEntries(
            ownFunctionHandlers(m).map((h) => [
              handlerKey(h.kind, h.name),
              names.handlerFunction(app, stage, h.kind, h.name),
            ]),
          ),
          attempts: Object.fromEntries(
            workerHandlers(m)
              .filter((h) => h.maxAttempts !== DEFAULT_ATTEMPTS[h.kind])
              .map((h) => [handlerKey(h.kind, h.name), h.maxAttempts]),
          ),
          dead: s.deadLetters.url,
          group: scheduleGroup,
          role: s.roleArn,
        }
      : undefined;
    const bindings: Bindings = {
      v: 2,
      app,
      stage,
      host: ownHost,
      url: ownUrl,
      revision: deploymentId,
      region,
      account: acct,
      ...(m.db ? { table: tableName } : {}),
      ...(jobs ? { jobs } : {}),
      bus: { name: busName, arn: s.busArn },
      ...(m.storage.length
        ? {
            storage: {
              bucket: platform.storageBucket,
              prefix: names.storagePrefix(app, stage),
              stores: m.storage,
              ...(servedStores.length
                ? { public: servedStores, publicPrefix: names.publicStoragePrefix(app, stage) }
                : {}),
            },
          }
        : {}),
      secrets: {
        path: names.secretsPath(app, stage),
        sharedPath: names.sharedSecretsPath(app),
        names: m.secrets,
      },
      ...(s.auth ? { auth: s.auth } : {}),
      ...(s.realtime ? { realtime: s.realtime } : {}),
      ...(s.email ? { email: s.email } : {}),
      ...(m.analytics && agent
        ? {
            analytics: {
              agent,
              ...(m.analytics.replay > 0
                ? { replay: m.analytics.replay, recorder: agentPath(agentBundle.recorder.hash) }
                : {}),
            },
          }
        : {}),
      ...(declaredFlags ? { flags: { table: platform.telemetryTable } } : {}),
      ...(hasWorker ? { worker: workerName } : {}),
      stageKey: s.stageKey,
    };
    const env = {
      [BINDINGS_ENV]: encodeBindings(bindings),
      NODE_OPTIONS: '--enable-source-maps',
      ...m.env,
      ...input.extraEnv,
    };
    // Response headers (`web.headers`): what the edge puts over its defaults, from the bindings the
    // server's SDK works the same set out from. The not-found origin reads a deployment's own file
    // for its 404 page, which CloudFront's viewer-response function never sees.
    // Its pages are served at the stage's host and, for prod, its `hosts` aliases: one set for all.
    const origins = [host, ...(prod ? hostsOf(platform.hosts, app) : [])].map((h) => publicUrl(platform, h));
    const responseHeaders = m.web
      ? edgeResponseHeaders(m.web.headers, headerNeeds(bindings, { origins }))
      : {};
    const headersFile =
      staticPrefix && Object.keys(responseHeaders).length
        ? putObject(ctx, {
            bucket: platform.sitesBucket,
            key: `${staticPrefix}/${HEADERS_FILE}`,
            body: JSON.stringify(responseHeaders),
            contentType: 'application/json',
          })
        : Promise.resolve(undefined);

    const [worker, server] = await settleAll([
      deployWorker(ctx, {
        app,
        stage,
        manifest: m,
        deploymentId,
        code: input.artifacts.worker,
        shipped: workerCode,
        roleArn: s.roleArn,
        env,
        logGroup: workerLogGroup,
        busName,
        deadLetters: s.deadLetters,
        tags,
        live: liveRoute !== undefined,
        tableReady,
        triggersAfter: Promise.all([tableReady, scheduleGroupReady]).then(() => undefined),
        existing: existingFunctions,
        legacy: legacyQueues,
      }),
      deployServer(ctx, {
        app,
        stage,
        manifest: m,
        deploymentId,
        compute: input.webCompute ?? 'instance',
        code: hasWeb ? input.artifacts.server : undefined,
        shipped: serverCode,
        roleArn: s.roleArn,
        env,
        logGroup: webLogGroup,
        tags,
        liveRoute,
        ...(platform.distributionArn ? { distributionArn: platform.distributionArn } : {}),
      }),
      headersFile,
    ]);
    return { ...s, bindings, worker, server, responseHeaders };
  })();
  // A cache nothing took (a deploy that failed first, a function it didn't deploy) isn't waited for.
  const untaken = () => {
    workerCode.cancel();
    serverCode.cancel();
  };
  void built.then(untaken, untaken);

  const [table, , , , , , , , b] = await settleAll([
    tableReady,
    staticPublished,
    agentUploaded,
    scheduleGroupReady,
    existingFunctions,
    legacyQueues,
    workerCode.settled,
    serverCode.settled,
    built,
  ]);

  const resources: ResourceRef[] = [
    ...(table ? [{ type: 'table', name: table.name, arn: table.arn }] : []),
    ...b.resources,
    ...b.worker.resources,
    ...(staticPrefix ? [{ type: 'static', name: staticPrefix }] : []),
    ...b.server.resources,
  ];
  const { webFunction, requestFunction } = b.server;
  const compute = input.webCompute ?? 'instance';
  const server = webFunction
    ? { o: webFunction.endpointDomain }
    : requestFunction
      ? { o: requestFunction.urlDomain, c: 'r' as const, k: await originSecret(b.stageKey) }
      : undefined;

  // The route flip, the only step that changes what users see. A stage with public stores is routed
  // even without web, so its files have a host. Its header set's pieces go in the same write.
  const headerChunks = encodeHeaderChunks(b.responseHeaders);
  let route: RouteRecord | undefined;
  let routeWritten = false;
  if (webMode === 'function' && (server || staticPrefix || servedStores.length)) {
    const routed: RouteRecord = {
      v: 1,
      app,
      stage,
      d: deploymentId,
      ...server,
      ...(staticPrefix ? { s: staticPrefix } : {}),
      ...(server && staticPrefix ? { r: m.web?.serverRoutes ?? ['/api/'] } : {}),
      ...(staticPrefix ? { spa: m.web?.spa === false ? (0 as const) : (1 as const) } : {}),
      ...(b.realtime
        ? {
            rt: {
              n: b.realtime.namespace,
              m: b.realtime.subscribe === 'signed-in' ? ('s' as const) : ('p' as const),
            },
          }
        : {}),
      ...(servedStores.length ? { p: servedStores } : {}),
      ...(m.analytics ? { an: m.analytics.replay > 0 ? { r: m.analytics.replay } : {} } : {}),
      ...headerFields(headerChunks),
    };
    // The pin key goes from route to route: the deployer signs this deployment's pin with it, and
    // edges check the pin against the route they still hold.
    route = withAccessKey(
      withPinKey(routed, liveRoute?.pk ?? newPinKey()),
      input.accessKey === undefined ? liveRoute?.g : input.accessKey,
    );
    if (platform.kvsArn) {
      await putRoute(ctx, platform.kvsArn, host, route, headerChunks);
      routeWritten = true;
      resources.push({ type: 'route', name: host });
    } else {
      ctx.log('warn', 'platform has no route store; skipping route flip', `route ${host}`);
    }
  } else if (liveRoute && platform.kvsArn) {
    // Nothing left to serve (no server, files or public stores): the host stops answering.
    await deleteRoute(ctx, platform.kvsArn, host);
    ctx.log('info', 'nothing to serve; removed the route', `route ${host}`);
  }

  const result: DeployStageResult = {
    bindings: b.bindings,
    host,
    url,
    ...(route ? { route } : {}),
    ...(route && Object.keys(b.responseHeaders).length ? { responseHeaders: b.responseHeaders } : {}),
    ...(server ? { compute } : {}),
    ...(webFunction ? { webFunction } : {}),
    ...(requestFunction ? { requestFunction } : {}),
    ...(b.worker.function ? { workerFunction: b.worker.function } : {}),
    resources,
  };
  if (routeWritten && input.onRouteWritten) {
    try {
      input.onRouteWritten(result);
    } catch (e) {
      ctx.log('warn', `the route-written callback failed: ${errorMessage(e)}`);
    }
  }

  // Cleanup, now that the new route is live: old builds and files (rollback keeps reaching the
  // newest few, and edges that haven't picked up the route keep the live one's), and what the
  // manifest dropped. A failure here leaves something to clean up, which the next deploy does.
  await cleanUp(ctx, [
    ['old server builds', b.server.prune],
    [
      'old static files',
      async () => {
        if (!staticPrefix) return;
        const prefixes = await listChildPrefixes(ctx, platform.sitesBucket, `${app}/${stage}/`);
        await mapLimit(staleStaticPrefixes(prefixes, [staticPrefix, liveRoute?.s]), 4, (p) =>
          deletePrefix(ctx, platform.sitesBucket, p),
        );
      },
    ],
    // Nothing triggers these any more, and the new deployment's jobs don't name them.
    [
      'worker functions no longer declared',
      () => mapLimit(b.worker.stale, 4, (name) => deleteWorkerFunction(ctx, name)),
    ],
    [
      "the request-mode server's reserved concurrency",
      async () => {
        // In instance mode the request-mode function sits idle, kept for a switch back or a
        // rollback: a reservation would hold that much of the account's concurrency for nothing.
        // (rollbackStage puts it back with the function.)
        if (webFunction)
          await ignoreNotFound(ensureReservedConcurrency(ctx, names.requestFunction(app, stage), undefined));
      },
    ],
    [
      'the server',
      async () => {
        // Dropping `web.server`: neither mode's server is named by the route any more.
        if (webMode !== 'function' || m.web?.server) return;
        await deleteWebFunction(ctx, names.webFunction(app, stage));
        await deleteFunction(ctx, names.requestFunction(app, stage));
      },
    ],
    [
      'the channel namespace',
      async () => {
        // Realtime removed from the manifest: the route no longer advertises it, so the namespace can
        // go (open connections to it are dropped by AppSync).
        if (!m.realtime && platform.realtime)
          await deleteChannelNamespace(ctx, platform.realtime.apiId, names.realtimeNamespace(app, stage));
      },
    ],
    [
      'response header pieces no longer named',
      async () => {
        // The new route names fewer (or none, or there is no route): the rest are unread.
        const named = route ? headerChunks.length : 0;
        if (platform.kvsArn && (liveRoute?.h ?? 0) > named)
          await deleteHeaderChunks(ctx, platform.kvsArn, host, named, liveRoute!.h!);
      },
    ],
  ]);

  ctx.log('info', `deployed ${app}/${stage} → ${url}`);
  return result;
}

/** Runs each cleanup step at once; a failed one is a warning, never the deploy's failure. */
async function cleanUp(ctx: EngineContext, steps: ReadonlyArray<readonly [string, () => Promise<unknown>]>) {
  await Promise.all(
    steps.map(async ([what, step]) => {
      try {
        await step();
      } catch (e) {
        ctx.log('warn', `could not clean up ${what} (the next deploy tries again): ${errorMessage(e)}`);
      }
    }),
  );
}

interface StageSetup {
  roleArn: string;
  deadLetters: { url: string; arn: string } | undefined;
  busArn: string;
  auth: Bindings['auth'];
  stageKey: string;
  realtime: Bindings['realtime'];
  email: EmailBindings | undefined;
  /** In the order a deploy reports them. */
  resources: ResourceRef[];
}

/**
 * What the bindings name, all at once: log groups (retention set before
 * anything writes to them; the stage role can't create them, see
 * stageRolePolicy), the dead-letter queue, the event bus, the runtime role
 * (created first thing, so IAM's ~10 s until Lambda can assume it passes
 * meanwhile), the auth client, the stage key, the channel namespace and the
 * SES tenant.
 */
async function setUpStage(
  ctx: EngineContext,
  p: {
    app: string;
    stage: string;
    manifest: ResolvedManifest;
    platform: PlatformRuntimeConfig;
    accountId: string;
    ownUrl: string;
    tags: Record<string, string>;
    retention: number;
    hasWeb: boolean;
    hasWorker: boolean;
    /** The stage's public URL: sign-in's when the platform has no login host. */
    url: string;
    roleArn?: string;
    analyticsRetentionDays?: number;
  },
): Promise<StageSetup> {
  const { app, stage, manifest: m, platform, tags, retention } = p;
  const region = platform.region;
  const prod = stage === PROD_STAGE;

  const logGroups = async () => {
    const groups = [
      ...(p.hasWeb ? [names.logGroup(app, stage, 'web'), names.logGroup(app, stage, 'web.local')] : []),
      ...(p.hasWorker ? [names.logGroup(app, stage, 'worker')] : []),
    ];
    await settleAll(groups.map((name) => ensureLogGroup(ctx, { name, retentionDays: retention, tags })));
    // Browser analytics' raw lines (the ingest writes them), kept longer than server logs for funnels
    // and retention. When analytics goes the group stays, as the table does without `db`.
    const browserLogGroup = names.logGroup(app, stage, 'browser');
    if (m.analytics) {
      await ensureLogGroup(ctx, {
        name: browserLogGroup,
        retentionDays: p.analyticsRetentionDays ?? ANALYTICS_RETENTION_DAYS[prod ? 'prod' : 'other'],
        tags,
      });
    } else if (platform.analytics && (await listLogGroups(ctx, browserLogGroup)).includes(browserLogGroup)) {
      ctx.log(
        'warn',
        'analytics is off in plat.config.ts but the browser log group still exists; keeping it (data)',
        `log-group ${browserLogGroup}`,
      );
    }
  };

  // Jobs: the stage's dead-letter queue. Queues have no SQS queue of their own (they're async
  // invokes, core jobs.ts); queues from before that drain first (deployWorker).
  const deadLetters = async () => {
    if (!p.hasWorker) return undefined;
    const dead = await ensureDeadLetterQueue(ctx, { app, stage, region, accountId: p.accountId, tags });
    return { url: dead.url, arn: dead.arn, name: dead.name };
  };

  // The event bus, always: anything may be published, subscriptions are optional.
  const bus = () => ensureEventBus(ctx, { name: names.eventBus(app, stage), tags });

  const role = async () => {
    if (p.roleArn) return { arn: p.roleArn, created: undefined };
    const r = await ensureRole(ctx, {
      name: names.role(app, stage),
      path: IAM_APP_PATH,
      description: `Runtime role for ${app}/${stage}`,
      trust: stageTrustPolicy(),
      inlinePolicies: {
        runtime: stageRolePolicy({ app, stage, region, accountId: p.accountId, manifest: m, platform }),
      },
      ...(platform.boundaryPolicyArn ? { boundaryArn: platform.boundaryPolicyArn } : {}),
      tags,
    });
    return { arn: r.arn, created: { type: 'role', name: r.name, arn: r.arn } };
  };

  const authClient = async (): Promise<Bindings['auth']> => {
    if (!m.auth.enabled) {
      if (platform.userPoolId)
        await deleteUserPoolClient(ctx, platform.userPoolId, names.userPoolClient(app, stage));
      return undefined;
    }
    if (!platform.userPoolId) throw new Error('auth is enabled but the platform has no user pool');
    const native = m.auth.native.map((c) => nativeCallbackUrl(p.ownUrl, c));
    const clientId = await ensureUserPoolClient(ctx, {
      userPoolId: platform.userPoolId,
      name: names.userPoolClient(app, stage),
      callbackUrls: [`${p.ownUrl}${AUTH_ROUTES.callback}`, ...native],
      logoutUrls: [`${p.ownUrl}/`, ...native],
      account: m.auth.account,
    });
    if (ctx.target === 'aws')
      await ensureLoginBranding(ctx, {
        userPoolId: platform.userPoolId,
        clientId,
        name: names.userPoolClient(app, stage),
        branding: loginBranding({ app, domain: platform.domain }),
      });
    return {
      mode: platform.target === 'emulator' ? 'local' : 'cognito',
      userPoolId: platform.userPoolId,
      clientId,
      issuer: cognitoIssuer(region, platform.userPoolId),
      jwksUri: cognitoJwksUri(platform, platform.userPoolId),
      loginUrl: platform.loginUrl ?? p.url,
      required: m.auth.required,
      ...(m.auth.account ? { account: true } : {}),
      ...(native.length ? { native } : {}),
      domain: platform.domain,
    };
  };

  // Stage key. Created once and kept for the stage's life, so db cursors survive redeploys. It goes
  // in the bindings instead of being read from SSM at runtime (no extra call or IAM grant) because
  // it only guards SDK-issued tokens: a leaked key lets someone read or forge cursors, not read data.
  const stageKey = () =>
    ensureParameterOnce(ctx, {
      name: names.stageKeyParameter(app, stage),
      secure: true,
      description: `Stage key for ${app}/${stage} (SDK-sealed tokens such as db cursors)`,
      generate: () => randomBytes(32).toString('base64url'),
    });

  // Realtime: the stage's channel namespace, ready before any code that publishes to it (worker,
  // server) and before the route advertises it.
  const realtime = async () => {
    if (!m.realtime || !platform.realtime) return undefined;
    const namespace = names.realtimeNamespace(app, stage);
    const [ns] = await settleAll([
      ensureChannelNamespace(ctx, {
        apiId: platform.realtime.apiId,
        name: namespace,
        subscribe: m.realtime.subscribe,
        tags,
      }),
      // The key and the router's entry normally exist (foundation deploy, nightly job); this makes
      // a first realtime deploy work regardless.
      ensureRealtimePlatform(ctx, platform),
    ]);
    const bindings: NonNullable<Bindings['realtime']> = {
      namespace,
      publishUrl: realtimeEndpoints(platform, platform.realtime).publishUrl,
      subscribe: m.realtime.subscribe,
      channels: m.realtime.channels,
    };
    return {
      bindings,
      resource: { type: 'channel-namespace', name: namespace, ...(ns.arn ? { arn: ns.arn } : {}) },
    };
  };

  // Email: the stage's SES tenant, ready before any code that sends with it.
  const emailResources: ResourceRef[] = [];
  const email = () =>
    reconcileStageEmail(ctx, { app, stage, manifest: m, platform, tags, resources: emailResources });

  const [, dead, busArn, r, auth, key, rt, mail] = await settleAll([
    logGroups(),
    deadLetters(),
    bus(),
    role(),
    authClient(),
    stageKey(),
    realtime(),
    email(),
  ]);
  return {
    roleArn: r.arn,
    deadLetters: dead ? { url: dead.url, arn: dead.arn } : undefined,
    busArn,
    auth,
    stageKey: key,
    realtime: rt?.bindings,
    email: mail,
    resources: [
      ...(dead ? [{ type: 'queue', name: dead.name, arn: dead.arn }] : []),
      { type: 'bus', name: names.eventBus(app, stage), arn: busArn },
      ...(r.created ? [r.created] : []),
      ...(auth ? [{ type: 'user-pool-client', name: names.userPoolClient(app, stage) }] : []),
      ...(rt ? [rt.resource] : []),
      ...emailResources,
    ],
  };
}

/**
 * The worker and its triggers. A handler that sets its own memory, timeout or
 * concurrency runs in a function of its own: same bundle, environment and log
 * group, other settings (Lambda sets them per function). Without a worker in
 * the manifest its functions, triggers and waiting jobs go. Pre-0.4.0 queues
 * retire once the triggers moved.
 */
async function deployWorker(
  ctx: EngineContext,
  p: {
    app: string;
    stage: string;
    manifest: ResolvedManifest;
    deploymentId: string;
    code: S3Location | undefined;
    /** `code` to deploy, with its compile cache when it gets one. */
    shipped: CompileCacheJob;
    roleArn: string;
    env: Record<string, string>;
    logGroup: string;
    busName: string;
    deadLetters: { url: string; arn: string } | undefined;
    tags: Record<string, string>;
    /** The stage serves now: the live deployment's jobs reach its worker. */
    live: boolean;
    /** Resolves when the table is ACTIVE (or the stage has none). */
    tableReady: Promise<unknown>;
    /** Resolves when the triggers may point at them: the table is ACTIVE, the schedule group exists. */
    triggersAfter: Promise<void>;
    existing: Promise<Array<{ name: string; arn: string }>>;
    legacy: Promise<LegacyQueues>;
  },
): Promise<{ function?: { name: string; arn: string }; stale: string[]; resources: ResourceRef[] }> {
  const { app, stage, manifest: m, deadLetters } = p;
  if (!m.worker || !p.code || !deadLetters) {
    await removeWorker(ctx, app, stage, await p.existing);
    await retireLegacyQueues(ctx, { app, stage, legacy: await p.legacy, deadLetters });
    return { stale: [], resources: [] };
  }
  const { code, codeSha256 } = (await p.shipped.take()) ?? { code: p.code };
  const deployFunction = (name: string, settings: { memoryMb: number; timeoutSeconds: number }, of: string) =>
    ensureFunction(ctx, {
      name,
      roleArn: p.roleArn,
      runtime: NODE_RUNTIME,
      handler: 'index.handler',
      architecture: 'arm64',
      memoryMb: settings.memoryMb,
      timeoutSeconds: settings.timeoutSeconds,
      code,
      codeSha256,
      env: p.env,
      logGroup: p.logGroup,
      description: `${app}/${stage} ${of} (${p.deploymentId})`,
      tags: p.tags,
    });
  // A worker something can reach (the live deployment's jobs, or its own schedules and rules, which
  // keep invoking it) gets bindings naming the table only once the table is ACTIVE: until then every
  // call it made would fail. That's a stage turning `db` on; one with a table has it at once. A new
  // stage's worker can't be reached until its triggers exist, so it doesn't wait.
  const reachable =
    p.live || (await p.existing).length > 0 || (await functionExists(ctx, names.workerFunction(app, stage)));
  if (reachable) await p.tableReady;
  // Crashes and timeouts (Lambda's retries) end in the dead-letter queue too; a queue's concurrency
  // is its own function's reserved concurrency, and a cap no longer declared goes. Each function
  // takes seconds of updates and waits, and none depends on another.
  const concurrency = new Map(
    ownFunctionHandlers(m).map((h) => [names.handlerFunction(app, stage, h.kind, h.name), h.concurrency]),
  );
  const functions = await settleAll(
    [
      [names.workerFunction(app, stage), m.worker, 'worker'] as const,
      ...ownFunctionHandlers(m).map(
        (h) => [names.handlerFunction(app, stage, h.kind, h.name), h, `worker, ${h.kind} ${h.name}`] as const,
      ),
    ].map(async ([name, settings, of]) => {
      const f = await deployFunction(name, settings, of);
      await ensureAsyncConfig(ctx, { functionName: f.name, deadLetterArn: deadLetters.arn });
      await ensureReservedConcurrency(ctx, f.name, concurrency.get(f.name));
      return f;
    }),
  );
  const resources: ResourceRef[] = functions.map((f) => ({ type: 'function', name: f.name, arn: f.arn }));
  await p.shipped.checkRuntime(functions[0]!.name);
  await p.triggersAfter;
  const legacy = await p.legacy;
  const stale = await reconcileWorkerTriggers(ctx, {
    app,
    stage,
    manifest: m,
    functions,
    existing: await p.existing,
    roleArn: p.roleArn,
    busName: p.busName,
    deadLetterArn: deadLetters.arn,
    draining: legacy.draining,
    tags: p.tags,
    resources,
  });
  await retireLegacyQueues(ctx, { app, stage, legacy, deadLetters });
  const fn = functions[0]!;
  return { function: { name: fn.name, arn: fn.arn }, stale, resources };
}

/**
 * The server, in its compute mode, on the endpoint or function URL the live
 * route doesn't use. The other mode's server stays as it is (both cost
 * nothing idle), so switching back or rolling back to a deployment in the
 * other mode finds it. `prune` deletes builds beyond the newest few, for
 * after the route flip.
 */
async function deployServer(
  ctx: EngineContext,
  p: {
    app: string;
    stage: string;
    manifest: ResolvedManifest;
    deploymentId: string;
    compute: WebCompute;
    /** None: the stage has no server (or `plat dev` runs it). */
    code: S3Location | undefined;
    /** `code` to deploy, with its compile cache when it gets one. */
    shipped: CompileCacheJob;
    roleArn: string;
    env: Record<string, string>;
    logGroup: string;
    tags: Record<string, string>;
    liveRoute: RouteRecord | undefined;
    distributionArn?: string;
  },
): Promise<{
  webFunction?: NonNullable<DeployStageResult['webFunction']>;
  requestFunction?: NonNullable<DeployStageResult['requestFunction']>;
  resources: ResourceRef[];
  prune: () => Promise<void>;
}> {
  const { app, stage, manifest: m, liveRoute } = p;
  const web = m.web;
  if (!web || !p.code) return { resources: [], prune: async () => {} };
  const { code, codeSha256 } = (await p.shipped.take()) ?? { code: p.code };
  if (p.compute === 'request') {
    const fnName = names.requestFunction(app, stage);
    const fn = await publishRequestFunction(ctx, {
      name: fnName,
      roleArn: p.roleArn,
      code,
      env: p.env,
      memoryMb: web.memoryMb,
      timeoutSeconds: web.timeoutSeconds,
      logGroup: p.logGroup,
      deploymentId: p.deploymentId,
      description: `${app}/${stage} server (${p.deploymentId})`,
      tags: p.tags,
      codeSha256,
    });
    const [alias] = await settleAll([
      aliasForVersion(ctx, {
        functionName: fnName,
        aliasNames: names.webEndpoints(),
        version: fn.version,
        ...(liveRoute?.c === 'r' && liveRoute.o ? { liveDomain: liveRoute.o } : {}),
      }),
      // Every request in this mode is an invocation of its own, counted against the account's
      // concurrency; reserving some keeps the server answering while workers or other apps use the
      // rest. Unset, any reservation goes.
      ensureReservedConcurrency(ctx, fnName, web.reservedConcurrency, '`web.reservedConcurrency`'),
      p.shipped.checkRuntime(fnName),
    ]);
    return {
      requestFunction: { name: fnName, urlDomain: alias.domainName, version: fn.version },
      resources: [{ type: 'function', name: fnName, arn: fn.arn }],
      prune: () => pruneVersions(ctx, fnName, { keepNewest: DEPLOYMENTS_KEPT, keep: alias.pinned }),
    };
  }
  const fnName = names.webFunction(app, stage);
  const revision = {
    functionName: fnName,
    code,
    runtime: NODE_RUNTIME,
    roleArn: p.roleArn,
    env: { ...p.env, AWS_LAMBDA_NODEJS_ENTRYPOINT: 'index.mjs' },
    timeoutSeconds: web.timeoutSeconds,
    maxConcurrency: web.concurrency,
    logGroup: p.logGroup,
    description: p.deploymentId,
  };
  const maxEnvironments = webMaxEnvironments(web, stage);
  const fn = await ensureWebFunction(ctx, {
    name: fnName,
    tags: p.tags,
    initial: { revision, endpointName: names.webEndpoints()[0], maxEnvironments },
  });
  const revisionId = fn.initialRevisionId ?? (await createRevision(ctx, revision));
  const endpoint = await endpointForRevision(ctx, {
    functionName: fnName,
    functionArn: fn.arn,
    endpointNames: names.webEndpoints(),
    revisionId,
    maxEnvironments,
    ...(liveRoute?.o && liveRoute.c !== 'r' ? { liveDomain: liveRoute.o } : {}),
    ...(p.distributionArn ? { distributionArn: p.distributionArn } : {}),
  });
  return {
    webFunction: { name: fnName, endpointDomain: endpoint.domainName, revisionId },
    resources: [{ type: 'web-function', name: fnName, arn: fn.arn }],
    prune: () => pruneRevisions(ctx, fnName, { keepNewest: DEPLOYMENTS_KEPT, keep: endpoint.pinned }),
  };
}

/**
 * A stage's SES tenant and configuration set (both `names.emailTenant`),
 * associated with the platform's domain, and the bindings the SDK sends
 * with. Under `plat dev` and `plat test` the same resources exist in the
 * emulator, but the SDK hands mail to the CLI instead of sending (`local`).
 *
 * When `email` leaves the manifest the role loses its grant
 * (stageRolePolicy), but the tenant and its configuration set stay, like a
 * table when `db` goes: the tenant holds the stage's suppression list and any
 * pause SES put on it, and recreating it later would start both over.
 */
export async function reconcileStageEmail(
  ctx: EngineContext,
  p: {
    app: string;
    stage: string;
    manifest: Pick<ResolvedManifest, 'email'>;
    platform: Pick<PlatformRuntimeConfig, 'target' | 'telemetryTable' | 'email'>;
    tags: Record<string, string>;
    resources: ResourceRef[];
  },
): Promise<EmailBindings | undefined> {
  const { app, stage, platform } = p;
  const declared = p.manifest.email;
  const name = names.emailTenant(app, stage);
  // A platform without a mail domain can't have created a tenant (deployStage refuses `email`
  // there), and its control plane may not call SES at all.
  if (!platform.email) return undefined;
  if (!declared) {
    if (await getTenant(ctx, name))
      ctx.log(
        'warn',
        'email is off in plat.config.ts but the SES tenant still exists; keeping it (suppression list, sending status)',
        `email-tenant ${name}`,
      );
    return undefined;
  }
  const configurationSet = await ensureConfigurationSet(ctx, { name, tags: p.tags });
  const tenant = await ensureTenant(ctx, { name, tags: p.tags });
  await ensureTenantResources(ctx, name, [platform.email.identityArn, configurationSet.arn]);
  p.resources.push(
    { type: 'email-tenant', name, arn: tenant.arn },
    { type: 'configuration-set', name, arn: configurationSet.arn },
  );
  return {
    mode: platform.target === 'emulator' ? 'local' : 'ses',
    from: emailFromAddress(app, stage, platform.email.domain),
    ...(declared.name ? { name: declared.name } : {}),
    tenant: name,
    dailyLimit: emailDailyLimit(stage, declared.dailyLimit),
    usageTable: platform.telemetryTable,
  };
}

/**
 * The analytics agent and its replay recorder in the sites bucket, where the
 * router serves them to every app (`agentSitesKey`). Content-addressed, so
 * each version is uploaded once and cached for a year.
 */
async function uploadAgent(ctx: EngineContext, bucket: string): Promise<void> {
  for (const file of [agentBundle.agent, agentBundle.recorder]) {
    const key = agentSitesKey(file.hash);
    if (await objectExists(ctx, bucket, key)) continue;
    await putObject(ctx, {
      bucket,
      key,
      body: file.code,
      contentType: 'text/javascript; charset=utf-8',
      cacheControl: IMMUTABLE,
    });
    ctx.log('info', 'uploaded the analytics agent', `static ${key}`);
  }
}

/** Destroy: the tenant (associations first), then its configuration set. */
async function deleteStageEmail(ctx: EngineContext, name: string): Promise<void> {
  await deleteTenant(ctx, name);
  await deleteConfigurationSet(ctx, name);
}

/**
 * A public store's files live under the public prefix and a private one's
 * don't (see core `storage.ts`), so a store can't switch once it has files:
 * the files would stay where the other kind is read, and moving them while
 * the live deployment still writes there could lose some. Whether a store is
 * public now is what the live route serves; without one, nothing is.
 */
async function assertStoreVisibility(
  ctx: EngineContext,
  p: {
    app: string;
    stage: string;
    manifest: ResolvedManifest;
    platform: PlatformRuntimeConfig;
    liveRoute: RouteRecord | undefined;
  },
): Promise<void> {
  const served = new Set(p.liveRoute?.p ?? []);
  const wanted = new Set(publicStores(p.manifest));
  for (const store of p.manifest.storage) {
    const wasPublic = served.has(store);
    if (wasPublic === wanted.has(store)) continue;
    const prefix = wasPublic
      ? names.publicStoragePrefix(p.app, p.stage, store)
      : names.storagePrefix(p.app, p.stage, store);
    if (!(await hasObjects(ctx, p.platform.storageBucket, prefix))) continue;
    const was = wasPublic ? 'public' : 'private';
    const now = wasPublic ? 'private' : 'public';
    throw new Error(
      `store "${store}" has files from when it was ${was}, and a store with files can't become ${now}: ` +
        `declare a new store in plat.config.ts for the ${now} files`,
    );
  }
}

/** Delete files not written for their store's `expireAfterDays`; answers how many, by store. */
export async function expireStorage(
  ctx: EngineContext,
  input: ExpireStorageInput,
): Promise<Record<string, number>> {
  const { app, stage, platform, manifest: m } = input;
  const now = input.now ?? new Date();
  const deleted: Record<string, number> = {};
  for (const store of m.storage) {
    const options = m.storageOptions[store];
    if (!options?.expireAfterDays) continue;
    const prefix = options.public
      ? names.publicStoragePrefix(app, stage, store)
      : names.storagePrefix(app, stage, store);
    const cutoff = new Date(now.getTime() - options.expireAfterDays * 86_400_000);
    deleted[store] = await deleteObjectsOlderThan(ctx, platform.storageBucket, prefix, cutoff);
    if (deleted[store]) ctx.log('info', `deleted ${deleted[store]} expired files`, `store ${prefix}`);
  }
  return deleted;
}

/**
 * Points each event subscription and cron at the function its handler runs
 * in and keeps draining pre-0.4.0 queues that still hold messages. A trigger
 * reaches its new function before it leaves the old one. Queue messages need
 * no trigger: the SDK invokes the function directly. Answers the handler
 * functions no longer declared, now untriggered, which go once the new route
 * is live (the live deployment's jobs may still name them until then).
 */
async function reconcileWorkerTriggers(
  ctx: EngineContext,
  p: {
    app: string;
    stage: string;
    manifest: ResolvedManifest;
    /** The worker's function, then each handler's own. */
    functions: FunctionState[];
    /** The stage's worker functions as listed before this deploy. */
    existing: ReadonlyArray<{ name: string }>;
    roleArn: string;
    busName: string;
    /** The stage's dead-letter queue: where triggers send what they couldn't deliver. */
    deadLetterArn: string;
    /** Pre-0.4.0 queues still holding messages, by key. */
    draining: ReadonlyArray<{ key: string; url: string; arn: string }>;
    tags: Record<string, string>;
    resources: ResourceRef[];
  },
): Promise<string[]> {
  const { app, stage, manifest: m } = p;
  const base = names.base(app, stage);
  const arns = new Map(p.functions.map((f) => [f.name, f.arn]));
  const target = (kind: HandlerKind, name: string) => {
    const fn = handlerFunctionName(app, stage, m, kind, name);
    return { name: fn, arn: arns.get(fn)! };
  };
  const stale = p.existing.filter((f) => !arns.has(f.name));

  // Pre-0.4.0 queue → function mappings, while their queues drain.
  const wantedMappings = new Set<string>();
  for (const q of p.draining) {
    const fn = target('queue', q.key);
    wantedMappings.add(`${fn.name} ${q.arn}`);
    // Lambda refuses a mapping whose queue hides a message for less than the function may run; the
    // handler's timeout can have grown since the queue was made. 6× is AWS's advice.
    const timeout = handlerSettings(m, 'queue', q.key).timeoutSeconds;
    await setQueueAttributes(ctx, q.url, { VisibilityTimeout: String(Math.min(timeout * 6, 43_200)) });
    await ensureEventSourceMapping(ctx, { functionName: fn.name, sourceArn: q.arn, batchSize: 10 });
    p.resources.push({ type: 'esm', name: `${q.key} → ${fn.name} (draining)` });
  }
  for (const fn of [...p.functions, ...stale]) {
    for (const esm of await listEventSourceMappings(ctx, fn.name)) {
      if (!wantedMappings.has(`${fn.name} ${esm.sourceArn}`)) await deleteEventSourceMapping(ctx, esm.uuid);
    }
  }

  // Event subscriptions → rules on the stage bus.
  const wantedRules = new Set<string>();
  const wantedGrants = new Set<string>();
  for (const type of m.events) {
    const fn = target('event', type);
    const ruleName = names.eventRule(app, stage, type);
    wantedRules.add(ruleName);
    const sid = statementId('events', ruleName);
    wantedGrants.add(`${fn.name} ${sid}`);
    const ruleArn = await ensureRule(ctx, {
      bus: p.busName,
      name: ruleName,
      pattern: { 'detail-type': [type] },
      targets: [{ id: 'worker', arn: fn.arn, deadLetterArn: p.deadLetterArn }],
      tags: p.tags,
      beforeTargets: (arn) =>
        ensurePermission(ctx, {
          functionName: fn.name,
          statementId: sid,
          principal: 'events.amazonaws.com',
          action: 'lambda:InvokeFunction',
          sourceArn: arn,
        }),
    });
    p.resources.push({ type: 'rule', name: ruleName, arn: ruleArn });
  }
  for (const rule of await listRules(ctx, p.busName, `${base}--`)) {
    if (!wantedRules.has(rule)) await deleteRule(ctx, p.busName, rule);
  }
  // Grants for rules that are gone or now target another function.
  for (const fn of p.functions) {
    for (const sid of await listPermissionIds(ctx, fn.name)) {
      if (sid.startsWith('events-') && !wantedGrants.has(`${fn.name} ${sid}`))
        await removePermission(ctx, fn.name, sid);
    }
  }

  // Crons → schedules (EventBridge Scheduler invokes the function with the stage role), in the
  // group deployStage made.
  const group = names.scheduleGroup(app, stage);
  const cronKeys = Object.keys(m.crons);
  for (const [key, cron] of Object.entries(m.crons)) {
    await ensureSchedule(ctx, {
      group,
      name: names.schedule(key),
      expression: toSchedulerExpression(cron.schedule),
      ...(cron.timezone ? { timezone: cron.timezone } : {}),
      target: {
        arn: target('cron', key).arn,
        roleArn: p.roleArn,
        input: JSON.stringify({ __platform: 'cron', name: key }),
      },
      deadLetterArn: p.deadLetterArn,
    });
    p.resources.push({ type: 'schedule', name: `${group}/${key}` });
  }
  for (const s of await listSchedules(ctx, group))
    if (!isJobSchedule(s) && !cronKeys.includes(s)) await deleteSchedule(ctx, group, s);

  return stale.map((f) => f.name);
}

/**
 * The manifest no longer has a worker: remove its functions (`functions`,
 * from listWorkerFunctions), everything that targets them, and jobs waiting
 * for them.
 */
async function removeWorker(
  ctx: EngineContext,
  app: string,
  stage: string,
  functions: ReadonlyArray<{ name: string }>,
): Promise<void> {
  await deleteScheduleGroup(ctx, names.scheduleGroup(app, stage));
  const bus = names.eventBus(app, stage);
  for (const rule of await listRules(ctx, bus, `${names.base(app, stage)}--`))
    await deleteRule(ctx, bus, rule);
  await mapLimit(functions, 4, (fn) => deleteWorkerFunction(ctx, fn.name));
}

/**
 * The worker's function and its handlers' own: every function under the
 * stage's base but the request-mode server (`names.requestFunction`). A
 * deploy finds them by tag (`listTaggedFunctions`, one call); destroying a
 * stage lists every function in the account, so one made moments ago
 * doesn't stay behind.
 */
async function listWorkerFunctions(
  ctx: EngineContext,
  app: string,
  stage: string,
  list: 'tagged' | 'all',
): Promise<Array<{ name: string; arn: string }>> {
  const server = names.requestFunction(app, stage);
  const prefix = `${names.base(app, stage)}--`;
  const found =
    list === 'tagged'
      ? await listTaggedFunctions(ctx, stageTags(app, stage), prefix)
      : await listFunctions(ctx, prefix);
  return found.filter((f) => f.name !== server);
}

/**
 * The stage's dead-letter queue: kept 14 days, never polled. Lambda's
 * on-failure destination and Scheduler send to it as the stage role;
 * EventBridge, which has no role here, needs the queue's policy, scoped to
 * this stage's rules.
 */
async function ensureDeadLetterQueue(
  ctx: EngineContext,
  p: { app: string; stage: string; region: string; accountId: string; tags: Record<string, string> },
) {
  const name = names.deadLetters(p.app, p.stage);
  const arn = `arn:aws:sqs:${p.region}:${p.accountId}:${name}`;
  return ensureQueue(ctx, {
    name,
    attributes: {
      MessageRetentionPeriod: String(14 * 24 * 3600),
      Policy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'StageRules',
            Effect: 'Allow',
            Principal: { Service: 'events.amazonaws.com' },
            Action: 'sqs:SendMessage',
            Resource: arn,
            Condition: {
              ArnLike: {
                'aws:SourceArn': `arn:aws:events:${p.region}:${p.accountId}:rule/${names.eventBus(p.app, p.stage)}/${names.base(p.app, p.stage)}--*`,
              },
            },
          },
        ],
      }),
    },
    tags: p.tags,
  });
}

interface LegacyQueues {
  /** Queues whose handler is still declared and that still hold messages: they keep their mapping. */
  draining: Array<{ key: string; name: string; url: string; arn: string }>;
  /** Every other pre-0.4.0 queue and dead-letter queue of the stage. */
  rest: Array<{ name: string; url: string; deadLetters: boolean }>;
}

/**
 * The stage's queues from before jobs were pushed (0.4.0): `<base>--<key>`
 * and `<base>--<key>--dlq`. Everything else under the base is the stage's
 * dead-letter queue or `plat dev`'s event tap.
 */
async function listLegacyQueues(
  ctx: EngineContext,
  p: { app: string; stage: string; manifest: ResolvedManifest; region: string; accountId: string },
): Promise<LegacyQueues> {
  const { app, stage, manifest: m } = p;
  const base = names.base(app, stage);
  const out: LegacyQueues = { draining: [], rest: [] };
  for (const q of await listQueues(ctx, `${base}--`)) {
    if (q.name === names.deadLetters(app, stage) || q.name === names.devEventTap(app, stage)) continue;
    const suffix = q.name.slice(base.length + 2);
    const deadLetters = suffix.endsWith('--dlq');
    const key = deadLetters ? suffix.slice(0, -5) : suffix;
    if (!RESOURCE_KEY_PATTERN.test(key)) continue;
    if (!deadLetters && m.worker && m.queues[key] && ((await queueDepth(ctx, q.url)) ?? 0) > 0) {
      const arn = `arn:aws:sqs:${p.region}:${p.accountId}:${q.name}`;
      out.draining.push({ key, name: q.name, url: q.url, arn });
      continue;
    }
    out.rest.push({ name: q.name, url: q.url, deadLetters });
  }
  return out;
}

/**
 * After the triggers moved: pre-0.4.0 dead-letter queues' messages move into
 * the stage's dead-letter queue (where the console redrives them), and every
 * old queue no longer draining is deleted. Without a worker there's nothing to
 * redrive to, so the stage's dead-letter queue goes too.
 */
async function retireLegacyQueues(
  ctx: EngineContext,
  p: {
    app: string;
    stage: string;
    legacy: LegacyQueues;
    deadLetters: { url: string; arn: string } | undefined;
  },
): Promise<void> {
  for (const q of p.legacy.rest) {
    if (q.deadLetters && p.deadLetters) {
      const key = q.name.slice(names.base(p.app, p.stage).length + 2, -5);
      const moved = await moveMessages(ctx, q.url, p.deadLetters.url, (body, receives) =>
        legacyDeadLetter(key, body, receives),
      );
      if (moved)
        ctx.log(
          'info',
          `moved ${moved} dead letters to ${names.deadLetters(p.app, p.stage)}`,
          `queue ${q.name}`,
        );
      // Messages in flight (someone reading the queue) keep it for the next deploy.
      if (((await queueDepth(ctx, q.url)) ?? 0) > 0) continue;
    }
    await deleteQueue(ctx, q.name);
  }
  if (!p.deadLetters) await deleteQueue(ctx, names.deadLetters(p.app, p.stage));
}

/** A pre-0.4.0 dead-lettered message, as the SDK would have dead-lettered it. */
export function legacyDeadLetter(queue: string, body: string, receives: number): string {
  let parsed: unknown = body;
  try {
    parsed = JSON.parse(body);
  } catch {
    // A body the SDK didn't encode stays a string.
  }
  const letter: DeadLetter = {
    v: 1,
    job: {
      __platform: JOB_MARKER,
      kind: 'queue',
      name: queue,
      id: newId('m'),
      attempt: receives,
      sentAt: Date.now(),
      body: parsed,
    },
    failedAt: Date.now(),
    error: { name: 'Unknown', message: 'dead-lettered by the queue this stage had before 0.4.0' },
  };
  return JSON.stringify(letter);
}

/** Lambda keeps a function's event source mappings when it deletes the function, so they go first. */
async function deleteWorkerFunction(ctx: EngineContext, name: string): Promise<void> {
  for (const esm of await listEventSourceMappings(ctx, name)) await deleteEventSourceMapping(ctx, esm.uuid);
  await deleteFunction(ctx, name);
}

/**
 * Static prefixes (`<app>/<stage>/<deployment>/`) to delete after a deploy:
 * all but the newest few, never one in `keep`. That includes the prefix the
 * previous route pointed at: edges that haven't picked up the new route
 * still serve it, and it is what a rollback returns to. After a rollback to
 * an earlier deployment it can be older than the newest few.
 */
export function staleStaticPrefixes(prefixes: string[], keep: Array<string | undefined>): string[] {
  const kept = new Set(keep.filter(Boolean).map((k) => `${k}/`));
  // Deployment ids sort by creation time.
  return prefixes
    .toSorted()
    .toReversed()
    .slice(DEPLOYMENTS_KEPT)
    .filter((p) => !kept.has(p));
}

/**
 * Rollback targets lose their files and builds to garbage collection after
 * enough deploys. Check before changing anything, so a stage is never
 * pointed at a deployment that can no longer serve.
 */
async function assertCanRollBack(ctx: EngineContext, input: RollbackStageInput): Promise<void> {
  const { app, stage, platform, route } = input;
  const gone = (what: string) => new Error(`deployment ${route.d} can't be rolled back to: ${what}`);
  if (route.s && !(await hasObjects(ctx, platform.sitesBucket, `${route.s}/`))) {
    throw gone('its static files have been cleaned up');
  }
  if (route.o && route.c === 'r') {
    if (!input.version) throw gone('its server version was not recorded');
    const state = await getVersionState(ctx, names.requestFunction(app, stage), input.version);
    if (!state) throw gone('its server version has been cleaned up');
    if (state !== 'Active') throw gone(`its server version is ${state}`);
  } else if (input.revisionId) {
    const state = await getRevisionState(ctx, names.webFunction(app, stage), input.revisionId);
    if (!state) throw gone('its server revision has been cleaned up');
    if (state !== 'Active') throw gone(`its server revision is ${state}`);
  }
}

/**
 * A route's fields for its header set's pieces: their count, which the edge's headers function
 * reads, and the set's fingerprint. That function reads the set by host whatever a request's pin, so
 * the fingerprint is what keeps a deploy that changes the set from being `pinnable`.
 */
function headerFields(chunks: readonly string[]): Pick<RouteRecord, 'h' | 'hs'> {
  return chunks.length ? { h: chunks.length, hs: headerSetFingerprint(chunks) } : {};
}

/**
 * `rec` with the stage's pin key (`pk`), when the route store's 1 KB leaves
 * room for it; without one, the stage's deploys wait for their route to reach
 * the edge.
 */
function withPinKey(rec: RouteRecord, pk: string): RouteRecord {
  const { pk: _old, ...rest } = rec;
  const keyed = { ...rest, pk };
  return new TextEncoder().encode(JSON.stringify(keyed)).length <= 1024 ? keyed : rest;
}

/** `rec` with the stage's access key (`g`), or without one for `null` or `undefined`. */
function withAccessKey(rec: RouteRecord, g: string | null | undefined): RouteRecord {
  const { g: _old, ...rest } = rec;
  return g ? { ...rest, g } : rest;
}

export async function setStageAccess(
  ctx: EngineContext,
  input: SetStageAccessInput,
): Promise<RouteRecord | undefined> {
  const { app, stage, platform } = input;
  if (!platform.kvsArn) return undefined;
  const host = hostFor(platform, app, stage);
  const live =
    input.liveRoute !== undefined
      ? (input.liveRoute ?? undefined)
      : await getRoute(ctx, platform.kvsArn, host);
  if (!live) return undefined;
  if ((live.g ?? null) === input.accessKey) return live;
  const route = withAccessKey(live, input.accessKey);
  await putRoute(ctx, platform.kvsArn, host, route);
  ctx.log(
    'info',
    input.accessKey ? 'stage protected with a new access key' : 'stage open to everyone',
    `route ${host}`,
  );
  return route;
}

/**
 * Point the stage back at an earlier deployment, in the compute mode it ran
 * in. Its server build usually still has an endpoint or alias pinned to it
 * (always for the previous deployment in the same mode), so the route write
 * is the whole switch; otherwise the one the live route doesn't use is
 * pointed at it first. Returns the route written: its endpoint or function
 * URL can differ from the one recorded at deploy time.
 */
export async function rollbackStage(ctx: EngineContext, input: RollbackStageInput): Promise<RouteRecord> {
  const { app, stage, platform } = input;
  await assertCanRollBack(ctx, input);
  const host = hostFor(platform, app, stage);
  // Its response headers go back with it, in the route's write; one recorded before it had any
  // has the defaults alone.
  const headerChunks = encodeHeaderChunks(input.responseHeaders ?? {});
  const { h: _recorded, hs: _fingerprint, ...recorded } = input.route;
  let route: RouteRecord = { ...recorded, ...headerFields(headerChunks) };
  // The live route is read for its access key too, unless the caller names the key.
  const live =
    input.liveRoute !== undefined
      ? (input.liveRoute ?? undefined)
      : (route.o || input.accessKey === undefined) && platform.kvsArn
        ? await getRoute(ctx, platform.kvsArn, host)
        : undefined;
  // Access is the app's now, not the deployment's: the key in force goes on the route.
  route = withAccessKey(route, input.accessKey === undefined ? live?.g : input.accessKey);
  if (route.o && route.c === 'r' && input.version) {
    const url = await aliasForVersion(ctx, {
      functionName: names.requestFunction(app, stage),
      aliasNames: names.webEndpoints(),
      version: input.version,
      ...(live?.c === 'r' && live.o ? { liveDomain: live.o } : {}),
    });
    route = { ...route, o: url.domainName };
  } else if (route.o && input.revisionId) {
    const functionName = names.webFunction(app, stage);
    const fn = await ctx.clients.lambdaWeb.send(new GetWebFunctionCommand({ functionName }));
    const endpoint = await endpointForRevision(ctx, {
      functionName,
      functionArn: fn.functionArn!,
      endpointNames: names.webEndpoints(),
      revisionId: input.revisionId,
      ...(live?.o && live.c !== 'r' ? { liveDomain: live.o } : {}),
      ...(platform.distributionArn ? { distributionArn: platform.distributionArn } : {}),
    });
    route = { ...route, o: endpoint.domainName };
  }
  // Request mode's reserved concurrency follows the mode a deploy leaves the stage in (deployStage's
  // cleanup releases it in instance mode), so a rollback across modes moves it too. A rollback undoes
  // a bad deploy, so a reservation the account can't make is a warning, not a refusal.
  const requestFunction = names.requestFunction(app, stage);
  const reserve = async (concurrency: number | undefined) => {
    try {
      await ignoreNotFound(
        ensureReservedConcurrency(ctx, requestFunction, concurrency, '`web.reservedConcurrency`'),
      );
    } catch (e) {
      ctx.log('warn', `could not set the server's reserved concurrency: ${errorMessage(e)}`);
    }
  };
  if (route.o && route.c === 'r' && input.reservedConcurrency !== undefined)
    await reserve(input.reservedConcurrency ?? undefined);
  // A new pin key: pins issued for the deployments rolled back from stop working at each edge as the
  // route reaches it.
  route = withPinKey(route, newPinKey());
  if (platform.kvsArn) await putRoute(ctx, platform.kvsArn, host, route, headerChunks);
  if (route.o && route.c !== 'r') await reserve(undefined);
  if (platform.kvsArn && (live?.h ?? 0) > headerChunks.length) {
    try {
      await deleteHeaderChunks(ctx, platform.kvsArn, host, headerChunks.length, live!.h!);
    } catch (e) {
      ctx.log('warn', `could not delete response header pieces no longer named: ${errorMessage(e)}`);
    }
  }
  ctx.log('info', `rolled back ${app}/${stage} to ${route.d}`);
  return route;
}

/** Remove a stage. Order: stop traffic, stop triggers, compute, messaging, identity, then (optionally) data. */
export async function destroyStage(ctx: EngineContext, input: DestroyStageInput): Promise<void> {
  const { app, stage, platform } = input;
  const host = hostFor(platform, app, stage);
  ctx.log('info', `destroying ${app}/${stage}${input.keepData ? ' (keeping data)' : ''}`);

  if (platform.kvsArn) {
    await ignoreNotFound(deleteRoute(ctx, platform.kvsArn, host));
    // Its header set's pieces, which only the route named.
    if (input.liveRoute?.h) await deleteHeaderChunks(ctx, platform.kvsArn, host, 0, input.liveRoute.h);
  }
  await removeWorker(ctx, app, stage, await listWorkerFunctions(ctx, app, stage, 'all'));
  await deleteWebFunction(ctx, names.webFunction(app, stage));
  // Its versions, aliases and function URLs go with it.
  await deleteFunction(ctx, names.requestFunction(app, stage));
  for (const q of await listQueues(ctx, `${names.base(app, stage)}--`)) await deleteQueue(ctx, q.name);
  await deleteEventBus(ctx, names.eventBus(app, stage));
  if (platform.realtime)
    await deleteChannelNamespace(ctx, platform.realtime.apiId, names.realtimeNamespace(app, stage));
  if (platform.email) await deleteStageEmail(ctx, names.emailTenant(app, stage));
  if (platform.userPoolId)
    await deleteUserPoolClient(ctx, platform.userPoolId, names.userPoolClient(app, stage));
  await deleteRole(ctx, names.role(app, stage));
  await deleteParameter(ctx, names.stageKeyParameter(app, stage));
  for (const g of await listLogGroups(ctx, names.logGroupPrefix(app, stage))) await deleteLogGroup(ctx, g);
  await deletePrefix(ctx, platform.sitesBucket, `${app}/${stage}/`);
  await deletePrefix(ctx, platform.artifactsBucket, `${app}/${stage}/`);
  // Session replays go with the stage's other raw browser data (its log group, above).
  if (platform.analytics)
    await deletePrefix(ctx, platform.analytics.replayBucket, names.replayPrefix(app, stage));
  if (!input.keepData) {
    await deleteTable(ctx, names.table(app, stage));
    await deletePrefix(ctx, platform.storageBucket, names.storagePrefix(app, stage));
    await deletePrefix(ctx, platform.storageBucket, names.publicStoragePrefix(app, stage));
    await deleteParametersByPath(ctx, names.secretsPath(app, stage));
  }
  ctx.log('info', `destroyed ${app}/${stage}`);
}

/** Everything the engine owns for a stage, found by deterministic names. */
export async function listStageResources(
  ctx: EngineContext,
  app: string,
  stage: string,
): Promise<ResourceRef[]> {
  const out: ResourceRef[] = [];
  const role = await ignoreNotFound(
    ctx.clients.iam.send(new GetRoleCommand({ RoleName: names.role(app, stage) })),
  );
  if (role?.Role) out.push({ type: 'role', name: role.Role.RoleName!, arn: role.Role.Arn! });
  const table = await describeTable(ctx, names.table(app, stage));
  if (table) out.push({ type: 'table', name: table.TableName!, arn: table.TableArn! });
  // The worker's function, its handlers' own and the request-mode server.
  for (const fn of await listFunctions(ctx, `${names.base(app, stage)}--`))
    out.push({ type: 'function', name: fn.name, arn: fn.arn });
  const web = await ignoreNotFound(
    ctx.clients.lambdaWeb.send(new GetWebFunctionCommand({ functionName: names.webFunction(app, stage) })),
  );
  if (web?.functionArn) out.push({ type: 'web-function', name: web.functionName!, arn: web.functionArn });
  const bus = await ignoreNotFound(
    ctx.clients.events.send(new DescribeEventBusCommand({ Name: names.eventBus(app, stage) })),
  );
  if (bus?.Arn) {
    out.push({ type: 'bus', name: bus.Name!, arn: bus.Arn });
    for (const r of await listRules(ctx, bus.Name!, `${names.base(app, stage)}--`))
      out.push({ type: 'rule', name: r });
  }
  for (const q of await listQueues(ctx, `${names.base(app, stage)}--`))
    out.push({ type: 'queue', name: q.name });
  const group = names.scheduleGroup(app, stage);
  for (const s of await listSchedules(ctx, group)) out.push({ type: 'schedule', name: `${group}/${s}` });
  for (const g of await listLogGroups(ctx, names.logGroupPrefix(app, stage)))
    out.push({ type: 'log-group', name: g });
  // Found by name like everything else, so this needs no runtime config.
  const api = await findEventApi(ctx, platformNames.realtimeApi);
  const ns = api?.apiId
    ? await getChannelNamespace(ctx, api.apiId, names.realtimeNamespace(app, stage))
    : undefined;
  if (ns?.name)
    out.push({
      type: 'channel-namespace',
      name: ns.name,
      ...(ns.channelNamespaceArn ? { arn: ns.channelNamespaceArn } : {}),
    });
  const tenantName = names.emailTenant(app, stage);
  const tenant = await getTenant(ctx, tenantName);
  if (tenant) out.push({ type: 'email-tenant', name: tenant.name, arn: tenant.arn });
  if (await getConfigurationSet(ctx, tenantName))
    out.push({
      type: 'configuration-set',
      name: tenantName,
      arn: configurationSetArn(ctx.region, await ctx.accountId(), tenantName),
    });
  return out;
}
