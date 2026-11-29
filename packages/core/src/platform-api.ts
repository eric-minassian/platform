/**
 * The control plane's HTTP API (`/v1`) as an Effect `HttpApi`: the control
 * plane implements it, the console calls it through a client generated from
 * it, and its schemas describe what the CLI sends and reads.
 *
 * Imported from `@ericminassian/platform-core/platform-api`, never from the
 * core index, so app runtimes don't load it.
 *
 * Auth is one of:
 *  - `Authorization: Bearer <platform token>` (CLI, from `plat login`)
 *  - `Authorization: Bearer <GitHub Actions OIDC token>` (CI deploys only)
 *  - the console's session cookie, plus `x-platform-csrf: 1` on writes
 *
 * The wire format predates this definition and published CLIs depend on it:
 * paths, bodies and the `{ error: { code, message } }` error body stay as
 * they are.
 */
import { Context, Schema, SchemaGetter } from 'effect';
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  OpenApi,
} from 'effect/http-api';
import {
  AnalyticsDimension,
  AnalyticsFilters,
  AnalyticsResponse,
  AnalyticsStep,
  BreakdownResponse,
  EventPropNamesResponse,
  EventPropsResponse,
  EventsResponse,
  Experiment,
  ExperimentResults,
  ExperimentsResponse,
  FlagSummary,
  FlagsResponse,
  FunnelRequest,
  FunnelResponse,
  ReplayResponse,
  RetentionPeriod,
  RetentionResponse,
  SessionFilters,
  SessionResponse,
  SessionsResponse,
  StartExperimentRequest,
  StopExperimentRequest,
  UpdateFlagRequest,
  VitalElementsResponse,
  VitalsResponse,
} from './analytics-api.ts';
import {
  AdminOverview,
  ApiErrorBody,
  AppRecord,
  AppSummary,
  CliLoginRequest,
  CliLoginResponse,
  CostResponse,
  CreateAppRequest,
  CreateDeploymentRequest,
  CreateDeploymentResponse,
  CronRunResponse,
  DeadLetterAction,
  DeadLetterActionResponse,
  DeadLettersResponse,
  CustomMetricsResponse,
  DataCollections,
  DataPage,
  DeploymentRecord,
  EmailSending,
  EdgeFloorResponse,
  EmailStatsResponse,
  ErrorGroup,
  ErrorOccurrencesResponse,
  ErrorStatus,
  InsightsRequest,
  InsightsResponse,
  JobsResponse,
  LimitsResponse,
  LogContextResponse,
  LogLine,
  LogsResponse,
  LogStatsResponse,
  MeResponse,
  MetricsResponse,
  PublicAppsResponse,
  PutSecretRequest,
  QueueStats,
  RealtimeStatsResponse,
  type RepoVisibility,
  RollbackRequest,
  RollbackResponse,
  RouteStats,
  SecretsResponse,
  SeriesResponse,
  StageDestroyed,
  StageDestroying,
  StageRecord,
  StorageResponse,
  SuppressedResponse,
  TraceResponse,
  TracesResponse,
  UpdateAppRequest,
  UpdateErrorRequest,
  UptimePoint,
  UrlResponse,
} from './api.ts';
import type { MemberRole } from './config.ts';
import {
  AlertHistoryResponse,
  AlertRule,
  AlertRuleInput,
  LogFilters,
  SeriesQuery,
  TraceFilters,
} from './explore.ts';

// ---------------------------------------------------------------------------
// Errors: one class per status, each encoded as `{ error: { code, message } }`
// ---------------------------------------------------------------------------

const errorFields = { code: Schema.String, message: Schema.String };
type ErrorFields = { readonly code: string; readonly message: string };

/** The wire schema for an error class: its `code`/`message` nested under `error`, answered with `status`. */
const onTheWire = <
  Tag extends string,
  S extends Schema.Codec<ErrorFields, ErrorFields & { readonly _tag: Tag }>,
>(
  tag: Tag,
  error: S,
  status: number,
) =>
  ApiErrorBody.pipe(
    Schema.decodeTo(error, {
      decode: SchemaGetter.transform((body) => ({ _tag: tag, ...body.error })),
      encode: SchemaGetter.transform(({ code, message }) => ({ error: { code, message } })),
    }),
    HttpApiSchema.status(status),
  );

/** 400 `bad_request` (also every request that fails its schema). */
export class BadRequest extends Schema.TaggedError<BadRequest, { readonly brand: unique symbol }>()(
  'BadRequest',
  errorFields,
) {
  static readonly of = (message: string) => new BadRequest({ code: 'bad_request', message });
}

/** 401 `unauthenticated`: no or invalid credentials. */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated, { readonly brand: unique symbol }>()(
  'Unauthenticated',
  errorFields,
) {
  static readonly of = (message: string) => new Unauthenticated({ code: 'unauthenticated', message });
}

/** 403: `forbidden`, `members_only`, `admins_only`, `not_a_member`, `csrf`. */
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  'Forbidden',
  errorFields,
) {}

/** 404 `not_found`. */
export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()(
  'NotFound',
  errorFields,
) {
  static readonly of = (what: string) => new NotFound({ code: 'not_found', message: `${what} not found` });
}

/**
 * 409: `exists`, `dns_conflict`, `has_stages`, `already_started`, `rollback_failed`,
 * `redrive_failed`, `discard_failed`, `paused_by_aws`, and for flags `changed`,
 * `declared`, `undeclared`, `experiment_running`, `stopped`.
 */
export class Conflict extends Schema.TaggedError<Conflict, { readonly brand: unique symbol }>()(
  'Conflict',
  errorFields,
) {}

