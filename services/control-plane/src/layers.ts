/**
 * How the control plane's services are put together, once, for every entry
 * point: the API (`server.ts`, `dev.ts`), the worker (`worker.ts`), and the
 * demo, which runs the API's domain services (`ApiDomainNoDeps`) over
 * repositories in memory and adapters of its own.
 *
 * Bottom up: AWS clients, settings and outbound HTTP (`Infrastructure`); the
 * two tables and their repositories (`Storage`); the adapters that reach AWS,
 * GitHub and DNS; then the services the handlers and the worker's jobs call.
 */
import { Platform, Queues } from '@ericminassian/platform';
import { Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { StageAccess } from './access.ts';
import { AlertEvaluator } from './alerts/evaluator.ts';
import { AlertsTopic } from './alerts/topic.ts';
import { Analytics } from './analytics/service.ts';
import { EndUsers } from './api/gate.ts';
import { Artifacts } from './artifacts.ts';
import { Tokens } from './auth.ts';
import { Aws } from './aws/clients.ts';
import { AppChannels } from './channels.ts';
import { Settings } from './config.ts';
import { DataBrowser } from './data.ts';
import { Deployer } from './deploy.ts';
import { Dns } from './dns.ts';
import { Domains } from './domains.ts';
import { EdgeFloor } from './edge-floor.ts';
import { EmailDomain } from './email-domain.ts';
import { AppEmail } from './email.ts';
import { AppFiles } from './files.ts';
import { Flags } from './flags.ts';
import { GitHub } from './github.ts';
import { Issues } from './issues.ts';
import { WorkerJobs } from './jobs/call.ts';
import { ComputeChooser } from './jobs/compute.ts';
import { CostCollector } from './jobs/cost.ts';
import { Pinger } from './jobs/pinger.ts';
import { AppQueues } from './jobs/queues.ts';
import { AppRealtime, RealtimeKey } from './jobs/realtime.ts';
import { Reaper } from './jobs/reaper.ts';
import { AnalyticsSalt } from './jobs/salt.ts';
import { StorageExpiry } from './jobs/storage.ts';
import { Watchdog } from './jobs/watchdog.ts';
import { Logs } from './logs.ts';
import { Removal } from './removal.ts';
import { Activity } from './repos/activity.ts';
import { AlertRules } from './repos/alert-rules.ts';
import { Apps } from './repos/apps.ts';
import { Boards } from './repos/boards.ts';
import { Deployments } from './repos/deployments.ts';
import { EdgeFloorSwitch } from './repos/edge-floor.ts';
import { Mutes } from './repos/mutes.ts';
import { Orgs } from './repos/orgs.ts';
import { SentEmails } from './repos/sent-emails.ts';
import { StageFlags } from './repos/stage-flags.ts';
import { Stages } from './repos/stages.ts';
import { StateTable } from './repos/state.ts';
import { TelemetryTable } from './repos/telemetry.ts';
import { AppSecrets } from './secrets.ts';
import { StageEngine } from './stage-engine.ts';
import { TelemetryProcessor } from './telemetry/batch.ts';
import { DeclaredAnalytics } from './telemetry/declared.ts';
import { BatchLedger } from './telemetry/ledger.ts';
import { TelemetryQuery } from './telemetry/query.ts';
import { TelemetryWriter } from './telemetry/write.ts';

/** AWS clients, settings and outbound HTTP. */
export const Infrastructure = Settings.layer.pipe(
  Layer.provideMerge(Aws.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

/** The state table's repositories and the telemetry table, over the tables given to them. */
export const RepositoriesNoDeps = Layer.mergeAll(
  Apps.layer,
  Orgs.layer,
  Stages.layer,
  Deployments.layer,
  StageFlags.layer,
  EdgeFloorSwitch.layer,
  AlertRules.layer,
  Activity.layer,
  Boards.layer,
  Mutes.layer,
  SentEmails.layer,
);

/** Both tables on AWS, and every repository over them. */
export const Storage = RepositoriesNoDeps.pipe(
  Layer.provideMerge(Layer.mergeAll(StateTable.layer, TelemetryTable.layer)),
);

/**
 * What both entry points call that reaches AWS, GitHub or DNS for itself,
 * and the engine that writes stages' resources: the demo has its own of each.
 */
const SharedAdaptersNoDeps = Layer.mergeAll(
  AppEmail.layer,
  Dns.layer,
  EdgeFloor.layer,
  GitHub.layer,
  StageEngine.layer,
  WorkerJobs.layer.pipe(Layer.provide(Queues.layer), Layer.provide(Platform.infrastructure)),
);

/** What both entry points call over the repositories: access changes write routes, as the worker's deploys do. */
const SharedNoDeps = Layer.mergeAll(
  AlertsTopic.layer,
  Artifacts.layer,
  Flags.layer,
  Removal.layer,
  TelemetryQuery.layer,
  StageAccess.layer,
);

/** The services the API's handlers call that the demo has its own of: AWS's logs, queues, email and the rest. */
export const ApiAdaptersNoDeps = Layer.mergeAll(
  SharedAdaptersNoDeps,
  AppChannels.layer,
  AppFiles.layer,
  AppQueues.layer,
  AppRealtime.layer,
  AppSecrets.layer,
  DataBrowser.layer,
  Domains.layer,
  EmailDomain.layer,
  EndUsers.layer,
  // Analytics reads Logs Insights through Logs, which the handlers use too.
  Analytics.layer.pipe(Layer.provideMerge(Logs.layer)),
);

/**
 * The services the API's handlers call over the repositories and the
 * adapters given to them: the same in the demo as on AWS.
 */
export const ApiDomainNoDeps = Layer.mergeAll(Issues.layer, Tokens.layer).pipe(
  Layer.provideMerge(SharedNoDeps),
);

/** The API's services on AWS. */
export const ApiServices = ApiDomainNoDeps.pipe(
  Layer.provideMerge(ApiAdaptersNoDeps),
  Layer.provideMerge(Storage),
  Layer.provideMerge(Infrastructure),
);

/** The worker's jobs and the telemetry processor, over storage and infrastructure given to them. */
export const WorkerServicesNoDeps = Layer.mergeAll(
  AlertEvaluator.layer,
  AnalyticsSalt.layer,
  ComputeChooser.layer,
  CostCollector.layer,
  Deployer.layer,
  Pinger.layer,
  RealtimeKey.layer,
  Reaper.layer,
  StorageExpiry.layer,
  TelemetryProcessor.layer.pipe(
    Layer.provide([BatchLedger.layer, DeclaredAnalytics.layer, TelemetryWriter.layer]),
  ),
  Watchdog.layer,
).pipe(Layer.provideMerge(SharedNoDeps), Layer.provideMerge(SharedAdaptersNoDeps));

/** The worker's services on AWS. */
export const WorkerServices = WorkerServicesNoDeps.pipe(
  Layer.provideMerge(Storage),
  Layer.provideMerge(Infrastructure),
);
