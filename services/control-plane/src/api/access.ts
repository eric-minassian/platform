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
  CurrentPrincipal,
  Forbidden,
  type MemberPrincipal,
  NotFound,
} from '@ericminassian/platform-core/platform-api';
import { Context, Effect, Layer, Option } from 'effect';
import { canAccessApp, canSeeOrg, checkStageAccess, type StageAction } from '../authz.ts';
import { Settings } from '../config.ts';
import {
  type AppItem,
  type DeploymentItem,
  type DeploymentSummary,
  type OrgItem,
  type StageItem,
  Store,
} from '../store.ts';

export class Access extends Context.Service<
  Access,
  {
    /** The caller, who must be a member (not a CI run). */
    readonly member: Effect.Effect<MemberPrincipal, Forbidden, CurrentPrincipal>;
    /** The caller, who must be a platform admin. */
    readonly admin: Effect.Effect<MemberPrincipal, Forbidden, CurrentPrincipal>;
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
      Forbidden | NotFound,
      CurrentPrincipal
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
    ): Effect.Effect<
      { readonly org: OrgItem; readonly member: MemberPrincipal },
      Forbidden | NotFound,
      CurrentPrincipal
    >;
    /** The manifest of the deployment live on a stage, if any. */
    liveManifest(app: string, stage: string): Effect.Effect<Option.Option<ResolvedManifest>>;
  }
>()('@ericminassian/platform-control-plane/Access') {
  static readonly layer: Layer.Layer<Access, never, Settings | Store> = Layer.effect(
    Access,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const store = yield* Store;

      const member = CurrentPrincipal.pipe(
        Effect.filterOrFail(
          (p): p is MemberPrincipal => p.kind === 'member',
          () => new Forbidden({ code: 'members_only', message: 'this endpoint needs a member token' }),
        ),
      );

      const admin = member.pipe(
        Effect.filterOrFail(
          (m) => m.role === 'admin',
          () => new Forbidden({ code: 'admins_only', message: 'this endpoint is for platform admins' }),
        ),
      );

      const appAndOrg = Effect.fnUntraced(function* (name: string) {
        const app = yield* store.getApp(name);
        if (Option.isNone(app)) return Option.none();
        const org = yield* store.getOrg(app.value.org);
        return Option.some({ app: app.value, org });
      });

      const memberApp = Effect.fn('Access.memberApp')(function* (name: string) {
        const me = yield* member;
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
        const me = yield* member;
        const org = yield* store.getOrg(name, consistent);
        if (Option.isNone(org) || !canSeeOrg(me, org.value)) return yield* NotFound.of(`org ${name}`);
        return { org: org.value, member: me };
      });

      const liveManifest = Effect.fn('Access.liveManifest')(function* (app: string, stage: string) {
        const st = yield* store.getStage(app, stage);
        const current = Option.flatMapNullishOr(st, (s) => s.currentDeployment);
        if (Option.isNone(current)) return Option.none<ResolvedManifest>();
        const deployment = yield* store.getAppDeployment(app, current.value);
        return Option.flatMapNullishOr(deployment, (d) => d.manifest);
      });

      return Access.of({ member, admin, memberApp, stageApp, memberOrg, liveManifest });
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

/** `?stage=` (default prod), validated. */
export const stageParam = (stage: string | undefined): Effect.Effect<string, BadRequest> => {
  const name = stage ?? PROD_STAGE;
  const err = validateStageName(name);
  return err ? Effect.fail(BadRequest.of(err)) : Effect.succeed(name);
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
