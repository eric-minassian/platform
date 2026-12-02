/**
 * Control plane worker: scheduled jobs, rollbacks, and the telemetry processor
 * (each buffer of the log subscriptions' Firehose stream). Deploys and destroys
 * are the `stages` queue's, which runs in a function of its own (plat.config.ts).
 */
import { defineWorker, Platform, Queues } from '@ericminassian/platform';
import { EDGE_FLOOR_JOB, TELEMETRY_BATCH_JOB } from '@ericminassian/platform-core';
import { Effect, Exit, Layer, Schema } from 'effect';
import controlPlane from '../plat.config.ts';
import { StageAccess } from './access.ts';
import { AlertEvaluator } from './alerts/evaluator.ts';
import { AlertRules } from './alerts/rules.ts';
import { Artifacts } from './artifacts.ts';
import { Deployer } from './deploy.ts';
import { Dns } from './dns.ts';
import { EdgeFloor } from './edge-floor.ts';
import { AppEmail } from './email.ts';
import { Flags } from './flags.ts';
import { GitHub } from './github.ts';
import { WorkerJobs } from './jobs/call.ts';
import { ComputeChooser } from './jobs/compute.ts';
import { CostCollector } from './jobs/cost.ts';
import { Pinger } from './jobs/pinger.ts';
import { RealtimeKey } from './jobs/realtime.ts';
import { Reaper } from './jobs/reaper.ts';
import { AnalyticsSalt } from './jobs/salt.ts';
import { StorageExpiry } from './jobs/storage.ts';
import { Watchdog } from './jobs/watchdog.ts';
import { BaseLive } from './layers.ts';
import { StageEngine } from './stage-engine.ts';
import { Store } from './store.ts';
import { TelemetryProcessor } from './telemetry/batch.ts';
import { DeclaredAnalytics } from './telemetry/declared.ts';
import { BatchLedger } from './telemetry/ledger.ts';
import { TelemetryQuery } from './telemetry/query.ts';
import { TelemetryWriter } from './telemetry/write.ts';

const WorkerLive = Layer.mergeAll(
  AlertEvaluator.layer,
  AnalyticsSalt.layer,
  ComputeChooser.layer,
  CostCollector.layer,
  Deployer.layer,
  EdgeFloor.layer,
  Pinger.layer,
  RealtimeKey.layer,
  Reaper.layer,
  StorageExpiry.layer,
  TelemetryProcessor.layer.pipe(
    Layer.provide([BatchLedger.layer, DeclaredAnalytics.layer, TelemetryWriter.layer]),
  ),
  Watchdog.layer,
).pipe(
  // The watchdog converges access too (StageAccess), beside the jobs that take these.
  Layer.provideMerge(
    Layer.mergeAll(
      AlertRules.layer,
      AppEmail.layer,
      Artifacts.layer,
      Dns.layer,
      Flags.layer,
      GitHub.layer,
      StageAccess.layer.pipe(Layer.provideMerge(StageEngine.layer)),
      TelemetryQuery.layer,
      WorkerJobs.layer.pipe(Layer.provide(Queues.layer), Layer.provide(Platform.infrastructure)),
    ),
  ),
  Layer.provideMerge(BaseLive),
);

/** What the API sends for a rollback (see jobs/call.ts). */
const RollbackJob = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  deploymentId: Schema.optional(Schema.String),
});

/** What the telemetry bucket's rule sends for each buffer Firehose writes (foundation/src/stack.ts). */
const TelemetryBatchJob = Schema.Struct({ bucket: Schema.String, key: Schema.String });

