/**
 * Control plane API records and payloads, as schemas: the control plane
 * encodes responses and decodes requests with them, the console and the CLI
 * read the same shapes. The endpoints themselves are `PlatformApi`
 * (`@ericminassian/platform-core/platform-api`). All routes live under `/v1`.
 *
 * Optional fields accept `undefined`, so a record built with spreads of
 * possibly-missing values encodes; JSON drops them either way.
 */
import { Schema, SchemaGetter } from 'effect';
import { ACCESS_EMAIL_PATTERN, ACCESS_PROTECT, ACCESS_TOKEN_MAX_SECONDS } from './access.ts';
import { CollectionDefinition } from './collections.ts';
import { MemberRole } from './config.ts';
import { MetricsView, QueryResolution } from './explore.ts';
import { ResolvedManifest, STAGE_FEATURES } from './manifest.ts';
import { Resolution, TelemetryEvent } from './telemetry.ts';
import { WEB_COMPUTE, WEB_COMPUTE_SETTINGS } from './web-compute.ts';

const optional = Schema.optional;

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** A GitHub repository's visibility, as its Actions OIDC tokens state it. */
export const RepoVisibility = Schema.Literals(['public', 'private', 'internal']);
export type RepoVisibility = typeof RepoVisibility.Type;

/**
 * Who may open an app's stages. `protect` picks the stages closed to everyone
 * else (`stageProtected`): none, every stage but prod, or all of them. Its
 * org's members and platform admins always get in; `members` and `emails`
 * let others in. Enforced at the edge for every path of the stage (files,
 * server, public stores) but `HEALTH_PATH` (access.ts).
 */
export const AppAccess = Schema.Struct({
  protect: Schema.Literals(ACCESS_PROTECT),
  /** Platform members beside the org's, by GitHub username; they sign in with GitHub. */
  members: Schema.Array(Schema.String),
  /**
   * Anyone else, by the verified address of their account on the shared user
   * pool (lowercase), or `@domain` for every address at a domain.
   */
  emails: Schema.Array(Schema.String),
});
export type AppAccess = typeof AppAccess.Type;

/** An app's access before anyone sets it: every stage open to anyone. */
export const OPEN_ACCESS: AppAccess = { protect: 'none', members: [], emails: [] };

export const AppRecord = Schema.Struct({
  name: Schema.String,
  /** GitHub `owner/name` allowed to deploy this app from CI. */
  repo: Schema.String,
  /**
   * The repo's visibility at its last CI deploy (absent before one): the
   * public directory links a public repo. Changing `repo` forgets it.
   */
  repoVisibility: optional(RepoVisibility),
  description: optional(Schema.String),
  /** The org it belongs to: the org's members manage it (`OrgRecord`). */
  org: Schema.String,
  /**
   * GitHub usernames who can manage the app: its org's members (admins can
   * manage everything). Read from the org, for clients from before orgs.
   */
  owners: Schema.Array(Schema.String),
  createdBy: Schema.String,
  createdAt: Schema.String,
  /**
   * An admin registered it under a name `reservedAppNames` holds or the root
   * zone answers elsewhere (`CreateAppRequest.adopt`): until `<app>.<domain>`
   * points at the edge, prod deploys go live on the platform without its edge
   * checks (`servedElsewhere`).
   */
  adopted: optional(Schema.Boolean),
  /** Who may open its stages; absent: `OPEN_ACCESS`. */
  access: optional(AppAccess),
  /**
   * It was asked to be deleted, and goes once its last stage has. Nothing deploys to it meanwhile. A
   * stage that couldn't be destroyed (`destroyError`) keeps it, until it's asked again.
   */
  deleting: optional(Schema.Struct({ at: Schema.String, by: Schema.String })),
});
export type AppRecord = typeof AppRecord.Type;

/** What a member may do in an org: an owner also manages the org itself (`OrgRecord`). */
export const OrgRole = Schema.Literals(['owner', 'member']);
export type OrgRole = typeof OrgRole.Type;

export const OrgMember = Schema.Struct({
  /** A platform member's GitHub username. */
  github: Schema.String,
  role: OrgRole,
  addedAt: Schema.String,
  /** Who added them: a member, or `platform` for the orgs apps moved into when orgs arrived. */
  addedBy: Schema.String,
});
export type OrgMember = typeof OrgMember.Type;

/**
 * A group of platform members that owns apps. Every app belongs to exactly
 * one org, and every member of an org manages all of its apps: deploys,
 * secrets, data, settings. Owners also add and remove members, change roles,
 * link a GitHub account, move apps out and delete the org; an org always
 * keeps an owner. Platform admins act as owners of every org.
 */
export const OrgRecord = Schema.Struct({
  name: Schema.String,
  description: optional(Schema.String),
  /**
   * A GitHub account (a user or an organization) whose repositories CI may
   * deploy the org's apps from, beside platform members' own: whoever can
   * push to such a repo's `main` can deploy its app's prod, as with a
   * member's own repositories.
   */
  github: optional(Schema.String),
  members: Schema.Array(OrgMember),
  /** Its apps' names, sorted. */
  apps: Schema.Array(Schema.String),
  createdBy: Schema.String,
  createdAt: Schema.String,
});
export type OrgRecord = typeof OrgRecord.Type;

/** A platform member, from `platform.config.ts`: who can be added to an org. */
export const PlatformMember = Schema.Struct({ github: Schema.String, role: MemberRole });
export type PlatformMember = typeof PlatformMember.Type;

export const StageStatus = Schema.Literals(['active', 'deploying', 'failed', 'destroying', 'destroyed']);
export type StageStatus = typeof StageStatus.Type;

/** How a server runs (`WebCompute`). */
export const WebComputeMode = Schema.Literals(WEB_COMPUTE);

/** Days in a row the other mode was cheaper enough to switch to (`ComputeStreak`). */
export const ComputeStreakSchema = Schema.Struct({
  to: WebComputeMode,
  days: Schema.Finite,
  day: Schema.String,
});

/** A prod stage's monthly cost in each mode, estimated daily from its traffic (`simulateWebCompute`). */
export const ComputeEstimate = Schema.Struct({
  at: Schema.String,
  request: Schema.Struct({ monthlyUsd: Schema.Finite, coldStartsPerMonth: Schema.Finite }),
  instance: Schema.Struct({ monthlyUsd: Schema.Finite, environmentHoursPerMonth: Schema.Finite }),
  requestsPerMonth: Schema.Finite,
  /** Days of traffic the month is extrapolated from. */
  days: Schema.Finite,
});
export type ComputeEstimate = typeof ComputeEstimate.Type;

export const StageRecord = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  host: Schema.String,
  url: Schema.String,
  status: StageStatus,
  preview: Schema.Boolean,
  currentDeployment: optional(Schema.String),
  previousDeployment: optional(Schema.String),
  /** The server builds: Web Function revision ids, or request-mode function versions. */
  currentRevision: optional(Schema.String),
  previousRevision: optional(Schema.String),
  /** How the live deployment's server runs. */
  compute: optional(WebComputeMode),
  /** Prod stages with a server: what each mode would cost a month. */
  computeEstimate: optional(ComputeEstimate),
  /** Set while the other mode is cheaper enough; at three days the platform switches. */
  computeStreak: optional(ComputeStreakSchema),
  /**
   * Prod of an adopted app whose host the root zone still answers elsewhere:
   * why (a delegation, a record of its own). The platform serves the stage,
   * but nothing checks its edge (deploys, rollbacks, uptime) until the name
   * points at the edge, when the next check clears it.
   */
  servedElsewhere: optional(Schema.String),
  /** Why it couldn't be destroyed (`failed`), until it's destroyed again or deployed to. */
  destroyError: optional(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type StageRecord = typeof StageRecord.Type;

export const DeploymentStatus = Schema.Literals([
  'awaiting_upload',
  'queued',
  'running',
  'succeeded',
  'failed',
  'rolled_back',
]);
export type DeploymentStatus = typeof DeploymentStatus.Type;

export const DeploymentEventEntry = Schema.Struct({
  ts: Schema.Finite,
  level: Schema.Literals(['info', 'warn', 'error']),
  msg: Schema.String,
  /** Resource the step acted on, e.g. `table foo--prod`. */
  resource: optional(Schema.String),
});
export type DeploymentEventEntry = typeof DeploymentEventEntry.Type;

/**
 * A part of a build as the CLI timed it: `server`, `worker` or `static`. They run at once, so their
 * times overlap.
 */
export const BuildStep = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(40)),
  ms: Schema.Finite,
  /** What it made: `1.2 MB of code, 340.5 kB zipped`, `38 files, 1.1 MB zipped`. */
  note: optional(Schema.String.check(Schema.isMaxLength(200))),
});
export type BuildStep = typeof BuildStep.Type;

