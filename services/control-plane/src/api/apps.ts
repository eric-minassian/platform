/** Registering apps, and the summaries the console's home and `plat apps` show. */
import {
  type AlertRule,
  type AppAccess,
  type AppRecord,
  type AppSummary,
  findMember,
  hostLabels,
  OPEN_ACCESS,
  hostsOf,
  personalOrgName,
  platformNames,
  PROD_STAGE,
  stageFeatures,
  stageHost,
  validateAppName,
} from '@ericminassian/platform-core';
import {
  BadRequest,
  Conflict,
  Forbidden,
  LimitReached,
  type MemberPrincipal,
  NotFound,
  PlatformApi,
  CurrentMember,
} from '@ericminassian/platform-core/platform-api';
import { DateTime, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { StageAccess } from '../access.ts';
import {
  canAccessApp,
  canAdoptAppName,
  canCreateApp,
  canCreateAppIn,
  canCreateOrg,
  canMoveApp,
  canSeeOrg,
  refusal,
  vaultUnchanged,
} from '../authz.ts';
import { Settings } from '../config.ts';
import { changesBetween } from '../diff.ts';
import { Dns } from '../dns.ts';
import { Issues } from '../issues.ts';
import type { AppItem, OrgItem } from '../records.ts';
import { Removal } from '../removal.ts';
import { Activity } from '../repos/activity.ts';
import { AlertRules } from '../repos/alert-rules.ts';
import { Apps } from '../repos/apps.ts';
import { Deployments } from '../repos/deployments.ts';
import { Orgs } from '../repos/orgs.ts';
import { Stages } from '../repos/stages.ts';
import type { Patch } from '../repos/state.ts';
import { TelemetryQuery } from '../telemetry/query.ts';
import { Access, appRecordOf, publicLive, publicStage, publicSummary } from './access.ts';
import { newOrg } from './orgs.ts';

/** Telemetry a view shows if it can read it; the view is still useful without. */
export const ifAvailable = <A>(what: string, effect: Effect.Effect<A>): Effect.Effect<Option.Option<A>> =>
  effect.pipe(
    Effect.asSome,
    Effect.catchCause((cause) =>
      Effect.as(Effect.logWarning(`app summary without ${what}`, cause), Option.none<A>()),
    ),
  );

type AlertCounts = NonNullable<AppSummary['alerts']>;

/** Each app's rules and how many of them are firing (enabled and in alarm), by app (pure). */
export function alertCounts(rules: ReadonlyArray<AlertRule>): Map<string, AlertCounts> {
  const out = new Map<string, AlertCounts>();
  for (const r of rules) {
    const prev = out.get(r.app) ?? { total: 0, alarm: 0 };
    out.set(r.app, { total: prev.total + 1, alarm: prev.alarm + (r.enabled && r.state === 'alarm' ? 1 : 0) });
  }
  return out;
}

export const AppsLive = HttpApiBuilder.group(
  PlatformApi,
  'apps',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const activity = yield* Activity;
    const stageAccess = yield* StageAccess;
    const alerts = yield* AlertRules;
    const dns = yield* Dns;
    const issues = yield* Issues;
    const removal = yield* Removal;
    const settings = yield* Settings;
    const appRepo = yield* Apps;
    const deploymentRepo = yield* Deployments;
    const orgRepo = yield* Orgs;
    const stageRepo = yield* Stages;
    const telemetry = yield* TelemetryQuery;
    const exists = (name: string) => new Conflict({ code: 'exists', message: `app ${name} already exists` });

    /**
     * `alerts`: the app's counts, when the rules could be read. `everyStage`: read every live
     * stage's deployment for its parts (one app's page), not prod's alone (the list of apps).
     * What doesn't depend on the stages is read with them; the rest, its issues' parts among them,
     * in a second round.
     */
    const summarize = Effect.fn('summarize')(function* (
      app: AppRecord,
      alertsOf: Effect.Effect<Option.Option<AlertCounts>>,
      everyStage = false,
    ) {
      const [stages, deployments, cost, prodTraffic, appAlerts] = yield* Effect.all(
        [
          stageRepo.list(app.name),
          deploymentRepo.list(app.name, 1),
          ifAvailable('cost', telemetry.cost(app.name)),
          // Shown only with a live prod.
          ifAvailable('traffic', telemetry.traffic(app.name)),
          alertsOf,
        ],
        { concurrency: 'unbounded' },
      );
      const prod = stages.find((s) => s.stage === PROD_STAGE && s.status === 'active');
      const others = everyStage
        ? stages.filter((s) => s !== prod && s.status === 'active' && s.currentDeployment)
        : [];
      const [health, live, attention, lives] = yield* Effect.all(
        [
          prod ? ifAvailable('health', telemetry.health(app.name, prod.up ?? null)) : Effect.succeedNone,
          prod?.currentDeployment
            ? deploymentRepo.getWithManifest(app.name, prod.currentDeployment)
            : Effect.succeedNone,
          ifAvailable('issues', issues.count(app.name, stages)),
          Effect.forEach(
            others,
            (s) =>
              Effect.map(
                deploymentRepo.getWithManifest(app.name, s.currentDeployment!),
                (d) => [s.stage, d] as const,
              ),
            { concurrency: 'unbounded' },
          ),
        ],
        { concurrency: 'unbounded' },
      );
      const traffic = prod ? prodTraffic : Option.none();
      const features = Object.fromEntries(
        [...(prod ? [[prod.stage, live] as const] : []), ...lives].flatMap(([stage, d]) =>
          Option.isSome(d) && d.value.manifest ? [[stage, stageFeatures(d.value.manifest)]] : [],
        ),
      );
      const lastDeployment = deployments[0];
      const hosts = hostsOf(settings.platform.hosts, app.name);
      return {
        app,
        stages: stages.filter((s) => s.status !== 'destroyed').map(publicStage),
        health: Option.getOrNull(health),
        ...(Option.isSome(cost) ? { costMonthToDateUsd: cost.value.monthToDateUsd } : {}),
        ...(lastDeployment ? { lastDeployment: publicSummary(lastDeployment) } : {}),
        ...(Option.isSome(live) ? { liveDeployment: publicLive(live.value) } : {}),
        ...(Option.isSome(traffic) ? { traffic: traffic.value } : {}),
        ...(Option.isSome(appAlerts) ? { alerts: appAlerts.value } : {}),
        ...(Option.isSome(attention) ? { issues: attention.value } : {}),
        ...(Option.isSome(live) ? { listed: live.value.manifest?.listed ?? true } : {}),
        ...(Object.keys(features).length ? { features } : {}),
        ...(hosts.length ? { hosts } : {}),
        prodHost: stageHost(app.name, PROD_STAGE, settings.platform.domain),
      } satisfies AppSummary;
    });

    const noAlerts: AlertCounts = { total: 0, alarm: 0 };

    /**
     * The org a new app is registered in: the one named, which the caller
     * must be a member of, or else their personal org, made the first time.
     */
    const orgForNewApp = Effect.fn('orgForNewApp')(function* (
      me: MemberPrincipal,
      named: string | undefined,
    ) {
      if (named !== undefined) {
        const org = yield* orgRepo.get(named);
        if (Option.isNone(org) || !canSeeOrg(me, org.value)) return yield* NotFound.of(`org ${named}`);
        return org.value;
      }
      const name = personalOrgName(me.github);
      const found = yield* orgRepo.get(name);
      if (Option.isSome(found)) return found.value;
      const may = canCreateOrg(me, name, settings.platform);
      if (!may.ok) return yield* BadRequest.of(`${may.reason}; name an org to register the app in`);
      const org = newOrg(name, me.github, DateTime.formatIso(yield* DateTime.now));
      // Made since the read by another request: that one stands.
      return yield* orgRepo.create(org).pipe(
        Effect.as(org),
        Effect.catchTag('AlreadyExists', (e) =>
          Effect.flatMap(
            orgRepo.get(name, true),
            Option.match({ onNone: () => Effect.die(e), onSome: (o) => Effect.succeed<OrgItem>(o) }),
          ),
        ),
      );
    });

    return handlers.handleAll({
      list: Effect.fn('apps.list')(function* () {
        // One read of every app's rules rather than one per app, beside the apps' and orgs'.
        const [me, apps, orgs, counts] = yield* Effect.all(
          [
            CurrentMember,
            appRepo.list,
            orgRepo.list,
            ifAvailable('alerts', Effect.map(alerts.listAll, alertCounts)),
          ],
          { concurrency: 'unbounded' },
        );
        const orgOf = new Map(orgs.map((o) => [o.name, o]));
        const visible = apps.filter((a) => canAccessApp(me, orgOf.get(a.org)));
        const summaries = yield* Effect.forEach(
          visible,
          (app) =>
            summarize(
              appRecordOf(app, Option.fromNullishOr(orgOf.get(app.org))),
              Effect.succeed(Option.map(counts, (c) => c.get(app.name) ?? noAlerts)),
            ),
          { concurrency: 8 },
        );
        return summaries.toSorted((x, y) => x.app.name.localeCompare(y.app.name));
      }),

      create: Effect.fn('apps.create')(function* ({ payload }) {
        const me = yield* CurrentMember;
        const { name, repo } = payload;
        const adopt = payload.adopt === true;
        if (adopt) {
          const may = canAdoptAppName(me);
          if (!may.ok) return yield* new Forbidden({ code: 'admins_only', message: may.reason });
        }
        // A label in `hosts` is a host entry in the route store, which would shadow the app's, so
        // not even an adopted name may be one. An adopted name may be a reserved one: an app
        // moving onto the platform keeps the name the root zone gives it until it moves.
        const nameErr = validateAppName(name, [
          ...(adopt ? [] : settings.platform.reservedAppNames),
          ...hostLabels(settings.platform.hosts, settings.platform.domain),
        ]);
        if (nameErr) return yield* BadRequest.of(nameErr);
        if (Option.isSome(yield* appRepo.get(name))) return yield* exists(name);
        const mine = (yield* appRepo.list).filter(
          (a) => a.createdBy.toLowerCase() === me.github.toLowerCase(),
        ).length;
        const allowed = canCreateApp(me, mine, settings.platform);
        if (!allowed.ok) return yield* LimitReached.of(allowed.reason);
        const org = yield* orgForNewApp(me, payload.org);
        const member = canCreateAppIn(me, org);
        if (!member.ok) return yield* refusal(member);
        // Adopted, the name answering elsewhere is expected: its prod deploys skip the edge checks
        // until it points at the edge (`servedElsewhere`).
        if (!adopt) {
          const conflict = yield* dns.hostConflict(
            stageHost(name, PROD_STAGE, settings.platform.domain),
            settings.platform.edgeHost,
          );
          if (Option.isSome(conflict))
            return yield* new Conflict({ code: 'dns_conflict', message: conflict.value });
        }
        const record: AppItem = {
          name,
          repo,
          ...(payload.description ? { description: payload.description } : {}),
          org: org.name,
          createdBy: me.github,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          ...(adopt ? { adopted: true } : {}),
        };
        // Another request may have registered the name, or deleted the org, since the checks above.
        yield* appRepo.create(record).pipe(
          Effect.catchTags({
            AlreadyExists: () => Effect.fail(exists(name)),
            OrgGone: () => Effect.fail(NotFound.of(`org ${org.name}`)),
          }),
        );
        yield* activity.record(name, {
          actor: me.github,
          kind: 'app.create',
          ...(adopt ? { note: 'Adopted: the name keeps answering where it did until it moves' } : {}),
        });
        return appRecordOf(record, Option.some(org));
      }),

      get: Effect.fn('apps.get')(function* ({ params }) {
        const { app, org } = yield* access.memberApp(params.app);
        const counts = ifAvailable(
          'alerts',
          Effect.map(alerts.list(app.name), (rules) => alertCounts(rules).get(app.name) ?? noAlerts),
        );
        return yield* summarize(appRecordOf(app, org), counts, true);
      }),

      update: Effect.fn('apps.update')(function* ({ params, payload }) {
        const found = yield* access.memberApp(params.app);
        const { member } = found;
        let { app, org } = found;
        const settable = (a: AppItem) => ({ org: a.org, repo: a.repo, description: a.description });
        if (payload.org !== undefined && payload.org !== app.org) {
          yield* vaultUnchanged(app.name, 'move');
          const to = yield* orgRepo.get(payload.org);
          if (Option.isNone(to) || !canSeeOrg(member, to.value))
            return yield* NotFound.of(`org ${payload.org}`);
          // An app whose org is gone (admins alone see it) has nobody to take it from.
          const decision = Option.isSome(org)
            ? canMoveApp(member, org.value, to.value)
            : { ok: true as const };
          if (!decision.ok) return yield* refusal(decision);
          if (!(yield* appRepo.move(app.name, app.org, to.value.name))) {
            return yield* new Conflict({
              code: 'changed',
              message: `${app.name} or ${to.value.name} changed meanwhile; try again`,
            });
          }
          app = { ...app, org: to.value.name };
          org = to;
          // Its old org's members lose it, protected stages included.
          yield* stageAccess.renew(app.name).pipe(Effect.orDie);
          app = Option.getOrElse(yield* appRepo.get(app.name), () => app);
        }
        const patch: Patch<Omit<AppItem, 'name' | 'org'>> = {
          ...(payload.description !== undefined ? { description: payload.description } : {}),
          ...(payload.repo !== undefined ? { repo: payload.repo } : {}),
          // Another repo's visibility is unknown until its first CI deploy.
          ...(payload.repo !== undefined && payload.repo.toLowerCase() !== app.repo.toLowerCase()
            ? { repoVisibility: undefined }
            : {}),
        };
        if (Object.keys(patch).length) app = yield* appRepo.update(app.name, patch);
        const changes = changesBetween(settable(found.app), settable(app));
        if (changes.length)
          yield* activity.record(app.name, { actor: member.github, kind: 'app.update', changes });
        return appRecordOf(app, org);
      }),

      setAccess: Effect.fn('apps.setAccess')(function* ({ params, payload }) {
        // The gate signs viewers in at the console: protecting it would lock everyone out, whoever asks.
        if (params.app === platformNames.controlPlaneApp) {
          return yield* new Forbidden({
            code: 'console',
            message: `${params.app} is the console, where viewers of protected stages sign in: it stays open`,
          });
        }
        yield* vaultUnchanged(params.app, 'protect');
        const { app, member: me } = yield* access.memberApp(params.app);
        const members: string[] = [];
        for (const login of payload.members) {
          const member = findMember(settings.platform, login);
          if (!member)
            return yield* new BadRequest({
              code: 'not_a_platform_member',
              message: `${login} is not a platform member`,
            });
          if (!members.includes(member.github)) members.push(member.github);
        }
        const next: AppAccess = { protect: payload.protect, members, emails: [...new Set(payload.emails)] };
        const before = app.access ?? OPEN_ACCESS;
        const same =
          before.protect === next.protect &&
          before.members.join() === next.members.join() &&
          before.emails.join() === next.emails.join();
        // Any change ends everyone's cookies: who lost access can't keep one.
        const updated = same
          ? app
          : yield* appRepo.update(app.name, { access: next, accessEpoch: (app.accessEpoch ?? 0) + 1 });
        yield* stageAccess.converge(updated).pipe(Effect.orDie);
        if (!same)
          yield* activity.record(app.name, {
            actor: me.github,
            kind: 'access.update',
            changes: changesBetween(before, next),
          });
        return next;
      }),

      rotateAccess: Effect.fn('apps.rotateAccess')(function* ({ params }) {
        const { app, member } = yield* access.memberApp(params.app);
        yield* stageAccess.renew(app.name).pipe(Effect.orDie);
        yield* Effect.logInfo('access keys rotated').pipe(
          Effect.annotateLogs({ app: app.name, by: member.github }),
        );
        yield* activity.record(app.name, { actor: member.github, kind: 'access.rotate' });
      }),

      remove: Effect.fn('apps.remove')(function* ({ params, query }) {
        yield* vaultUnchanged(params.app, 'delete');
        const { app, member } = yield* access.memberApp(params.app);
        if (app.name === platformNames.controlPlaneApp)
          return yield* new Forbidden({
            code: 'console',
            message: `${app.name} is the console, the platform's own app: it goes with the platform`,
          });
        if (query.confirm === undefined) {
          // Consistent: past this, any stage it has is destroyed with it.
          const live = (yield* stageRepo.list(app.name, true)).filter((s) => s.status !== 'destroyed');
          if (live.length)
            return yield* new Conflict({
              code: 'has_stages',
              message: `destroy stages first: ${live.map((s) => s.stage).join(', ')}`,
            });
        } else if (query.confirm !== app.name)
          return yield* BadRequest.of(`deleting ${app.name} with its stages needs ?confirm=${app.name}`);
        const status = yield* removal.deleteApp(app, member.github);
        return status === 'deleting' ? { status } : undefined;
      }),
    });
  }),
);