/** 422 `invalid_manifest`: the deployment's `plat.config.ts` doesn't validate. */
export class InvalidManifest extends Schema.TaggedError<InvalidManifest, { readonly brand: unique symbol }>()(
  'InvalidManifest',
  errorFields,
) {
  static readonly of = (message: string) => new InvalidManifest({ code: 'invalid_manifest', message });
}

/** 429 `limit`: an app or stage limit from `platform.config.ts`. */
export class LimitReached extends Schema.TaggedError<LimitReached, { readonly brand: unique symbol }>()(
  'LimitReached',
  errorFields,
) {
  static readonly of = (message: string) => new LimitReached({ code: 'limit', message });
}

export const BadRequestError = onTheWire('BadRequest', BadRequest, 400);
export const UnauthenticatedError = onTheWire('Unauthenticated', Unauthenticated, 401);
export const ForbiddenError = onTheWire('Forbidden', Forbidden, 403);
export const NotFoundError = onTheWire('NotFound', NotFound, 404);
export const ConflictError = onTheWire('Conflict', Conflict, 409);
export const InvalidManifestError = onTheWire('InvalidManifest', InvalidManifest, 422);
export const LimitReachedError = onTheWire('LimitReached', LimitReached, 429);

/** Every API error; a 500 is a defect, answered by the platform's server wrapper. */
export type ApiError =
  | BadRequest
  | Unauthenticated
  | Forbidden
  | NotFound
  | Conflict
  | InvalidManifest
  | LimitReached;

/** Errors any endpoint may answer with. */
const errors = [
  BadRequestError,
  UnauthenticatedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  InvalidManifestError,
  LimitReachedError,
] as const;

// ---------------------------------------------------------------------------
// Who is calling
// ---------------------------------------------------------------------------

export interface MemberPrincipal {
  readonly kind: 'member';
  readonly github: string;
  readonly role: MemberRole;
}

/** A GitHub Actions run, identified by its OIDC token. */
export interface CiPrincipal {
  readonly kind: 'ci';
  readonly repository: string;
  readonly repositoryOwner: string;
  readonly ref: string;
  readonly eventName: string;
  readonly sha?: string | undefined;
  readonly actor?: string | undefined;
  readonly runId?: string | undefined;
  /** The repository's visibility when the token was minted. */
  readonly repositoryVisibility?: RepoVisibility | undefined;
}

export type Principal = MemberPrincipal | CiPrincipal;

/** The caller, provided by `Authenticated`. */
export class CurrentPrincipal extends Context.Service<CurrentPrincipal, Principal>()(
  '@ericminassian/platform-core/CurrentPrincipal',
) {}

/**
 * Requires a platform token, a GitHub Actions OIDC token or the console
 * cookie (with the CSRF header on writes), and provides `CurrentPrincipal`.
 * Endpoints narrow to members or admins themselves.
 */
export class Authenticated extends HttpApiMiddleware.Service<Authenticated, { provides: CurrentPrincipal }>()(
  '@ericminassian/platform-core/Authenticated',
  { error: [UnauthenticatedError, ForbiddenError] },
) {}

/** Header the console sends on every request; cross-site forms can't set it (CSRF guard). */
export const CSRF_HEADER = 'x-platform-csrf';

/**
 * Answers a request whose path, query or body fails its schema with a 400
 * `bad_request` in the API's error body, where Effect would answer an empty
 * 400. Applies to every endpoint.
 */
export class RequestValidation extends HttpApiMiddleware.Service<RequestValidation>()(
  '@ericminassian/platform-core/RequestValidation',
  { error: BadRequestError },
) {}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

const app = { app: Schema.String };
const appStage = { app: Schema.String, stage: Schema.String };
/** `?stage=` defaults to prod; the server validates the name. */
const stageQuery = { stage: Schema.optional(Schema.String) };
/** `?range=<n>m|<n>h|<n>d` (default 24h) or `?from=&to=` (epoch ms or ISO), and `?res=1m|1h|1d`. */
const timeQuery = {
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  range: Schema.optional(Schema.String),
  res: Schema.optional(Schema.String),
};
const rangeQuery = { ...stageQuery, ...timeQuery };
const limit = Schema.optional(Schema.Int);

export class SessionApi extends HttpApiGroup.make('session')
  .annotateMerge(
    OpenApi.annotations({
      description:
        'Signing in from the CLI, and who the caller is. The console signs in through a GitHub OAuth round trip under `/auth/*`, outside this API.',
    }),
  )
  .add(
    HttpApiEndpoint.post('cliLogin', '/auth/cli', {
      payload: CliLoginRequest,
      success: CliLoginResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Exchange a GitHub token for a platform token',
        description:
          "What `plat login` calls with `gh auth token`; it needs no other credentials. The GitHub token is only used to identify the user, and the platform token lasts 30 days. 401 when GitHub refuses the token; 403 `not_a_member` when the user isn't a member of the platform.",
      }),
    ),
    HttpApiEndpoint.get('me', '/me', { success: MeResponse, error: errors })
      .middleware(Authenticated)
      .annotateMerge(
        OpenApi.annotations({
          summary: 'Get the caller',
          description:
            "The signed-in member's GitHub login and role. A GitHub Actions OIDC token gets 403 `members_only`.",
        }),
      ),
  ) {}

export class PublicApi extends HttpApiGroup.make('public')
  .annotateMerge(
    OpenApi.annotations({
      description:
        'What anyone may read without signing in. Any site may fetch it from the browser (`Access-Control-Allow-Origin: *`), and it is cached: browsers keep an answer for a minute and the edge for five minutes, so a page that fetches it live is a few minutes behind at most.',
    }),
  )
  .add(
    HttpApiEndpoint.get('apps', '/public/apps', { success: PublicAppsResponse, error: errors }).annotateMerge(
      OpenApi.annotations({
        summary: 'List public apps',
        description:
          'Every app whose live prod deployment is listed (`listed` in plat.config.ts, on by default), by name, with its page views and requests on each of the last 30 UTC days.',
      }),
    ),
  ) {}