/** One difference between two manifests: a queue added, a flag gone, a setting's new value. */
export const ManifestChange = Schema.Struct({
  change: Schema.Literals(['added', 'removed', 'changed']),
  /** `queue`, `event`, `cron`, `store`, `channel`, `flag`, `secret`, `env`, or `setting`. */
  what: Schema.Literals(['queue', 'event', 'cron', 'store', 'channel', 'flag', 'secret', 'env', 'setting']),
  /** Its name; a setting's path (`web.compute`, `auth.required`). */
  name: Schema.String,
  /** For a change (and a setting): its value before and after, as short text. Never an `env` value. */
  before: optional(Schema.String),
  after: optional(Schema.String),
});
export type ManifestChange = typeof ManifestChange.Type;

/** One time a stage was pointed back at an earlier deployment, or forward again at one rolled back before. */
export const StageSwitch = Schema.Struct({
  /** ISO 8601. */
  at: Schema.String,
  /** The member who asked. */
  by: optional(Schema.String),
  /** The deployment that was live until then. */
  from: Schema.String,
});
export type StageSwitch = typeof StageSwitch.Type;

/** A deployment keeps its latest switches, up to this many. */
export const STAGE_SWITCHES_KEPT = 10;

export const DeploymentRecord = Schema.Struct({
  id: Schema.String,
  app: Schema.String,
  stage: Schema.String,
  status: DeploymentStatus,
  /** GitHub username, `ci:<repo>` for OIDC deploys, or `platform` for a compute switch. */
  actor: Schema.String,
  commit: optional(Schema.String),
  ref: optional(Schema.String),
  message: optional(Schema.String),
  /** The `@ericminassian/platform` version its bundles were built with; absent before 0.4.0. */
  sdk: optional(Schema.String),
  manifest: optional(ResolvedManifest),
  /** How it runs the server. */
  compute: optional(WebComputeMode),
  /**
   * A switch of the server's mode that the platform made (actor `platform`):
   * the deployment whose build this one runs again, in `compute`.
   */
  computeSwitchOf: optional(Schema.String),
  url: optional(Schema.String),
  /**
   * Its pin, for `DEPLOYMENT_HEADER` (`signDeploymentPin`): set once its
   * route is written, when that route differs from the ones edges may hold
   * only in its build, and its host isn't answered elsewhere. The deployer
   * then calls it succeeded without waiting for the route to reach the edge.
   * Only its deploy's caller is shown it.
   */
  pin: optional(Schema.String),
  /** When the edge nearest the control plane first served its route. */
  servedAt: optional(Schema.String),
  /**
   * Recorded with `url` when its host answers elsewhere
   * (`StageRecord.servedElsewhere`): nothing checks the edge, and it has no
   * pin.
   */
  servedElsewhere: optional(Schema.String),
  error: optional(Schema.String),
  events: Schema.Array(DeploymentEventEntry),
  /** What the CLI did before it uploaded, with how long each part took. */
  build: optional(Schema.Array(BuildStep)),
  /**
   * How its config differs from the deployment it replaced (`manifestChanges`); absent before it was live.
   */
  changes: optional(Schema.Array(ManifestChange)),
  /** Each time after its own deploy that its stage was switched to it, the latest last. */
  switchedTo: optional(Schema.Array(StageSwitch)),
  createdAt: Schema.String,
  startedAt: optional(Schema.String),
  finishedAt: optional(Schema.String),
});
export type DeploymentRecord = typeof DeploymentRecord.Type;

/** Whether its stage ever served it: one a rollback replaced was live until then. */
export const wentLive = (d: Pick<DeploymentRecord, 'status'>): boolean =>
  d.status === 'succeeded' || d.status === 'rolled_back';

/** When its stage first served it (epoch ms); undefined for one it never did. */
export const wentLiveAt = (d: Pick<DeploymentRecord, 'status' | 'finishedAt'>): number | undefined =>
  wentLive(d) && d.finishedAt !== undefined ? Date.parse(d.finishedAt) : undefined;

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export const MeResponse = Schema.Struct({ github: Schema.String, role: MemberRole });
export type MeResponse = typeof MeResponse.Type;

export const CliLoginRequest = Schema.Struct({
  /** A GitHub token for the user (e.g. `gh auth token`); used once to identify them. */
  githubToken: Schema.String.check(Schema.isNonEmpty({ message: 'githubToken is required' })),
});
export type CliLoginRequest = typeof CliLoginRequest.Type;

export const CliLoginResponse = Schema.Struct({
  token: Schema.String,
  github: Schema.String,
  role: MemberRole,
  expiresAt: Schema.String,
});
export type CliLoginResponse = typeof CliLoginResponse.Type;

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

/** GitHub `owner/name`. */
export const REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const Repo = Schema.Trim.check(Schema.isPattern(REPO_PATTERN, { message: 'repo must be "owner/name"' }));
/** Longer descriptions are cut to 200 characters rather than refused. */
const Description = Schema.String.pipe(
  Schema.decode({
    decode: SchemaGetter.transform((s: string) => s.slice(0, 200)),
    encode: SchemaGetter.transform((s: string) => s),
  }),
);

export const CreateAppRequest = Schema.Struct({
  /** Checked against the naming rules and reserved names by the server. */
  name: Schema.Trim,
  repo: Repo,
  description: optional(Description),
  /**
   * Admins only: take a name that `reservedAppNames` holds, or that the root
   * zone answers elsewhere (an app moving onto the platform). Names the
   * platform itself or `hosts` use stay refused.
   */
  adopt: optional(Schema.Boolean),
  /**
   * The org to register it in, one the caller belongs to. Absent: the
   * caller's personal org (`personalOrgName`), made for them if it's new.
   */
  org: optional(Schema.Trim),
});
export type CreateAppRequest = typeof CreateAppRequest.Type;

export const UpdateAppRequest = Schema.Struct({
  description: optional(Description),
  repo: optional(Repo),
  /**
   * Moves the app to another org: an owner of its org (it leaves that org's
   * members) who belongs to the other one (whose members it reaches).
   */
  org: optional(Schema.Trim),
});
export type UpdateAppRequest = typeof UpdateAppRequest.Type;

/** A GitHub username or organization name. */
export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const GithubLogin = Schema.Trim.check(
  Schema.isPattern(GITHUB_LOGIN_PATTERN, {
    message: 'a GitHub account is up to 39 letters, digits and hyphens',
  }),
);

/** An address (`x@example.com`) or a domain (`@example.com`), lowercased. */
const AccessEmail = Schema.Trim.pipe(
  Schema.decode({
    decode: SchemaGetter.transform((s: string) => s.toLowerCase()),
    encode: SchemaGetter.transform((s: string) => s),
  }),
).check(
  Schema.isPattern(ACCESS_EMAIL_PATTERN, {
    message: 'emails are addresses (x@example.com) or domains (@example.com)',
  }),
);

/** Replaces an app's access; the server removes duplicates. */
export const SetAppAccessRequest = Schema.Struct({
  protect: Schema.Literals(ACCESS_PROTECT),
  members: Schema.Array(GithubLogin),
  emails: Schema.Array(AccessEmail),
});
export type SetAppAccessRequest = typeof SetAppAccessRequest.Type;

/** An access token for a protected stage: `seconds` it lasts, `ACCESS_TOKEN_SECONDS` unless given. */
export const CreateAccessTokenRequest = Schema.Struct({
  seconds: optional(Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: ACCESS_TOKEN_MAX_SECONDS }))),
});
export type CreateAccessTokenRequest = typeof CreateAccessTokenRequest.Type;

/**
 * A protected stage's access cookie, for a script that can't sign in at the
 * console: send `cookie` as the `Cookie` header to `url`. Anyone holding it
 * gets in until `expiresAt`, or until the stage's key changes
 * (`plat access rotate`, a changed policy).
 */
export const AccessToken = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  url: Schema.String,
  /** `__Host-plat-access=<value>`. */
  cookie: Schema.String,
  value: Schema.String,
  /** ISO 8601. */
  expiresAt: Schema.String,
});
export type AccessToken = typeof AccessToken.Type;

export const CreateOrgRequest = Schema.Struct({
  /** Checked against the naming rules by the server (`validateOrgName`). */
  name: Schema.Trim,
  description: optional(Description),
});
export type CreateOrgRequest = typeof CreateOrgRequest.Type;

export const UpdateOrgRequest = Schema.Struct({
  description: optional(Description),
  /** The GitHub account CI may deploy the org's apps from (`OrgRecord.github`); null unlinks it. */
  github: optional(Schema.NullOr(GithubLogin)),
});
export type UpdateOrgRequest = typeof UpdateOrgRequest.Type;

