/**
 * The deployer: runs one deployment through the engine and records progress.
 * Runs in the worker (`invoke.deploy`) so it gets the 15-minute timeout; the
 * API only queues it. Rollbacks also run in the worker (see jobs/call.ts),
 * which the API waits for.
 */
import {
  type ArtifactFile,
  DEPLOYMENT_HEADER,
  DEPLOYMENT_PIN_SECONDS,
  type DeploymentEventEntry,
  manifestChanges,
  pinnable,
  PROD_STAGE,
  type ResolvedManifest,
  type RollbackResponse,
  type RouteRecord,
  signDeploymentPin,
  STAGE_SWITCHES_KEPT,
  stageHost,
  type StageSwitch,
  webComputeFor,
} from '@ericminassian/platform-core';
import { parseManifest } from '@ericminassian/platform-core/parse-manifest';
import type { DeployStageInput, DeployStageResult } from '@ericminassian/platform-engine';
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from 'effect';
import { HttpClient } from 'effect/http';
import { StageAccess } from './access.ts';
import { type ArtifactRef, Artifacts } from './artifacts.ts';
import { canDeclareAccountRoutes } from './authz.ts';
import { Aws } from './aws/clients.ts';
import { analyticsRetentionDays, logRetentionDays, Settings } from './config.ts';
import { Dns } from './dns.ts';
import { EDGE_TIMEOUT_SECONDS, waitForEdge } from './edge.ts';
import { type DeclaredFlags, Flags, flagsDuring } from './flags.ts';
import { stageCompute } from './records.ts';
import type { DeploymentItem, DeploymentSummary, StageItem } from './records.ts';
import { Removal } from './removal.ts';
import { Apps } from './repos/apps.ts';
import { Deployments } from './repos/deployments.ts';
import { Mutes } from './repos/mutes.ts';
import { Orgs } from './repos/orgs.ts';
import { Stages } from './repos/stages.ts';
import type { Patch } from './repos/state.ts';
import { DeployFailed, StageEngine } from './stage-engine.ts';

export { DeployFailed, StageEngine } from './stage-engine.ts';

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
/** `plat build` writes `{ manifest, resolved, build }`; a bare manifest reads too. */
const decodeBuild = Schema.decodeUnknownOption(Schema.Struct({ manifest: Schema.Unknown }));

/** The stage can't be rolled back as asked; the API answers 409 with `message`. */
export class RollbackRefused extends Schema.TaggedError<RollbackRefused, { readonly brand: unique symbol }>()(
  'RollbackRefused',
  { message: Schema.String },
) {}

type Push = (entry: Omit<DeploymentEventEntry, 'ts'>) => void;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/** How long a deployment waits for an earlier one of its stage to finish (one takes a minute or two). */
const TURN_TIMEOUT_MS = 5 * 60_000;
const TURN_POLL = '2 seconds';

/**
 * What a deploy or rollback tells the engine the stage serves: the route its record names, `null`
 * for none, or nothing while a route write is pending (`routePending`), when the record may not be
 * what the edge serves, so the engine reads the route store.
 */
const liveRouteOf = (stage: StageItem | undefined): { liveRoute?: RouteRecord | null } =>
  stage?.routePending ? {} : { liveRoute: stage?.route ?? null };

const supersededMessage = (newer: string) =>
  `superseded by ${newer}, a newer deployment of the stage; this one changed nothing`;

/** The server build a deploy put up: a Web Function revision or a request-mode function version. */
const serverBuild = (result: DeployStageResult) =>
  result.webFunction?.revisionId ?? result.requestFunction?.version;

/**
 * The routes an edge may still hold while a new one reaches it: the stage's live route, and the one
 * before it, which edges the live one hasn't reached yet still serve. None while a route write is
 * pending (what the edge serves is unknown) or before the stage's first route.
 */
const routesServed = (stage: StageItem | undefined): ReadonlyArray<RouteRecord> =>
  stage?.route && !stage.routePending
    ? [stage.route, ...(stage.previousRoute ? [stage.previousRoute] : [])]
    : [];

/**
 * A pinned deployment that succeeded but whose route the edge hasn't been seen serving yet (and the
 * deployer still looks): edges may still serve the route before it, whose server is in the place
 * the next deployment's goes.
 */
const reachingEdge = (d: DeploymentSummary, now: number): boolean =>
  d.status === 'succeeded' &&
  d.pin !== undefined &&
  d.servedAt === undefined &&
  d.finishedAt !== undefined &&
  Date.parse(d.finishedAt) + EDGE_TIMEOUT_SECONDS * 1000 > now;