/**
 * How long browsers and the router keep the public directory: a page that
 * fetches it live is a few minutes behind at most, and the control plane
 * answers each edge location at most every five minutes.
 */
export const PUBLIC_CACHE_CONTROL = 'public, max-age=60, s-maxage=300';

export class AppsApi extends HttpApiGroup.make('apps')
  .annotateMerge(
    OpenApi.annotations({
      description:
        'Registering apps and reading their summaries. Members only: a member sees the apps they own and an admin sees every app; any other app answers 404.',
    }),
  )
  .add(
    HttpApiEndpoint.get('list', '/apps', { success: Schema.Array(AppSummary), error: errors }).annotateMerge(
      OpenApi.annotations({
        summary: 'List apps',
        description:
          "The caller's apps by name, each with its stages, prod's health and traffic, month-to-date cost, last deployment and alert counts. Telemetry that can't be read is left out rather than failing the request.",
      }),
    ),
    HttpApiEndpoint.post('create', '/apps', {
      payload: CreateAppRequest,
      success: AppRecord.pipe(HttpApiSchema.status(201)),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Register an app',
        description:
          "Registers `name`, deploying from the GitHub repo `repo` and owned by the caller. 400 when the name breaks the naming rules or is reserved; 409 `exists` when it's taken, `dns_conflict` when its prod host's DNS points elsewhere; 429 `limit` past `limits.appsPerMember` (admins have none).",
      }),
    ),
    HttpApiEndpoint.get('get', '/apps/:app', {
      params: app,
      success: AppSummary,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get an app',
        description:
          "The app's summary, as the list has it, except that `features` covers every stage with a live deployment rather than prod alone.",
      }),
    ),
    HttpApiEndpoint.patch('update', '/apps/:app', {
      params: app,
      payload: UpdateAppRequest,
      success: AppRecord,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Update an app',
        description:
          "Changes the description, repo or owners; fields left out keep their value. A new repo's visibility, which decides whether the public directory links its source, is unknown until its first deploy from CI.",
      }),
    ),
    HttpApiEndpoint.delete('remove', '/apps/:app', {
      params: app,
      success: HttpApiSchema.NoContent,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Delete an app',
        description:
          'Deletes the app and its alert rules. Refused with 409 `has_stages` while any stage exists: destroy them first.',
      }),
    ),
  )
  .middleware(Authenticated) {}

export class StagesApi extends HttpApiGroup.make('stages')
  .annotateMerge(
    OpenApi.annotations({
      description:
        "An app's stages: `prod`, pull request previews (`pr-<n>`) and any other named stage. A stage is created by its first deployment.",
    }),
  )
  .add(
    HttpApiEndpoint.get('list', '/apps/:app/stages', {
      params: app,
      success: Schema.Array(StageRecord),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List stages',
        description: 'Every stage of the app, destroyed ones included. Members only.',
      }),
    ),
    HttpApiEndpoint.delete('destroy', '/apps/:app/stages/:stage', {
      params: appStage,
      query: { confirm: Schema.optional(Schema.String) },
      success: [
        StageDestroying.pipe(HttpApiSchema.status(202)),
        StageDestroyed.pipe(HttpApiSchema.status(200)),
      ],
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Destroy a stage',
        description:
          "Tears down the stage's resources: 202 `destroying` while that runs, or 200 `destroyed` when there was nothing left. Prod needs a member and `?confirm=<app>` (400 without it). Besides members, a preview's pull request may destroy it from GitHub Actions, including a merged pull request's `closed` run.",
      }),
    ),
    HttpApiEndpoint.post('rollback', '/apps/:app/stages/:stage/rollback', {
      params: appStage,
      payload: [RollbackRequest, Schema.Null],
      success: RollbackResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Roll back a stage',
        description:
          "Routes the stage to `deploymentId`, or to its previous deployment without a body, and answers the deployment it serves now and its URL. 409 `rollback_failed` when the target isn't one of the stage's deployments that went live, is already live, or there is none. Members only.",
      }),
    ),
  )
  .middleware(Authenticated) {}

export class DeploymentsApi extends HttpApiGroup.make('deployments')
  .annotateMerge(
    OpenApi.annotations({
      description:
        "Deploying, as `plat deploy` does: create a deployment, upload its artifacts with the forms it returns, start it, and poll it until it finishes. Members may deploy any stage of the apps they own. A GitHub Actions OIDC token from the app's registered repo (owned by a member) may deploy `prod` from `main` on push or workflow_dispatch, and `pr-<n>` from that pull request's `pull_request` runs.",
    }),
  )
  .add(
    HttpApiEndpoint.get('list', '/apps/:app/deployments', {
      params: app,
      query: { stage: Schema.optional(Schema.String), limit },
      success: Schema.Array(DeploymentRecord),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List deployments',
        description:
          "Newest first, without event logs or manifests (get a deployment for those). `?limit=` defaults to 50, at most 200; `?stage=` keeps one stage's, from the latest 200. Members only.",
      }),
    ),
    HttpApiEndpoint.post('create', '/apps/:app/deployments', {
      params: app,
      payload: CreateDeploymentRequest,
      success: CreateDeploymentResponse.pipe(HttpApiSchema.status(201)),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Create a deployment',
        description:
          "Validates the manifest and records the deployment as `awaiting_upload`, with a presigned S3 POST form for `manifest.json` and each of `files`; nothing runs until it is started. 422 `invalid_manifest` for a manifest that doesn't validate; 400 when its name isn't the app's or the SDK is too old; 429 `limit` for a stage past `limits.stagesPerApp` or an email daily limit past `limits.emailsPerDay`.",
      }),
    ),
    HttpApiEndpoint.get('get', '/deployments/:id', {
      params: { id: Schema.String },
      success: DeploymentRecord,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get a deployment',
        description:
          'The deployment with its event log and manifest; `plat deploy` polls it until it finishes.',
      }),
    ),
    HttpApiEndpoint.post('start', '/deployments/:id/start', {
      params: { id: Schema.String },
      success: DeploymentRecord.pipe(HttpApiSchema.status(202)),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Start a deployment',
        description:
          "Queues a deployment whose artifacts are uploaded, creating the stage on its first deployment, and answers 202 with it `queued`. 400 when `manifest.json` wasn't uploaded; 409 `already_started` once it has left `awaiting_upload`.",
      }),
    ),
  )
  .middleware(Authenticated) {}