/** Adds a platform member to an org, or changes their role. */
export const SetOrgMemberRequest = Schema.Struct({ role: OrgRole });
export type SetOrgMemberRequest = typeof SetOrgMemberRequest.Type;

export const AppHealth = Schema.Struct({
  up: Schema.NullOr(Schema.Boolean),
  reqPerMin: Schema.Finite,
  errorRate: Schema.Finite,
  p95: Schema.NullOr(Schema.Finite),
});
export type AppHealth = typeof AppHealth.Type;

export const AppSummary = Schema.Struct({
  app: AppRecord,
  stages: Schema.Array(StageRecord),
  /** Prod health over the last hour (null when there is no prod stage). */
  health: Schema.NullOr(AppHealth),
  costMonthToDateUsd: optional(Schema.Finite),
  lastDeployment: optional(DeploymentRecord),
  /**
   * What prod serves now, without its events or manifest: `lastDeployment` may be a preview's, or have
   * failed.
   */
  liveDeployment: optional(DeploymentRecord),
  /** Prod's requests in each of the last 24 hours, oldest first (absent without a prod stage). */
  traffic: optional(Schema.Array(Schema.Finite)),
  /** The app's alert rules on every stage: how many there are and how many are firing. */
  alerts: optional(Schema.Struct({ total: Schema.Finite, alarm: Schema.Finite })),
  /**
   * What needs attention on every stage (`issues.ts`), muted ones aside: how many, how many are
   * firing, and how many are a declared secret a stage has no value for; then each stage's own.
   */
  issues: optional(
    Schema.Struct({
      open: Schema.Finite,
      firing: Schema.Finite,
      secrets: optional(Schema.Finite),
      stages: optional(
        Schema.Record(Schema.String, Schema.Struct({ open: Schema.Finite, firing: Schema.Finite })),
      ),
    }),
  ),
  /** Whether the public directory lists prod: its live deployment's `listed` (absent without one). */
  listed: optional(Schema.Boolean),
  /**
   * The parts each stage's live deployment declares (`stageFeatures`), by stage, so the console's
   * sidebar knows a stage's pages with the summary rather than after reading its deployment. The
   * app list carries prod's alone; a stage with nothing live is absent.
   */
  features: optional(Schema.Record(Schema.String, Schema.Array(Schema.Literals(STAGE_FEATURES)))),
  /** Hosts in platform.config.ts `hosts` that serve prod; the first is the app's public URL's. */
  hosts: optional(Schema.Array(Schema.String)),
  /** The host prod has under the platform's domain, whether or not the app has deployed to it yet. */
  prodHost: optional(Schema.String),
});
export type AppSummary = typeof AppSummary.Type;

// ---------------------------------------------------------------------------
// Public directory
// ---------------------------------------------------------------------------

/** Days of traffic the public directory gives each app. */
export const PUBLIC_DIRECTORY_DAYS = 30;

/** An app in the public directory: its prod stage, as anyone may see it. */
export const PublicApp = Schema.Struct({
  name: Schema.String,
  /** The live deployment's `description` in plat.config.ts, else the app's own. */
  description: optional(Schema.String),
  url: Schema.String,
  /** The GitHub repository's page, when the repo is public. */
  source: optional(Schema.String),
  /** When prod was first deployed. */
  liveSince: Schema.String,
  /** When the deployment prod serves went live (a compute switch keeps its build's time). */
  lastDeployedAt: Schema.String,
  /** Whether prod was up at the uptime pinger's last result; null before its first. */
  up: Schema.NullOr(Schema.Boolean),
  /** Pages the router served for prod's host on each of `days` (`isPageView`); today's so far. */
  pageViews: Schema.Array(Schema.Finite),
  /** Every request the router served for it on each of `days`: files, server and stores. */
  requests: Schema.Array(Schema.Finite),
});
export type PublicApp = typeof PublicApp.Type;

/** Every app whose live prod deployment is `listed` (the default), by name. */
export const PublicAppsResponse = Schema.Struct({
  generatedAt: Schema.String,
  /** The UTC days the counts cover (`YYYY-MM-DD`), oldest first, ending today (so far). */
  days: Schema.Array(Schema.String),
  /**
   * The first UTC day the router's access log counted (`YYYY-MM-DD`): days
   * before it have no counts, rather than no traffic. Absent where the
   * platform has no access log (`plat dev`).
   */
  countingSince: optional(Schema.String),
  apps: Schema.Array(PublicApp),
});
export type PublicAppsResponse = typeof PublicAppsResponse.Type;

// ---------------------------------------------------------------------------
// Stages and deployments
// ---------------------------------------------------------------------------

export const ArtifactFile = Schema.Literals(['manifest.json', 'server.zip', 'worker.zip', 'static.zip']);
export type ArtifactFile = typeof ArtifactFile.Type;

export const PresignedPost = Schema.Struct({
  url: Schema.String,
  fields: Schema.Record(Schema.String, Schema.String),
});
export type PresignedPost = typeof PresignedPost.Type;

export const CreateDeploymentRequest = Schema.Struct({
  stage: Schema.String,
  /**
   * The evaluated `plat.config.ts` (`ManifestInput`). The server validates it
   * with `parseManifest` and answers 422 with every issue when it's invalid.
   */
  manifest: Schema.Unknown,
  /** Which artifacts the CLI will upload (manifest.json is always uploaded). */
  files: optional(Schema.Array(ArtifactFile)),
  commit: optional(Schema.String),
  ref: optional(Schema.String),
  message: optional(Schema.String),
  /** The `@ericminassian/platform` version the bundles were built with (`MIN_SDK_VERSION`). */
  sdk: optional(Schema.String),
  /** What the CLI did to make them, and how long it took. */
  build: optional(Schema.Array(BuildStep).check(Schema.isMaxLength(12))),
});
export type CreateDeploymentRequest = typeof CreateDeploymentRequest.Encoded;

export const CreateDeploymentResponse = Schema.Struct({
  deployment: DeploymentRecord,
  /** A form for each artifact the request listed, plus `manifest.json`. */
  uploads: Schema.Struct({
    'manifest.json': optional(PresignedPost),
    'server.zip': optional(PresignedPost),
    'worker.zip': optional(PresignedPost),
    'static.zip': optional(PresignedPost),
  }),
});
export type CreateDeploymentResponse = typeof CreateDeploymentResponse.Type;

export const RollbackRequest = Schema.Struct({
  /** Default: the stage's previous deployment. */
  deploymentId: optional(Schema.String),
});
export type RollbackRequest = typeof RollbackRequest.Type;

export const RollbackResponse = Schema.Struct({
  /** The deployment the stage routes to now. */
  currentDeployment: Schema.String,
  url: Schema.String,
  /** As `StageRecord.servedElsewhere`: the edge isn't the one answering `url` yet. */
  servedElsewhere: optional(Schema.String),
});
export type RollbackResponse = typeof RollbackResponse.Type;

/** Requests, 5xx and p95 over the same length of time on either side of a deployment going live. */
export const ImpactWindow = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  requests: Schema.Finite,
  s5xx: Schema.Finite,
  p95: Schema.NullOr(Schema.Finite),
});
export type ImpactWindow = typeof ImpactWindow.Type;

/** `GET /v1/deployments/:id/impact`. */
export const DeploymentImpact = Schema.Struct({
  /** Minutes in each window: 60, or as long as it was live. */
  minutes: Schema.Finite,
  /** Null for a stage's first deployment, and one that never went live. */
  before: Schema.NullOr(ImpactWindow),
  after: Schema.NullOr(ImpactWindow),
  /** Routes whose 5xx or p95 moved the most, worst first. */
  routes: Schema.Array(
    Schema.Struct({
      method: Schema.String,
      route: Schema.String,
      before: Schema.Struct({
        requests: Schema.Finite,
        s5xx: Schema.Finite,
        p95: Schema.NullOr(Schema.Finite),
      }),
      after: Schema.Struct({
        requests: Schema.Finite,
        s5xx: Schema.Finite,
        p95: Schema.NullOr(Schema.Finite),
      }),
    }),
  ),
  /** Error groups first seen while it was live, by how many events they have. */
  newErrors: Schema.Array(
    Schema.Struct({
      fingerprint: Schema.String,
      name: Schema.String,
      message: Schema.String,
      count: Schema.Finite,
    }),
  ),
});
export type DeploymentImpact = typeof DeploymentImpact.Type;

/** Answered with 202: the app goes once its stages have. */
export const AppDeleting = Schema.Struct({ status: Schema.Literal('deleting') });

