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
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema } from 'effect/http-api';
import { ActivityGroup, ActivityResponse } from './activity.ts';
import {
  AnalyticsDimension,
  AnalyticsFilters,
  AnalyticsResponse,
  AnalyticsStep,
  BreakdownResponse,
  EventPropNamesResponse,
  EventPropsResponse,
  EventSeriesResponse,
  EventsResponse,
  EventUsersResponse,
  EventWhere,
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
  VitalName,
  VitalsResponse,
  VitalVisitsResponse,
} from './analytics-api.ts';
import {
  AppDeleting,
  AccessToken,
  AdminOverview,
  ApiErrorBody,
  AppAccess,
  AppRecord,
  AppSummary,
  Board,
  CliLoginRequest,
  CliLoginResponse,
  CostResponse,
  CreateAccessTokenRequest,
  CreateAppRequest,
  CreateDeploymentRequest,
  CreateOrgRequest,
  CreateDeploymentResponse,
  CronRunResponse,
  InvokeJobRequest,
  InvokeJobResponse,
  DeadLetterAction,
  DeadLetterActionResponse,
  DeadLettersResponse,
  CustomMetricsResponse,
  DataCollections,
  DataPage,
  DataQueryRequest,
  DataQueryResponse,
  DataWriteRequest,
  DataWriteResponse,
  DeploymentImpact,
  DeploymentRecord,
  DomainsResponse,
  EmailBodyResponse,
  EmailDomainResponse,
  EmailEventType,
  SentEmailsResponse,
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
  OrgRecord,
  PlatformMember,
  PublicAppsResponse,
  PutSecretRequest,
  QueueStats,
  RealtimeMessage,
  RealtimePublishRequest,
  RealtimeStatsResponse,
  type RepoVisibility,
  RollbackRequest,
  RollbackResponse,
  RouteStats,
  SaveBoardRequest,
  SecretsResponse,
  SendJobRequest,
  SendJobResponse,
  SeriesResponse,
  SetAppAccessRequest,
  SetOrgMemberRequest,
  StageDestroyed,
  StageDestroying,
  StageRecord,
  StorageDeleteRequest,
  StoredObject,
  StorageResponse,
  StorageUploadedRequest,
  StorageUploadRequest,
  StorageUploadResponse,
  StorageUsageResponse,
  SuppressedAddress,
  SuppressedResponse,
  SuppressRequest,
  TraceResponse,
  TracesResponse,
  UpdateAppRequest,
  UpdateOrgRequest,
  UptimePoint,
  UrlResponse,
} from './api.ts';
import type { MemberRole } from './config.ts';
import {
  ALERT_WINDOWS,
  AlertCondition,
  AlertHistoryResponse,
  AlertRule,
  AlertRuleInput,
  LogFilters,
  QUERY_RESOLUTION_MS,
  QueryResolution,
  SeriesQuery,
  TraceFilters,
} from './explore.ts';
import { IssueDetail, IssuesResponse, UpdateIssueRequest } from './issues.ts';
import { APP_NAME_PATTERN, validateAppName, validateStageName } from './naming.ts';
import { UsesResponse } from './uses.ts';

// ---------------------------------------------------------------------------
// Errors: one class per status, each encoded as `{ error: { code, message } }`
// ---------------------------------------------------------------------------

type ErrorFields = {
  readonly code: string;
  readonly message: string;
  readonly current?: unknown;
  readonly gone?: unknown;
};

/** The wire schema for an error class: its fields nested under `error`, answered with `status`. */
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
      // The class decodes the code: one it doesn't name is a body this API never answers.
      decode: SchemaGetter.transform((body) => ({ _tag: tag, ...body.error })),
      encode: SchemaGetter.transform(({ code, message, current, gone }) => ({
        error: {
          code,
          message,
          ...(current === undefined ? {} : { current }),
          ...(gone === undefined ? {} : { gone }),
        },
      })),
    }),
    HttpApiSchema.status(status),
  );

/** 400: `bad_request` (also every request that fails its schema), and for orgs `invalid_name` and `not_a_platform_member`. */
export class BadRequest extends Schema.TaggedError<BadRequest, { readonly brand: unique symbol }>()(
  'BadRequest',
  {
    code: Schema.Literals(['bad_request', 'invalid_name', 'not_a_platform_member', 'payload_too_large']),
    message: Schema.String,
  },
) {
  static readonly of = (message: string) => new BadRequest({ code: 'bad_request', message });
}

/** 401 `unauthenticated`: no or invalid credentials. */
export class Unauthenticated extends Schema.TaggedError<Unauthenticated, { readonly brand: unique symbol }>()(
  'Unauthenticated',
  { code: Schema.Literal('unauthenticated'), message: Schema.String },
) {
  static readonly of = (message: string) => new Unauthenticated({ code: 'unauthenticated', message });
}

/**
 * 403: `forbidden`, `members_only`, `admins_only`, `not_a_member`, `csrf`, `admin_owner_required`,
 * `console` (the console's own access), `platform_owned` (the vault, which only the platform's own
 * deploy changes), and for orgs `owners_only`, `reserved` (another member's personal org name) and
 * `not_in_org`.
 */
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  'Forbidden',
  {
    code: Schema.Literals([
      'forbidden',
      'members_only',
      'admins_only',
      'not_a_member',
      'csrf',
      'admin_owner_required',
      'console',
      'platform_owned',
      'owners_only',
      'reserved',
      'not_in_org',
    ]),
    message: Schema.String,
  },
) {}

/** 404 `not_found`, and for orgs `not_an_org_member`. */
export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()('NotFound', {
  code: Schema.Literals(['not_found', 'not_an_org_member']),
  message: Schema.String,
}) {
  static readonly of = (what: string) => new NotFound({ code: 'not_found', message: `${what} not found` });
}

/**
 * 409: `exists`, `dns_conflict`, `has_stages`, `has_apps`, `last_owner`, `changed`, `already_started`,
 * `rollback_failed`, `redrive_failed`, `discard_failed`, `paused_by_aws`, `not_protected` (an
 * access token for an open stage), for flags `declared`, `undeclared`, `experiment_running` and
 * `stopped`, and `demo` (what the demo API doesn't do). A document write's `changed` and `exists`
 * carry `current`: the documents in the way as they are now (`DataDocument[]`), and `gone`: the keys
 * of those deleted since (`DocumentKey[]`).
 */