/** A live log line, or the error that ended the tail. */
export const TailEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal('line'), data: Schema.fromJsonString(LogLine) }),
  Schema.Struct({ event: Schema.Literal('error'), data: Schema.String }),
]);

export class ObserveApi extends HttpApiGroup.make('observe')
  .annotateMerge(
    OpenApi.annotations({
      description:
        "Telemetry of an app's stages: metrics, logs, traces, errors, jobs, uptime and cost. Members only, for the apps they own (admins: every app). `?stage=` defaults to `prod`. A time range is `?range=`, a span ending now such as `1h`, `24h` or `7d` (default `24h`), or `?from=` and `?to=` as epoch milliseconds or ISO times; `?res=` (`1m`, `1h` or `1d`) sets the bucket size, which otherwise follows the span.",
    }),
  )
  .add(
    HttpApiEndpoint.get('metrics', '/apps/:app/metrics', {
      params: app,
      query: rangeQuery,
      success: MetricsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get request metrics',
        description:
          'Requests by status class and latency percentiles in every bucket of the range, empty buckets included.',
      }),
    ),
    HttpApiEndpoint.get('routes', '/apps/:app/routes', {
      params: app,
      query: rangeQuery,
      success: Schema.Array(RouteStats),
      error: errors,
    }).annotateMerge(OpenApi.annotations({ summary: 'List route stats' })),
    HttpApiEndpoint.get('jobs', '/apps/:app/jobs', {
      params: app,
      query: rangeQuery,
      success: JobsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List job stats',
        description:
          "Runs of the stage's queues, events and crons over the range, with the ones the live deployment declares that never ran, and its cron schedules.",
      }),
    ),
    HttpApiEndpoint.get('queues', '/apps/:app/queues', {
      params: app,
      query: stageQuery,
      success: Schema.Array(QueueStats),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List queue stats',
        description:
          'For each queue the live deployment declares, as it is now: jobs scheduled for later (retries and delayed sends) and its dead letters.',
      }),
    ),
    HttpApiEndpoint.get('deadLetters', '/apps/:app/dead-letters', {
      params: app,
      query: stageQuery,
      success: DeadLettersResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List dead letters',
        description:
          "The stage's dead-letter queue, where every job that failed its last attempt goes: SQS's approximate count, and up to 100 of the letters.",
      }),
    ),
    HttpApiEndpoint.get('realtime', '/apps/:app/realtime', {
      params: app,
      query: rangeQuery,
      success: RealtimeStatsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get realtime stats',
        description:
          "AppSync Events activity of the stage's channel namespace over the range, from CloudWatch. `enabled` is false, and the rest empty, when the live deployment declares no `realtime`.",
      }),
    ),
    HttpApiEndpoint.get('email', '/apps/:app/email', {
      params: app,
      query: rangeQuery,
      success: EmailStatsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get email stats',
        description:
          "The stage's sender, whether SES lets it send, recipients sent today against its daily limit, and SES's counts for its tenant over the range. `enabled` is false, and the rest empty, when the live deployment declares no `email`.",
      }),
    ),
    HttpApiEndpoint.get('customMetrics', '/apps/:app/custom-metrics', {
      params: app,
      query: rangeQuery,
      success: CustomMetricsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get custom metrics',
        description: 'A series per `Metrics.count` and `Metrics.value` name, in 1h or 1d buckets.',
      }),
    ),
    HttpApiEndpoint.get('limits', '/apps/:app/limits', {
      params: app,
      query: rangeQuery,
      success: LimitsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get rate limit checks',
        description: 'Allowed and denied `RateLimits` checks per limit, in 1h or 1d buckets.',
      }),
    ),
    HttpApiEndpoint.get('errors', '/apps/:app/errors', {
      params: app,
      query: { ...stageQuery, status: Schema.optional(ErrorStatus) },
      success: Schema.Array(ErrorGroup),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List error groups',
        description:
          "The stage's errors grouped by fingerprint, most recently seen first. `?status=` keeps the `open`, `resolved` or `ignored` ones.",
      }),
    ),
    HttpApiEndpoint.patch('updateError', '/apps/:app/errors/:fingerprint', {
      params: { ...app, fingerprint: Schema.String },
      query: stageQuery,
      payload: UpdateErrorRequest,
      success: UpdateErrorRequest,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Set an error group's status",
        description: 'Marks the group `open`, `resolved` or `ignored`. 404 when the stage has no such group.',
      }),
    ),
    HttpApiEndpoint.get('uptime', '/apps/:app/uptime', {
      params: app,
      query: rangeQuery,
      success: Schema.Array(UptimePoint),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get uptime',
        description:
          "The uptime pinger's results over the range: a `traffic` point judges the stage by its own recent requests, a `check` point is a GET of its health path, for a stage that served nothing lately or has no server.",
      }),
    ),
    HttpApiEndpoint.get('cost', '/apps/:app/cost', {
      params: app,
      query: { days: Schema.optional(Schema.Int) },
      success: CostResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get cost',
        description:
          "The app's daily cost in USD over the last `?days=` days (default 35, at most 400) and month to date, with how the server of each stage other than previews runs and, for prod, what each compute mode would cost.",
      }),
    ),
    HttpApiEndpoint.get('logs', '/apps/:app/logs', {
      params: app,
      query: {
        ...rangeQuery,
        q: Schema.optional(Schema.String),
        stream: Schema.optional(Schema.String),
        f: Schema.optional(Schema.fromJsonString(LogFilters)),
        limit,
        next: Schema.optional(Schema.String),
      },
      success: LogsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Search logs',
        description:
          "Lines newest first across the stage's streams (`web`, `worker`, `browser`), or the one `?stream=` names. `?q=` is free text or a CloudWatch filter pattern; `?f=` takes structured filters as JSON (`LogFilters`), and any but `streams` runs the search on Logs Insights. `?limit=` defaults to 200, at most 1,000; pass a response's `nextToken` as `?next=` for the next page.",
      }),
    ),
    HttpApiEndpoint.get('tail', '/apps/:app/logs/tail', {
      params: app,
      query: {
        ...stageQuery,
        q: Schema.optional(Schema.String),
        stream: Schema.optional(Schema.String),
        f: Schema.optional(Schema.fromJsonString(LogFilters)),
      },
      success: HttpApiSchema.StreamSse({ events: TailEvent, keepAlive: '20 seconds' }),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Tail logs',
        description:
          'Server-sent events for up to 15 minutes: `line` (a `LogLine` as JSON) as lines arrive, and `error` if the tail fails. `?q=` is a CloudWatch filter pattern and `?f=` (JSON `LogFilters`) filters the lines; an unknown stream or invalid filter is a 400 before the stream opens. A comment every 20 s keeps the connection open, since CloudFront drops origin connections that stay idle.',
      }),
    ),
    HttpApiEndpoint.get('trace', '/apps/:app/traces/:trace', {
      params: { ...app, trace: Schema.String },
      query: rangeQuery,
      success: TraceResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get a trace',
        description:
          'Every telemetry event carrying the trace id, oldest first, from Logs Insights over every stream. The range defaults to the last 7 days.',
      }),
    ),
    HttpApiEndpoint.get('series', '/apps/:app/series', {
      params: app,
      query: { ...rangeQuery, q: Schema.fromJsonString(SeriesQuery) },
      success: SeriesResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Query a series',
        description:
          "The explorer's query (`SeriesQuery`, as JSON in `q`) over the range. `?res=` may be `1m`, `5m`, `10m`, `15m`, `30m`, `1h`, `3h`, `6h` or `1d`, and is about 150 buckets by default; a range older than the finer rollups are kept is answered in coarser buckets, with a `note`.",
      }),
    ),
    HttpApiEndpoint.get('traces', '/apps/:app/traces', {
      params: app,
      query: { ...rangeQuery, f: Schema.optional(Schema.fromJsonString(TraceFilters)), limit },
      success: TracesResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List traces',
        description:
          'Requests, jobs and page views that started traces, newest first, from Logs Insights over their root lines. `?f=` takes JSON `TraceFilters`; `?limit=` defaults to 200, at most 1,000, and `truncated` says more matched.',
      }),
    ),
    HttpApiEndpoint.get('logStats', '/apps/:app/logs/stats', {
      params: app,
      query: {
        ...rangeQuery,
        q: Schema.optional(Schema.String),
        stream: Schema.optional(Schema.String),
        f: Schema.optional(Schema.fromJsonString(LogFilters)),
      },
      success: LogStatsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get log stats',
        description:
          "Lines per bucket by level, and the commonest streams, routes, status classes and deployments, for the same search as `logs` (on Logs Insights). `?res=` takes the same values as `series`, and only makes the buckets wider than the range's own.",
      }),
    ),
    HttpApiEndpoint.get('logContext', '/apps/:app/logs/context', {
      params: app,
      query: {
        ...stageQuery,
        stream: Schema.String,
        ts: Schema.String,
        before: limit,
        after: limit,
      },
      success: LogContextResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get the lines around a log line',
        description:
          'The lines just before and after the one logged at `?ts=` (epoch milliseconds or an ISO time) on `?stream=`, oldest first. `?before=` and `?after=` count lines: 50 by default, at most 200.',
      }),
    ),
    HttpApiEndpoint.post('insights', '/apps/:app/insights', {
      params: app,
      payload: InsightsRequest,
      success: InsightsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Run a Logs Insights query',
        description:
          "Runs the query on the stage's own log groups over the range (default the last hour) and waits up to 25 s for it. A query that picks its own log groups (`SOURCE`) is refused; Logs Insights' own refusals and a query that runs longer are 400s.",
      }),
    ),
    HttpApiEndpoint.get('errorOccurrences', '/apps/:app/errors/:fingerprint/occurrences', {
      params: { ...app, fingerprint: Schema.String },
      query: rangeQuery,
      success: ErrorOccurrencesResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "Get an error group's occurrences",
        description:
          "The group's events per bucket and per deployment over the range (default the last 7 days), from Logs Insights. `?res=` takes the same values as `series`, and only makes the buckets wider than the range's own.",
      }),
    ),
  )
  .middleware(Authenticated) {}