export default defineWorker({
  app: controlPlane,
  layer: WorkerLive,
  queues: {
    // Decoded with `StageJob` (plat.config.ts) before it runs.
    stages: ({ body: job }) =>
      job.kind === 'deploy'
        ? Deployer.use((d) => d.run(job.id))
        : Deployer.use((d) => d.destroy(job.app, job.stage)),
  },
  invoke: {
    // Called synchronously by the API (see jobs/call.ts for why it runs here).
    rollback: (payload) =>
      Effect.flatMap(Schema.decodeUnknownEffect(RollbackJob)(payload), ({ app, stage, deploymentId }) =>
        Deployer.use((d) => d.rollback(app, stage, deploymentId)),
      ),
    // The edge floor's alarm went off (an EventBridge rule in the foundation stack).
    [EDGE_FLOOR_JOB]: () => EdgeFloor.use((f) => f.reconcile({ alarming: true })),
    // Firehose wrote a buffer of the log subscriptions' lines (an EventBridge rule in the foundation
    // stack). A failure is retried by Lambda, then dead-lettered, whose redrive processes it again.
    [TELEMETRY_BATCH_JOB]: (payload, ctx) =>
      Effect.flatMap(Schema.decodeUnknownEffect(TelemetryBatchJob)(payload), (ref) =>
        TelemetryProcessor.use((p) => p.buffer(ref, ctx)),
      ),
  },
  crons: {
    pinger: () => Pinger.use((p) => p.run),
    // Stuck deployments, and the edge floor where its alarm says (a missed alarm event, a
    // foundation deploy that took it off, an hour back under). Also moves deployments recorded
    // before their manifests and logs were items of their own (a read, once none is left), and
    // brings protected stages' routes in line with their apps' access (two reads when they are).
    // Each runs whether or not the others fail, and any failing fails the run.
    watchdog: () =>
      Effect.gen(function* () {
        const deployments = yield* Effect.exit(Watchdog.use((w) => w.run));
        const floor = yield* Effect.exit(EdgeFloor.use((f) => f.reconcile()));
        const access = yield* Effect.exit(
          StageAccess.use((a) => a.convergeAll).pipe(
            Effect.tap((r) =>
              r.changed || r.failed
                ? Effect.logInfo('brought stages’ access keys in line').pipe(Effect.annotateLogs(r))
                : Effect.void,
            ),
            Effect.flatMap((r) =>
              r.failed ? Effect.die(new Error(`${r.failed} apps' access could not be applied`)) : Effect.void,
            ),
          ),
        );
        const layout = yield* Effect.exit(
          Store.use((s) => s.migrateDeployments).pipe(
            Effect.tap((r) =>
              r.moved || r.waiting
                ? Effect.logInfo('moved deployments to their own layout').pipe(Effect.annotateLogs(r))
                : Effect.void,
            ),
          ),
        );
        return yield* Exit.asVoidAll([deployments, floor, layout, access]);
      }),
    cost: () => CostCollector.use((c) => c.run()),
    compute: () =>
      ComputeChooser.use((c) => c.run).pipe(
        Effect.flatMap((r) => Effect.logInfo('compute estimated').pipe(Effect.annotateLogs(r))),
      ),
    reaper: () => Reaper.use((r) => r.run),
    'realtime-key': () => RealtimeKey.use((k) => k.run),
    'storage-expiry': () => StorageExpiry.use((s) => s.run),
    'analytics-salt': () =>
      AnalyticsSalt.use((s) => s.run).pipe(
        Effect.flatMap((r) =>
          r.deleted.length
            ? Effect.logInfo('deleted visitor salts').pipe(
                Effect.annotateLogs({ days: r.deleted.join(', ') }),
              )
            : Effect.void,
        ),
      ),
    alerts: () =>
      AlertEvaluator.use((e) => e.run).pipe(
        Effect.flatMap((r) =>
          r.changed ? Effect.logInfo('alert rules changed state').pipe(Effect.annotateLogs(r)) : Effect.void,
        ),
      ),
  },
  // A subscription's payload delivered to the worker itself: what the subscriptions sent before they
  // went to Firehose, and what's still being retried from then.
  logs: (batch, ctx) => TelemetryProcessor.use((p) => p.payload(batch, ctx)),
});