/** What the deployer saw of a route reaching its nearest edge: when, and how long after the write. */
interface EdgeSeen {
  readonly servedAt?: string;
  readonly seconds: number;
}

const edgeServed = (seen: EdgeSeen): Omit<DeploymentEventEntry, 'ts'> =>
  seen.servedAt
    ? {
        level: 'info',
        msg: `edge is serving this deployment (${seen.seconds.toFixed(1)}s after the route write)`,
      }
    : {
        level: 'warn',
        msg: `the edge was not serving this deployment after ${EDGE_TIMEOUT_SECONDS}s; it should catch up shortly`,
      };

/** The message a failed deployment records. */
const failureMessage = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

export class Deployer extends Context.Service<
  Deployer,
  {
    /** Runs a queued deployment; a second run of the same one does nothing. */
    run(id: string): Effect.Effect<void>;
    /**
     * Tears a stage down (prod keeps its data), and with its last one an app that's being deleted.
     * Fails when the engine does, and the stage says why.
     */
    destroy(app: string, stage: string): Effect.Effect<void, DeployFailed>;
    /**
     * Points a stage back at an earlier successful deployment (default: the previous one), for the
     * member `by`.
     */
    rollback(
      app: string,
      stage: string,
      toDeployment?: string,
      by?: string,
    ): Effect.Effect<RollbackResponse, RollbackRefused>;
  }