export class Conflict extends Schema.TaggedError<Conflict, { readonly brand: unique symbol }>()('Conflict', {
  code: Schema.Literals([
    'exists',
    'dns_conflict',
    'has_stages',
    'has_apps',
    'last_owner',
    'changed',
    'already_started',
    'rollback_failed',
    'redrive_failed',
    'discard_failed',
    'paused_by_aws',
    'not_protected',
    'declared',
    'undeclared',
    'experiment_running',
    'stopped',
    'demo',
  ]),
  message: Schema.String,
  current: Schema.optional(Schema.Unknown),
  gone: Schema.optional(Schema.Unknown),
}) {}

/** 422 `invalid_manifest`: the deployment's `plat.config.ts` doesn't validate. */
export class InvalidManifest extends Schema.TaggedError<InvalidManifest, { readonly brand: unique symbol }>()(
  'InvalidManifest',
  { code: Schema.Literal('invalid_manifest'), message: Schema.String },
) {
  static readonly of = (message: string) => new InvalidManifest({ code: 'invalid_manifest', message });
}

/** 429 `limit`: an app or stage limit from `platform.config.ts`. */
export class LimitReached extends Schema.TaggedError<LimitReached, { readonly brand: unique symbol }>()(
  'LimitReached',
  { code: Schema.Literal('limit'), message: Schema.String },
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
 * Groups and endpoints for members or admins add `MemberOnly` or `AdminOnly`.
 */
export class Authenticated extends HttpApiMiddleware.Service<Authenticated, { provides: CurrentPrincipal }>()(
  '@ericminassian/platform-core/Authenticated',
  { error: [UnauthenticatedError, ForbiddenError] },
) {}

/** The caller of an endpoint behind `MemberOnly` or `AdminOnly`: a platform member, not a CI run. */
export class CurrentMember extends Context.Service<CurrentMember, MemberPrincipal>()(
  '@ericminassian/platform-core/CurrentMember',
) {}

/**
 * Refuses CI runs (403 `members_only`), and provides `CurrentMember`. Added
 * before `Authenticated`: middleware added later runs first, and that one
 * provides the principal this reads.
 */
export class MemberOnly extends HttpApiMiddleware.Service<
  MemberOnly,
  { requires: CurrentPrincipal; provides: CurrentMember }
>()('@ericminassian/platform-core/MemberOnly', { error: ForbiddenError }) {}

/** Refuses anyone but platform admins (403 `members_only` or `admins_only`), and provides `CurrentMember`. */
export class AdminOnly extends HttpApiMiddleware.Service<
  AdminOnly,
  { requires: CurrentPrincipal; provides: CurrentMember }
>()('@ericminassian/platform-core/AdminOnly', { error: ForbiddenError }) {}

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

/**
 * An app's name in a path (`naming.ts`); a malformed one is a 400 that says
 * why. Reserved names pass: the platform's own app has one, and only creating
 * an app refuses them. Branded, so a client builds one through this check
 * (`AppName.make`, or decoding) rather than passing any string.
 */
export const AppName = Schema.String.check(
  Schema.makeFilter((s: string) =>
    APP_NAME_PATTERN.test(s) ? undefined : (validateAppName(s) ?? undefined),
  ),
).pipe(Schema.brand('AppName'));
export type AppName = typeof AppName.Type;

/** A stage's name in a path or `?stage=` (`naming.ts`); a malformed one is a 400 that says why. */
export const StageName = Schema.String.check(
  Schema.makeFilter((s: string) => validateStageName(s) ?? undefined),
).pipe(Schema.brand('StageName'));
export type StageName = typeof StageName.Type;

/** A stage's log streams: its server's, its worker's, and its browsers'. */
export const STAGE_STREAMS = ['web', 'worker', 'browser'] as const;
export const StageStream = Schema.Literals(STAGE_STREAMS);
export type StageStream = typeof StageStream.Type;

/** `?stream=`: one of `STAGE_STREAMS`. */
const StreamParam = Schema.String.pipe(
  Schema.refine(Schema.is(StageStream), {
    message: `stream must be ${STAGE_STREAMS.slice(0, -1).join(', ')} or ${STAGE_STREAMS.at(-1)}`,
  }),
);

/** `?res=`: one of the explorer's resolutions (`QUERY_RESOLUTION_MS`). */
const ResParam = Schema.String.pipe(
  Schema.refine(Schema.is(QueryResolution), {
    message: `res is one of ${Object.keys(QUERY_RESOLUTION_MS).join(', ')}`,
  }),
);

/** `?over=`: the minutes an alert rule's window covers. */
const OverParam = Schema.FiniteFromString.pipe(
  Schema.decodeTo(
    AlertCondition.fields.minutes.annotate({ message: `over is one of ${ALERT_WINDOWS.join(', ')}` }),
  ),
);

/**
 * `?partition=`: a value for every field of a collection's partition key, as URL-encoded pairs
 * (`userId=u1&kind=a`). They're flat: a field's name may have a dot or a bracket in it.
 */
const PartitionParam = Schema.String.check(
  Schema.makeFilter((pairs) => {
    const fields = [...new URLSearchParams(pairs).keys()];
    const twice = fields.find((f, i) => fields.indexOf(f) !== i);
    return twice === undefined ? undefined : `partition has more than one value for ${twice}`;
  }),
).pipe(
  Schema.decodeTo(Schema.Record(Schema.String, Schema.String), {
    decode: SchemaGetter.transform((pairs) => Object.fromEntries(new URLSearchParams(pairs))),
    encode: SchemaGetter.transform((values) => new URLSearchParams(values).toString()),
  }),
);

const app = { app: AppName };
const appStage = { app: AppName, stage: StageName };
/** `?stage=` defaults to prod. */
const stageQuery = { stage: Schema.optional(StageName) };
/** `?range=<n>m|<n>h|<n>d` (default 24h) or `?from=&to=` (epoch ms or ISO), and `?res=` (`ResParam`). */
const timeQuery = {
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  range: Schema.optional(Schema.String),
  res: Schema.optional(ResParam),
};
const rangeQuery = { ...stageQuery, ...timeQuery };
const limit = Schema.optional(Schema.Int);

export class SessionApi extends HttpApiGroup.make('session').add(
  /** Exchanges a GitHub token for a platform token (`plat login`). */
  HttpApiEndpoint.post('cliLogin', '/auth/cli', {
    payload: CliLoginRequest,
    success: CliLoginResponse,
    error: [UnauthenticatedError, ForbiddenError],
  }),
  HttpApiEndpoint.get('me', '/me', { success: MeResponse }).middleware(MemberOnly).middleware(Authenticated),
) {}

/**
 * What anyone may read, without signing in: the public directory. Pages on
 * any site may fetch it from the browser (`Access-Control-Allow-Origin: *`;
 * it carries no credentials), and the router caches it
 * (`PUBLIC_CACHE_CONTROL`), so readers rarely wake the control plane.
 */
export class PublicApi extends HttpApiGroup.make('public').add(
  HttpApiEndpoint.get('apps', '/public/apps', { success: PublicAppsResponse }),
) {}

/**
 * How long browsers and the router keep the public directory: a page that
 * fetches it live is a few minutes behind at most, and the control plane
 * answers each edge location at most every five minutes. Past that the edge
 * still answers at once with what it has while it fetches a fresh copy
 * (`stale-while-revalidate`), so a visitor never waits on the directory
 * being built or on the control plane's cold start, and keeps answering for
 * a day if the control plane fails (`stale-if-error`). Browsers would apply
 * the same day to their own copy, so the site fetches with `no-cache`.
 */
export const PUBLIC_CACHE_CONTROL =
  'public, max-age=60, s-maxage=300, stale-while-revalidate=86400, stale-if-error=86400';

export class AppsApi extends HttpApiGroup.make('apps')
  .add(
    HttpApiEndpoint.get('list', '/apps', { success: Schema.Array(AppSummary) }),
    HttpApiEndpoint.post('create', '/apps', {
      payload: CreateAppRequest,
      success: AppRecord.pipe(HttpApiSchema.status(201)),
      error: [NotFoundError, ConflictError, LimitReachedError],
    }),
    HttpApiEndpoint.get('get', '/apps/:app', { params: app, success: AppSummary, error: NotFoundError }),
    HttpApiEndpoint.patch('update', '/apps/:app', {
      params: app,
      payload: UpdateAppRequest,
      success: AppRecord,
      error: [NotFoundError, ConflictError],
    }),
    /**
     * Who may open the app's stages (`AppAccess`). A change takes effect at the edge in seconds,
     * and ends everyone's access to its protected stages until they sign in again.
     */
    HttpApiEndpoint.put('setAccess', '/apps/:app/access', {
      params: app,
      payload: SetAppAccessRequest,
      success: AppAccess,
      error: NotFoundError,
    }),
    /** Gives the app's protected stages new keys, which ends every cookie and token; its policy stays. */
    HttpApiEndpoint.post('rotateAccess', '/apps/:app/access/rotate', {
      params: app,
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    /**
     * 204 when it's gone: it had no stage. With `?confirm=<app>`, 202 when it has some: they are being
     * destroyed, and it goes after the last of them (`AppRecord.deleting`). 409 `has_stages` without
     * it, and while one of them is being deployed.
     */
    HttpApiEndpoint.delete('remove', '/apps/:app', {
      params: app,
      query: { confirm: Schema.optional(Schema.String) },
      success: [AppDeleting.pipe(HttpApiSchema.status(202)), HttpApiSchema.NoContent],
      error: [NotFoundError, ConflictError],
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

const org = { org: Schema.String };
const orgMember = { org: Schema.String, github: Schema.String };

/**
 * Orgs: who manages which apps. Members see the orgs they belong to, admins
 * every org; the rules are in the control plane's authz.ts.
 */
export class OrgsApi extends HttpApiGroup.make('orgs')
  .add(
    /** The platform's members (`platform.config.ts`): who can be added to an org. */
    HttpApiEndpoint.get('members', '/members', { success: Schema.Array(PlatformMember) }),
    HttpApiEndpoint.get('list', '/orgs', { success: Schema.Array(OrgRecord) }),
    /** The caller becomes its owner. */
    HttpApiEndpoint.post('create', '/orgs', {
      payload: CreateOrgRequest,
      success: OrgRecord.pipe(HttpApiSchema.status(201)),
      error: [NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.get('get', '/orgs/:org', { params: org, success: OrgRecord, error: NotFoundError }),
    HttpApiEndpoint.patch('update', '/orgs/:org', {
      params: org,
      payload: UpdateOrgRequest,
      success: OrgRecord,
      error: [NotFoundError, ConflictError],
    }),
    /** Refused (409 `has_apps`) while any app belongs to it. */
    HttpApiEndpoint.delete('remove', '/orgs/:org', {
      params: org,
      success: HttpApiSchema.NoContent,
      error: [NotFoundError, ConflictError],
    }),
    /** Adds a platform member, or changes a member's role; 409 `last_owner` would leave no owner. */
    HttpApiEndpoint.put('setMember', '/orgs/:org/members/:github', {
      params: orgMember,
      payload: SetOrgMemberRequest,
      success: OrgRecord,
      error: [NotFoundError, ConflictError],
    }),
    /** An owner removes a member, or a member leaves; 409 `last_owner` would leave no owner. */
    HttpApiEndpoint.delete('removeMember', '/orgs/:org/members/:github', {
      params: orgMember,
      success: HttpApiSchema.NoContent,
      error: [NotFoundError, ConflictError],
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

export class StagesApi extends HttpApiGroup.make('stages')
  .add(
    HttpApiEndpoint.get('list', '/apps/:app/stages', {
      params: app,
      success: Schema.Array(StageRecord),
      error: NotFoundError,
    }).middleware(MemberOnly),
    /**
     * 202 while destroying; 200 when there was nothing left. Prod needs `?confirm=<app>`. 409 `demo`
     * from the demo API, which destroys nothing.
     */
    HttpApiEndpoint.delete('destroy', '/apps/:app/stages/:stage', {
      params: appStage,
      query: { confirm: Schema.optional(Schema.String) },
      success: [
        StageDestroying.pipe(HttpApiSchema.status(202)),
        StageDestroyed.pipe(HttpApiSchema.status(200)),
      ],
      error: [NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.post('rollback', '/apps/:app/stages/:stage/rollback', {
      params: appStage,
      /** No body rolls back to the previous deployment. */
      payload: [RollbackRequest, Schema.Null],
      success: RollbackResponse,
      error: [NotFoundError, ConflictError],
    }).middleware(MemberOnly),
    /**
     * The hosts that serve the app, each checked now: its certificate, its DNS, whether it reaches the edge.
     */
    HttpApiEndpoint.get('domains', '/apps/:app/domains', {
      params: app,
      success: DomainsResponse,
      error: NotFoundError,
    }).middleware(MemberOnly),
    /**
     * A protected stage's access cookie, for a script that can't sign in at the console
     * (`AccessToken`): for whoever may deploy the stage, CI runs included (their browser tests),
     * since what it serves is theirs to change anyway. 409 `not_protected` for a stage open to
     * anyone, and `changed` while the stage is taking a new key.
     */
    HttpApiEndpoint.post('createAccessToken', '/apps/:app/access/tokens', {
      params: app,
      query: stageQuery,
      payload: CreateAccessTokenRequest,
      success: AccessToken.pipe(HttpApiSchema.status(201)),
      error: [NotFoundError, ConflictError, ForbiddenError],
    }),
  )
  .middleware(Authenticated) {}

export class DeploymentsApi extends HttpApiGroup.make('deployments')
  .add(
    /** Newest first, without event logs or manifests. */
    HttpApiEndpoint.get('list', '/apps/:app/deployments', {
      params: app,
      query: { stage: Schema.optional(StageName), limit },
      success: Schema.Array(DeploymentRecord),
      error: NotFoundError,
    }).middleware(MemberOnly),
    /** Records the deployment and returns presigned upload forms; `start` runs it. */
    HttpApiEndpoint.post('create', '/apps/:app/deployments', {
      params: app,
      payload: CreateDeploymentRequest,
      success: CreateDeploymentResponse.pipe(HttpApiSchema.status(201)),
      error: [NotFoundError, InvalidManifestError, LimitReachedError],
    }),
    HttpApiEndpoint.get('get', '/deployments/:id', {
      params: { id: Schema.String },
      success: DeploymentRecord,
      error: NotFoundError,
    }),
    /** Its stage's requests, 5xx and p95 before and after it went live, and the errors first seen since. */
    HttpApiEndpoint.get('impact', '/deployments/:id/impact', {
      params: { id: Schema.String },
      success: DeploymentImpact,
      error: NotFoundError,
    }).middleware(MemberOnly),
    HttpApiEndpoint.post('start', '/deployments/:id/start', {
      params: { id: Schema.String },
      success: DeploymentRecord.pipe(HttpApiSchema.status(202)),
      error: [NotFoundError, ConflictError],
    }),
  )
  .middleware(Authenticated) {}

/** A live log line, or the error that ended the tail. */
export const TailEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal('line'), data: Schema.fromJsonString(LogLine) }),
  Schema.Struct({ event: Schema.Literal('error'), data: Schema.String }),
]);

/**
 * Listening to a channel: `listening` (its name) once what's published is heard, an event published
 * from then on, or the error that ended it.
 */
export const RealtimeTailEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal('listening'), data: Schema.String }),
  Schema.Struct({ event: Schema.Literal('message'), data: Schema.fromJsonString(RealtimeMessage) }),
  Schema.Struct({ event: Schema.Literal('error'), data: Schema.String }),
]);

export class ObserveApi extends HttpApiGroup.make('observe')
  .add(
    HttpApiEndpoint.get('metrics', '/apps/:app/metrics', {
      params: app,
      query: rangeQuery,
      success: MetricsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('routes', '/apps/:app/routes', {
      params: app,
      query: rangeQuery,
      success: Schema.Array(RouteStats),
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('jobs', '/apps/:app/jobs', {
      params: app,
      query: rangeQuery,
      success: JobsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('queues', '/apps/:app/queues', {
      params: app,
      query: stageQuery,
      success: Schema.Array(QueueStats),
      error: NotFoundError,
    }),
    /** The stage's dead-letter queue: every job that failed its last attempt. */
    HttpApiEndpoint.get('deadLetters', '/apps/:app/dead-letters', {
      params: app,
      query: stageQuery,
      success: DeadLettersResponse,
      error: NotFoundError,
    }),
    /** AppSync Events activity of the stage's channel namespace, from CloudWatch. */
    HttpApiEndpoint.get('realtime', '/apps/:app/realtime', {
      params: app,
      query: rangeQuery,
      success: RealtimeStatsResponse,
      error: NotFoundError,
    }),
    /**
     * The domain the stage sends from: whether SES takes mail from it, and its records as DNS answers them
     * now.
     */
    HttpApiEndpoint.get('emailDomain', '/apps/:app/email/domain', {
      params: app,
      query: stageQuery,
      success: EmailDomainResponse,
      error: NotFoundError,
    }),
    /** The stage's sender, SES sending status, today's usage, and SES counts for its tenant. */
    HttpApiEndpoint.get('email', '/apps/:app/email', {
      params: app,
      query: rangeQuery,
      success: EmailStatsResponse,
      error: NotFoundError,
    }),
    /** `Metrics.count`/`value` series per name, at 1h or 1d. */
    HttpApiEndpoint.get('customMetrics', '/apps/:app/custom-metrics', {
      params: app,
      query: rangeQuery,
      success: CustomMetricsResponse,
      error: NotFoundError,
    }),
    /** `RateLimits` checks per limit: allowed and denied, at 1h or 1d. */
    HttpApiEndpoint.get('limits', '/apps/:app/limits', {
      params: app,
      query: rangeQuery,
      success: LimitsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('errors', '/apps/:app/errors', {
      params: app,
      query: { ...stageQuery, status: Schema.optional(ErrorStatus) },
      success: Schema.Array(ErrorGroup),
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('uptime', '/apps/:app/uptime', {
      params: app,
      query: rangeQuery,
      success: Schema.Array(UptimePoint),
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('cost', '/apps/:app/cost', {
      params: app,
      query: { days: Schema.optional(Schema.Int) },
      success: CostResponse,
      error: NotFoundError,
    }),
    /** Log search, newest first; `next` (an answer's `nextToken`) continues one with the same query. */
    HttpApiEndpoint.get('logs', '/apps/:app/logs', {
      params: app,
      query: {
        ...rangeQuery,
        q: Schema.optional(Schema.String),
        stream: Schema.optional(StreamParam),
        /** Structured filters as JSON (`LogFilters`); any of them runs the search on Logs Insights. */
        f: Schema.optional(Schema.fromJsonString(LogFilters)),
        limit,
        next: Schema.optional(Schema.String),
        /** Leaves the Lambda runtime's own records out. */
        hideRuntime: Schema.optional(Schema.Literal('1')),
      },
      success: LogsResponse,
      error: NotFoundError,
    }),
    /**
     * Server-sent events: `line` (a `LogLine` as JSON) as logs arrive, `error` if
     * the tail fails. A comment every 20 s keeps the connection open: CloudFront
     * drops origin connections that stay idle.
     */
    HttpApiEndpoint.get('tail', '/apps/:app/logs/tail', {
      params: app,
      query: {
        ...stageQuery,
        q: Schema.optional(Schema.String),
        stream: Schema.optional(StreamParam),
        /** Structured filters as JSON (`LogFilters`), applied to the live lines. */
        f: Schema.optional(Schema.fromJsonString(LogFilters)),
      },
      success: HttpApiSchema.StreamSse({ events: TailEvent, keepAlive: '20 seconds' }),
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('trace', '/apps/:app/traces/:trace', {
      params: { ...app, trace: Schema.String },
      query: rangeQuery,
      success: TraceResponse,
      error: NotFoundError,
    }),
    /**
     * What called what over the range (`uses.ts`): the map, and who reads and writes each resource.
     * With `node` (`collection:items`), only the calls from and to it, and those to it over time;
     * with `caller` too (`queue:refresh`), only that part's over time.
     */
    HttpApiEndpoint.get('uses', '/apps/:app/uses', {
      params: app,
      query: { ...rangeQuery, node: Schema.optional(Schema.String), caller: Schema.optional(Schema.String) },
      success: UsesResponse,
      error: NotFoundError,
    }),
    /** The app's charts: the ones saved for it, else the platform's choice for what `?stage=` declares. */
    HttpApiEndpoint.get('board', '/apps/:app/board', {
      params: app,
      query: stageQuery,
      success: Board,
      error: NotFoundError,
    }),
    HttpApiEndpoint.put('saveBoard', '/apps/:app/board', {
      params: app,
      payload: SaveBoardRequest,
      success: Board,
      error: [NotFoundError, ConflictError],
    }),
    /**
     * Server-sent events: `message` for each event published on `?channel=` (a channel, or a declared
     * `prefix/*` pattern) from now on, `error` if listening fails. Kept open as `tail` is.
     */
    HttpApiEndpoint.get('realtimeTail', '/apps/:app/realtime/tail', {
      params: app,
      query: { ...stageQuery, channel: Schema.String },
      success: HttpApiSchema.StreamSse({ events: RealtimeTailEvent, keepAlive: '20 seconds' }),
      error: NotFoundError,
    }),
    /**
     * The explorer's query (`SeriesQuery`, as JSON in `q`) over the range. `res`
     * may also be `5m`, `10m`, `15m` or `30m` (sums of minute rollups); by
     * default about 150 buckets. With `over`, the query as an alert rule with
     * a window of that many minutes checks it: a value for each minute of a
     * range of 24 hours or less, `res` and `groupBy` ignored.
     */
    HttpApiEndpoint.get('series', '/apps/:app/series', {
      params: app,
      query: { ...rangeQuery, over: Schema.optional(OverParam), q: Schema.fromJsonString(SeriesQuery) },
      success: SeriesResponse,
      error: NotFoundError,
    }),
    /**
     * Requests, jobs and page views that started traces, newest first. `q` finds text in their
     * names, their traces' ids, and what a job was given or said.
     */
    HttpApiEndpoint.get('traces', '/apps/:app/traces', {
      params: app,
      query: {
        ...rangeQuery,
        q: Schema.optional(Schema.String),
        f: Schema.optional(Schema.fromJsonString(TraceFilters)),
        limit,
      },
      success: TracesResponse,
      error: NotFoundError,
    }),
    /**
     * Lines per bucket by level and the commonest field values, for the same search as `logs` (Logs
     * Insights). `res` asks for wider buckets than the range's own (a page's charts' size).
     */
    HttpApiEndpoint.get('logStats', '/apps/:app/logs/stats', {
      params: app,
      query: {
        ...rangeQuery,
        q: Schema.optional(Schema.String),
        stream: Schema.optional(StreamParam),
        f: Schema.optional(Schema.fromJsonString(LogFilters)),
      },
      success: LogStatsResponse,
      error: NotFoundError,
    }),
    /** The lines just before and after one line (`ts`, epoch ms) of one stream. */
    HttpApiEndpoint.get('logContext', '/apps/:app/logs/context', {
      params: app,
      query: {
        ...stageQuery,
        stream: StreamParam,
        ts: Schema.String,
        before: limit,
        after: limit,
      },
      success: LogContextResponse,
      error: NotFoundError,
    }),
    /** Runs a Logs Insights query on the stage's log groups and waits for it (up to 25 s). */
    HttpApiEndpoint.post('insights', '/apps/:app/insights', {
      params: app,
      payload: InsightsRequest,
      success: InsightsResponse,
      error: NotFoundError,
    }),
    /** An error group's events over the range (Logs Insights). */
    HttpApiEndpoint.get('errorOccurrences', '/apps/:app/errors/:fingerprint/occurrences', {
      params: { ...app, fingerprint: Schema.String },
      query: rangeQuery,
      success: ErrorOccurrencesResponse,
      error: NotFoundError,
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

/** What needs attention (`issues.ts`), and what changed and who changed it (`activity.ts`). */
export class ChangesApi extends HttpApiGroup.make('changes')
  .add(
    /** Every stage's issues, or `?stage=`'s: firing first, then by when each was last seen. */
    HttpApiEndpoint.get('issues', '/apps/:app/issues', {
      params: app,
      query: {
        stage: Schema.optional(StageName),
        /** Default `open`: firing, open and muted. `closed`: resolved error groups. */
        status: Schema.optional(Schema.Literals(['open', 'closed'])),
      },
      success: IssuesResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('issue', '/apps/:app/issues/:id', {
      params: { ...app, id: Schema.String },
      query: stageQuery,
      success: IssueDetail,
      error: NotFoundError,
    }),
    /** 409 `changed` for an action its kind or status doesn't take. */
    HttpApiEndpoint.patch('updateIssue', '/apps/:app/issues/:id', {
      params: { ...app, id: Schema.String },
      query: stageQuery,
      payload: UpdateIssueRequest,
      success: IssuesResponse,
      error: [NotFoundError, ConflictError],
    }),
    /** Every stage's changes, or `?stage=`'s, newest first. */
    HttpApiEndpoint.get('activity', '/apps/:app/activity', {
      params: app,
      query: {
        stage: Schema.optional(StageName),
        group: Schema.optional(ActivityGroup),
        actor: Schema.optional(Schema.String),
        /** What it changed: an exact target, or everything under one that ends in `/` (`items/`). */
        target: Schema.optional(Schema.String),
        cursor: Schema.optional(Schema.String),
        limit,
      },
      success: ActivityResponse,
      error: NotFoundError,
    }),
    /**
     * Puts back what one change replaced (`ActivityEvent.revert`): documents, a flag's rules or an
     * alert rule. 409 `changed` when they've changed again since, 429 when a rule put back would be
     * one more than an app may have. Answers with the new event.
     */
    HttpApiEndpoint.post('revertActivity', '/apps/:app/activity/:id/revert', {
      params: { ...app, id: Schema.String },
      success: ActivityResponse,
      error: [NotFoundError, ConflictError, LimitReachedError],
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

/** Alert rules on an app's stages, evaluated every minute by the control plane. */
export class AlertsApi extends HttpApiGroup.make('alerts')
  .add(
    /** Every stage's rules, or `?stage=`'s. */
    HttpApiEndpoint.get('list', '/apps/:app/alerts', {
      params: app,
      query: { stage: Schema.optional(StageName) },
      success: Schema.Array(AlertRule),
      error: NotFoundError,
    }),
    HttpApiEndpoint.post('create', '/apps/:app/alerts', {
      params: app,
      payload: AlertRuleInput,
      success: AlertRule.pipe(HttpApiSchema.status(201)),
      error: [NotFoundError, LimitReachedError],
    }),
    /** Replaces the rule's settings; a changed query or condition starts it over in `no_data`. */
    HttpApiEndpoint.put('update', '/apps/:app/alerts/:id', {
      params: { ...app, id: Schema.String },
      payload: AlertRuleInput,
      success: AlertRule,
      error: NotFoundError,
    }),
    HttpApiEndpoint.delete('remove', '/apps/:app/alerts/:id', {
      params: { ...app, id: Schema.String },
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    /** State changes of the app's rules (or `?stage=`'s) in the range, newest first. */
    HttpApiEndpoint.get('history', '/apps/:app/alerts/history', {
      params: app,
      query: { stage: Schema.optional(StageName), ...timeQuery },
      success: AlertHistoryResponse,
      error: NotFoundError,
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

/** `?scope=shared` targets the app-wide secret; otherwise the stage (`?stage=`, default prod). */
const secretQuery = { ...stageQuery, scope: Schema.optional(Schema.Literals(['shared', 'stage'])) };

export class ManageApi extends HttpApiGroup.make('manage')
  .add(
    HttpApiEndpoint.get('collections', '/apps/:app/data/collections', {
      params: app,
      query: stageQuery,
      success: DataCollections,
      error: NotFoundError,
    }),
    /** A page of a collection, or of one partition of it: `partition` is as `DataQueryRequest`'s. */
    HttpApiEndpoint.get('items', '/apps/:app/data/items', {
      params: app,
      query: {
        ...stageQuery,
        collection: Schema.String,
        partition: Schema.optional(PartitionParam),
        cursor: Schema.optional(Schema.String),
        limit,
      },
      success: DataPage,
      error: NotFoundError,
    }),
    HttpApiEndpoint.post('queryData', '/apps/:app/data/query', {
      params: app,
      query: stageQuery,
      payload: DataQueryRequest,
      success: DataQueryResponse,
      error: NotFoundError,
    }),
    /**
     * Inserts, changes and deletes documents of one collection, all or none, as the app would: keys,
     * indexes and expiry follow the collection's definition. 409 `changed` when a document no longer
     * holds what the caller saw, `exists` for an insert whose key is taken, and `undeclared` for a
     * collection whose definition isn't known.
     */
    HttpApiEndpoint.post('writeData', '/apps/:app/data/write', {
      params: app,
      query: stageQuery,
      payload: DataWriteRequest,
      success: DataWriteResponse,
      error: [NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.get('storage', '/apps/:app/storage', {
      params: app,
      query: {
        ...stageQuery,
        store: Schema.optional(Schema.String),
        prefix: Schema.optional(Schema.String),
        /** `1`: this level only, with the folders under it apart. */
        folders: Schema.optional(Schema.Literal('1')),
        /**
         * With `folders`: its files in this order, or those with this in their name; either reads the
         * folder whole. Without them a listing is in the order of the keys, read a page at a time.
         */
        sort: Schema.optional(Schema.Literals(['newest', 'largest'])),
        find: Schema.optional(Schema.String),
        /** `1`: with a link to each image small enough to draw. */
        links: Schema.optional(Schema.Literal('1')),
        /** `1`: with each file's type and what wrote it, which are asked of the files one by one. */
        details: Schema.optional(Schema.Literal('1')),
        cursor: Schema.optional(Schema.String),
      },
      success: StorageResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('storageUrl', '/apps/:app/storage/url', {
      params: app,
      query: {
        ...stageQuery,
        store: Schema.String,
        key: Schema.String,
        /** `1`: a link a browser saves the file from, rather than showing it. */
        download: Schema.optional(Schema.Literal('1')),
      },
      success: UrlResponse,
      error: NotFoundError,
    }),
    /** Every store's files and bytes, or `?store=`'s; `?prefix=` counts one folder of it. */
    HttpApiEndpoint.get('storageUsage', '/apps/:app/storage/usage', {
      params: app,
      query: {
        ...stageQuery,
        store: Schema.optional(Schema.String),
        prefix: Schema.optional(Schema.String),
      },
      success: StorageUsageResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('storageObject', '/apps/:app/storage/object', {
      params: app,
      query: { ...stageQuery, store: Schema.String, key: Schema.String },
      success: StoredObject,
      error: NotFoundError,
    }),
    HttpApiEndpoint.post('storageUpload', '/apps/:app/storage/upload', {
      params: app,
      query: stageQuery,
      payload: StorageUploadRequest,
      success: StorageUploadResponse,
      error: [NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.post('storageUploaded', '/apps/:app/storage/uploaded', {
      params: app,
      query: stageQuery,
      payload: StorageUploadedRequest,
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    HttpApiEndpoint.post('storageDelete', '/apps/:app/storage/delete', {
      params: app,
      query: stageQuery,
      payload: StorageDeleteRequest,
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('secrets', '/apps/:app/secrets', {
      params: app,
      query: stageQuery,
      success: SecretsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.put('putSecret', '/apps/:app/secrets/:name', {
      params: { ...app, name: Schema.String },
      query: secretQuery,
      payload: PutSecretRequest,
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    HttpApiEndpoint.delete('deleteSecret', '/apps/:app/secrets/:name', {
      params: { ...app, name: Schema.String },
      query: secretQuery,
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    HttpApiEndpoint.post('runCron', '/apps/:app/crons/:name/run', {
      params: { ...app, name: Schema.String },
      query: stageQuery,
      success: CronRunResponse.pipe(HttpApiSchema.status(202)),
      error: NotFoundError,
    }),
    /**
     * Runs the worker's `invoke[name]` handler with `payload`, asynchronously,
     * as `Jobs.invoke` does from app code: the same payload, to the same
     * function. An unknown name is the worker's to report (handlers live in
     * its code, not the manifest), as a failed run.
     */
    HttpApiEndpoint.post('invokeJob', '/apps/:app/jobs/:name/invoke', {
      params: { ...app, name: Schema.String },
      query: stageQuery,
      payload: InvokeJobRequest,
      success: InvokeJobResponse.pipe(HttpApiSchema.status(202)),
      error: [NotFoundError, ForbiddenError],
    }),
    /** Puts a message on a queue, as `Queue.send` does from app code. */
    HttpApiEndpoint.post('sendMessage', '/apps/:app/queues/:name/messages', {
      params: { ...app, name: Schema.String },
      query: stageQuery,
      payload: SendJobRequest,
      success: SendJobResponse.pipe(HttpApiSchema.status(202)),
      error: [NotFoundError, ForbiddenError],
    }),
    /** Publishes an event the worker handles, as `Events.publish` does from app code. */
    HttpApiEndpoint.post('publishEvent', '/apps/:app/events/:name/publish', {
      params: { ...app, name: Schema.String },
      query: stageQuery,
      payload: SendJobRequest,
      success: SendJobResponse.pipe(HttpApiSchema.status(202)),
      error: [NotFoundError, ForbiddenError],
    }),
    /** Publishes one event on a channel, to every browser subscribed to it. */
    HttpApiEndpoint.post('publishRealtime', '/apps/:app/realtime/publish', {
      params: app,
      query: stageQuery,
      payload: RealtimePublishRequest,
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    /** What the stage sent (`EMAIL_MESSAGE_DAYS`), newest first; `?to=` matches part of the address. */
    HttpApiEndpoint.get('emailMessages', '/apps/:app/email/messages', {
      params: app,
      query: {
        ...stageQuery,
        to: Schema.optional(Schema.String),
        status: Schema.optional(EmailEventType),
        cursor: Schema.optional(Schema.String),
        limit,
      },
      success: SentEmailsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('emailBody', '/apps/:app/email/messages/:id/body', {
      params: { ...app, id: Schema.String },
      query: stageQuery,
      success: EmailBodyResponse,
      error: NotFoundError,
    }),
    /** The stage's suppression list (its SES tenant's), in SES's order; `next` pages on. */
    HttpApiEndpoint.get('suppressed', '/apps/:app/email/suppressed', {
      params: app,
      query: { ...stageQuery, next: Schema.optional(Schema.String) },
      success: SuppressedResponse,
      error: NotFoundError,
    }),
    /** Puts an address on the list: SES no longer sends to it from this stage. */
    HttpApiEndpoint.post('suppress', '/apps/:app/email/suppressed', {
      params: app,
      query: stageQuery,
      payload: SuppressRequest,
      success: SuppressedAddress,
      error: NotFoundError,
    }),
    /** Lets SES send to `address` from this stage again. */
    HttpApiEndpoint.delete('unsuppress', '/apps/:app/email/suppressed/:address', {
      params: { ...app, address: Schema.String },
      query: stageQuery,
      success: HttpApiSchema.NoContent,
      error: NotFoundError,
    }),
    /** Stops the stage sending until someone resumes it: SES refuses what it sends meanwhile. */
    HttpApiEndpoint.post('pauseEmail', '/apps/:app/email/pause', {
      params: app,
      query: stageQuery,
      success: EmailSending,
      error: NotFoundError,
    }),
    /** Resumes sending after a pause by the reputation policy or by hand (not one by AWS). */
    HttpApiEndpoint.post('resumeEmail', '/apps/:app/email/resume', {
      params: app,
      query: stageQuery,
      success: EmailSending,
      error: [NotFoundError, ConflictError],
    }),
    /** Runs dead letters again from their first attempt, on the function their handler runs in now. */
    HttpApiEndpoint.post('redrive', '/apps/:app/dead-letters/redrive', {
      params: app,
      query: stageQuery,
      payload: DeadLetterAction,
      success: DeadLetterActionResponse,
      error: [NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.post('discard', '/apps/:app/dead-letters/discard', {
      params: app,
      query: stageQuery,
      payload: DeadLetterAction,
      success: DeadLetterActionResponse,
      error: [NotFoundError, ConflictError],
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

/**
 * Browser analytics of a stage with `analytics`. Filters (`f`, JSON
 * `AnalyticsFilters`) move a query from rollups to Logs Insights.
 */
export class AnalyticsApi extends HttpApiGroup.make('analytics')
  .add(
    HttpApiEndpoint.get('summary', '/apps/:app/analytics', {
      params: app,
      query: { ...rangeQuery, f: Schema.optional(Schema.fromJsonString(AnalyticsFilters)) },
      success: AnalyticsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('breakdown', '/apps/:app/analytics/breakdown', {
      params: app,
      query: {
        ...rangeQuery,
        by: AnalyticsDimension,
        f: Schema.optional(Schema.fromJsonString(AnalyticsFilters)),
        limit,
      },
      success: BreakdownResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('vitals', '/apps/:app/vitals', {
      params: app,
      query: { ...rangeQuery, f: Schema.optional(Schema.fromJsonString(AnalyticsFilters)) },
      success: VitalsResponse,
      error: NotFoundError,
    }),
    /** The elements and interactions behind poor values of `vital` (`lcp`, `inp` or `cls`). */
    HttpApiEndpoint.get('vitalElements', '/apps/:app/vitals/elements', {
      params: app,
      query: { ...rangeQuery, vital: Schema.Literals(['lcp', 'inp', 'cls']), limit },
      success: VitalElementsResponse,
      error: NotFoundError,
    }),
    /** A page's slowest visits by `vital`, each session once (Logs Insights). */
    HttpApiEndpoint.get('vitalVisits', '/apps/:app/vitals/visits', {
      params: app,
      query: {
        ...rangeQuery,
        vital: VitalName,
        route: Schema.String,
        f: Schema.optional(Schema.fromJsonString(AnalyticsFilters)),
        limit,
      },
      success: VitalVisitsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('events', '/apps/:app/events', {
      params: app,
      query: rangeQuery,
      success: EventsResponse,
      error: NotFoundError,
    }),
    /** How many did each event (Logs Insights: rollups count events, not who did them). */
    HttpApiEndpoint.get('eventUsers', '/apps/:app/event-users', {
      params: app,
      query: rangeQuery,
      success: EventUsersResponse,
      error: NotFoundError,
    }),
    /**
     * One event over time, with who did it, narrowed by a prop's value and split by a prop (Logs Insights).
     */
    HttpApiEndpoint.get('eventSeries', '/apps/:app/events/:name/series', {
      params: { ...app, name: Schema.String },
      query: {
        ...rangeQuery,
        by: Schema.optional(Schema.String),
        where: Schema.optional(Schema.fromJsonString(EventWhere)),
      },
      success: EventSeriesResponse,
      error: NotFoundError,
    }),
    /** The props one event's latest lines carry, with how many carried each (Logs Insights). */
    HttpApiEndpoint.get('eventPropNames', '/apps/:app/events/:name/prop-names', {
      params: { ...app, name: Schema.String },
      query: rangeQuery,
      success: EventPropNamesResponse,
      error: NotFoundError,
    }),
    /** One event's counts by the values of one of its props (Logs Insights). */
    HttpApiEndpoint.get('eventProps', '/apps/:app/events/:name/props', {
      params: { ...app, name: Schema.String },
      query: { ...rangeQuery, prop: Schema.String, limit },
      success: EventPropsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.post('funnel', '/apps/:app/funnel', {
      params: app,
      payload: FunnelRequest,
      success: FunnelResponse,
      error: NotFoundError,
    }),
    /** Signed-in users' cohorts by when they first did `start` (default: any page view), returning to do `return`. */
    HttpApiEndpoint.get('retention', '/apps/:app/retention', {
      params: app,
      query: {
        ...rangeQuery,
        period: Schema.optional(RetentionPeriod),
        start: Schema.optional(Schema.fromJsonString(AnalyticsStep)),
        return: Schema.optional(Schema.fromJsonString(AnalyticsStep)),
      },
      success: RetentionResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.get('sessions', '/apps/:app/sessions', {
      params: app,
      query: { ...rangeQuery, f: Schema.optional(Schema.fromJsonString(SessionFilters)), limit },
      success: SessionsResponse,
      error: NotFoundError,
    }),
    /** A session's timeline; the range must cover it. */
    HttpApiEndpoint.get('session', '/apps/:app/sessions/:sid', {
      params: { ...app, sid: Schema.String },
      query: rangeQuery,
      success: SessionResponse,
      error: NotFoundError,
    }),
    /** A recorded session's replay chunks; the range must cover its start. */
    HttpApiEndpoint.get('replay', '/apps/:app/sessions/:sid/replay', {
      params: { ...app, sid: Schema.String },
      query: rangeQuery,
      success: ReplayResponse,
      error: NotFoundError,
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

/** Feature flags' rules per stage, and experiments on them. Changes apply within `FLAGS_CACHE_MS`, no deploy. */
export class FlagsApi extends HttpApiGroup.make('flags')
  .add(
    HttpApiEndpoint.get('list', '/apps/:app/flags', {
      params: app,
      query: stageQuery,
      success: FlagsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.patch('update', '/apps/:app/flags/:flag', {
      params: { ...app, flag: Schema.String },
      query: stageQuery,
      payload: UpdateFlagRequest,
      success: FlagSummary,
      error: [NotFoundError, ConflictError],
    }),
    /** Deletes the rules of a flag the live deployment no longer declares. */
    HttpApiEndpoint.delete('remove', '/apps/:app/flags/:flag', {
      params: { ...app, flag: Schema.String },
      query: stageQuery,
      success: Schema.Void,
      error: [NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.get('experiments', '/apps/:app/experiments', {
      params: app,
      query: stageQuery,
      success: ExperimentsResponse,
      error: NotFoundError,
    }),
    HttpApiEndpoint.post('startExperiment', '/apps/:app/flags/:flag/experiment', {
      params: { ...app, flag: Schema.String },
      query: stageQuery,
      payload: StartExperimentRequest,
      success: Experiment,
      error: [NotFoundError, ConflictError],
    }),
    HttpApiEndpoint.post('stopExperiment', '/apps/:app/experiments/:id/stop', {
      params: { ...app, id: Schema.String },
      query: stageQuery,
      payload: StopExperimentRequest,
      success: Experiment,
      error: [NotFoundError, ConflictError],
    }),
    /** Exposures and conversions per variant since it started (Logs Insights). */
    HttpApiEndpoint.get('experiment', '/apps/:app/experiments/:id', {
      params: { ...app, id: Schema.String },
      query: stageQuery,
      success: ExperimentResults,
      error: NotFoundError,
    }),
  )
  .middleware(MemberOnly)
  .middleware(Authenticated) {}

export class AdminApi extends HttpApiGroup.make('admin')
  .add(HttpApiEndpoint.get('overview', '/admin/overview', { success: AdminOverview }))
  /** The edge's per-client request floor: on or off, blocked and allowed requests, recently blocked ones. */
  .add(
    HttpApiEndpoint.get('edge', '/admin/edge', {
      query: timeQuery,
      success: EdgeFloorResponse,
    }),
  )
  .middleware(AdminOnly)
  .middleware(Authenticated) {}

export class PlatformApi extends HttpApi.make('platform')
  .add(SessionApi)
  .add(PublicApi)
  .add(AppsApi)
  .add(OrgsApi)
  .add(StagesApi)
  .add(DeploymentsApi)
  .add(ObserveApi)
  .add(ChangesApi)
  .add(AlertsApi)
  .add(ManageApi)
  .add(AnalyticsApi)
  .add(FlagsApi)
  .add(AdminApi)
  .prefix('/v1')
  // After every group: `middleware` only reaches the endpoints added so far.
  .middleware(RequestValidation) {}
