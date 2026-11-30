/** Registering apps, and the summaries the console's home and `plat apps` show. */
import {
  type AlertRule,
  type AppRecord,
  type AppSummary,
  hostLabels,
  hostsOf,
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
  PlatformApi,
} from '@ericminassian/platform-core/platform-api';
import { DateTime, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { AlertRules } from '../alerts/rules.ts';
import { canAccessApp, canAdoptAppName, canCreateApp, canSetOwners } from '../authz.ts';
import { Settings } from '../config.ts';
import { Dns } from '../dns.ts';
import { type Patch, Store } from '../store.ts';
import { TelemetryQuery } from '../telemetry/query.ts';
import { Access, publicStage, publicSummary } from './access.ts';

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
    const alerts = yield* AlertRules;
    const dns = yield* Dns;
    const settings = yield* Settings;
    const store = yield* Store;
    const telemetry = yield* TelemetryQuery;
    const exists = (name: string) => new Conflict({ code: 'exists', message: `app ${name} already exists` });

    /**
     * `alerts`: the app's counts, when the rules could be read. `everyStage`: read every live
     * stage's deployment for its parts (one app's page), not prod's alone (the list of apps).
     * What doesn't depend on the stages is read with them: two rounds of reads in all.
     */
    const summarize = Effect.fn('summarize')(function* (
      app: AppRecord,
      alertsOf: Effect.Effect<Option.Option<AlertCounts>>,
      everyStage = false,
    ) {
      const [stages, deployments, cost, prodTraffic, appAlerts] = yield* Effect.all(
        [
          store.listStages(app.name),
          store.listDeployments(app.name, 1),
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
      const [health, live, lives] = yield* Effect.all(
        [
          prod ? ifAvailable('health', telemetry.health(app.name, prod.up ?? null)) : Effect.succeedNone,
          prod?.currentDeployment
            ? store.getAppDeployment(app.name, prod.currentDeployment)
            : Effect.succeedNone,
          Effect.forEach(
            others,
            (s) =>
              Effect.map(
                store.getAppDeployment(app.name, s.currentDeployment!),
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
        ...(Option.isSome(traffic) ? { traffic: traffic.value } : {}),
        ...(Option.isSome(appAlerts) ? { alerts: appAlerts.value } : {}),
        ...(Option.isSome(live) ? { listed: live.value.manifest?.listed ?? true } : {}),
        ...(Object.keys(features).length ? { features } : {}),
        ...(hosts.length ? { hosts } : {}),
      } satisfies AppSummary;
    });

    const noAlerts: AlertCounts = { total: 0, alarm: 0 };

    return handlers.handleAll({
      list: () =>
        Effect.gen(function* () {
          // One read of every app's rules rather than one per app, beside the apps'.
          const [me, apps, counts] = yield* Effect.all(
            [access.member, store.listApps, ifAvailable('alerts', Effect.map(alerts.listAll, alertCounts))],
            { concurrency: 'unbounded' },
          );
          const visible = apps.filter((a) => canAccessApp(me, a));
          const summaries = yield* Effect.forEach(
            visible,
            (app) => summarize(app, Effect.succeed(Option.map(counts, (c) => c.get(app.name) ?? noAlerts))),
            { concurrency: 8 },
          );
          return summaries.toSorted((x, y) => x.app.name.localeCompare(y.app.name));
        }),

      create: ({ payload }) =>
        Effect.gen(function* () {
          const me = yield* access.member;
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
          if (Option.isSome(yield* store.getApp(name))) return yield* exists(name);
          const mine = (yield* store.listApps).filter(
            (a) => a.createdBy.toLowerCase() === me.github.toLowerCase(),
          ).length;
          const allowed = canCreateApp(me, mine, settings.platform);
          if (!allowed.ok) return yield* LimitReached.of(allowed.reason);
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
          const record: AppRecord = {
            name,
            repo,
            ...(payload.description ? { description: payload.description } : {}),
            owners: [me.github],
            createdBy: me.github,
            createdAt: DateTime.formatIso(yield* DateTime.now),
            ...(adopt ? { adopted: true } : {}),
          };
          // Another request may have registered the name since the check above.
          yield* store
            .createApp(record)
            .pipe(Effect.catchTag('AlreadyExists', () => Effect.fail(exists(name))));
          return record;
        }),

      get: ({ params }) =>
        Effect.gen(function* () {
          const { app } = yield* access.memberApp(params.app);
          const counts = ifAvailable(
            'alerts',
            Effect.map(alerts.list(app.name), (rules) => alertCounts(rules).get(app.name) ?? noAlerts),
          );
          return yield* summarize(app, counts, true);
        }),

      update: ({ params, payload }) =>
        Effect.gen(function* () {
          const { app, member } = yield* access.memberApp(params.app);
          if (payload.owners !== undefined) {
            const decision = canSetOwners(member, app.owners, payload.owners, settings.platform);
            if (!decision.ok) return yield* new Forbidden({ code: 'admins_only', message: decision.reason });
          }
          const patch: Patch<AppRecord> = {
            ...(payload.description !== undefined ? { description: payload.description } : {}),
            ...(payload.repo !== undefined ? { repo: payload.repo } : {}),
            // Another repo's visibility is unknown until its first CI deploy.
            ...(payload.repo !== undefined && payload.repo.toLowerCase() !== app.repo.toLowerCase()
              ? { repoVisibility: undefined }
              : {}),
            ...(payload.owners !== undefined ? { owners: [...new Set(payload.owners)] } : {}),
          };
          if (Object.keys(patch).length === 0) return app;
          return yield* store.updateApp(app.name, patch);
        }),

      remove: ({ params }) =>
        Effect.gen(function* () {
          const { app } = yield* access.memberApp(params.app);
          const live = (yield* store.listStages(app.name)).filter((s) => s.status !== 'destroyed');
          if (live.length) {
            return yield* new Conflict({
              code: 'has_stages',
              message: `destroy stages first: ${live.map((s) => s.stage).join(', ')}`,
            });
          }
          // Its rules first: an app registered again under the name starts without them,
          // and removing them again is harmless where orphans aren't.
          yield* alerts.removeAll(app.name);
          return yield* store.deleteApp(app.name);
        }),
    });
  }),
);