export class AlertsApi extends HttpApiGroup.make('alerts')
  .annotateMerge(
    OpenApi.annotations({
      description:
        "Alert rules on an app's stages, which the control plane evaluates every minute, and their state changes. Members only, for the apps they own (admins: every app).",
    }),
  )
  .add(
    HttpApiEndpoint.get('list', '/apps/:app/alerts', {
      params: app,
      query: { stage: Schema.optional(Schema.String) },
      success: Schema.Array(AlertRule),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List alert rules',
        description: "Every stage's rules, or only `?stage=`'s.",
      }),
    ),
    HttpApiEndpoint.post('create', '/apps/:app/alerts', {
      params: app,
      payload: AlertRuleInput,
      success: AlertRule.pipe(HttpApiSchema.status(201)),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Create an alert rule',
        description:
          "Answers 201 with the rule, which starts in `no_data`; its `stage` defaults to `prod`. 400 for an invalid stage name or a query a rule can't watch; 429 `limit` past 25 rules per app.",
      }),
    ),
    HttpApiEndpoint.put('update', '/apps/:app/alerts/:id', {
      params: { ...app, id: Schema.String },
      payload: AlertRuleInput,
      success: AlertRule,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Update an alert rule',
        description:
          "Replaces the rule's settings. A changed stage, query or condition starts it over in `no_data`.",
      }),
    ),
    HttpApiEndpoint.delete('remove', '/apps/:app/alerts/:id', {
      params: { ...app, id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: errors,
    }).annotateMerge(OpenApi.annotations({ summary: 'Delete an alert rule' })),
    HttpApiEndpoint.get('history', '/apps/:app/alerts/history', {
      params: app,
      query: { stage: Schema.optional(Schema.String), ...timeQuery },
      success: AlertHistoryResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List alert state changes',
        description:
          "State changes of the app's rules, or only `?stage=`'s, newest first. The range defaults to the last 7 days.",
      }),
    ),
  )
  .middleware(Authenticated) {}