/** Answered with 202: the stage is being torn down. */
export const StageDestroying = Schema.Struct({ status: Schema.Literal('destroying') });
/** Answered with 200: there was nothing left to destroy. */
export const StageDestroyed = Schema.Struct({ status: Schema.Literal('destroyed') });
export const DestroyStageResponse = Schema.Union([StageDestroying, StageDestroyed]);
export type DestroyStageResponse = typeof DestroyStageResponse.Type;

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export const MetricsPoint = Schema.Struct({
  ts: Schema.String,
  req: Schema.Finite,
  s2xx: Schema.Finite,
  s3xx: Schema.Finite,
  s4xx: Schema.Finite,
  s5xx: Schema.Finite,
  p50: Schema.NullOr(Schema.Finite),
  p95: Schema.NullOr(Schema.Finite),
  p99: Schema.NullOr(Schema.Finite),
  cold: Schema.Finite,
});
export type MetricsPoint = typeof MetricsPoint.Type;

export const MetricsResponse = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  res: Resolution,
  points: Schema.Array(MetricsPoint),
});
export type MetricsResponse = typeof MetricsResponse.Type;

export const RouteStats = Schema.Struct({
  route: Schema.String,
  method: Schema.String,
  req: Schema.Finite,
  s5xx: Schema.Finite,
  s4xx: Schema.Finite,
  p50: Schema.NullOr(Schema.Finite),
  p95: Schema.NullOr(Schema.Finite),
});
export type RouteStats = typeof RouteStats.Type;

export const JobKind = Schema.Literals(['queue', 'event', 'cron', 'invoke']);
export type JobKind = typeof JobKind.Type;

export const JobStats = Schema.Struct({
  kind: JobKind,
  name: Schema.String,
  ok: Schema.Finite,
  error: Schema.Finite,
  p95: Schema.NullOr(Schema.Finite),
  lastRun: optional(Schema.String),
});
export type JobStats = typeof JobStats.Type;

export const JobsResponse = Schema.Struct({
  jobs: Schema.Array(JobStats),
  crons: Schema.Array(Schema.Struct({ name: Schema.String, schedule: Schema.String })),
});
export type JobsResponse = typeof JobsResponse.Type;

/** A queue's jobs that aren't running: waiting for their time, and given up on. */
export const QueueStats = Schema.Struct({
  name: Schema.String,
  /** Retries and delayed sends scheduled for later. */
  scheduled: Schema.Finite,
  /** Its messages in the stage's dead-letter queue (of those `deadLetters` reads). */
  deadLetter: Schema.Finite,
});
export type QueueStats = typeof QueueStats.Type;

/** One message in the stage's dead-letter queue (core `readDeadLetter`). */
export const DeadLetterItem = Schema.Struct({
  /** The SQS message id: what redrive and discard take. */
  id: Schema.String,
  /** `unknown`: a message the platform didn't write; it can only be discarded. */
  kind: Schema.Literals(['queue', 'event', 'cron', 'invoke', 'unknown']),
  name: Schema.String,
  attempts: Schema.NullOr(Schema.Finite),
  error: Schema.Struct({ name: Schema.String, message: Schema.String }),
  /** ISO time, when the writer recorded one. */
  failedAt: Schema.NullOr(Schema.String),
  /** Who gave up on it: the SDK, Lambda, Scheduler or EventBridge. */
  source: Schema.Literals(['sdk', 'lambda', 'scheduler', 'eventbridge', 'unknown']),
  /** The message body, event detail or invoke payload, as JSON, cut to a few hundred chars. */
  preview: Schema.String,
});
export type DeadLetterItem = typeof DeadLetterItem.Type;

export const DeadLettersResponse = Schema.Struct({
  /** Messages in the queue (SQS's approximate count). */
  total: Schema.Finite,
  /** Up to `DEAD_LETTERS_READ` of them. */
  items: Schema.Array(DeadLetterItem),
});
export type DeadLettersResponse = typeof DeadLettersResponse.Type;

/** How many dead letters the API reads for a list. */
export const DEAD_LETTERS_READ = 100;

/** Redrive or discard: the given dead letters, or (no `ids`) all of them. */
export const DeadLetterAction = Schema.Struct({ ids: Schema.optional(Schema.Array(Schema.String)) });
export type DeadLetterAction = typeof DeadLetterAction.Encoded;

export const DeadLetterActionResponse = Schema.Struct({ count: Schema.Finite });
export type DeadLetterActionResponse = typeof DeadLetterActionResponse.Type;

/** Per-namespace AppSync Events counts in one bucket (CloudWatch `Sum`s). */
export const RealtimePoint = Schema.Struct({
  ts: Schema.String,
  /** Events published (`InboundMessages`; each 5 KB counts once). */
  events: Schema.Finite,
  /** Successful publish requests (up to 5 events each). */
  publishes: Schema.Finite,
  /** Successful subscribes. */
  subscribes: Schema.Finite,
  /** Publishes and subscribes refused or failed (client and server errors). */
  errors: Schema.Finite,
});
export type RealtimePoint = typeof RealtimePoint.Type;

/**
 * A stage's realtime activity. AppSync reports deliveries (`OutboundMessages`)
 * and connections only for the whole Event API, not per namespace, so they
 * can't be shown per app.
 */
export const RealtimeStatsResponse = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  /** False when the live deployment declares no `realtime`; the rest is then empty. */
  enabled: Schema.Boolean,
  subscribe: optional(Schema.Literals(['public', 'signed-in'])),
  channels: Schema.Array(Schema.String),
  res: Resolution,
  totals: Schema.Struct({
    events: Schema.Finite,
    publishes: Schema.Finite,
    subscribes: Schema.Finite,
    errors: Schema.Finite,
  }),
  points: Schema.Array(RealtimePoint),
});
export type RealtimeStatsResponse = typeof RealtimeStatsResponse.Type;

/** One custom metric (`Metrics.count`/`value`) in one bucket: how many values, and their sum. */
export const CustomMetricPoint = Schema.Struct({
  ts: Schema.String,
  count: Schema.Finite,
  sum: Schema.Finite,
});
export type CustomMetricPoint = typeof CustomMetricPoint.Type;

/**
 * A custom metric over the range. `Metrics.count(name, n)` records `n` with
 * unit `count`, so `sum` is the total; for `Metrics.value`, `sum / count` is
 * the average.
 */
export const CustomMetricStats = Schema.Struct({
  name: Schema.String,
  unit: optional(Schema.String),
  count: Schema.Finite,
  sum: Schema.Finite,
  /** One per bucket in the range, zero-filled. */
  points: Schema.Array(CustomMetricPoint),
});
export type CustomMetricStats = typeof CustomMetricStats.Type;

/** A stage's custom metrics recorded in the range, by name. */
export const CustomMetricsResponse = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  res: Resolution,
  metrics: Schema.Array(CustomMetricStats),
});
export type CustomMetricsResponse = typeof CustomMetricsResponse.Type;

/** One rate limit's checks in one bucket. */
export const LimitPoint = Schema.Struct({
  ts: Schema.String,
  allowed: Schema.Finite,
  denied: Schema.Finite,
});
export type LimitPoint = typeof LimitPoint.Type;

/** A rate limit's checks over the range, by its name in `RateLimits`. */
export const LimitStats = Schema.Struct({
  name: Schema.String,
  allowed: Schema.Finite,
  denied: Schema.Finite,
  /** One per bucket in the range, zero-filled. */
  points: Schema.Array(LimitPoint),
});
export type LimitStats = typeof LimitStats.Type;

/** A stage's rate limits that were checked in the range, most denied first. */
export const LimitsResponse = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  res: Resolution,
  limits: Schema.Array(LimitStats),
});
export type LimitsResponse = typeof LimitsResponse.Type;

/** Per-tenant SES counts in one bucket (CloudWatch `Sum`s of `AWS/SES` by tenant). */
export const EmailPoint = Schema.Struct({
  ts: Schema.String,
  sends: Schema.Finite,
  deliveries: Schema.Finite,
  bounces: Schema.Finite,
  complaints: Schema.Finite,
});
export type EmailPoint = typeof EmailPoint.Type;

/**
 * Whether SES lets a stage send. `paused` comes with who paused it: `policy`
 * (the tenant's reputation policy, after bad bounce or complaint rates),
 * `manual` (someone changed it in SES), or `aws` (only AWS Support can lift
 * that one).
 */
export const EmailSending = Schema.Struct({
  status: Schema.Literals(['enabled', 'paused']),
  pausedBy: optional(Schema.Literals(['policy', 'manual', 'aws'])),
  /** SES's reason, when paused. */
  cause: optional(Schema.String),
  since: optional(Schema.String),
});
export type EmailSending = typeof EmailSending.Type;

