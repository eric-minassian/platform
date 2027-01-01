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
  isPreviewStage,
  JOB_MARKER,
  LOCAL_STAGE,
  LOG_RETENTION_DAYS,
  NODE_RUNTIME,
  names,
  newId,
  newPinKey,
  edgeSessionKey,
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
  supportsEdgeSession,
  toSchedulerExpression,
  unloggedHandlers,
  validateStageName,
  VAULT_APP,
  type WebCompute,
  workerHandlers,
  webMaxEnvironments,
} from '@ericminassian/platform-core';
import { Cause, Clock, Effect, Fiber } from 'effect';
import { agentBundle } from './agent-bundle.ts';
import { Aws, send } from './aws.ts';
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
  ensureMessageEvents,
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
import { DeployRejected, type EngineError, ignoreNotFound } from './errors.ts';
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
import { stageTags } from './util.ts';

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

/** Where `plat dev`'s stand-in vault answers, on the stage's own origin (the CLI's router serves it). */
export const LOCAL_VAULT_PATH = '/__plat_dev/vault';

/**
 * The vault an `e2ee` stage's browsers get their app key from: the
 * platform's (`https://vault.<domain>`), or under the emulator `plat dev`'s
 * stand-in on the stage's own origin, `stageUrl`.
 */
export function vaultUrlFor(platform: PlatformRuntimeConfig, stageUrl: string): string {
  return platform.target === 'emulator'
    ? `${stageUrl}${LOCAL_VAULT_PATH}`
    : publicUrl(platform, stageHost(VAULT_APP, PROD_STAGE, platform.domain));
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
 *
 * Each step is a fiber in the deploy's scope, joined wherever another needs
 * it. The first to fail fails the deploy and interrupts the rest, aborting
 * their calls in flight: the drivers are idempotent, so the next deploy
 * picks up wherever an interrupted change stopped.
 */
export const deployStage = Effect.fn('deployStage')(function* (
  input: DeployStageInput,
): Effect.fn.Return<DeployStageResult, EngineError, Aws> {
  const { manifest: m, stage, platform, deploymentId } = input;
  const app = m.name;
  const stageError = validateStageName(stage);
  if (stageError) return yield* new DeployRejected({ message: stageError });

  const aws = yield* Aws;
  const acct = yield* aws.accountId;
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
    return yield* new DeployRejected({
      message: 'manifest declares a worker but no worker artifact was provided',
    });
  if (hasWeb && !input.artifacts.server)
    return yield* new DeployRejected({
      message: 'manifest declares web.server but no server artifact was provided',
    });
  if (m.realtime && !platform.realtime)
    return yield* new DeployRejected({
      message:
        "plat.config.ts declares realtime, but this platform has no realtime API yet (its foundation predates it): deploy the platform's foundation first",
    });
  if (m.email && !platform.email)
    return yield* new DeployRejected({
      message:
        "plat.config.ts declares email, but this platform has no mail domain yet (its foundation predates it): deploy the platform's foundation first",
    });
  if (m.analytics && !platform.analytics)
    return yield* new DeployRejected({
      message:
        "plat.config.ts declares analytics, but this platform has no analytics ingest yet (its foundation predates it): deploy the platform's foundation first",
    });

  yield* Effect.logInfo(`deploying ${app}/${stage} (${deploymentId})`);

  // The route the edge serves now. The new server build goes where it doesn't point, cleanup keeps
  // its static files (edges keep serving it until they pick up the new route), and its public
  // stores are the ones whose files live under the public prefix. The control plane passes the
  // one it recorded, sparing a billed read of the route store.
  const liveRoute =
    input.liveRoute !== undefined
      ? (input.liveRoute ?? undefined)
      : webMode === 'function' && platform.kvsArn
        ? yield* getRoute(platform.kvsArn, host)
        : undefined;

  // 0. Checked before anything changes.
  yield* assertStoreVisibility({ app, stage, manifest: m, platform, liveRoute });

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

  const b = yield* Effect.scoped(
    Effect.gen(function* () {
      // The table: a new one takes ~20 s to become ACTIVE, which only what can reach it waits for
      // (the worker's triggers and, through the route, the server). Without `db` an existing table
      // stays.
      const tableReady = yield* Effect.forkScoped(
        m.db
          ? Effect.map(ensureTable(stageTableSpec(tableName, { prod, tags })), (t) => ({
              name: t.name,
              arn: t.arn,
            }))
          : Effect.flatMap(describeTable(tableName), (t) =>
              t
                ? Effect.logWarning(
                    'db is off in plat.config.ts but the table still exists; keeping it (data)',
                  ).pipe(Effect.annotateLogs({ resource: `table ${tableName}` }), Effect.as(undefined))
                : Effect.succeed(undefined),
            ),
      );
      // Static files: a new prefix per deployment, which nothing serves until the route flips. With
      // analytics every page gets the agent's tag, and source maps stay private: the ingest maps
      // browser stacks with them.
      const staticPublished = yield* Effect.forkScoped(
        staticPrefix
          ? publishStaticZip({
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
                          ...(m.e2ee ? { maskText: true } : {}),
                        }),
                      ),
                    maps: {
                      bucket: platform.artifactsBucket,
                      key: (path: string) => names.sourceMapKey(app, stage, deploymentId, path),
                    },
                  }
                : {}),
            })
          : Effect.succeed(0),
      );
      const agentUploaded = yield* Effect.forkScoped(
        m.analytics ? uploadAgent(platform.sitesBucket) : Effect.void,
      );
      // The schedule group holds crons, jobs' retries and delayed sends, so it exists whenever there's
      // a worker. Creating one takes seconds.
      const scheduleGroupReady = yield* Effect.forkScoped(
        hasWorker ? Effect.asVoid(ensureScheduleGroup({ name: scheduleGroup, tags })) : Effect.void,
      );
      // What's there to clean up: the stage's worker functions, and queues from before jobs were
      // pushed (the ones that still hold messages drain through their event source mappings).
      const existingFunctions = yield* Effect.forkScoped(listWorkerFunctions(app, stage, 'tagged'));
      const legacyQueues = yield* Effect.forkScoped(
        listLegacyQueues({ app, stage, manifest: m, region, accountId: acct }),
      );

      const built = yield* Effect.forkScoped(
        // The bundles, each with its V8 compile cache when that's ready in time, and their hashes, to
        // leave alone a function that already runs one: a redeploy that changed only the server, or
        // only the files, skips the worker's code update (seconds per function). Their jobs live in
        // this scope: a cache nothing took (a function this deploy didn't update) stops with it.
        Effect.scoped(
          Effect.gen(function* () {
            const workerCode = yield* compileCacheJob({
              artifact: hasWorker ? input.artifacts.worker : undefined,
              resource: `function ${workerName}`,
            });
            const serverCode = yield* compileCacheJob({
              artifact: hasWeb ? input.artifacts.server : undefined,
              resource:
                input.webCompute === 'request'
                  ? `function ${names.requestFunction(app, stage)}`
                  : `web-function ${names.webFunction(app, stage)}`,
            });
            const s = yield* setUpStage({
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
                  unlogged: unloggedHandlers(m),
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
                      // Pages show what the user's key opens: replays record no text.
                      ...(m.e2ee ? { maskText: true } : {}),
                    },
                  }
                : {}),
              ...(m.e2ee ? { e2ee: { vault: vaultUrlFor(platform, url) } } : {}),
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
            // Response headers (`web.headers`): what the edge puts over its defaults, from the bindings
            // the server's SDK works the same set out from. The not-found origin reads a deployment's
            // own file for its 404 page, which CloudFront's viewer-response function never sees.
            // Its pages are served at the stage's host and, for prod, its `hosts` aliases: one set for
            // all.
            const origins = [host, ...(prod ? hostsOf(platform.hosts, app) : [])].map((h) =>
              publicUrl(platform, h),
            );
            const responseHeaders = m.web
              ? edgeResponseHeaders(m.web.headers, headerNeeds(bindings, { origins }))
              : {};
            const headersFile =
              staticPrefix && Object.keys(responseHeaders).length
                ? Effect.asVoid(
                    putObject({
                      bucket: platform.sitesBucket,
                      key: `${staticPrefix}/${HEADERS_FILE}`,
                      body: JSON.stringify(responseHeaders),
                      contentType: 'application/json',
                    }),
                  )
                : Effect.void;

            const [worker, server] = yield* Effect.all(
              [
                deployWorker({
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
                  tableReady: Fiber.join(tableReady),
                  triggersAfter: Effect.all([Fiber.join(tableReady), Fiber.join(scheduleGroupReady)], {
                    concurrency: 'unbounded',
                    discard: true,
                  }),
                  existing: Fiber.join(existingFunctions),
                  legacy: Fiber.join(legacyQueues),
                }),
                deployServer({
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
              ],
              { concurrency: 'unbounded' },
            );
            return { ...s, bindings, worker, server, responseHeaders };
          }),
        ),
      );

      // Every step joined at once: the first failure interrupts the others' joins, and the scope then
      // interrupts the steps themselves.
      const [table, , , , , , built_] = yield* Effect.all(
        [
          Fiber.join(tableReady),
          Fiber.join(staticPublished),
          Fiber.join(agentUploaded),
          Fiber.join(scheduleGroupReady),
          Fiber.join(existingFunctions),
          Fiber.join(legacyQueues),
          Fiber.join(built),
        ],
        { concurrency: 'unbounded' },
      );
      return { ...built_, table };
    }),
  );

  const resources: ResourceRef[] = [
    ...(b.table ? [{ type: 'table', name: b.table.name, arn: b.table.arn }] : []),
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
      ? {
          o: requestFunction.urlDomain,
          c: 'r' as const,
          k: yield* Effect.promise(() => originSecret(b.stageKey)),
        }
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
      // `auth.required`: the edge sees sign-in before the server does, with the cookie that only
      // a build on a recent SDK sets (core access.ts).
      ...(server && m.auth?.required && supportsEdgeSession(input.sdk)
        ? { u: yield* Effect.promise(() => edgeSessionKey(b.stageKey)) }
        : {}),
    };
    // The pin key goes from route to route: the deployer signs this deployment's pin with it, and
    // edges check the pin against the route they still hold.
    route = withAccessKey(
      withPinKey(routed, liveRoute?.pk ?? newPinKey()),
      input.accessKey === undefined ? liveRoute?.g : input.accessKey,
    );
    if (platform.kvsArn) {
      yield* putRoute(platform.kvsArn, host, route, headerChunks);
      routeWritten = true;
      resources.push({ type: 'route', name: host });
    } else {
      yield* Effect.logWarning('platform has no route store; skipping route flip').pipe(
        Effect.annotateLogs({ resource: `route ${host}` }),
      );
    }
  } else if (liveRoute && platform.kvsArn) {
    // Nothing left to serve (no server, files or public stores): the host stops answering.
    yield* deleteRoute(platform.kvsArn, host);
    yield* Effect.logInfo('nothing to serve; removed the route').pipe(
      Effect.annotateLogs({ resource: `route ${host}` }),
    );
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
  if (routeWritten && input.onRouteWritten) yield* input.onRouteWritten(result);

  // Cleanup, now that the new route is live: old builds and files (rollback keeps reaching the
  // newest few, and edges that haven't picked up the route keep the live one's), and what the
  // manifest dropped. A failure here leaves something to clean up, which the next deploy does.
  yield* cleanUp([
    ['old server builds', b.server.prune],
    [
      'old static files',
      Effect.gen(function* () {
        if (!staticPrefix) return;
        const prefixes = yield* listChildPrefixes(platform.sitesBucket, `${app}/${stage}/`);
        yield* Effect.forEach(
          staleStaticPrefixes(prefixes, [staticPrefix, liveRoute?.s]),
          (p) => deletePrefix(platform.sitesBucket, p),
          { concurrency: 4, discard: true },
        );
      }),
    ],
    // Nothing triggers these any more, and the new deployment's jobs don't name them.
    [
      'worker functions no longer declared',
      Effect.forEach(b.worker.stale, (name) => deleteWorkerFunction(name), { concurrency: 4, discard: true }),
    ],
    [
      "the request-mode server's reserved concurrency",
      // In instance mode the request-mode function sits idle, kept for a switch back or a rollback:
      // a reservation would hold that much of the account's concurrency for nothing. (rollbackStage
      // puts it back with the function.)
      webFunction
        ? Effect.asVoid(
            ignoreNotFound(ensureReservedConcurrency(names.requestFunction(app, stage), undefined)),
          )
        : Effect.void,
    ],
    [
      'the server',
      // Dropping `web.server`: neither mode's server is named by the route any more.
      webMode !== 'function' || m.web?.server
        ? Effect.void
        : Effect.gen(function* () {
            yield* deleteWebFunction(names.webFunction(app, stage));
            yield* deleteFunction(names.requestFunction(app, stage));
          }),
    ],
    [
      'the channel namespace',
      // Realtime removed from the manifest: the route no longer advertises it, so the namespace can
      // go (open connections to it are dropped by AppSync).
      !m.realtime && platform.realtime
        ? Effect.asVoid(deleteChannelNamespace(platform.realtime.apiId, names.realtimeNamespace(app, stage)))
        : Effect.void,
    ],
    [
      'response header pieces no longer named',
      // The new route names fewer (or none, or there is no route): the rest are unread.
      platform.kvsArn && (liveRoute?.h ?? 0) > (route ? headerChunks.length : 0)
        ? deleteHeaderChunks(platform.kvsArn, host, route ? headerChunks.length : 0, liveRoute!.h!)
        : Effect.void,
    ],
  ]);

  yield* Effect.logInfo(`deployed ${app}/${stage} → ${url}`);
  return result;
});