/** `?scope=shared` targets the app-wide secret; otherwise the stage (`?stage=`, default prod). */
const secretQuery = { ...stageQuery, scope: Schema.optional(Schema.Literals(['shared', 'stage'])) };

export class ManageApi extends HttpApiGroup.make('manage')
  .annotateMerge(
    OpenApi.annotations({
      description:
        "A stage's data, files, secrets, jobs and email: browsing them and the controls on them. Members only, for the apps they own (admins: every app). `?stage=` defaults to `prod`; the email endpoints answer 404 unless the stage's live deployment declares `email`.",
    }),
  )
  .add(
    HttpApiEndpoint.get('collections', '/apps/:app/data/collections', {
      params: app,
      query: stageQuery,
      success: DataCollections,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List data collections',
        description:
          "The collections in the stage's table, with item counts from a bounded scan sample (so large collections are undercounted). `database` is false when the stage has no table.",
      }),
    ),
    HttpApiEndpoint.get('items', '/apps/:app/data/items', {
      params: app,
      query: {
        ...stageQuery,
        collection: Schema.String,
        partition: Schema.optional(Schema.String),
        cursor: Schema.optional(Schema.String),
        limit,
      },
      success: DataPage,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List data items',
        description:
          "A page of `?collection=`, or of one `?partition=` of it. `?limit=` defaults to 50, at most 200; pass a response's `cursor` back for the next page.",
      }),
    ),
    HttpApiEndpoint.get('storage', '/apps/:app/storage', {
      params: app,
      query: {
        ...stageQuery,
        store: Schema.optional(Schema.String),
        prefix: Schema.optional(Schema.String),
        cursor: Schema.optional(Schema.String),
      },
      success: StorageResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List stores or stored objects',
        description:
          "Without `?store=`, the stores the live deployment declares and which of them are public. With it, up to 200 of the store's objects under `?prefix=`; pass a response's `cursor` back for the next page.",
      }),
    ),
    HttpApiEndpoint.get('storageUrl', '/apps/:app/storage/url', {
      params: app,
      query: { ...stageQuery, store: Schema.String, key: Schema.String },
      success: UrlResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get a download URL',
        description: 'A presigned URL for the object `?key=` of `?store=`, valid for five minutes.',
      }),
    ),
    HttpApiEndpoint.get('secrets', '/apps/:app/secrets', {
      params: app,
      query: stageQuery,
      success: SecretsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List secrets',
        description:
          "The stage's secrets and the app-wide ones, by name and update time (never values), with the names the live deployment declares and which of those have no value.",
      }),
    ),
    HttpApiEndpoint.put('putSecret', '/apps/:app/secrets/:name', {
      params: { ...app, name: Schema.String },
      query: secretQuery,
      payload: PutSecretRequest,
      success: HttpApiSchema.NoContent,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Set a secret',
        description:
          "Sets the stage's value, or with `?scope=shared` the app-wide one, which a stage's own value overrides. Values can't be read back through the API. 400 unless the name is an environment variable name.",
      }),
    ),
    HttpApiEndpoint.delete('deleteSecret', '/apps/:app/secrets/:name', {
      params: { ...app, name: Schema.String },
      query: secretQuery,
      success: HttpApiSchema.NoContent,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Delete a secret',
        description: "Deletes the stage's value, or with `?scope=shared` the app-wide one.",
      }),
    ),
    HttpApiEndpoint.post('runCron', '/apps/:app/crons/:name/run', {
      params: { ...app, name: Schema.String },
      query: stageQuery,
      success: CronRunResponse.pipe(HttpApiSchema.status(202)),
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Run a cron now',
        description:
          'Sends the cron the payload its schedule would, without waiting for it to run, and answers 202. 404 when the live deployment declares no such cron.',
      }),
    ),
    HttpApiEndpoint.get('suppressed', '/apps/:app/email/suppressed', {
      params: app,
      query: { ...stageQuery, next: Schema.optional(Schema.String) },
      success: SuppressedResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List suppressed addresses',
        description:
          "The suppression list of the stage's SES tenant, in SES's order. Pass a response's `next` as `?next=` for the next page.",
      }),
    ),
    HttpApiEndpoint.delete('unsuppress', '/apps/:app/email/suppressed/:address', {
      params: { ...app, address: Schema.String },
      query: stageQuery,
      success: HttpApiSchema.NoContent,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Unsuppress an address',
        description: 'Lets SES send to the address from this stage again.',
      }),
    ),
    HttpApiEndpoint.post('resumeEmail', '/apps/:app/email/resume', {
      params: app,
      query: stageQuery,
      success: EmailSending,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Resume sending email',
        description:
          'Lifts a pause by the reputation policy or by hand and answers the sending state (the current one when nothing paused it). 409 `paused_by_aws` when AWS paused it, which only AWS Support can lift.',
      }),
    ),
    HttpApiEndpoint.post('redrive', '/apps/:app/dead-letters/redrive', {
      params: app,
      query: stageQuery,
      payload: DeadLetterAction,
      success: DeadLetterActionResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Redrive dead letters',
        description:
          'Runs the dead letters `ids` names, or all of them, again from their first attempt, on the function their handler runs in now, and answers how many. Letters whose handler is gone stay. 404 when nothing is deployed; 409 `redrive_failed` when AWS refuses.',
      }),
    ),
    HttpApiEndpoint.post('discard', '/apps/:app/dead-letters/discard', {
      params: app,
      query: stageQuery,
      payload: DeadLetterAction,
      success: DeadLetterActionResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Discard dead letters',
        description:
          'Deletes the dead letters `ids` names, or all of them, and answers how many. 409 `discard_failed` when AWS refuses.',
      }),
    ),
  )
  .middleware(Authenticated) {}