/** A stage's email: its sender, whether it can send, today's usage and SES's counts over the range. */
export const EmailStatsResponse = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  /** False when the live deployment declares no `email`; the rest is then empty. */
  enabled: Schema.Boolean,
  /** `"Todo" <todo@mail…>`. */
  from: optional(Schema.String),
  sending: optional(EmailSending),
  /** Recipients sent today (UTC) and the stage's daily limit. */
  today: optional(Schema.Struct({ sent: Schema.Finite, limit: Schema.Finite })),
  res: Resolution,
  totals: Schema.Struct({
    sends: Schema.Finite,
    deliveries: Schema.Finite,
    bounces: Schema.Finite,
    complaints: Schema.Finite,
  }),
  points: Schema.Array(EmailPoint),
});
export type EmailStatsResponse = typeof EmailStatsResponse.Type;

/** An address on a stage's suppression list: SES no longer sends to it from this stage. */
export const SuppressedAddress = Schema.Struct({
  address: Schema.String,
  reason: Schema.Literals(['bounce', 'complaint']),
  since: Schema.String,
});
export type SuppressedAddress = typeof SuppressedAddress.Type;

export const SuppressedResponse = Schema.Struct({
  items: Schema.Array(SuppressedAddress),
  next: optional(Schema.String),
});
export type SuppressedResponse = typeof SuppressedResponse.Type;

/**
 * An address someone puts on the list by hand. SES keeps one of its two reasons with it: `bounce` by default.
 */
export const SuppressRequest = Schema.Struct({
  address: Schema.Trim,
  reason: optional(Schema.Literals(['bounce', 'complaint'])),
});
export type SuppressRequest = typeof SuppressRequest.Type;

/** A record the sending domain has to have, and whether DNS answers it. */
export const EmailDnsRecord = Schema.Struct({
  type: Schema.Literals(['CNAME', 'MX', 'TXT']),
  /**
   * What it's for: signatures (`dkim`), SES sending for the domain (`spf`), bounces coming back (`mx`),
   * forgeries (`dmarc`).
   */
  purpose: Schema.Literals(['dkim', 'spf', 'mx', 'dmarc']),
  name: Schema.String,
  /** What it should answer. */
  value: Schema.String,
  /** What it answers now, when that's something else; empty when there's no such record. */
  found: optional(Schema.Array(Schema.String)),
  ok: Schema.Boolean,
});
export type EmailDnsRecord = typeof EmailDnsRecord.Type;

/** The domain every app sends from, as SES and DNS have it now. */
export const EmailDomainResponse = Schema.Struct({
  domain: Schema.String,
  /** SES takes mail from it: its DKIM records were found. */
  verified: Schema.Boolean,
  records: Schema.Array(EmailDnsRecord),
  checkedAt: Schema.String,
});
export type EmailDomainResponse = typeof EmailDomainResponse.Type;

export const ErrorStatus = Schema.Literals(['open', 'resolved', 'ignored']);
export type ErrorStatus = typeof ErrorStatus.Type;

export const ErrorGroup = Schema.Struct({
  fingerprint: Schema.String,
  stage: Schema.String,
  name: Schema.String,
  message: Schema.String,
  source: Schema.String,
  count: Schema.Finite,
  firstSeen: Schema.String,
  lastSeen: Schema.String,
  status: ErrorStatus,
  sample: Schema.Struct({
    stack: optional(Schema.String),
    route: optional(Schema.String),
    job: optional(Schema.String),
    trace: optional(Schema.String),
    rev: optional(Schema.String),
    /** A browser error's page, session and view (its session's timeline and replay), browser, OS and device. */
    path: optional(Schema.String),
    sid: optional(Schema.String),
    view: optional(Schema.String),
    br: optional(Schema.String),
    os: optional(Schema.String),
    dev: optional(Schema.String),
  }),
});
export type ErrorGroup = typeof ErrorGroup.Type;

/** Log stream of a line: `web`, `worker`, or `browser` (the analytics agent's lines). */
export const LogStream = Schema.String;
export type LogStream = typeof LogStream.Type;

export const LogLine = Schema.Struct({
  ts: Schema.String,
  stream: LogStream,
  level: optional(Schema.String),
  message: Schema.String,
  trace: optional(Schema.String),
  event: optional(TelemetryEvent),
});
export type LogLine = typeof LogLine.Type;

export const LogsResponse = Schema.Struct({
  /** Newest first. */
  lines: Schema.Array(LogLine),
  /** Continues the search (`next`); without one, every match in the range was answered. */
  nextToken: optional(Schema.String),
  /** The search ran out of time: newer lines than these may be left, too, and `nextToken` finds them. */
  incomplete: optional(Schema.Boolean),
});
export type LogsResponse = typeof LogsResponse.Type;

export const TraceResponse = Schema.Struct({
  trace: Schema.String,
  events: Schema.Array(TelemetryEvent),
});
export type TraceResponse = typeof TraceResponse.Type;

/** Lines around one line of a stream, oldest first; `anchor` is that line's index. */
export const LogContextResponse = Schema.Struct({
  lines: Schema.Array(LogLine),
  anchor: Schema.Finite,
});
export type LogContextResponse = typeof LogContextResponse.Type;

/** How many lines of a range have a value of a field. */
export const FacetCount = Schema.Struct({ value: Schema.String, count: Schema.Finite });
export type FacetCount = typeof FacetCount.Type;

/**
 * Lines per bucket by level, and counts of each field's commonest values, for
 * the range and filters. A field's counts leave out that field's own filter,
 * so the values beside a picked one stay listed with what they'd add.
 */
export const LogStatsResponse = Schema.Struct({
  res: QueryResolution,
  timestamps: Schema.Array(Schema.String),
  levels: Schema.Struct({
    error: Schema.Array(Schema.Finite),
    warn: Schema.Array(Schema.Finite),
    info: Schema.Array(Schema.Finite),
    debug: Schema.Array(Schema.Finite),
    system: Schema.Array(Schema.Finite),
  }),
  total: Schema.Finite,
  facets: Schema.Struct({
    level: Schema.Array(FacetCount),
    stream: Schema.Array(FacetCount),
    route: Schema.Array(FacetCount),
    status: Schema.Array(FacetCount),
    rev: Schema.Array(FacetCount),
  }),
});
export type LogStatsResponse = typeof LogStatsResponse.Type;

/** A request or job that started a trace (its root line). */
export const TraceSummary = Schema.Struct({
  trace: Schema.String,
  /** When it started, ISO. */
  ts: Schema.String,
  /** `view`: a page view; the calls its page made while it loaded share its trace and are rows of their own. */
  kind: Schema.Literals(['req', 'job', 'view']),
  /** `GET /api/items/:id`, `queue refresh` or `view /board`. */
  name: Schema.String,
  /** The HTTP status of a request. */
  status: optional(Schema.Finite),
  /** A 5xx request or a failed job (never a page view). */
  failed: Schema.Boolean,
  /** Ms; a page view's is its first contentful paint (0 for a single-page app's route change). */
  dur: Schema.Finite,
  /** Its spans were written (it failed, was slow, or its trace was sampled). */
  recorded: Schema.Boolean,
  /** Calls it made that weren't written. */
  calls: optional(Schema.Finite),
  rev: optional(Schema.String),
  /** A job's attempt, when it isn't the first, and what a failed one does next. */
  attempt: optional(Schema.Finite),
  next: optional(Schema.Literals(['retry', 'dead'])),
  /** What a failed job failed with, or the last line one that worked logged; cut short. */
  said: optional(Schema.String),
  /** The start of a job's payload, as JSON (`JOB_PAYLOAD_PREVIEW_CHARS`). */
  payload: optional(Schema.String),
});
export type TraceSummary = typeof TraceSummary.Type;

export const TracesResponse = Schema.Struct({
  traces: Schema.Array(TraceSummary),
  /** More matched than `limit`; narrow the range or filters to see the rest. */
  truncated: Schema.Boolean,
});
export type TracesResponse = typeof TracesResponse.Type;

export const InsightsRequest = Schema.Struct({
  stage: optional(Schema.String),
  /**
   * A Logs Insights query (the Logs Insights language only). It runs on the
   * stage's own log groups; one that picks its own (`SOURCE`) is refused.
   */
  query: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(10_000)),
  from: optional(Schema.String),
  to: optional(Schema.String),
  range: optional(Schema.String),
});
export type InsightsRequest = typeof InsightsRequest.Type;

export const InsightsResponse = Schema.Struct({
  /** Result fields in the order the query produced them (hidden `@ptr` left out). */
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.NullOr(Schema.String))),
  recordsMatched: Schema.Finite,
  recordsScanned: Schema.Finite,
  bytesScanned: Schema.Finite,
});
export type InsightsResponse = typeof InsightsResponse.Type;