>()('@ericminassian/platform-control-plane/Deployer') {
  static readonly layer: Layer.Layer<
    Deployer,
    never,
    | Artifacts
    | Aws
    | Dns
    | Flags
    | HttpClient.HttpClient
    | Settings
    | StageAccess
    | StageEngine
    | Apps
    | Deployments
    | Mutes
    | Orgs
    | Removal
    | Stages
  > = Layer.effect(
    Deployer,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const artifacts = yield* Artifacts;
      const dns = yield* Dns;
      const flags = yield* Flags;
      const http = yield* HttpClient.HttpClient;
      const settings = yield* Settings;
      const engine = yield* StageEngine;
      const stageAccess = yield* StageAccess;
      const appRepo = yield* Apps;
      const deploymentRepo = yield* Deployments;
      const mutes = yield* Mutes;
      const orgRepo = yield* Orgs;
      const removal = yield* Removal;
      const stageRepo = yield* Stages;

      /** The access key the app's record calls for on `stage`, for the route the engine writes. */
      const accessKeyOf = (app: string, stage: string) =>
        Effect.flatMap(
          appRepo.get(app),
          Option.match({
            onNone: () => Effect.succeed({}),
            onSome: (record) => Effect.map(stageAccess.keyFor(record, stage), (accessKey) => ({ accessKey })),
          }),
        );

      /**
       * Once the stage is recorded: the app's access as it is now, in case it changed while this
       * deploy or rollback had the stage (an access change skips a stage in flight). The watchdog
       * would catch it too, five minutes later.
       */
      const convergeAccess = (app: string) =>
        Effect.flatMap(appRepo.get(app), (record) =>
          Option.isSome(record) ? Effect.asVoid(stageAccess.converge(record.value)) : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning('could not bring the app’s access to its routes; the watchdog will', cause),
          ),
        );

      /**
       * Progress, which the engine reports through a synchronous callback. Each
       * entry is logged, and with `deployment` also appended to its event log
       * in batches (20 entries or 0.5 s), which `plat deploy` streams. Closing
       * the scope writes what is left.
       */
      const progress = Effect.fnUntraced(function* (deployment?: {
        readonly app: string;
        readonly id: string;
      }) {
        const clock = yield* Clock.Clock;
        const queue = yield* Queue.unbounded<DeploymentEventEntry, Cause.Done>();
        const writer = yield* Stream.fromQueue(queue).pipe(
          Stream.tap((e) =>
            (e.level === 'error' ? Effect.logError : e.level === 'warn' ? Effect.logWarning : Effect.logInfo)(
              e.msg,
            ).pipe(Effect.annotateLogs(e.resource ? { resource: e.resource } : {})),
          ),
          Stream.groupedWithin(20, '0.5 seconds'),
          Stream.runForEach((batch) =>
            deployment
              ? deploymentRepo
                  .appendEvents(deployment.app, deployment.id, batch)
                  .pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning('failed to record deployment events', cause),
                    ),
                  )
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.addFinalizer(() => Queue.end(queue).pipe(Effect.andThen(Fiber.join(writer))));
        const push: Push = (entry) => {
          Queue.offerUnsafe(queue, { ts: clock.currentTimeMillisUnsafe(), ...entry });
        };
        return push;
      });

      /**
       * The stage's flags as the deployment now live declares them: rules for
       * new ones, and the document the SDK and the ingest read. The deploy is
       * already live, so a failure here is a warning, and the next change or
       * deploy writes the document again.
       */
      const syncFlags = (app: string, stage: string, manifest: ResolvedManifest, by: string, push: Push) =>
        flags.sync(app, stage, manifest.flags, by).pipe(
          Effect.tap((created) =>
            created.length
              ? Effect.sync(() =>
                  push({
                    level: 'info',
                    msg: `new flags, off until they're turned on: ${created.join(', ')}`,
                  }),
                )
              : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              push({ level: 'warn', msg: `could not update the stage's flags: ${failureMessage(cause)}` }),
            ),
          ),
        );

      /** The config of the deployment now live on a stage (none without one). */
      const liveManifest = Effect.fnUntraced(function* (deploymentId: string | undefined) {
        if (!deploymentId) return undefined;
        return Option.getOrUndefined(yield* deploymentRepo.get(deploymentId))?.manifest;
      });

      /**
       * Before the route moves: the document covers the flags of the
       * deployment serving now and of the one about to (`flagsDuring`), with
       * rules for new ones. An app that declares none writes nothing. Answers
       * the flags that got new rules; fails, so nothing moves, when it can't.
       */
      const flagsBefore = Effect.fnUntraced(function* (
        app: string,
        stage: string,
        live: DeclaredFlags,
        next: DeclaredFlags,
        by: string,
      ) {
        const during = flagsDuring(live, next);
        if (Object.keys(during).length === 0) return [];
        return yield* flags
          .sync(app, stage, during, by)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.fail(`could not write the stage's flags, so nothing changed: ${failureMessage(cause)}`),
            ),
          );
      });

      const findArtifacts = Effect.fnUntraced(function* (ref: ArtifactRef) {
        const slots: ReadonlyArray<readonly [keyof DeployStageInput['artifacts'], ArtifactFile]> = [
          ['server', 'server.zip'],
          ['worker', 'worker.zip'],
          ['static', 'static.zip'],
        ];
        const found = yield* Effect.forEach(
          slots,
          ([slot, file]) => Effect.map(artifacts.locate(ref, file), (loc) => [slot, loc] as const),
          { concurrency: 'unbounded' },
        );
        const located: DeployStageInput['artifacts'] = {};
        for (const [slot, loc] of found) if (Option.isSome(loc)) located[slot] = loc.value;
        return located;
      }, Effect.orDie);

      /**
       * A change to the stage's record that has to land, so throttling is ridden out: what it
       * records about its route is what the next deploy or rollback goes by.
       */
      const recordStage = (app: string, stage: string, patch: Patch<StageItem>) =>
        stageRepo
          .update(app, stage, patch)
          .pipe(
            Effect.catchDefect(Effect.fail),
            Effect.retry({ schedule: Schedule.exponential('200 millis'), times: 6 }),
            Effect.orDie,
          );

      /**
       * Why the edge isn't answering the stage's host yet (`servedElsewhere`): prod of an adopted
       * app whose name the root zone still answers elsewhere. Read from DNS each time, so the
       * first deploy or rollback after the name moves here checks the edge again.
       */
      const elsewhereFor = (app: string, stage: string) =>
        Effect.gen(function* () {
          if (stage !== PROD_STAGE) return undefined;
          const record = Option.getOrUndefined(yield* appRepo.get(app));
          const url = `https://${stageHost(app, stage, settings.platform.domain)}`;
          return Option.getOrUndefined(yield* dns.servedElsewhere(record, stage, url));
        });

      /**
       * Everything up to the route flip and the edge check; the caller records the outcome. A
       * pinned deployment is done once the engine is: its `edge` check goes on in `observing`, for
       * the caller to record once it ends. One whose host is answered elsewhere has neither.
       */
      const deployStage = Effect.fnUntraced(function* (
        dep: DeploymentItem,
        before: Option.Option<StageItem>,
        push: Push,
        observing: Scope.Scope,
      ) {
        const { app, stage, id } = dep;
        // A compute switch runs an earlier deployment's build again, from where it was uploaded.
        const ref: ArtifactRef = { app, stage, deployment: dep.computeSwitchOf ?? id };
        const platform = yield* settings.runtime;
        push({ level: 'info', msg: `deploying ${app} to ${stage}` });
        const raw = yield* artifacts.readText(ref, 'manifest.json');
        const manifest = yield* Effect.try({
          // `plat build` writes { manifest, resolved, build }; accept a bare manifest too.
          try: () => decodeJson(raw),
          catch: (e) => new DeployFailed({ message: e instanceof Error ? e.message : String(e) }),
        }).pipe(
          Effect.flatMap((doc) =>
            parseManifest(
              Option.getOrElse(
                Option.map(decodeBuild(doc), (b) => b.manifest),
                () => doc,
              ),
            ),
          ),
          Effect.mapError((e) =>
            e._tag === 'InvalidManifest' ? new DeployFailed({ message: e.message }) : e,
          ),
        );
        if (manifest.name !== app)
          return yield* new DeployFailed({
            message: `plat.config.ts name "${manifest.name}" does not match app "${app}"`,
          });
        // What's deployed is the uploaded manifest.json, which the deployment's creation never saw.
        if (manifest.auth.account) {
          const record = yield* appRepo.get(app);
          const org = Option.isSome(record) ? yield* orgRepo.get(record.value.org) : Option.none();
          const decision = Option.isSome(record)
            ? canDeclareAccountRoutes(record.value, Option.getOrUndefined(org), settings.platform)
            : { ok: false as const, reason: `app ${app} is not registered` };
          if (!decision.ok) return yield* new DeployFailed({ message: decision.reason });
        }
        const located = yield* findArtifacts(ref);
        if (manifest.web?.server && !located.server)
          return yield* new DeployFailed({
            message: 'manifest declares web.server but server.zip was not uploaded',
          });
        if (manifest.worker && !located.worker)
          return yield* new DeployFailed({
            message: 'manifest needs a worker but worker.zip was not uploaded',
          });

        const previous = Option.getOrUndefined(before);
        const previousCompute = previous ? stageCompute(previous) : undefined;
        // A switch runs in the mode the chooser picked; any other deployment in the one its
        // setting, stage and SDK give (prod on `auto` keeps the stage's).
        const choice =
          dep.computeSwitchOf && dep.compute
            ? { compute: dep.compute }
            : webComputeFor({
                setting: manifest.web?.compute ?? 'auto',
                stage,
                current: previousCompute,
                sdk: dep.sdk,
                accountConcurrency: yield* aws.accountConcurrency,
              });
        if ('error' in choice) return yield* new DeployFailed({ message: choice.error });
        if (manifest.web?.server) {
          push({ level: 'info', msg: `the server runs in ${choice.compute} mode` });
          if ('note' in choice && choice.note) push({ level: 'warn', msg: choice.note });
        }

        const live = yield* liveManifest(previous?.currentDeployment);
        // The new code reads its flags from the document as soon as it serves.
        const created = yield* flagsBefore(app, stage, live?.flags ?? {}, manifest.flags, dep.actor).pipe(
          Effect.mapError((message) => new DeployFailed({ message })),
        );
        if (created.length)
          push({ level: 'info', msg: `new flags, off until they're turned on: ${created.join(', ')}` });

        // Before the engine can write the route, the stage is marked as having one pending: until it
        // records what it wrote, its `route` may not be what the edge serves.
        yield* recordStage(app, stage, { routePending: id });
        const elsewhere = yield* elsewhereFor(app, stage);

        // Once the route is written: the stage records it at once (not after the engine's cleanup),
        // and the edge check starts. The deployment's URL goes on its record then too: `plat deploy`
        // starts checking from where it runs once it sees it. A stage without a server gets its
        // health answered by the edge router, from the route.
        const routed = yield* Deferred.make<DeployStageResult>();
        // The new build is in place once its route is written. When the route differs from those
        // edges may hold only in its build, a request with its pin is served it at any edge right
        // away, so the deploy is done without waiting for the route to reach one.
        const served = routesServed(previous);
        const pin = yield* Deferred.await(routed).pipe(
          Effect.flatMap((r) => {
            const route = r.route;
            // None while the host is answered elsewhere: a request carrying it would reach the
            // distribution that answers the name, never this router.
            if (elsewhere || !route?.pk || !pinnable(served, route)) return Effect.undefined;
            const key = route.pk;
            return Effect.flatMap(Clock.currentTimeMillis, (now) =>
              Effect.promise(() =>
                signDeploymentPin(key, {
                  deployment: id,
                  server: route.o,
                  expires: Math.floor(now / 1000) + DEPLOYMENT_PIN_SECONDS,
                }),
              ),
            );
          }),
          Effect.cached,
        );
        const recorded = yield* Deferred.await(routed).pipe(
          Effect.flatMap((r) =>
            recordStage(app, stage, {
              status: 'active',
              host: r.host,
              url: r.url,
              currentDeployment: id,
              previousDeployment: previous?.currentDeployment,
              currentRevision: serverBuild(r),
              previousRevision: previous?.currentRevision,
              compute: r.compute,
              // The count toward a switch starts over in a new mode.
              ...(r.compute !== previousCompute ? { computeStreak: undefined } : {}),
              route: r.route,
              previousRoute: previous?.route,
              routePending: undefined,
              servedElsewhere: elsewhere,
            }),
          ),
          Effect.forkScoped,
        );
        // Set once the edge check has logged its start and recorded the URL (and pin).
        const announced = yield* Deferred.make<void>();
        const edgeCheck = yield* Deferred.await(routed).pipe(
          Effect.flatMap((r) =>
            r.route
              ? Effect.gen(function* () {
                  const pinned = yield* pin;
                  push(
                    elsewhere
                      ? {
                          level: 'info',
                          msg: `live on the platform; ${new URL(r.url).host} is still answered elsewhere (${elsewhere}), so nothing checks the edge until the name points here`,
                        }
                      : pinned
                        ? {
                            level: 'info',
                            msg: `serving this deployment to requests with its ${DEPLOYMENT_HEADER} header; the public route reaches the edge in the background`,
                          }
                        : { level: 'info', msg: 'waiting for the edge to serve this deployment' },
                  );
                  // The pin, or why the host is answered elsewhere, goes with the URL: `plat
                  // deploy` starts its check from that record, and none on an edge that isn't the
                  // one answering it.
                  yield* deploymentRepo
                    .update(app, id, {
                      url: r.url,
                      ...(pinned ? { pin: pinned } : {}),
                      ...(elsewhere ? { servedElsewhere: elsewhere } : {}),
                    })
                    .pipe(
                      Effect.catchCause((cause) =>
                        Effect.logWarning("could not record the deployment's URL", cause),
                      ),
                    );
                  Deferred.doneUnsafe(announced, Effect.void);
                  if (elsewhere) return undefined;
                  const start = yield* Clock.currentTimeMillis;
                  const ok = yield* waitForEdge(r.url, id).pipe(
                    Effect.provideService(HttpClient.HttpClient, http),
                  );
                  const seconds = ((yield* Clock.currentTimeMillis) - start) / 1000;
                  return { ...(ok ? { servedAt: yield* nowIso } : {}), seconds } satisfies EdgeSeen;
                })
              : Effect.undefined,
          ),
          Effect.forkIn(observing),
        );

        const result = yield* engine.deploy(
          {
            manifest,
            stage,
            deploymentId: id,
            platform,
            artifacts: located,
            webMode: 'function',
            webCompute: choice.compute,
            ...(dep.sdk ? { sdk: dep.sdk } : {}),
            logRetentionDays: logRetentionDays(settings.platform, stage),
            analyticsRetentionDays: analyticsRetentionDays(settings.platform, stage),
            // What the stage serves now, as its last deploy or rollback recorded it: the engine
            // needn't read it from the route store, which bills every read. Unless that one never
            // finished recording it.
            ...liveRouteOf(previous),
            ...(yield* accessKeyOf(app, stage)),
            onRouteWritten: (r) => Effect.asVoid(Deferred.succeed(routed, r)),
          },
          push,
        );

        // Already done unless the engine wrote no route (a platform without a route store, or a
        // stage left with nothing to serve).
        Deferred.doneUnsafe(routed, Effect.succeed(result));
        yield* Fiber.join(recorded);
        yield* convergeAccess(app);
        yield* syncFlags(app, stage, manifest, dep.actor, push);
        // What its config changed, against the one it took over from.
        const changes = live && manifestChanges(live, manifest);
        const pinned = yield* pin;
        if (pinned) {
          // The event log closes when this returns, and `plat deploy` reads the pin with the URL.
          yield* Deferred.await(announced);
          push({ level: 'info', msg: `live at ${result.url} as each edge picks up the route` });
          return { result, manifest, changes, pin: pinned, edge: edgeCheck };
        }
        const seen = yield* Fiber.join(edgeCheck);
        if (seen) push(edgeServed(seen));
        push({ level: 'info', msg: `live at ${result.url}` });
        return { result, manifest, changes, servedAt: seen?.servedAt };
      });

      /**
       * One deployment of a stage at a time, the newest last. A new push can cancel the CI run
       * that started a deployment (previews' runs do) while the deployment goes on here, so the
       * next can arrive while it still runs, and two engines at once would race for the same
       * alias and route. So a deployment waits while an earlier one of its stage is in flight
       * (queued or running), and gives way to a newer one in flight: answers that one's id when it
       * does. Ids are totally ordered, so of two deployments one waits and the other gives way;
       * none waits on itself or on a newer one, so they can't wait on each other.
       *
       * The list comes from an index that lags writes: a deployment that has just claimed its run
       * can still read `queued` there, which is why a queued one counts as in flight. A stale read
       * only ever shows an earlier status, so it can make a deployment wait longer, never start
       * while another runs.
       */
      const awaitTurn = Effect.fnUntraced(function* (dep: DeploymentItem, push: Push) {
        const deadline = (yield* Clock.currentTimeMillis) + TURN_TIMEOUT_MS;
        let waitingFor: string | undefined;
        for (;;) {
          const now = yield* Clock.currentTimeMillis;
          const others = (yield* deploymentRepo.list(dep.app, 20, dep.stage)).filter((d) => d.id !== dep.id);
          const running = (d: DeploymentSummary) => d.status === 'queued' || d.status === 'running';
          // Deployment ids sort by creation time.
          const newer = others.find((d) => d.id > dep.id && running(d));
          if (newer) return newer.id;
          // A queued one gives way to this one once it runs, or runs first if it already is. A
          // pinned one succeeded before its route reached the edge; this one waits for that too, as
          // it would have before.
          const earlier = others.find((d) => d.id < dep.id && (running(d) || reachingEdge(d, now)));
          if (!earlier) return undefined;
          const reaching = !running(earlier);
          if (now > deadline)
            return yield* new DeployFailed({
              message: `${earlier.id}, an earlier deployment of ${dep.stage}, is still ${reaching ? 'reaching the edge' : earlier.status}; deploy again once it finishes`,
            });
          if (earlier.id !== waitingFor) {
            waitingFor = earlier.id;
            push({
              level: 'info',
              msg: reaching
                ? `waiting for the edge to serve ${earlier.id}, an earlier deployment of ${dep.stage}`
                : `waiting for ${earlier.id}, an earlier deployment of ${dep.stage}, to finish`,
            });
          }
          yield* Effect.sleep(TURN_POLL);
        }
      });

      const run = Effect.fn('Deployer.run')(
        function* (id: string) {
          const found = yield* deploymentRepo.get(id);
          if (Option.isNone(found)) {
            yield* Effect.logWarning('deploy job for unknown deployment');
            return;
          }
          const { app, stage, status } = found.value;
          // Idempotent under Lambda async retries: only one run moves it out of `queued`.
          const claimed = yield* deploymentRepo.update(
            app,
            id,
            { status: 'running', startedAt: yield* nowIso },
            'queued',
          );
          if (!claimed) {
            yield* Effect.logInfo('deployment already handled').pipe(Effect.annotateLogs({ status }));
            return;
          }
          // A pinned deployment's edge check outlives its event log, and ends before the job does.
          const observing = yield* Effect.scope;
          // The event log is complete before the status is final: the CLI stops
          // reading events once the deployment succeeded or failed.
          const outcome = yield* Effect.scoped(
            Effect.gen(function* () {
              const push = yield* progress({ app, id });
              const exit = yield* Effect.exit(
                Effect.gen(function* () {
                  const newer = yield* awaitTurn(found.value, push);
                  if (newer) return { superseded: newer };
                  // What it would make for an app deleted since it was started, nothing would delete.
                  const record = Option.getOrUndefined(yield* appRepo.get(app, true));
                  if (!record || record.deleting)
                    return yield* new DeployFailed({
                      message: `${app} ${record ? 'is being' : 'was'} deleted`,
                    });
                  // Read once its turn came: an earlier deployment may have just changed it.
                  return yield* deployStage(found.value, yield* stageRepo.get(app, stage), push, observing);
                }),
              );
              if (Exit.isFailure(exit)) push({ level: 'error', msg: failureMessage(exit.cause) });
              else if ('superseded' in exit.value)
                push({ level: 'warn', msg: supersededMessage(exit.value.superseded) });
              return exit;
            }),
          );

          if (Exit.isSuccess(outcome)) {
            const done = outcome.value;
            if ('superseded' in done) {
              // The newer deployment owns the stage now; this one changed nothing.
              yield* deploymentRepo.update(app, id, {
                status: 'failed',
                finishedAt: yield* nowIso,
                error: supersededMessage(done.superseded),
              });
              return;
            }
            const { result, manifest } = done;
            // The stage already serves this deployment. If this write failed, the job's
            // retry would find it `running` and stop, leaving a live deployment that
            // never succeeds; so ride out throttling here.
            yield* deploymentRepo
              .update(app, id, {
                status: 'succeeded',
                finishedAt: yield* nowIso,
                url: result.url,
                manifest,
                changes: done.changes,
                route: result.route,
                compute: result.compute,
                revisionId: result.webFunction?.revisionId,
                version: result.requestFunction?.version,
                responseHeaders: result.responseHeaders,
                ...(done.pin ? { pin: done.pin } : { servedAt: done.servedAt }),
              })
              .pipe(
                Effect.catchDefect(Effect.fail),
                Effect.retry({ schedule: Schedule.exponential('200 millis'), times: 6 }),
                Effect.orDie,
              );
            // Pinned: CI already tests it; the console and the next deployment learn when the
            // public route reached the edge.
            if (done.edge) {
              const seen = yield* Fiber.join(done.edge);
              if (seen) {
                const ts = yield* Clock.currentTimeMillis;
                yield* Effect.all(
                  [
                    seen.servedAt ? deploymentRepo.update(app, id, { servedAt: seen.servedAt }) : Effect.void,
                    deploymentRepo.appendEvents(app, id, [{ ts, ...edgeServed(seen) }]),
                  ],
                  { discard: true },
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning('could not record when the edge served the deployment', cause),
                  ),
                );
              }
            }
            return;
          }
          yield* Effect.logError('deployment failed', outcome.cause);
          yield* deploymentRepo.update(app, id, {
            status: 'failed',
            finishedAt: yield* nowIso,
            error: failureMessage(outcome.cause),
          });
          const now = Option.getOrUndefined(yield* stageRepo.get(app, stage, true));
          // Asked to be destroyed since this deployment was started: what that makes of it stands.
          if (now?.status === 'destroying' || now?.status === 'destroyed') return;
          // The previous deployment (if any) is still live: failures never flip the route.
          yield* stageRepo.update(app, stage, { status: now?.currentDeployment ? 'active' : 'failed' });
        },
        (effect, id) => Effect.annotateLogs(Effect.scoped(effect), { deployment: id }),
      );

      const destroy = Effect.fn('Deployer.destroy')(
        function* (app: string, stage: string) {
          const platform = yield* settings.runtime;
          const destroyed = yield* Effect.scoped(
            Effect.gen(function* () {
              const push = yield* progress();
              // Its route as recorded names the response header pieces the destroy deletes with it.
              const live = Option.getOrUndefined(yield* stageRepo.get(app, stage));
              return yield* Effect.exit(
                engine.destroy(
                  { app, stage, platform, keepData: stage === 'prod', ...liveRouteOf(live) },
                  push,
                ),
              );
            }),
          );
          if (Exit.isFailure(destroyed)) {
            yield* Effect.logError('destroy failed', destroyed.cause);
            yield* stageRepo.update(app, stage, {
              status: 'failed',
              destroyError: failureMessage(destroyed.cause),
            });
            return yield* Effect.failCause(destroyed.cause);
          }
          // Prod keeps its data through a destroy, its flags' rules and experiments too, and which
          // issues are muted. The stage is gone by now, so what's left behind is only a warning: it
          // would come back if the stage were deployed again.
          if (stage !== 'prod')
            yield* Effect.all([flags.removeStage(app, stage), mutes.removeAll(app, stage)], {
              discard: true,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("could not delete a destroyed stage's flags and mutes", cause),
              ),
            );
          yield* stageRepo.update(app, stage, {
            status: 'destroyed',
            route: undefined,
            previousRoute: undefined,
            destroyError: undefined,
          });
          // The last stage of an app being deleted takes it along. The stage is gone either way, and
          // the watchdog finishes what this can't.
          return yield* removal.finish(app).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning('an app being deleted was not removed after its last stage', cause),
            ),
          );
        },
        (effect, app, stage) => Effect.annotateLogs(effect, { app, stage }),
      );

      const refuse = (message: string) => Effect.fail(new RollbackRefused({ message }));

      const rollback = Effect.fn('Deployer.rollback')(function* (
        app: string,
        stage: string,
        toDeployment?: string,
        by?: string,
      ) {
        const current = Option.getOrUndefined(yield* stageRepo.get(app, stage));
        if (!current?.currentDeployment) return yield* refuse(`${app}/${stage} has no live deployment`);
        const targetId = toDeployment ?? current.previousDeployment;
        if (!targetId) return yield* refuse(`${app}/${stage} has no previous deployment to roll back to`);
        if (targetId === current.currentDeployment) return yield* refuse(`${targetId} is already live`);
        const target = Option.getOrUndefined(yield* deploymentRepo.get(targetId));
        if (!target || target.app !== app || target.stage !== stage)
          return yield* refuse(`deployment ${targetId} is not part of ${app}/${stage}`);
        if (!target.route)
          return yield* refuse(`deployment ${targetId} has no recorded route (it never went live)`);

        // The code rolled back to reads its flags from the document as soon as it serves. A rollback
        // is how a bad deploy is undone, so a failed write only warns: the target's flags may read
        // their defaults until the next change.
        yield* flagsBefore(
          app,
          stage,
          (yield* liveManifest(current.currentDeployment))?.flags ?? {},
          target.manifest?.flags ?? {},
          'rollback',
        ).pipe(
          Effect.catch((message) =>
            Effect.logWarning(`rolling back anyway: ${message}`).pipe(Effect.annotateLogs({ app, stage })),
          ),
        );

        const platform = yield* settings.runtime;
        // As a deploy does: marked before the route can change, recorded (and unmarked) once it did.
        yield* recordStage(app, stage, { routePending: targetId });
        const route = yield* engine
          .rollback({
            app,
            stage,
            platform,
            route: target.route,
            ...liveRouteOf(current),
            ...(yield* accessKeyOf(app, stage)),
            // Its server's reservation in request mode, as its manifest declared it.
            ...(target.manifest
              ? { reservedConcurrency: target.manifest.web?.reservedConcurrency ?? null }
              : {}),
            ...(target.revisionId ? { revisionId: target.revisionId } : {}),
            ...(target.version ? { version: target.version } : {}),
            ...(target.responseHeaders ? { responseHeaders: target.responseHeaders } : {}),
          })
          .pipe(Effect.catchTag('DeployFailed', (e) => refuse(e.message)));
        const switched: StageSwitch = {
          at: yield* nowIso,
          from: current.currentDeployment,
          ...(by ? { by } : {}),
        };
        // Rolling back restores the target's mode too.
        const compute = stageCompute(target);
        const elsewhere = yield* elsewhereFor(app, stage);
        yield* recordStage(app, stage, {
          status: 'active',
          currentDeployment: targetId,
          previousDeployment: current.currentDeployment,
          currentRevision: target.revisionId ?? target.version,
          previousRevision: current.currentRevision,
          compute,
          ...(compute !== stageCompute(current) ? { computeStreak: undefined } : {}),
          route,
          previousRoute: current.route,
          routePending: undefined,
          servedElsewhere: elsewhere,
          ...(target.url ? { url: target.url } : {}),
        });
        yield* convergeAccess(app);
        // Going forward again, to one rolled back before, is no rollback of the one it leaves. Ids
        // sort by creation time.
        if (targetId < current.currentDeployment)
          yield* deploymentRepo.update(app, current.currentDeployment, { status: 'rolled_back' });
        yield* deploymentRepo.update(app, targetId, {
          switchedTo: [...(target.switchedTo ?? []), switched].slice(-STAGE_SWITCHES_KEPT),
          ...(target.status === 'rolled_back' ? { status: 'succeeded' as const } : {}),
        });
        // The flags document follows the deployment now live: the flags it declares.
        if (target.manifest)
          yield* flags
            .sync(app, stage, target.manifest.flags, 'rollback')
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("could not update the stage's flags after a rollback", cause),
              ),
            );
        return {
          currentDeployment: targetId,
          url: target.url ?? current.url,
          ...(elsewhere ? { servedElsewhere: elsewhere } : {}),
        };
      });

      return Deployer.of({ run, destroy, rollback });
    }),
  );
}