export class AnalyticsApi extends HttpApiGroup.make('analytics')
  .annotateMerge(
    OpenApi.annotations({
      description:
        'Browser analytics of stages that turn on `analytics`. Members only, for the apps they own (admins: every app); `?stage=` defaults to `prod`. Unfiltered numbers come from rollups (`source: rollups`). Filters (`?f=`, JSON `AnalyticsFilters`), funnels, retention and sessions run Logs Insights (`source: insights`), which samples sessions when a query would pass its 10,000 rows and says so in `sampled` (the share kept, 0 to 1).',
    }),
  )
  .add(
    HttpApiEndpoint.get('summary', '/apps/:app/analytics', {
      params: app,
      query: { ...rangeQuery, f: Schema.optional(Schema.fromJsonString(AnalyticsFilters)) },
      success: AnalyticsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get the analytics summary',
        description:
          'Totals and a series over the range (default the last 24 hours, `?res=` as for `series`), the totals of the same length of time just before it, and visitors with a page view in the last 5 minutes.',
      }),
    ),
    HttpApiEndpoint.get('breakdown', '/apps/:app/analytics/breakdown', {
      params: app,
      query: {
        ...rangeQuery,
        by: AnalyticsDimension,
        f: Schema.optional(Schema.fromJsonString(AnalyticsFilters)),
        limit,
      },
      success: BreakdownResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Break down analytics by a dimension',
        description:
          'Rows per value of `?by=` over the range (default the last 24 hours). `?limit=` defaults to 50, at most 500.',
      }),
    ),
    HttpApiEndpoint.get('vitals', '/apps/:app/vitals', {
      params: app,
      query: { ...rangeQuery, f: Schema.optional(Schema.fromJsonString(AnalyticsFilters)) },
      success: VitalsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get web vitals',
        description:
          "The web vitals' p75s over the range (default the last 24 hours) in a series and by page and device. `?f=` may only filter by `page`, `country`, `device`, `browser` and `os`.",
      }),
    ),
    HttpApiEndpoint.get('vitalElements', '/apps/:app/vitals/elements', {
      params: app,
      query: { ...rangeQuery, vital: Schema.Literals(['lcp', 'inp', 'cls']), limit },
      success: VitalElementsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List the elements behind poor vitals',
        description:
          'The elements and interactions behind poor values of `?vital=` (`lcp`, `inp` or `cls`) over the range (default the last 24 hours), from Logs Insights. `?limit=` defaults to 20, at most 100.',
      }),
    ),
    HttpApiEndpoint.get('events', '/apps/:app/events', {
      params: app,
      query: rangeQuery,
      success: EventsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List events',
        description:
          "Each event's count over the range (default the last 24 hours) and in the same length of time before it, with a series. Events the live deployment declares are listed even when nothing sent them.",
      }),
    ),
    HttpApiEndpoint.get('eventPropNames', '/apps/:app/events/:name/prop-names', {
      params: { ...app, name: Schema.String },
      query: rangeQuery,
      success: EventPropNamesResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: "List an event's props",
        description:
          "The props the event's latest lines carry, most often first, with how many carried each (Logs Insights). The range defaults to the last 7 days.",
      }),
    ),
    HttpApiEndpoint.get('eventProps', '/apps/:app/events/:name/props', {
      params: { ...app, name: Schema.String },
      query: { ...rangeQuery, prop: Schema.String, limit },
      success: EventPropsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Break down an event by a prop',
        description:
          "The event's counts by the values of its prop `?prop=` (Logs Insights). The range defaults to the last 7 days; `?limit=` defaults to 20, at most 100.",
      }),
    ),
    HttpApiEndpoint.post('funnel', '/apps/:app/funnel', {
      params: app,
      payload: FunnelRequest,
      success: FunnelResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Run a funnel',
        description:
          "How many reached each step in order over the range (default the last 7 days): sessions with `within: session`, otherwise signed-in users, each step within that long of the first. Without `steps`, the stage's first funnel from its declared events, whose steps the answer names; none when it declares none.",
      }),
    ),
    HttpApiEndpoint.get('retention', '/apps/:app/retention', {
      params: app,
      query: {
        ...rangeQuery,
        period: Schema.optional(RetentionPeriod),
        start: Schema.optional(Schema.fromJsonString(AnalyticsStep)),
        return: Schema.optional(Schema.fromJsonString(AnalyticsStep)),
      },
      success: RetentionResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get retention',
        description:
          "Signed-in users' cohorts by when they first did `?start=`, and how many came back to do `?return=` in each later period (both JSON `AnalyticsStep`, by default any page view). `?period=` is `week` (default, over the last 8 weeks) or `day` (the last 14 days).",
      }),
    ),
    HttpApiEndpoint.get('sessions', '/apps/:app/sessions', {
      params: app,
      query: { ...rangeQuery, f: Schema.optional(Schema.fromJsonString(SessionFilters)), limit },
      success: SessionsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List sessions',
        description:
          'Sessions in the range (default the last 24 hours), newest first. `?f=` takes JSON `SessionFilters`; `?limit=` defaults to 50, at most 100.',
      }),
    ),
    HttpApiEndpoint.get('session', '/apps/:app/sessions/:sid', {
      params: { ...app, sid: Schema.String },
      query: rangeQuery,
      success: SessionResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get a session',
        description:
          "A session's timeline: the browser's lines and the server's requests that carried its id, in order. The range (default the last 24 hours) must cover the session.",
      }),
    ),
    HttpApiEndpoint.get('replay', '/apps/:app/sessions/:sid/replay', {
      params: { ...app, sid: Schema.String },
      query: rangeQuery,
      success: ReplayResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get a session replay',
        description:
          "A recorded session's replay chunks, each with a download URL that works for an hour. The range (default the last 24 hours) must cover the session's start.",
      }),
    ),
  )
  .middleware(Authenticated) {}