/** An error group's events per bucket, and the deployments they happened on (Logs Insights). */
export const ErrorOccurrencesResponse = Schema.Struct({
  res: QueryResolution,
  timestamps: Schema.Array(Schema.String),
  counts: Schema.Array(Schema.Finite),
  revs: Schema.Array(FacetCount),
});
export type ErrorOccurrencesResponse = typeof ErrorOccurrencesResponse.Type;

/** One line of a series answer: a group's values (key `all` when ungrouped), one per timestamp. */
export const SeriesLine = Schema.Struct({
  key: Schema.String,
  values: Schema.Array(Schema.NullOr(Schema.Finite)),
  /**
   * A sampled query's (`isSampled`): the requests behind each value, so a
   * chart can tell an estimate from a few requests from a steady one.
   */
  samples: optional(Schema.Array(Schema.Finite)),
});
export type SeriesLine = typeof SeriesLine.Type;

export const SeriesResponse = Schema.Struct({
  res: QueryResolution,
  /** Bucket start times, ISO, oldest first. */
  timestamps: Schema.Array(Schema.String),
  /** `count`, `per_second`, `percent`, `ms`, or a custom metric's own unit. */
  unit: Schema.String,
  series: Schema.Array(SeriesLine),
  /** `stat: histogram`: per timestamp, the count in each latency bucket (`LATENCY_BUCKETS_MS`, then the overflow). */
  histogram: optional(Schema.Array(Schema.Array(Schema.Finite))),
  /** Why the answer differs from what was asked (coarser buckets past minute data's 3 days, groups cut to the top 10). */
  note: optional(Schema.String),
});
export type SeriesResponse = typeof SeriesResponse.Type;

/** A GET of the stage's health path, for a stage that served nothing lately or has no server. */
export const UptimeCheck = Schema.Struct({
  ts: Schema.String,
  ok: Schema.Boolean,
  source: Schema.Literal('check'),
  /** The HTTP status; 0 when nothing answered within 10 s. */
  status: Schema.Finite,
  ms: Schema.Finite,
});
export type UptimeCheck = typeof UptimeCheck.Type;

/** The stage's own requests in the 10 minutes before `ts`: down when at least 3, half of them 5xx. */
export const UptimeTraffic = Schema.Struct({
  ts: Schema.String,
  ok: Schema.Boolean,
  source: Schema.Literal('traffic'),
  req: Schema.Finite,
  s5xx: Schema.Finite,
});
export type UptimeTraffic = typeof UptimeTraffic.Type;

export const UptimePoint = Schema.Union([UptimeCheck, UptimeTraffic]);
export type UptimePoint = typeof UptimePoint.Type;

/** A non-preview stage's server: how it runs, and (prod) what each mode would cost. */
export const StageCompute = Schema.Struct({
  stage: Schema.String,
  /** `web.compute` of the live deployment. */
  setting: Schema.Literals(WEB_COMPUTE_SETTINGS),
  compute: WebComputeMode,
  estimate: optional(ComputeEstimate),
  streak: optional(ComputeStreakSchema),
});
export type StageCompute = typeof StageCompute.Type;

export const CostResponse = Schema.Struct({
  app: Schema.String,
  currency: Schema.Literal('USD'),
  days: Schema.Array(Schema.Struct({ date: Schema.String, usd: Schema.Finite })),
  monthToDateUsd: Schema.Finite,
  /** The same days by AWS service, most expensive first: a cost per day of `days`. */
  services: optional(
    Schema.Array(
      Schema.Struct({
        service: Schema.String,
        usd: Schema.Array(Schema.Finite),
        monthToDateUsd: Schema.Finite,
      }),
    ),
  ),
  /** Servers of the app's non-preview stages (previews run request mode). */
  compute: optional(Schema.Array(StageCompute)),
});
export type CostResponse = typeof CostResponse.Type;

// ---------------------------------------------------------------------------
// Data, storage, secrets, job controls
// ---------------------------------------------------------------------------

export const SecretInfo = Schema.Struct({
  name: Schema.String,
  scope: Schema.Literals(['stage', 'shared']),
  stage: optional(Schema.String),
  updatedAt: optional(Schema.String),
  /** Who last set it, when the activity still says. */
  updatedBy: optional(Schema.String),
});
export type SecretInfo = typeof SecretInfo.Type;

export const SecretsResponse = Schema.Struct({
  secrets: Schema.Array(SecretInfo),
  /** Names `plat.config.ts` declares on the live deployment. */
  declared: Schema.Array(Schema.String),
  missing: Schema.Array(Schema.String),
  /** What each is for, where the config says. */
  descriptions: optional(Schema.Record(Schema.String, Schema.String)),
});
export type SecretsResponse = typeof SecretsResponse.Type;

export const PutSecretRequest = Schema.Struct({
  /** A plain string on the wire; redacted once decoded, so it stays out of logs and spans. */
  value: Schema.RedactedFromValue(
    Schema.String.check(
      Schema.isNonEmpty({ message: 'value is required' }),
      Schema.isMaxLength(4096, { message: 'secret values are limited to 4 KB' }),
    ),
  ),
});
export type PutSecretRequest = typeof PutSecretRequest.Type;

