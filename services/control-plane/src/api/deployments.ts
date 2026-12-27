/**
 * Stages and deployments: `plat deploy` creates a deployment, uploads its
 * artifacts with the forms it gets back, and starts it; the worker runs it.
 */
import {
  ACCESS_COOKIE,
  ACCESS_TOKEN_SECONDS,
  type ArtifactFile,
  hostsOf,
  isPreviewStage,
  MIN_SDK_VERSION,
  newDeploymentId,
  PROD_STAGE,
  publicUrl,
  sdkSupported,
  signAccessCookie,
  stageHost,
  stageProtected,
  wentLiveAt,
} from '@ericminassian/platform-core';
import { parseManifest } from '@ericminassian/platform-core/parse-manifest';
import {
  BadRequest,
  Conflict,
  CurrentPrincipal,
  Forbidden,
  LimitReached,
  NotFound,
  PlatformApi,
} from '@ericminassian/platform-core/platform-api';
import { Clock, DateTime, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { StageAccess } from '../access.ts';
import { Artifacts } from '../artifacts.ts';
import { actorOf, canDeclareAccountRoutes, vaultUnchanged } from '../authz.ts';
import { Settings } from '../config.ts';
import { Domains, type Host } from '../domains.ts';
import { Rollback, WorkerJobs } from '../jobs/call.ts';
import type { AppItem, DeploymentItem } from '../records.ts';
import { Removal } from '../removal.ts';
import { Activity } from '../repos/activity.ts';
import { Apps } from '../repos/apps.ts';
import { Deployments } from '../repos/deployments.ts';
import { Orgs } from '../repos/orgs.ts';
import { Stages } from '../repos/stages.ts';
import { TelemetryQuery } from '../telemetry/query.ts';
import { Access, publicDeployment, publicStage, publicSummary, stageOf } from './access.ts';

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const StagesLive = HttpApiBuilder.group(
  PlatformApi,
  'stages',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const activity = yield* Activity;
    const domains = yield* Domains;
    const jobs = yield* WorkerJobs;
    const removal = yield* Removal;
    const settings = yield* Settings;
    const stageRepo = yield* Stages;
    const stageAccess = yield* StageAccess;

    return handlers.handleAll({
      list: Effect.fn('stages.list')(function* ({ params }) {
        const { app } = yield* access.memberApp(params.app);
        return (yield* stageRepo.list(app.name)).map(publicStage);
      }),

      destroy: Effect.fn('stages.destroy')(function* ({ params, query }) {
        const stage = params.stage;
        yield* vaultUnchanged(params.app, 'destroy');
        const app = yield* access.stageApp(params.app, stage, 'destroy');
        if (stage === PROD_STAGE) {
          if ((yield* CurrentPrincipal).kind !== 'member')
            return yield* new Forbidden({
              code: 'forbidden',
              message: 'prod can only be destroyed by a member',
            });
          if (query.confirm !== app.name)
            return yield* BadRequest.of(`destroying prod needs ?confirm=${app.name}`);
        }
        const st = yield* stageRepo.get(app.name, stage);
        if (Option.isNone(st) || st.value.status === 'destroyed') return { status: 'destroyed' as const };
        yield* removal.destroyStage(app.name, stage, { actor: actorOf(yield* CurrentPrincipal) });
        return { status: 'destroying' as const };
      }),

      rollback: Effect.fn('stages.rollback')(function* ({ params, payload }) {
        // Any rollback of the vault, to the build before or one picked: an older build may be the
        // one a fix replaced.
        yield* vaultUnchanged(params.app, 'roll back');
        const { app, member } = yield* access.memberApp(params.app);
        const before = Option.getOrUndefined(yield* stageRepo.get(app.name, params.stage))?.currentDeployment;
        // The worker's rollback answers the deployment that is now live, and its URL.
        const live = yield* jobs
          .call(Rollback, {
            app: app.name,
            stage: params.stage,
            ...(payload?.deploymentId ? { deploymentId: payload.deploymentId } : {}),
            by: member.github,
          })
          .pipe(Effect.mapError((e) => new Conflict({ code: 'rollback_failed', message: e.message })));
        yield* activity.record(app.name, {
          stage: params.stage,
          actor: member.github,
          kind: 'rollback',
          deployment: live.currentDeployment,
          ...(before ? { note: `Replaced ${before}` } : {}),
        });
        return live;
      }),

      domains: Effect.fn('stages.domains')(function* ({ params }) {
        const { app } = yield* access.memberApp(params.app);
        const stages = (yield* stageRepo.list(app.name)).filter((s) => s.status !== 'destroyed' && s.route);
        const named = stages.some((s) => s.stage === PROD_STAGE)
          ? hostsOf(settings.platform.hosts, app.name).map((host): Host => ({
              host,
              stage: PROD_STAGE,
              own: false,
            }))
          : [];
        const own = stages.map((s): Host => ({
          host: s.host,
          stage: s.stage,
          own: true,
          servedElsewhere: s.servedElsewhere,
        }));
        return { checkedAt: yield* nowIso, domains: yield* domains.check([...named, ...own]) };
      }),

      createAccessToken: Effect.fn('stages.createAccessToken')(function* ({ params, query, payload }) {
        const stage = stageOf(query.stage);
        // Whoever may deploy the stage: what it serves is theirs to change anyway.
        const app = yield* access.stageApp(params.app, stage);
        if (!stageProtected(app.access?.protect, stage)) {
          return yield* new Conflict({
            code: 'not_protected',
            message: `${app.name}'s ${stage} is open to anyone: it needs no token`,
          });
        }
        const live = Option.getOrUndefined(yield* stageRepo.get(app.name, stage));
        if (!live?.route || live.status === 'destroying' || live.status === 'destroyed')
          return yield* NotFound.of(`stage ${stage} of ${app.name}`);
        // Signed with the key the route carries and will keep: one it's about to lose would end the
        // token within minutes, and one it doesn't carry yet wouldn't open the stage until it did.
        const key = yield* stageAccess.keyFor(app, stage);
        if (!key || live.route.g !== key) {
          return yield* new Conflict({
            code: 'changed',
            message: `${app.name}'s ${stage} is taking a new access key; try again in a minute`,
          });
        }
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const expires = now + (payload.seconds ?? ACCESS_TOKEN_SECONDS);
        const value = yield* Effect.promise(() => signAccessCookie(key, expires));
        const expiresAt = new Date(expires * 1000).toISOString();
        // Nothing else records a token: it is the router's cookie, checked against the key alone.
        yield* activity.record(app.name, {
          stage,
          actor: actorOf(yield* CurrentPrincipal),
          kind: 'access.token',
          expiresAt,
        });
        return { app: app.name, stage, url: live.url, cookie: `${ACCESS_COOKIE}=${value}`, value, expiresAt };
      }),
    });
  }),
);

