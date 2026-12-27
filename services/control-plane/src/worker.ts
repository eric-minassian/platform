/**
 * Control plane worker: scheduled jobs, rollbacks, the telemetry processor (each
 * buffer of the log subscriptions' Firehose stream) and SES's events about the
 * messages apps sent. Deploys and destroys are the `stages` queue's, which runs
 * in a function of its own (plat.config.ts).
 */
import { defineWorker } from '@ericminassian/platform';
import { EDGE_FLOOR_JOB, EMAIL_EVENT_JOB, TELEMETRY_BATCH_JOB } from '@ericminassian/platform-core';
import { Effect, Exit, Schema } from 'effect';
import controlPlane from '../plat.config.ts';
import { StageAccess } from './access.ts';
import { AlertEvaluator } from './alerts/evaluator.ts';
import { Deployer } from './deploy.ts';
import { EdgeFloor } from './edge-floor.ts';
import { Rollback } from './jobs/call.ts';
import { ComputeChooser } from './jobs/compute.ts';
import { CostCollector } from './jobs/cost.ts';
import { Pinger } from './jobs/pinger.ts';
import { RealtimeKey } from './jobs/realtime.ts';
import { Reaper } from './jobs/reaper.ts';
import { AnalyticsSalt } from './jobs/salt.ts';
import { StorageExpiry } from './jobs/storage.ts';
import { Watchdog } from './jobs/watchdog.ts';
import { WorkerServices } from './layers.ts';
import { Deployments } from './repos/deployments.ts';
import { TelemetryProcessor } from './telemetry/batch.ts';
import { recordEmailEvent } from './telemetry/email-events.ts';

/** What the telemetry bucket's rule sends for each buffer Firehose writes (foundation/src/stack.ts). */
const TelemetryBatchJob = Schema.Struct({ bucket: Schema.String, key: Schema.String });

export default defineWorker({
  app: controlPlane,
  layer: WorkerServices,
  queues: {
    // Decoded with `StageJob` (plat.config.ts) before it runs.
    stages: ({ body: job }) =>
      job.kind === 'deploy'
        ? Deployer.use((d) => d.run(job.id))
        : Deployer.use((d) => d.destroy(job.app, job.stage)),
  },
  invoke: {
    // Called synchronously by the API (see jobs/call.ts for why it runs here).
    [Rollback.name]: (payload) =>
      Effect.flatMap(
        Schema.decodeUnknownEffect(Rollback.payload)(payload),
        ({ app, stage, deploymentId, by }) => Deployer.use((d) => d.rollback(app, stage, deploymentId, by)),
      ),
    // The edge floor's alarm went off (an EventBridge rule in the foundation stack).
    [EDGE_FLOOR_JOB]: () => EdgeFloor.use((f) => f.reconcile({ alarming: true })),
    // Firehose wrote a buffer of the log subscriptions' lines (an EventBridge rule in the foundation
    // stack). A failure is retried by Lambda, then dead-lettered, whose redrive processes it again.
    [TELEMETRY_BATCH_JOB]: (payload, ctx) =>
      Effect.flatMap(Schema.decodeUnknownEffect(TelemetryBatchJob)(payload), (ref) =>
        TelemetryProcessor.use((p) => p.buffer(ref, ctx)),
      ),
    // SES says what became of a message an app sent (another rule there), retried the same way.
    [EMAIL_EVENT_JOB]: (payload) => recordEmailEvent(payload),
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
          Deployments.use((d) => d.migrate).pipe(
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