/** `GET /v1/apps/:app/data/collections`. */
export const DataCollections = Schema.Struct({
  /**
   * Whether the stage has a table. False when `db` is off in plat.config.ts or
   * the stage was never deployed; a table kept after turning `db` off counts.
   */
  database: Schema.Boolean,
  collections: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      /** Documents of it in a bounded scan of the table. */
      sampled: Schema.Finite,
      /**
       * How many documents it has and their bytes: exact when the scan read the whole table, else its
       * share of the scan applied to the table's own count (DynamoDB updates that every six hours).
       */
      size: optional(
        Schema.Struct({ documents: Schema.Finite, bytes: Schema.Finite, exact: Schema.Boolean }),
      ),
      /** How the running app defines it; absent until a deployment on an SDK that says so uses it. */
      definition: optional(CollectionDefinition),
      /** The deployment that reported the definition. */
      rev: optional(Schema.String),
      /**
       * The definition isn't the live deployment's, which hasn't used the collection yet: its documents
       * can be read, but not written (409 `undeclared`).
       */
      outdated: optional(Schema.Boolean),
      /**
       * Documents of those sampled without a field the definition's schema requires, from before it
       * did: how many, and one of them.
       */
      incomplete: optional(
        Schema.Struct({
          documents: Schema.Finite,
          name: Schema.String,
          fields: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
});
export type DataCollections = typeof DataCollections.Type;

/** A document's key in the table. */
export const DocumentKey = Schema.Struct({ pk: Schema.String, sk: Schema.String });
export type DocumentKey = typeof DocumentKey.Type;

const KeyValueSchema = Schema.Union([Schema.String, Schema.Finite]);

/** A sort key's condition. `between` takes two values, the rest one. */
export const SortCondition = Schema.Struct({
  op: Schema.Literals(['eq', 'begins_with', 'between', 'gt', 'gte', 'lt', 'lte']),
  values: Schema.Array(KeyValueSchema).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
});
export type SortCondition = typeof SortCondition.Type;

/** A condition on a document's field, checked after the read (it narrows what's shown, not what's read). */
export const DataFilter = Schema.Struct({
  /** A field, or a path into one (`prefs.digest`). */
  field: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  op: Schema.Literals(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'begins_with', 'exists', 'missing']),
  value: optional(Schema.Unknown),
});
export type DataFilter = typeof DataFilter.Type;

/** `POST /v1/apps/:app/data/query`: a query when `partition` is given, else a scan of the collection. */
export const DataQueryRequest = Schema.Struct({
  collection: Schema.String.check(Schema.isNonEmpty()),
  /** One of its indexes, by name; its own key without. */
  index: optional(Schema.String),
  /**
   * A value for every field of the key's (or the index's) partition. For a collection whose key the
   * platform doesn't know yet, its partition value whole: `{ pk: 'src_1' }`.
   */
  partition: optional(Schema.Record(Schema.String, KeyValueSchema)),
  sort: optional(SortCondition),
  filters: optional(Schema.Array(DataFilter).check(Schema.isMaxLength(10))),
  /** Last first, by the sort key. Queries only. */
  reverse: optional(Schema.Boolean),
  cursor: optional(Schema.String),
  limit: optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type DataQueryRequest = typeof DataQueryRequest.Type;

export const DataDocument = Schema.Struct({
  key: DocumentKey,
  document: Schema.Record(Schema.String, Schema.Unknown),
});
export type DataDocument = typeof DataDocument.Type;

export const DataQueryResponse = Schema.Struct({
  documents: Schema.Array(DataDocument),
  cursor: optional(Schema.String),
  /** What the page cost to read. A scan reads every collection's documents: `scanned` counts them. */
  read: Schema.Struct({
    mode: Schema.Literals(['query', 'scan']),
    units: Schema.Finite,
    scanned: Schema.Finite,
    bytes: Schema.Finite,
    ms: Schema.Finite,
  }),
});
export type DataQueryResponse = typeof DataQueryResponse.Type;

/** Documents one write request changes at most; they're written all or none. */
export const DATA_WRITE_MAX = 50;

/**
 * One change to a document. `expect` holds the values the caller saw of the fields it changes: the
 * whole request is refused (409 `changed`) when any of them no longer holds, so an edit never
 * undoes one it didn't see. A deleted document's `expect` is all of it.
 */
export const DataWrite = Schema.Union([
  Schema.Struct({ op: Schema.Literal('insert'), document: Schema.Record(Schema.String, Schema.Unknown) }),
  Schema.Struct({
    op: Schema.Literal('update'),
    key: DocumentKey,
    set: optional(Schema.Record(Schema.String, Schema.Unknown)),
    remove: optional(Schema.Array(Schema.String)),
    expect: Schema.Record(Schema.String, Schema.Unknown),
  }),
  Schema.Struct({
    op: Schema.Literal('delete'),
    key: DocumentKey,
    expect: Schema.Record(Schema.String, Schema.Unknown),
  }),
]);
export type DataWrite = typeof DataWrite.Type;

/** `POST /v1/apps/:app/data/write`. The documents are checked against the collection's schema first. */
export const DataWriteRequest = Schema.Struct({
  collection: Schema.String.check(Schema.isNonEmpty()),
  writes: Schema.Array(DataWrite).check(Schema.isMinLength(1), Schema.isMaxLength(DATA_WRITE_MAX)),
});
export type DataWriteRequest = typeof DataWriteRequest.Type;

export const DataWriteResponse = Schema.Struct({
  /** The documents as they are now, in the order written; a deleted one is left out. */
  documents: Schema.Array(DataDocument),
  /** Its activity event, which `revertActivity` takes back. */
  activity: Schema.String,
});
export type DataWriteResponse = typeof DataWriteResponse.Type;

export const DataPage = Schema.Struct({
  items: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  cursor: optional(Schema.String),
});
export type DataPage = typeof DataPage.Type;

export const StoredObjectInfo = Schema.Struct({
  key: Schema.String,
  size: Schema.Finite,
  lastModified: optional(Schema.String),
  /**
   * In a listing with `?links=1`: a presigned GET of an image small enough to draw, for five minutes or more.
   */
  url: optional(Schema.String),
  /**
   * Its content type, and what wrote it (a map node's id, `uses.ts`, or `console` for someone there): in a
   * listing, with `?details=1`.
   */
  type: optional(Schema.String),
  writtenBy: optional(Schema.String),
});
export type StoredObjectInfo = typeof StoredObjectInfo.Type;

/**
 * `GET /v1/apps/:app/storage`: the declared stores (and which of them the
 * edge serves) without `?store=`, a listing with it.
 */
export const StorageResponse = Schema.Union([
  Schema.Struct({ stores: Schema.Array(Schema.String), public: optional(Schema.Array(Schema.String)) }),
  Schema.Struct({
    objects: Schema.Array(StoredObjectInfo),
    /** With `?folders=1`: the names under the prefix that hold more, each ending in `/`. */
    folders: optional(Schema.Array(Schema.String)),
    cursor: optional(Schema.String),
    /**
     * With `?sort=` or `?find=`, which read the folder whole: how many files that found, on every
     * page. `exact` is false when it stopped reading (`STORAGE_COUNT_MAX`).
     */
    found: optional(Schema.Struct({ files: Schema.Finite, exact: Schema.Boolean })),
  }),
]);
export type StorageResponse = typeof StorageResponse.Type;

/** Files and bytes under a prefix. `exact` is false when it stopped counting (`STORAGE_COUNT_MAX`). */
export const StorageUsage = Schema.Struct({
  prefix: Schema.String,
  files: Schema.Finite,
  bytes: Schema.Finite,
  exact: Schema.Boolean,
});
export type StorageUsage = typeof StorageUsage.Type;

/** Files a usage count reads at most, per store. */
export const STORAGE_COUNT_MAX = 50_000;

/** `GET /v1/apps/:app/storage/usage`: each store's totals, and one store's by top-level folder. */
export const StorageUsageResponse = Schema.Struct({
  stores: Schema.Array(
    Schema.Struct({
      store: Schema.String,
      public: Schema.Boolean,
      expireAfterDays: optional(Schema.Finite),
      total: StorageUsage,
      /** Its largest top-level folders, and `''` for the files in none. */
      folders: Schema.Array(StorageUsage),
      /** Its newest file, when all were counted; `by` as an object's `writtenBy`. */
      lastWrite: optional(
        Schema.Struct({ key: Schema.String, at: Schema.String, by: optional(Schema.String) }),
      ),
    }),
  ),
});
export type StorageUsageResponse = typeof StorageUsageResponse.Type;

/** `GET /v1/apps/:app/storage/object`: one file. */
export const StoredObject = Schema.Struct({
  ...StoredObjectInfo.fields,
  cacheControl: optional(Schema.String),
  /** The deployment that wrote it. */
  rev: optional(Schema.String),
  /** A public store's: where the edge serves it. */
  publicUrl: optional(Schema.String),
  /** A presigned GET, five minutes long, for the preview and a download. */
  url: Schema.String,
});
export type StoredObject = typeof StoredObject.Type;

export const STORAGE_UPLOAD_MAX = 50;

/** Asks for a presigned PUT per file. One that exists already is refused (409 `exists`) unless `replace`. */
export const StorageUploadRequest = Schema.Struct({
  store: Schema.String,
  replace: optional(Schema.Boolean),
  files: Schema.Array(
    Schema.Struct({
      key: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(900)),
      size: Schema.Int,
      type: optional(Schema.String),
      cacheControl: optional(Schema.String),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(STORAGE_UPLOAD_MAX)),
});
export type StorageUploadRequest = typeof StorageUploadRequest.Type;

export const StorageUploadResponse = Schema.Struct({
  uploads: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      url: Schema.String,
      /** Headers the PUT must send. */
      headers: Schema.Record(Schema.String, Schema.String),
    }),
  ),
});
export type StorageUploadResponse = typeof StorageUploadResponse.Type;

/** After the PUTs: records them, and has the edge drop a public store's old copies. */
export const StorageUploadedRequest = Schema.Struct({
  store: Schema.String,
  keys: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(STORAGE_UPLOAD_MAX)),
  replaced: optional(Schema.Array(Schema.String)),
});
export type StorageUploadedRequest = typeof StorageUploadedRequest.Type;

export const StorageDeleteRequest = Schema.Struct({
  store: Schema.String,
  keys: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type StorageDeleteRequest = typeof StorageDeleteRequest.Type;

export const UrlResponse = Schema.Struct({ url: Schema.String });
export type UrlResponse = typeof UrlResponse.Type;

export const CronRunResponse = Schema.Struct({ started: Schema.String });
export type CronRunResponse = typeof CronRunResponse.Type;

/** `payload` is the JSON the `invoke` handler gets, as `Jobs.invoke(name, payload)` would pass it. */
export const InvokeJobRequest = Schema.Struct({ payload: optional(Schema.Unknown) });
export type InvokeJobRequest = typeof InvokeJobRequest.Type;

export const InvokeJobResponse = Schema.Struct({
  /** The handler's name. */
  invoked: Schema.String,
  stage: Schema.String,
  /** The run's trace (`plat traces <trace>`, `plat logs --trace <trace>`). */
  trace: Schema.String,
  /** The payload's size as the worker gets it. */
  bytes: Schema.Number,
});
export type InvokeJobResponse = typeof InvokeJobResponse.Type;

/** `POST /v1/apps/:app/queues/:name/messages` and `/events/:name/publish`: what app code would send. */
export const SendJobRequest = Schema.Struct({
  /** The JSON the queue's or event's schema encodes to; checked against it when the manifest has one. */
  payload: optional(Schema.Unknown),
  /** Queues only: wait this long first. */
  delaySeconds: optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 900 }))),
  /** The trace of the run whose payload this sends again. */
  rerunOf: optional(Schema.String),
});
export type SendJobRequest = typeof SendJobRequest.Type;

export const SendJobResponse = Schema.Struct({ trace: Schema.String, bytes: Schema.Finite });
export type SendJobResponse = typeof SendJobResponse.Type;