/** Refuses to deploy to an app that's being deleted. */
const notDeleting = (app: AppItem) =>
  app.deleting
    ? BadRequest.of(`${app.name} is being deleted: register it again once it's gone to deploy to it`)
    : Effect.void;

/** A stage's deployments looked through for the ones before and after another. */
const IMPACT_DEPLOYMENTS = 200;

export const DeploymentsLive = HttpApiBuilder.group(
  PlatformApi,
  'deployments',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const activity = yield* Activity;
    const artifacts = yield* Artifacts;
    const jobs = yield* WorkerJobs;
    const settings = yield* Settings;
    const appRepo = yield* Apps;
    const deploymentRepo = yield* Deployments;
    const orgRepo = yield* Orgs;
    const stageRepo = yield* Stages;
    const telemetry = yield* TelemetryQuery;

    const findDeployment = Effect.fn('findDeployment')(function* (id: string) {
      const found = yield* deploymentRepo.get(id);
      if (Option.isNone(found)) return yield* NotFound.of('deployment');
      return found.value;
    });

    return handlers.handleAll({
      list: Effect.fn('deployments.list')(function* ({ params, query }) {
        const { app } = yield* access.memberApp(params.app);
        const limit = Math.max(1, Math.min(query.limit || 50, 200));
        return (yield* deploymentRepo.list(app.name, limit, query.stage || undefined)).map(publicSummary);
      }),

      create: Effect.fn('deployments.create')(function* ({ params, payload }) {
        const stage = payload.stage;
        yield* vaultUnchanged(params.app, 'deploy');
        const app = yield* access.stageApp(params.app, stage);
        yield* notDeleting(app);
        const manifest = yield* parseManifest(payload.manifest);
        if (manifest.name !== app.name)
          return yield* BadRequest.of(`plat.config.ts name "${manifest.name}" must be "${app.name}"`);
        if (manifest.auth.account) {
          const org = Option.getOrUndefined(yield* orgRepo.get(app.org));
          const decision = canDeclareAccountRoutes(app, org, settings.platform);
          if (!decision.ok)
            return yield* new Forbidden({ code: 'admin_owner_required', message: decision.reason });
        }
        const { emailsPerDay } = settings.platform.limits;
        if (manifest.email && manifest.email.dailyLimit > emailsPerDay) {
          return yield* LimitReached.of(
            `email.dailyLimit is ${manifest.email.dailyLimit}, above the platform's ceiling of ${emailsPerDay} recipients a day (limits.emailsPerDay in platform.config.ts)`,
          );
        }
        // Bundles carry the SDK's runtime, and the engine's bindings and job payloads changed
        // under older ones (jobs are pushed since 0.4.0).
        if (!sdkSupported(payload.sdk))
          return yield* BadRequest.of(
            `this deployment was built with @ericminassian/platform ${payload.sdk ?? 'older than 0.4.0'}; ` +
              `the platform needs ${MIN_SDK_VERSION} or later. Upgrade @ericminassian/platform and @ericminassian/plat.`,
          );

        // manifest.json is always uploaded; tolerate clients that list it.
        const files = [...new Set(payload.files ?? [])].filter((f) => f !== 'manifest.json');

        const existing = yield* stageRepo.list(app.name);
        const others = existing.filter((s) => s.status !== 'destroyed' && s.stage !== stage);
        const isNew = !existing.some((s) => s.stage === stage && s.status !== 'destroyed');
        if (isNew && others.length >= settings.platform.limits.stagesPerApp) {
          return yield* LimitReached.of(
            `${app.name} already has ${others.length} stages (limit ${settings.platform.limits.stagesPerApp})`,
          );
        }

        const id = newDeploymentId();
        const p = yield* CurrentPrincipal;
        const commit = payload.commit ? payload.commit.slice(0, 64) : p.kind === 'ci' ? p.sha : undefined;
        const ref = payload.ref ? payload.ref.slice(0, 200) : p.kind === 'ci' ? p.ref : undefined;
        const deployment: DeploymentItem = {
          id,
          app: app.name,
          stage,
          status: 'awaiting_upload',
          actor: actorOf(p),
          ...(commit ? { commit } : {}),
          ...(ref ? { ref } : {}),
          ...(payload.message ? { message: payload.message.slice(0, 500) } : {}),
          ...(payload.sdk ? { sdk: payload.sdk.slice(0, 40) } : {}),
          ...(payload.build?.length ? { build: payload.build } : {}),
          manifest,
          events: [],
          createdAt: yield* nowIso,
        };
        yield* deploymentRepo.create(deployment);
        // A CI token says whether the repo is public, which the public directory links.
        if (p.kind === 'ci' && p.repositoryVisibility && p.repositoryVisibility !== app.repoVisibility) {
          yield* appRepo.update(app.name, { repoVisibility: p.repositoryVisibility });
        }
        const uploads = yield* artifacts.uploadForms({ app: app.name, stage, deployment: id }, [
          'manifest.json',
          ...files,
        ] satisfies ArtifactFile[]);
        return { deployment: publicDeployment(deployment), uploads };
      }),

      get: Effect.fn('deployments.get')(function* ({ params }) {
        const dep = yield* findDeployment(params.id);
        yield* access.stageApp(dep.app, dep.stage);
        // The pin goes to whoever deployed it alone: CI's next steps test the new build with it.
        const caller = actorOf(yield* CurrentPrincipal);
        return {
          ...publicDeployment(dep),
          ...(dep.pin && caller === dep.actor ? { pin: dep.pin } : {}),
        };
      }),

      impact: Effect.fn('deployments.impact')(function* ({ params }) {
        const dep = yield* findDeployment(params.id);
        yield* access.memberApp(dep.app);
        const live = wentLiveAt(dep);
        if (live === undefined) return { minutes: 60, before: null, after: null, routes: [], newErrors: [] };
        // The stage's deployments around it: the next one that went live ended it.
        const around = (yield* deploymentRepo.list(dep.app, IMPACT_DEPLOYMENTS, dep.stage)).flatMap((d) =>
          d.id === dep.id ? [] : (wentLiveAt(d) ?? []),
        );
        // Or a rollback did, whose deployment went live before this one: only the activity says when.
        const { events: rollbacks } = yield* activity.list(dep.app, {
          stage: dep.stage,
          kinds: ['rollback'],
          from: new Date(live).toISOString(),
          limit: IMPACT_DEPLOYMENTS,
        });
        const later = [...around, ...rollbacks.map((e) => Date.parse(e.ts))].filter((at) => at > live);
        return yield* telemetry.impact(dep.app, dep.stage, {
          from: live,
          ...(later.length ? { until: Math.min(...later) } : {}),
          first: !around.some((at) => at <= live),
        });
      }),

      start: Effect.fn('deployments.start')(function* ({ params }) {
        const dep = yield* findDeployment(params.id);
        const app = yield* access.stageApp(dep.app, dep.stage);
        const alreadyStarted = (message: string) => new Conflict({ code: 'already_started', message });
        if (dep.status !== 'awaiting_upload') return yield* alreadyStarted(`deployment is ${dep.status}`);
        yield* notDeleting(app);

        const ref = { app: dep.app, stage: dep.stage, deployment: dep.id };
        const manifest = yield* artifacts
          .locate(ref, 'manifest.json')
          .pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(manifest)) return yield* BadRequest.of('manifest.json was not uploaded');

        if (!(yield* deploymentRepo.update(dep.app, dep.id, { status: 'queued' }, 'awaiting_upload'))) {
          return yield* alreadyStarted('deployment was started concurrently');
        }
        const now = yield* nowIso;
        const st = yield* stageRepo.get(app.name, dep.stage);
        if (Option.isNone(st) || st.value.status === 'destroyed') {
          const platform = yield* settings.runtime;
          const host = stageHost(app.name, dep.stage, platform.domain);
          yield* stageRepo.put({
            app: app.name,
            stage: dep.stage,
            host,
            url: publicUrl(platform, host),
            status: 'deploying',
            preview: isPreviewStage(dep.stage),
            createdAt: now,
            updatedAt: now,
          });
        } else {
          yield* stageRepo.update(app.name, dep.stage, { status: 'deploying', destroyError: undefined });
        }
        yield* jobs.start({ kind: 'deploy', id: dep.id });
        return publicDeployment({ ...dep, status: 'queued' });
      }),
    });
  }),
);
