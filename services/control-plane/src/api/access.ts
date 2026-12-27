/**
 * Who may do what, for the handlers: the caller is `CurrentPrincipal` (from
 * `Authenticated`), and the rules are the pure ones in authz.ts.
 */
import {
  type AppRecord,
  type DeploymentRecord,
  type OrgRecord,
  PROD_STAGE,
  type ResolvedManifest,
  type StageRecord,
  validateStageName,
} from '@ericminassian/platform-core';
import {
  BadRequest,
  CurrentMember,
  CurrentPrincipal,
  Forbidden,
  type MemberPrincipal,
  NotFound,
} from '@ericminassian/platform-core/platform-api';
import { Context, Effect, Layer, Option } from 'effect';
import { canAccessApp, canSeeOrg, checkStageAccess, type StageAction } from '../authz.ts';
import { Settings } from '../config.ts';
import type {
  AppItem,
  DeploymentItem,
  DeploymentSummary,
  DeploymentWithManifest,
  OrgItem,
  StageItem,
} from '../records.ts';
import { Apps } from '../repos/apps.ts';
import { Deployments } from '../repos/deployments.ts';
import { Orgs } from '../repos/orgs.ts';
import { Stages } from '../repos/stages.ts';

export class Access extends Context.Service<
  Access,
  {
    /**
     * An app the (member) caller may manage, and its org (none only if it
     * was deleted from under the app, when admins alone see it). Apps they
     * can't see are "not found".
     */
    memberApp(name: string): Effect.Effect<
      {
        readonly app: AppItem;
        readonly org: Option.Option<OrgItem>;
        readonly member: MemberPrincipal;
      },
      NotFound,
      CurrentMember
    >;
    /** An app for a stage-scoped action; members and (rule-checked) CI runs are allowed. */
    stageApp(
      name: string,
      stage: string,
      action?: StageAction,
    ): Effect.Effect<AppItem, Forbidden | NotFound, CurrentPrincipal>;
    /** An org the (member) caller may see. Orgs they can't see are "not found". */
    memberOrg(
      name: string,
      consistent?: boolean,
    ): Effect.Effect<{ readonly org: OrgItem; readonly member: MemberPrincipal }, NotFound, CurrentMember>;
    /** The manifest of the deployment live on a stage, if any. */
    liveManifest(app: string, stage: string): Effect.Effect<Option.Option<ResolvedManifest>>;
  }
>()('@ericminassian/platform-control-plane/Access') {
  static readonly layer: Layer.Layer<Access, never, Settings | Apps | Deployments | Orgs | Stages> =
    Layer.effect(
      Access,
      Effect.gen(function* () {
        const settings = yield* Settings;
        const appRepo = yield* Apps;
        const deploymentRepo = yield* Deployments;
        const orgRepo = yield* Orgs;
        const stageRepo = yield* Stages;

        const appAndOrg = Effect.fnUntraced(function* (name: string) {
          const app = yield* appRepo.get(name);
          if (Option.isNone(app)) return Option.none();
          const org = yield* orgRepo.get(app.value.org);
          return Option.some({ app: app.value, org });
        });

        const memberApp = Effect.fn('Access.memberApp')(function* (name: string) {
          const me = yield* CurrentMember;
          const found = yield* appAndOrg(name);
          if (Option.isNone(found) || !canAccessApp(me, Option.getOrUndefined(found.value.org)))
            return yield* NotFound.of(`app ${name}`);
          return { ...found.value, member: me };
        });

        const stageApp = Effect.fn('Access.stageApp')(function* (
          name: string,
          stage: string,
          action: StageAction = 'deploy',
        ) {
          const found = yield* appAndOrg(name);
          if (Option.isNone(found)) return yield* NotFound.of(`app ${name}`);
          const { app } = found.value;
          const org = Option.getOrUndefined(found.value.org);
          const p = yield* CurrentPrincipal;
          const decision = checkStageAccess(p, app, org, stage, settings.platform, action);
          if (!decision.ok) {
            if (p.kind === 'member' && !canAccessApp(p, org)) return yield* NotFound.of(`app ${name}`);
            return yield* new Forbidden({ code: 'forbidden', message: decision.reason });
          }
          return app;
        });

        const memberOrg = Effect.fn('Access.memberOrg')(function* (name: string, consistent?: boolean) {
          const me = yield* CurrentMember;
          const org = yield* orgRepo.get(name, consistent);
          if (Option.isNone(org) || !canSeeOrg(me, org.value)) return yield* NotFound.of(`org ${name}`);
          return { org: org.value, member: me };
        });

        const liveManifest = Effect.fn('Access.liveManifest')(function* (app: string, stage: string) {
          const st = yield* stageRepo.get(app, stage);
          const current = Option.flatMapNullishOr(st, (s) => s.currentDeployment);
          if (Option.isNone(current)) return Option.none<ResolvedManifest>();
          const deployment = yield* deploymentRepo.getWithManifest(app, current.value);
          return Option.flatMapNullishOr(deployment, (d) => d.manifest);
        });

        return Access.of({ memberApp, stageApp, memberOrg, liveManifest });
      }),
    );
}

/** An app as the API shows it: `owners` are its org's members, for clients from before orgs. */
export const appRecordOf = (
  { accessEpoch: _epoch, ...app }: AppItem,
  org: Option.Option<Pick<OrgRecord, 'members'>>,
): AppRecord => ({
  ...app,
  owners: Option.match(org, { onNone: () => [], onSome: (o) => o.members.map((m) => m.github) }),
});

/** An org as the API shows it: without the version its writes check. */
export const publicOrg = ({ version: _v, ...org }: OrgItem): OrgRecord => org;

/** `?stage=` (validated by the contract), prod when it's left out. */
export const stageOf = (stage: string | undefined): string => stage ?? PROD_STAGE;

/**
 * A stage named inside a request's body or JSON (a rule's, a series query's),
 * which the contract doesn't check as it checks `?stage=`; prod when left out.
 */
export const stageIn = (stage: string | undefined): Effect.Effect<string, BadRequest> => {
  const name = stage ?? PROD_STAGE;
  const problem = validateStageName(name);
  return problem ? Effect.fail(BadRequest.of(problem)) : Effect.succeed(name);
};

/** What the API shows of a stage: no route records (they name internal origins) or pinger state. */
export const publicStage = ({
  route: _r,
  previousRoute: _p,
  up: _u,
  upChangedAt: _c,
  failures: _f,
  emailPaused: _e,
  emailChangedAt: _ec,
  routePending: _rp,
  ...stage
}: StageItem): StageRecord => stage;

/**
 * What the API shows of a deployment: no route record (it holds the origin secret and the pin key),
 * server build, pin (the deployment's own read gives its deploy's caller that), or the response
 * headers its manifest already shows the source of.
 */
export const publicDeployment = ({
  route: _r,
  revisionId: _rv,
  version: _v,
  pin: _pin,
  responseHeaders: _h,
  ...deployment
}: DeploymentItem): DeploymentRecord => deployment;

/** A deployment as lists show it: without its manifest or event log (its own page reads those). */
export const publicSummary = (deployment: DeploymentSummary): DeploymentRecord =>
  publicDeployment({ ...deployment, events: [] });

/** A live deployment read with its manifest, as a list shows it. */
export const publicLive = ({ manifest: _m, ...deployment }: DeploymentWithManifest): DeploymentRecord =>
  publicSummary(deployment);