// ---------------------------------------------------------------------------
// Email messages
// ---------------------------------------------------------------------------

/** How long a sent message is listed, and its body kept. */
export const EMAIL_MESSAGE_DAYS = 30;

export const EmailEventType = Schema.Literals([
  'sent',
  'delivered',
  'delayed',
  'bounced',
  'complained',
  'rejected',
]);
export type EmailEventType = typeof EmailEventType.Type;

export const SentEmail = Schema.Struct({
  /** SES's message id. */
  id: Schema.String,
  ts: Schema.String,
  to: Schema.String,
  subject: Schema.String,
  /** `Email.send`'s `tag`, when it gave one. */
  tag: optional(Schema.String),
  /** What became of it: the furthest any of its events says it got, whatever order they came in. */
  status: EmailEventType,
  events: Schema.Array(
    Schema.Struct({
      type: EmailEventType,
      ts: Schema.String,
      /** What the receiving server said. */
      detail: optional(Schema.String),
    }),
  ),
  from: optional(Schema.String),
  bytes: optional(Schema.Finite),
  /** What sent it: a map node's id (`uses.ts`), and its trace. */
  sentBy: optional(Schema.String),
  trace: optional(Schema.String),
  /** Whether its body was kept (`email.keepBodies`). */
  body: Schema.Boolean,
});
export type SentEmail = typeof SentEmail.Type;

export const SentEmailsResponse = Schema.Struct({
  /** Newest first. */
  messages: Schema.Array(SentEmail),
  cursor: optional(Schema.String),
});
export type SentEmailsResponse = typeof SentEmailsResponse.Type;

/** A sent message's body, for the console's preview (sandboxed). */
export const EmailBodyResponse = Schema.Struct({
  html: optional(Schema.String),
  text: optional(Schema.String),
});
export type EmailBodyResponse = typeof EmailBodyResponse.Type;

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------

/** An event seen on a channel while the console listens. Nothing is stored. */
export const RealtimeMessage = Schema.Struct({
  ts: Schema.String,
  channel: Schema.String,
  event: Schema.Unknown,
  bytes: Schema.Finite,
});
export type RealtimeMessage = typeof RealtimeMessage.Type;

export const RealtimePublishRequest = Schema.Struct({
  /** A concrete channel, one a declared pattern covers. */
  channel: Schema.String,
  /** The JSON its schema encodes to; checked against it when the manifest has one. */
  event: Schema.Unknown,
});
export type RealtimePublishRequest = typeof RealtimePublishRequest.Type;

// ---------------------------------------------------------------------------
// The metrics board
// ---------------------------------------------------------------------------

export const BOARD_MAX_CHARTS = 24;

export const BoardChart = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,40}$/)),
  title: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
  view: MetricsView,
  /** Across the whole board, or half of it. */
  wide: optional(Schema.Boolean),
});
export type BoardChart = typeof BoardChart.Type;

/** An app's charts, the same for everyone who can open it. */
export const Board = Schema.Struct({
  charts: Schema.Array(BoardChart).check(Schema.isMaxLength(BOARD_MAX_CHARTS)),
  /** False while nobody has changed it: the charts are the platform's own choice for the app. */
  saved: Schema.Boolean,
  updatedAt: optional(Schema.String),
  updatedBy: optional(Schema.String),
});
export type Board = typeof Board.Type;

export const SaveBoardRequest = Schema.Struct({
  charts: Schema.Array(BoardChart).check(Schema.isMaxLength(BOARD_MAX_CHARTS)),
  /** The `updatedAt` the change was made to; 409 `changed` when someone saved since. */
  base: optional(Schema.String),
});
export type SaveBoardRequest = typeof SaveBoardRequest.Type;

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

/** A name in DNS that has to say something for a host to work, and whether it does. */
export const DnsRecordCheck = Schema.Struct({
  type: Schema.Literals(['CNAME', 'A', 'AAAA']),
  name: Schema.String,
  /** What it should answer. */
  value: Schema.String,
  /** What it answers now, when that's something else. */
  found: optional(Schema.Array(Schema.String)),
  ok: Schema.Boolean,
});
export type DnsRecordCheck = typeof DnsRecordCheck.Type;

/** A host that serves one of an app's stages, as the control plane found it just now. */
export const DomainStatus = Schema.Struct({
  host: Schema.String,
  stage: Schema.String,
  /** The stage's own host under the platform's zone, or one from `platform.config.ts`. */
  own: Schema.Boolean,
  /** Read from a TLS handshake with the host; null when it didn't answer one. */
  certificate: Schema.NullOr(
    Schema.Struct({
      /** The name on it: the host, or a wildcard that covers it. */
      subject: Schema.String,
      expiresAt: Schema.String,
      /** `ECDSA P-384`. */
      key: optional(Schema.String),
    }),
  ),
  /** Records someone has to have added. Empty for a name the platform's own wildcard answers. */
  records: Schema.Array(DnsRecordCheck),
  /** Whether the host reaches the platform's edge. */
  reachable: Schema.Boolean,
  /** Why it doesn't, when it doesn't (`StageRecord.servedElsewhere`). */
  problem: optional(Schema.String),
});
export type DomainStatus = typeof DomainStatus.Type;

export const DomainsResponse = Schema.Struct({
  checkedAt: Schema.String,
  domains: Schema.Array(DomainStatus),
});
export type DomainsResponse = typeof DomainsResponse.Type;

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

export const AdminOverview = Schema.Struct({
  members: Schema.Array(Schema.Struct({ github: Schema.String, role: MemberRole })),
  limits: Schema.Struct({
    appsPerMember: Schema.Finite,
    stagesPerApp: Schema.Finite,
    emailsPerDay: Schema.Finite,
    edgeRequestsPerMinute: optional(Schema.Finite),
    edgeFloorAt: optional(Schema.Finite),
  }),
  apps: Schema.Finite,
  stages: Schema.Finite,
  previews: Schema.Finite,
  /** Apps with a stage whose uptime check is failing. */
  down: Schema.Array(Schema.String),
  cost: Schema.Struct({ total: Schema.NullOr(CostResponse), shared: Schema.NullOr(CostResponse) }),
});
export type AdminOverview = typeof AdminOverview.Type;

/** Requests the edge's web ACL handled in one bucket (CloudWatch `Sum`s). */
export const EdgeFloorPoint = Schema.Struct({
  ts: Schema.String,
  /** Blocked by the per-client floor. */
  blocked: Schema.Finite,
  /** Let through (every request the web ACL saw and allowed). */
  allowed: Schema.Finite,
});
export type EdgeFloorPoint = typeof EdgeFloorPoint.Type;

/** A request the floor blocked, from WAF's sample of the last three hours. */
export const EdgeFloorSample = Schema.Struct({
  at: Schema.String,
  host: Schema.String,
  client: Schema.String,
  country: optional(Schema.String),
  method: Schema.String,
  path: Schema.String,
});
export type EdgeFloorSample = typeof EdgeFloorSample.Type;

/** Whether the edge floor is on, since when, and why it turned on or off. */
export const EdgeFloorState = Schema.Struct({
  on: Schema.Boolean,
  /** Absent until it first turns on. */
  since: optional(Schema.String),
  why: optional(Schema.String),
});
export type EdgeFloorState = typeof EdgeFloorState.Type;

/**
 * The edge's per-client request floor across every app: on only while the
 * whole edge is busy (`limits.edgeFloorAt`), then `limits.edgeRequestsPerMinute`
 * per client and host. Counts cover the range whether or not it was on then.
 */
export const EdgeFloorResponse = Schema.Struct({
  /** False when the platform has no floor; the rest is then empty. */
  enabled: Schema.Boolean,
  state: EdgeFloorState,
  /** Requests per client per host per minute while it's on. */
  limit: optional(Schema.Finite),
  /** Requests per minute across the edge that turn it on. */
  threshold: optional(Schema.Finite),
  res: Resolution,
  totals: Schema.Struct({ blocked: Schema.Finite, allowed: Schema.Finite }),
  points: Schema.Array(EdgeFloorPoint),
  /** Newest first. WAF samples a share of requests, so counts here undercount. */
  samples: Schema.Array(EdgeFloorSample),
});
export type EdgeFloorResponse = typeof EdgeFloorResponse.Type;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Body of every API error, whatever the status. */
export const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    /** What a refused write found in its way (`Conflict`). */
    current: Schema.optional(Schema.Unknown),
    /** And what it expected there that's been deleted (`Conflict`). */
    gone: Schema.optional(Schema.Unknown),
  }),
});
export type ApiErrorBody = typeof ApiErrorBody.Type;

export * from './analytics-api.ts';