/** What a failure says in a warning: its message, a bug's included. */
const failureMessage = (cause: Cause.Cause<unknown>): string => {
  const e = Cause.squash(cause);
  return e instanceof Error ? e.message : String(e);
};

/** Runs each cleanup step at once; a failed one is a warning, never the deploy's failure. */
const cleanUp = (steps: ReadonlyArray<readonly [string, Effect.Effect<unknown, EngineError, Aws>]>) =>
  Effect.forEach(
    steps,
    ([what, step]) =>
      step.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning(
                `could not clean up ${what} (the next deploy tries again): ${failureMessage(cause)}`,
              ),
        ),
      ),
    { concurrency: 'unbounded', discard: true },
  );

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
const setUpStage = Effect.fn('setUpStage')(function* (p: {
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
}): Effect.fn.Return<StageSetup, EngineError, Aws> {
  const { app, stage, manifest: m, platform, tags, retention } = p;
  const region = platform.region;
  const prod = stage === PROD_STAGE;
  const { target } = yield* Aws;

  const logGroups = Effect.gen(function* () {
    const groups = [
      ...(p.hasWeb ? [names.logGroup(app, stage, 'web'), names.logGroup(app, stage, 'web.local')] : []),
      ...(p.hasWorker ? [names.logGroup(app, stage, 'worker')] : []),
    ];
    yield* Effect.forEach(groups, (name) => ensureLogGroup({ name, retentionDays: retention, tags }), {
      concurrency: 'unbounded',
      discard: true,
    });
    // Browser analytics' raw lines (the ingest writes them), kept longer than server logs for funnels
    // and retention. When analytics goes the group stays, as the table does without `db`.
    const browserLogGroup = names.logGroup(app, stage, 'browser');
    if (m.analytics) {
      yield* ensureLogGroup({
        name: browserLogGroup,
        retentionDays: p.analyticsRetentionDays ?? ANALYTICS_RETENTION_DAYS[prod ? 'prod' : 'other'],
        tags,
      });
    } else if (platform.analytics && (yield* listLogGroups(browserLogGroup)).includes(browserLogGroup)) {
      yield* Effect.logWarning(
        'analytics is off in plat.config.ts but the browser log group still exists; keeping it (data)',
      ).pipe(Effect.annotateLogs({ resource: `log-group ${browserLogGroup}` }));
    }
  });

  // Jobs: the stage's dead-letter queue. Queues have no SQS queue of their own (they're async
  // invokes, core jobs.ts); queues from before that drain first (deployWorker).
  const deadLetters = p.hasWorker
    ? Effect.map(ensureDeadLetterQueue({ app, stage, region, accountId: p.accountId, tags }), (dead) => ({
        url: dead.url,
        arn: dead.arn,
        name: dead.name,
      }))
    : Effect.succeed(undefined);

  // The event bus, always: anything may be published, subscriptions are optional.
  const bus = ensureEventBus({ name: names.eventBus(app, stage), tags });

  const role = p.roleArn
    ? Effect.succeed({ arn: p.roleArn, created: undefined as ResourceRef | undefined })
    : Effect.map(
        ensureRole({
          name: names.role(app, stage),
          path: IAM_APP_PATH,
          description: `Runtime role for ${app}/${stage}`,
          trust: stageTrustPolicy(),
          inlinePolicies: {
            runtime: stageRolePolicy({ app, stage, region, accountId: p.accountId, manifest: m, platform }),
          },
          ...(platform.boundaryPolicyArn ? { boundaryArn: platform.boundaryPolicyArn } : {}),
          tags,
        }),
        (r) => ({
          arn: r.arn,
          created: { type: 'role', name: r.name, arn: r.arn } as ResourceRef | undefined,
        }),
      );

  const authClient = Effect.gen(function* (): Effect.fn.Return<Bindings['auth'], EngineError, Aws> {
    if (!m.auth.enabled) {
      if (platform.userPoolId)
        yield* deleteUserPoolClient(platform.userPoolId, names.userPoolClient(app, stage));
      return undefined;
    }
    if (!platform.userPoolId)
      return yield* new DeployRejected({ message: 'auth is enabled but the platform has no user pool' });
    const native = m.auth.native.map((c) => nativeCallbackUrl(p.ownUrl, c));
    const clientId = yield* ensureUserPoolClient({
      userPoolId: platform.userPoolId,
      name: names.userPoolClient(app, stage),
      callbackUrls: [`${p.ownUrl}${AUTH_ROUTES.callback}`, ...native],
      logoutUrls: [`${p.ownUrl}/`, ...native],
      account: m.auth.account,
    });
    if (target === 'aws')
      yield* ensureLoginBranding({
        userPoolId: platform.userPoolId,
        clientId,
        name: names.userPoolClient(app, stage),
        branding: loginBranding({ app, domain: platform.domain }),
        // A preview is still worth having with its sign-in page down; any other stage isn't.
        optional: isPreviewStage(stage),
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
  });

  // Stage key. Created once and kept for the stage's life, so db cursors survive redeploys. It goes
  // in the bindings instead of being read from SSM at runtime (no extra call or IAM grant) because
  // it only guards SDK-issued tokens: a leaked key lets someone read or forge cursors, not read data.
  const stageKey = ensureParameterOnce({
    name: names.stageKeyParameter(app, stage),
    secure: true,
    description: `Stage key for ${app}/${stage} (SDK-sealed tokens such as db cursors)`,
    generate: () => randomBytes(32).toString('base64url'),
  });

  // Realtime: the stage's channel namespace, ready before any code that publishes to it (worker,
  // server) and before the route advertises it.
  const realtime = Effect.gen(function* () {
    if (!m.realtime || !platform.realtime) return undefined;
    const namespace = names.realtimeNamespace(app, stage);
    const [ns] = yield* Effect.all(
      [
        ensureChannelNamespace({
          apiId: platform.realtime.apiId,
          name: namespace,
          subscribe: m.realtime.subscribe,
          tags,
        }),
        // The key and the router's entry normally exist (foundation deploy, nightly job); this makes
        // a first realtime deploy work regardless.
        ensureRealtimePlatform(platform),
      ],
      { concurrency: 'unbounded' },
    );
    const bindings: NonNullable<Bindings['realtime']> = {
      namespace,
      publishUrl: realtimeEndpoints(platform, platform.realtime).publishUrl,
      subscribe: m.realtime.subscribe,
      channels: m.realtime.channels,
    };
    return {
      bindings,
      resource: {
        type: 'channel-namespace',
        name: namespace,
        ...(ns.arn ? { arn: ns.arn } : {}),
      } satisfies ResourceRef,
    };
  });

  // Email: the stage's SES tenant, ready before any code that sends with it.
  const emailResources: ResourceRef[] = [];
  const email = reconcileStageEmail({ app, stage, manifest: m, platform, tags, resources: emailResources });

  const [, dead, busArn, r, auth, key, rt, mail] = yield* Effect.all(
    [logGroups, deadLetters, bus, role, authClient, stageKey, realtime, email],
    { concurrency: 'unbounded' },
  );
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
});

/**
 * The worker and its triggers. A handler that sets its own memory, timeout or
 * concurrency runs in a function of its own: same bundle, environment and log
 * group, other settings (Lambda sets them per function). Without a worker in
 * the manifest its functions, triggers and waiting jobs go. Pre-0.4.0 queues
 * retire once the triggers moved.
 */
const deployWorker = Effect.fn('deployWorker')(function* (p: {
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
  /** Succeeds when the table is ACTIVE (or the stage has none). */
  tableReady: Effect.Effect<unknown, EngineError>;
  /** Succeeds when the triggers may point at them: the table is ACTIVE, the schedule group exists. */
  triggersAfter: Effect.Effect<void, EngineError>;
  existing: Effect.Effect<Array<{ name: string; arn: string }>, EngineError>;
  legacy: Effect.Effect<LegacyQueues, EngineError>;
}): Effect.fn.Return<
  { function?: { name: string; arn: string }; stale: string[]; resources: ResourceRef[] },
  EngineError,
  Aws
> {
  const { app, stage, manifest: m, deadLetters } = p;
  if (!m.worker || !p.code || !deadLetters) {
    yield* removeWorker(app, stage, yield* p.existing);
    yield* retireLegacyQueues({ app, stage, legacy: yield* p.legacy, deadLetters });
    return { stale: [], resources: [] };
  }
  const { code, codeSha256 } = (yield* p.shipped.take) ?? { code: p.code };
  const deployFunction = (name: string, settings: { memoryMb: number; timeoutSeconds: number }, of: string) =>
    ensureFunction({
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
    p.live || (yield* p.existing).length > 0 || (yield* functionExists(names.workerFunction(app, stage)));
  if (reachable) yield* p.tableReady;
  // Crashes and timeouts (Lambda's retries) end in the dead-letter queue too; a queue's concurrency
  // is its own function's reserved concurrency, and a cap no longer declared goes. Each function
  // takes seconds of updates and waits, and none depends on another.
  const concurrency = new Map(
    ownFunctionHandlers(m).map((h) => [names.handlerFunction(app, stage, h.kind, h.name), h.concurrency]),
  );
  const functions = yield* Effect.forEach(
    [
      [names.workerFunction(app, stage), m.worker, 'worker'] as const,
      ...ownFunctionHandlers(m).map(
        (h) => [names.handlerFunction(app, stage, h.kind, h.name), h, `worker, ${h.kind} ${h.name}`] as const,
      ),
    ],
    ([name, settings, of]) =>
      Effect.gen(function* () {
        const f = yield* deployFunction(name, settings, of);
        yield* ensureAsyncConfig({ functionName: f.name, deadLetterArn: deadLetters.arn });
        yield* ensureReservedConcurrency(f.name, concurrency.get(f.name));
        return f;
      }),
    { concurrency: 'unbounded' },
  );
  const resources: ResourceRef[] = functions.map((f) => ({ type: 'function', name: f.name, arn: f.arn }));
  yield* p.shipped.checkRuntime(functions[0]!.name);
  yield* p.triggersAfter;
  const legacy = yield* p.legacy;
  const stale = yield* reconcileWorkerTriggers({
    app,
    stage,
    manifest: m,
    functions,
    existing: yield* p.existing,
    roleArn: p.roleArn,
    busName: p.busName,
    deadLetterArn: deadLetters.arn,
    draining: legacy.draining,
    tags: p.tags,
    resources,
  });
  yield* retireLegacyQueues({ app, stage, legacy, deadLetters });
  const fn = functions[0]!;
  return { function: { name: fn.name, arn: fn.arn }, stale, resources };
});

/**
 * The server, in its compute mode, on the endpoint or function URL the live
 * route doesn't use. The other mode's server stays as it is (both cost
 * nothing idle), so switching back or rolling back to a deployment in the
 * other mode finds it. `prune` deletes builds beyond the newest few, for
 * after the route flip.
 */
const deployServer = Effect.fn('deployServer')(function* (p: {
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
}): Effect.fn.Return<
  {
    webFunction?: NonNullable<DeployStageResult['webFunction']>;
    requestFunction?: NonNullable<DeployStageResult['requestFunction']>;
    resources: ResourceRef[];
    prune: Effect.Effect<void, EngineError, Aws>;
  },
  EngineError,
  Aws
> {
  const { app, stage, manifest: m, liveRoute } = p;
  const web = m.web;
  if (!web || !p.code) return { resources: [], prune: Effect.void };
  const { code, codeSha256 } = (yield* p.shipped.take) ?? { code: p.code };
  if (p.compute === 'request') {
    const fnName = names.requestFunction(app, stage);
    const fn = yield* publishRequestFunction({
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
    const [alias] = yield* Effect.all(
      [
        aliasForVersion({
          functionName: fnName,
          aliasNames: names.webEndpoints(),
          version: fn.version,
          ...(liveRoute?.c === 'r' && liveRoute.o ? { liveDomain: liveRoute.o } : {}),
        }),
        // Every request in this mode is an invocation of its own, counted against the account's
        // concurrency; reserving some keeps the server answering while workers or other apps use the
        // rest. Unset, any reservation goes.
        ensureReservedConcurrency(fnName, web.reservedConcurrency, '`web.reservedConcurrency`'),
        p.shipped.checkRuntime(fnName),
      ],
      { concurrency: 'unbounded' },
    );
    return {
      requestFunction: { name: fnName, urlDomain: alias.domainName, version: fn.version },
      resources: [{ type: 'function', name: fnName, arn: fn.arn }],
      prune: pruneVersions(fnName, { keepNewest: DEPLOYMENTS_KEPT, keep: alias.pinned }),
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
  const fn = yield* ensureWebFunction({
    name: fnName,
    tags: p.tags,
    initial: { revision, endpointName: names.webEndpoints()[0], maxEnvironments },
  });
  const revisionId = fn.initialRevisionId ?? (yield* createRevision(revision));
  const endpoint = yield* endpointForRevision({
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
    prune: pruneRevisions(fnName, { keepNewest: DEPLOYMENTS_KEPT, keep: endpoint.pinned }),
  };
});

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
export const reconcileStageEmail = Effect.fn('reconcileStageEmail')(function* (p: {
  app: string;
  stage: string;
  manifest: Pick<ResolvedManifest, 'email'>;
  platform: Pick<PlatformRuntimeConfig, 'target' | 'telemetryTable' | 'storageBucket' | 'email'>;
  tags: Record<string, string>;
  resources: ResourceRef[];
}): Effect.fn.Return<EmailBindings | undefined, EngineError, Aws> {
  const { app, stage, platform } = p;
  const declared = p.manifest.email;
  const name = names.emailTenant(app, stage);
  // A platform without a mail domain can't have created a tenant (deployStage refuses `email`
  // there), and its control plane may not call SES at all.
  if (!platform.email) return undefined;
  if (!declared) {
    if (yield* getTenant(name))
      yield* Effect.logWarning(
        'email is off in plat.config.ts but the SES tenant still exists; keeping it (suppression list, sending status)',
      ).pipe(Effect.annotateLogs({ resource: `email-tenant ${name}` }));
    return undefined;
  }
  const configurationSet = yield* ensureConfigurationSet({ name, tags: p.tags });
  const emulated = platform.target === 'emulator';
  // Local mail never reaches SES.
  if (!emulated) yield* ensureMessageEvents(name);
  const tenant = yield* ensureTenant({ name, tags: p.tags });
  yield* ensureTenantResources(name, [platform.email.identityArn, configurationSet.arn]);
  p.resources.push(
    { type: 'email-tenant', name, arn: tenant.arn },
    { type: 'configuration-set', name, arn: configurationSet.arn },
  );
  return {
    mode: emulated ? 'local' : 'ses',
    from: emailFromAddress(app, stage, platform.email.domain),
    ...(declared.name ? { name: declared.name } : {}),
    tenant: name,
    dailyLimit: emailDailyLimit(stage, declared.dailyLimit),
    usageTable: platform.telemetryTable,
    // `plat dev`'s inbox keeps every message whole.
    ...(declared.keepBodies && !emulated ? { bodies: platform.storageBucket } : {}),
  };
});

/**
 * The analytics agent and its replay recorder in the sites bucket, where the
 * router serves them to every app (`agentSitesKey`). Content-addressed, so
 * each version is uploaded once and cached for a year.
 */
const uploadAgent = Effect.fn('uploadAgent')(function* (bucket: string) {
  for (const file of [agentBundle.agent, agentBundle.recorder]) {
    const key = agentSitesKey(file.hash);
    if (yield* objectExists(bucket, key)) continue;
    yield* putObject({
      bucket,
      key,
      body: file.code,
      contentType: 'text/javascript; charset=utf-8',
      cacheControl: IMMUTABLE,
    });
    yield* Effect.logInfo('uploaded the analytics agent').pipe(
      Effect.annotateLogs({ resource: `static ${key}` }),
    );
  }
});

/** Destroy: the tenant (associations first), then its configuration set. */
const deleteStageEmail = Effect.fnUntraced(function* (name: string) {
  yield* deleteTenant(name);
  yield* deleteConfigurationSet(name);
});

/**
 * A public store's files live under the public prefix and a private one's
 * don't (see core `storage.ts`), so a store can't switch once it has files:
 * the files would stay where the other kind is read, and moving them while
 * the live deployment still writes there could lose some. Whether a store is
 * public now is what the live route serves; without one, nothing is.
 */
const assertStoreVisibility = Effect.fnUntraced(function* (p: {
  app: string;
  stage: string;
  manifest: ResolvedManifest;
  platform: PlatformRuntimeConfig;
  liveRoute: RouteRecord | undefined;
}) {
  const served = new Set(p.liveRoute?.p ?? []);
  const wanted = new Set(publicStores(p.manifest));
  for (const store of p.manifest.storage) {
    const wasPublic = served.has(store);
    if (wasPublic === wanted.has(store)) continue;
    const prefix = wasPublic
      ? names.publicStoragePrefix(p.app, p.stage, store)
      : names.storagePrefix(p.app, p.stage, store);
    if (!(yield* hasObjects(p.platform.storageBucket, prefix))) continue;
    const was = wasPublic ? 'public' : 'private';
    const now = wasPublic ? 'private' : 'public';
    return yield* new DeployRejected({
      message:
        `store "${store}" has files from when it was ${was}, and a store with files can't become ${now}: ` +
        `declare a new store in plat.config.ts for the ${now} files`,
    });
  }
  return undefined;
});

/** Delete files not written for their store's `expireAfterDays`; answers how many, by store. */
export const expireStorage = Effect.fn('expireStorage')(function* (input: ExpireStorageInput) {
  const { app, stage, platform, manifest: m } = input;
  const now = input.now ?? new Date(yield* Clock.currentTimeMillis);
  const deleted: Record<string, number> = {};
  for (const store of m.storage) {
    const options = m.storageOptions[store];
    if (!options?.expireAfterDays) continue;
    const prefix = options.public
      ? names.publicStoragePrefix(app, stage, store)
      : names.storagePrefix(app, stage, store);
    const cutoff = new Date(now.getTime() - options.expireAfterDays * 86_400_000);
    deleted[store] = yield* deleteObjectsOlderThan(platform.storageBucket, prefix, cutoff);
    if (deleted[store])
      yield* Effect.logInfo(`deleted ${deleted[store]} expired files`).pipe(
        Effect.annotateLogs({ resource: `store ${prefix}` }),
      );
  }
  return deleted;
});

/**
 * Points each event subscription and cron at the function its handler runs
 * in and keeps draining pre-0.4.0 queues that still hold messages. A trigger
 * reaches its new function before it leaves the old one. Queue messages need
 * no trigger: the SDK invokes the function directly. Answers the handler
 * functions no longer declared, now untriggered, which go once the new route
 * is live (the live deployment's jobs may still name them until then).
 */
const reconcileWorkerTriggers = Effect.fn('reconcileWorkerTriggers')(function* (p: {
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
}) {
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
    yield* setQueueAttributes(q.url, { VisibilityTimeout: String(Math.min(timeout * 6, 43_200)) });
    yield* ensureEventSourceMapping({ functionName: fn.name, sourceArn: q.arn, batchSize: 10 });
    p.resources.push({ type: 'esm', name: `${q.key} → ${fn.name} (draining)` });
  }
  for (const fn of [...p.functions, ...stale]) {
    for (const esm of yield* listEventSourceMappings(fn.name)) {
      if (!wantedMappings.has(`${fn.name} ${esm.sourceArn}`)) yield* deleteEventSourceMapping(esm.uuid);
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
    const ruleArn = yield* ensureRule({
      bus: p.busName,
      name: ruleName,
      pattern: { 'detail-type': [type] },
      targets: [{ id: 'worker', arn: fn.arn, deadLetterArn: p.deadLetterArn }],
      tags: p.tags,
      beforeTargets: (arn) =>
        ensurePermission({
          functionName: fn.name,
          statementId: sid,
          principal: 'events.amazonaws.com',
          action: 'lambda:InvokeFunction',
          sourceArn: arn,
        }),
    });
    p.resources.push({ type: 'rule', name: ruleName, arn: ruleArn });
  }
  for (const rule of yield* listRules(p.busName, `${base}--`)) {
    if (!wantedRules.has(rule)) yield* deleteRule(p.busName, rule);
  }
  // Grants for rules that are gone or now target another function.
  for (const fn of p.functions) {
    for (const sid of yield* listPermissionIds(fn.name)) {
      if (sid.startsWith('events-') && !wantedGrants.has(`${fn.name} ${sid}`))
        yield* removePermission(fn.name, sid);
    }
  }

  // Crons → schedules (EventBridge Scheduler invokes the function with the stage role), in the
  // group deployStage made.
  const group = names.scheduleGroup(app, stage);
  const cronKeys = Object.keys(m.crons);
  for (const [key, cron] of Object.entries(m.crons)) {
    yield* ensureSchedule({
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
  for (const s of yield* listSchedules(group))
    if (!isJobSchedule(s) && !cronKeys.includes(s)) yield* deleteSchedule(group, s);

  return stale.map((f) => f.name);
});

/**
 * The manifest no longer has a worker: remove its functions (`functions`,
 * from listWorkerFunctions), everything that targets them, and jobs waiting
 * for them.
 */
const removeWorker = Effect.fnUntraced(function* (
  app: string,
  stage: string,
  functions: ReadonlyArray<{ name: string }>,
) {
  yield* deleteScheduleGroup(names.scheduleGroup(app, stage));
  const bus = names.eventBus(app, stage);
  for (const rule of yield* listRules(bus, `${names.base(app, stage)}--`)) yield* deleteRule(bus, rule);
  yield* Effect.forEach(functions, (fn) => deleteWorkerFunction(fn.name), { concurrency: 4, discard: true });
});

/**
 * The worker's function and its handlers' own: every function under the
 * stage's base but the request-mode server (`names.requestFunction`). A
 * deploy finds them by tag (`listTaggedFunctions`, one call); destroying a
 * stage lists every function in the account, so one made moments ago
 * doesn't stay behind.
 */
const listWorkerFunctions = Effect.fnUntraced(function* (app: string, stage: string, list: 'tagged' | 'all') {
  const server = names.requestFunction(app, stage);
  const prefix = `${names.base(app, stage)}--`;
  const found =
    list === 'tagged'
      ? yield* listTaggedFunctions(stageTags(app, stage), prefix)
      : yield* listFunctions(prefix);
  return found.filter((f) => f.name !== server);
});

/**
 * The stage's dead-letter queue: kept 14 days, never polled. Lambda's
 * on-failure destination and Scheduler send to it as the stage role;
 * EventBridge, which has no role here, needs the queue's policy, scoped to
 * this stage's rules.
 */
const ensureDeadLetterQueue = (p: {
  app: string;
  stage: string;
  region: string;
  accountId: string;
  tags: Record<string, string>;
}) => {
  const name = names.deadLetters(p.app, p.stage);
  const arn = `arn:aws:sqs:${p.region}:${p.accountId}:${name}`;
  return ensureQueue({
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
};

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
const listLegacyQueues = Effect.fnUntraced(function* (p: {
  app: string;
  stage: string;
  manifest: ResolvedManifest;
  region: string;
  accountId: string;
}) {
  const { app, stage, manifest: m } = p;
  const base = names.base(app, stage);
  const out: LegacyQueues = { draining: [], rest: [] };
  for (const q of yield* listQueues(`${base}--`)) {
    if (q.name === names.deadLetters(app, stage) || q.name === names.devEventTap(app, stage)) continue;
    const suffix = q.name.slice(base.length + 2);
    const deadLetters = suffix.endsWith('--dlq');
    const key = deadLetters ? suffix.slice(0, -5) : suffix;
    if (!RESOURCE_KEY_PATTERN.test(key)) continue;
    if (!deadLetters && m.worker && m.queues[key] && ((yield* queueDepth(q.url)) ?? 0) > 0) {
      const arn = `arn:aws:sqs:${p.region}:${p.accountId}:${q.name}`;
      out.draining.push({ key, name: q.name, url: q.url, arn });
      continue;
    }
    out.rest.push({ name: q.name, url: q.url, deadLetters });
  }
  return out;
});

/**
 * After the triggers moved: pre-0.4.0 dead-letter queues' messages move into
 * the stage's dead-letter queue (where the console redrives them), and every
 * old queue no longer draining is deleted. Without a worker there's nothing to
 * redrive to, so the stage's dead-letter queue goes too.
 */
const retireLegacyQueues = Effect.fnUntraced(function* (p: {
  app: string;
  stage: string;
  legacy: LegacyQueues;
  deadLetters: { url: string; arn: string } | undefined;
}) {
  for (const q of p.legacy.rest) {
    if (q.deadLetters && p.deadLetters) {
      const key = q.name.slice(names.base(p.app, p.stage).length + 2, -5);
      const moved = yield* moveMessages(q.url, p.deadLetters.url, (body, receives) =>
        legacyDeadLetter(key, body, receives),
      );
      if (moved)
        yield* Effect.logInfo(`moved ${moved} dead letters to ${names.deadLetters(p.app, p.stage)}`).pipe(
          Effect.annotateLogs({ resource: `queue ${q.name}` }),
        );
      // Messages in flight (someone reading the queue) keep it for the next deploy.
      if (((yield* queueDepth(q.url)) ?? 0) > 0) continue;
    }
    yield* deleteQueue(q.name);
  }
  if (!p.deadLetters) yield* deleteQueue(names.deadLetters(p.app, p.stage));
});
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
const deleteWorkerFunction = Effect.fnUntraced(function* (name: string) {
  for (const esm of yield* listEventSourceMappings(name)) yield* deleteEventSourceMapping(esm.uuid);
  yield* deleteFunction(name);
});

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
const assertCanRollBack = Effect.fnUntraced(function* (input: RollbackStageInput) {
  const { app, stage, platform, route } = input;
  const gone = (what: string) =>
    Effect.fail(new DeployRejected({ message: `deployment ${route.d} can't be rolled back to: ${what}` }));
  if (route.s && !(yield* hasObjects(platform.sitesBucket, `${route.s}/`)))
    return yield* gone('its static files have been cleaned up');
  if (route.o && route.c === 'r') {
    if (!input.version) return yield* gone('its server version was not recorded');
    const state = yield* getVersionState(names.requestFunction(app, stage), input.version);
    if (!state) return yield* gone('its server version has been cleaned up');
    if (state !== 'Active') return yield* gone(`its server version is ${state}`);
  } else if (input.revisionId) {
    const state = yield* getRevisionState(names.webFunction(app, stage), input.revisionId);
    if (!state) return yield* gone('its server revision has been cleaned up');
    if (state !== 'Active') return yield* gone(`its server revision is ${state}`);
  }
  return undefined;
});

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

export const setStageAccess = Effect.fn('setStageAccess')(function* (input: SetStageAccessInput) {
  const { app, stage, platform } = input;
  if (!platform.kvsArn) return undefined;
  const host = hostFor(platform, app, stage);
  const live =
    input.liveRoute !== undefined ? (input.liveRoute ?? undefined) : yield* getRoute(platform.kvsArn, host);
  if (!live) return undefined;
  if ((live.g ?? null) === input.accessKey) return live;
  const route = withAccessKey(live, input.accessKey);
  yield* putRoute(platform.kvsArn, host, route);
  yield* Effect.logInfo(
    input.accessKey ? 'stage protected with a new access key' : 'stage open to everyone',
  ).pipe(Effect.annotateLogs({ resource: `route ${host}` }));
  return route;
});

/**
 * Point the stage back at an earlier deployment, in the compute mode it ran
 * in. Its server build usually still has an endpoint or alias pinned to it
 * (always for the previous deployment in the same mode), so the route write
 * is the whole switch; otherwise the one the live route doesn't use is
 * pointed at it first. Returns the route written: its endpoint or function
 * URL can differ from the one recorded at deploy time.
 */
export const rollbackStage = Effect.fn('rollbackStage')(function* (
  input: RollbackStageInput,
): Effect.fn.Return<RouteRecord, EngineError, Aws> {
  const { app, stage, platform } = input;
  yield* assertCanRollBack(input);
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
        ? yield* getRoute(platform.kvsArn, host)
        : undefined;
  // Access is the app's now, not the deployment's: the key in force goes on the route.
  route = withAccessKey(route, input.accessKey === undefined ? live?.g : input.accessKey);
  if (route.o && route.c === 'r' && input.version) {
    const url = yield* aliasForVersion({
      functionName: names.requestFunction(app, stage),
      aliasNames: names.webEndpoints(),
      version: input.version,
      ...(live?.c === 'r' && live.o ? { liveDomain: live.o } : {}),
    });
    route = { ...route, o: url.domainName };
  } else if (route.o && input.revisionId) {
    const functionName = names.webFunction(app, stage);
    const fn = yield* send('lambdaWeb', new GetWebFunctionCommand({ functionName }));
    const endpoint = yield* endpointForRevision({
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
  const reserve = (concurrency: number | undefined) =>
    ignoreNotFound(ensureReservedConcurrency(requestFunction, concurrency, '`web.reservedConcurrency`')).pipe(
      Effect.catch((e) => Effect.logWarning(`could not set the server's reserved concurrency: ${e.message}`)),
    );
  if (route.o && route.c === 'r' && input.reservedConcurrency !== undefined)
    yield* reserve(input.reservedConcurrency ?? undefined);
  // A new pin key: pins issued for the deployments rolled back from stop working at each edge as the
  // route reaches it.
  route = withPinKey(route, newPinKey());
  if (platform.kvsArn) yield* putRoute(platform.kvsArn, host, route, headerChunks);
  if (route.o && route.c !== 'r') yield* reserve(undefined);
  if (platform.kvsArn && (live?.h ?? 0) > headerChunks.length) {
    yield* deleteHeaderChunks(platform.kvsArn, host, headerChunks.length, live!.h!).pipe(
      Effect.catch((e) =>
        Effect.logWarning(`could not delete response header pieces no longer named: ${e.message}`),
      ),
    );
  }
  yield* Effect.logInfo(`rolled back ${app}/${stage} to ${route.d}`);
  return route;
});

/** Remove a stage. Order: stop traffic, stop triggers, compute, messaging, identity, then (optionally) data. */
export const destroyStage = Effect.fn('destroyStage')(function* (
  input: DestroyStageInput,
): Effect.fn.Return<void, EngineError, Aws> {
  const { app, stage, platform } = input;
  const host = hostFor(platform, app, stage);
  yield* Effect.logInfo(`destroying ${app}/${stage}${input.keepData ? ' (keeping data)' : ''}`);

  if (platform.kvsArn) {
    yield* ignoreNotFound(deleteRoute(platform.kvsArn, host));
    // Its header set's pieces, which only the route named.
    if (input.liveRoute?.h) yield* deleteHeaderChunks(platform.kvsArn, host, 0, input.liveRoute.h);
  }
  yield* removeWorker(app, stage, yield* listWorkerFunctions(app, stage, 'all'));
  yield* deleteWebFunction(names.webFunction(app, stage));
  // Its versions, aliases and function URLs go with it.
  yield* deleteFunction(names.requestFunction(app, stage));
  for (const q of yield* listQueues(`${names.base(app, stage)}--`)) yield* deleteQueue(q.name);
  yield* deleteEventBus(names.eventBus(app, stage));
  if (platform.realtime)
    yield* deleteChannelNamespace(platform.realtime.apiId, names.realtimeNamespace(app, stage));
  if (platform.email) yield* deleteStageEmail(names.emailTenant(app, stage));
  if (platform.userPoolId) yield* deleteUserPoolClient(platform.userPoolId, names.userPoolClient(app, stage));
  yield* deleteRole(names.role(app, stage));
  yield* deleteParameter(names.stageKeyParameter(app, stage));
  for (const g of yield* listLogGroups(names.logGroupPrefix(app, stage))) yield* deleteLogGroup(g);
  yield* deletePrefix(platform.sitesBucket, `${app}/${stage}/`);
  yield* deletePrefix(platform.artifactsBucket, `${app}/${stage}/`);
  // Session replays go with the stage's other raw browser data (its log group, above).
  if (platform.analytics)
    yield* deletePrefix(platform.analytics.replayBucket, names.replayPrefix(app, stage));
  // And the messages it sent, a record of what it did rather than data of its own.
  yield* deletePrefix(platform.storageBucket, names.emailBodyPrefix(app, stage));
  if (!input.keepData) {
    yield* deleteTable(names.table(app, stage));
    yield* deletePrefix(platform.storageBucket, names.storagePrefix(app, stage));
    yield* deletePrefix(platform.storageBucket, names.publicStoragePrefix(app, stage));
    yield* deleteParametersByPath(names.secretsPath(app, stage));
  }
  yield* Effect.logInfo(`destroyed ${app}/${stage}`);
});

/** Everything the engine owns for a stage, found by deterministic names. */
export const listStageResources = Effect.fn('listStageResources')(function* (app: string, stage: string) {
  const aws = yield* Aws;
  const out: ResourceRef[] = [];
  const role = yield* ignoreNotFound(send('iam', new GetRoleCommand({ RoleName: names.role(app, stage) })));
  if (role?.Role) out.push({ type: 'role', name: role.Role.RoleName!, arn: role.Role.Arn! });
  const table = yield* describeTable(names.table(app, stage));
  if (table) out.push({ type: 'table', name: table.TableName!, arn: table.TableArn! });
  // The worker's function, its handlers' own and the request-mode server.
  for (const fn of yield* listFunctions(`${names.base(app, stage)}--`))
    out.push({ type: 'function', name: fn.name, arn: fn.arn });
  const web = yield* ignoreNotFound(
    send('lambdaWeb', new GetWebFunctionCommand({ functionName: names.webFunction(app, stage) })),
  );
  if (web?.functionArn) out.push({ type: 'web-function', name: web.functionName!, arn: web.functionArn });
  const bus = yield* ignoreNotFound(
    send('events', new DescribeEventBusCommand({ Name: names.eventBus(app, stage) })),
  );
  if (bus?.Arn) {
    out.push({ type: 'bus', name: bus.Name!, arn: bus.Arn });
    for (const r of yield* listRules(bus.Name!, `${names.base(app, stage)}--`))
      out.push({ type: 'rule', name: r });
  }
  for (const q of yield* listQueues(`${names.base(app, stage)}--`)) out.push({ type: 'queue', name: q.name });
  const group = names.scheduleGroup(app, stage);
  for (const s of yield* listSchedules(group)) out.push({ type: 'schedule', name: `${group}/${s}` });
  for (const g of yield* listLogGroups(names.logGroupPrefix(app, stage)))
    out.push({ type: 'log-group', name: g });
  // Found by name like everything else, so this needs no runtime config.
  const api = yield* findEventApi(platformNames.realtimeApi);
  const ns = api?.apiId
    ? yield* getChannelNamespace(api.apiId, names.realtimeNamespace(app, stage))
    : undefined;
  if (ns?.name)
    out.push({
      type: 'channel-namespace',
      name: ns.name,
      ...(ns.channelNamespaceArn ? { arn: ns.channelNamespaceArn } : {}),
    });
  const tenantName = names.emailTenant(app, stage);
  const tenant = yield* getTenant(tenantName);
  if (tenant) out.push({ type: 'email-tenant', name: tenant.name, arn: tenant.arn });
  if (yield* getConfigurationSet(tenantName))
    out.push({
      type: 'configuration-set',
      name: tenantName,
      arn: configurationSetArn(aws.region, yield* aws.accountId, tenantName),
    });
  return out;
});