export class FlagsApi extends HttpApiGroup.make('flags')
  .annotateMerge(
    OpenApi.annotations({
      description:
        "Feature flags' rules per stage, and experiments on them. Members only, for the apps they own (admins: every app); `?stage=` defaults to `prod`. A change reaches servers and browsers within 30 seconds, without a deploy.",
    }),
  )
  .add(
    HttpApiEndpoint.get('list', '/apps/:app/flags', {
      params: app,
      query: stageQuery,
      success: FlagsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List flags',
        description:
          'Every flag the live deployment declares or that has rules, by name: its rules (a declared flag nobody has set has its defaults) and its exposures per variant over the last 24 hours.',
      }),
    ),
    HttpApiEndpoint.patch('update', '/apps/:app/flags/:flag', {
      params: { ...app, flag: Schema.String },
      query: stageQuery,
      payload: UpdateFlagRequest,
      success: FlagSummary,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Update a flag',
        description:
          "Changes the flag's rules; fields left out keep their value. 409 `experiment_running` for a change a running experiment doesn't allow, `changed` when the flag changed meanwhile (read it again and retry).",
      }),
    ),
    HttpApiEndpoint.delete('remove', '/apps/:app/flags/:flag', {
      params: { ...app, flag: Schema.String },
      query: stageQuery,
      success: Schema.Void,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Delete a flag',
        description:
          'Deletes the rules of a flag the live deployment no longer declares, and stops an experiment running on it. 409 `declared` while the live deployment still declares it.',
      }),
    ),
    HttpApiEndpoint.get('experiments', '/apps/:app/experiments', {
      params: app,
      query: stageQuery,
      success: ExperimentsResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'List experiments',
        description:
          "The stage's experiments. A running one comes with its results as of this read, unless they couldn't be read.",
      }),
    ),
    HttpApiEndpoint.post('startExperiment', '/apps/:app/flags/:flag/experiment', {
      params: { ...app, flag: Schema.String },
      query: stageQuery,
      payload: StartExperimentRequest,
      success: Experiment,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Start an experiment',
        description:
          "Splits the flag's variants and measures `goal`. 409 `undeclared` when the live deployment doesn't declare the flag, `experiment_running` when one already runs on it.",
      }),
    ),
    HttpApiEndpoint.post('stopExperiment', '/apps/:app/experiments/:id/stop', {
      params: { ...app, id: Schema.String },
      query: stageQuery,
      payload: StopExperimentRequest,
      success: Experiment,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Stop an experiment',
        description:
          'With `ship`, serves that variant to everyone; without it, turns the flag off. 409 `stopped` when the experiment has already stopped.',
      }),
    ),
    HttpApiEndpoint.get('experiment', '/apps/:app/experiments/:id', {
      params: { ...app, id: Schema.String },
      query: stageQuery,
      success: ExperimentResults,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get experiment results',
        description:
          'Exposures and conversions per variant from its start until it stopped, or until now while it runs (Logs Insights).',
      }),
    ),
  )
  .middleware(Authenticated) {}

export class AdminApi extends HttpApiGroup.make('admin')
  .annotateMerge(
    OpenApi.annotations({
      description: 'The whole platform, for platform admins; anyone else gets 403 `admins_only`.',
    }),
  )
  .add(
    HttpApiEndpoint.get('overview', '/admin/overview', {
      success: AdminOverview,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get the platform overview',
        description:
          'Members and limits from platform.config.ts, how many apps, live stages and previews there are, the apps with a stage that is down, and the cost of the whole platform and of what no app owns.',
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get('edge', '/admin/edge', {
      query: timeQuery,
      success: EdgeFloorResponse,
      error: errors,
    }).annotateMerge(
      OpenApi.annotations({
        summary: 'Get the edge request floor',
        description:
          "The edge's per-client request floor, which turns on while the whole edge is busy: whether it's on, blocked and allowed requests over the range (default the last 24 hours), and a sample of recently blocked ones.",
      }),
    ),
  )
  .middleware(Authenticated) {}

export class PlatformApi extends HttpApi.make('platform')
  .add(SessionApi)
  .add(PublicApi)
  .add(AppsApi)
  .add(StagesApi)
  .add(DeploymentsApi)
  .add(ObserveApi)
  .add(AlertsApi)
  .add(ManageApi)
  .add(AnalyticsApi)
  .add(FlagsApi)
  .add(AdminApi)
  .prefix('/v1')
  // After every group: `middleware` only reaches the endpoints added so far.
  .middleware(RequestValidation) {}
