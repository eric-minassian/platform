/**
 * The demo API's `AnalyticsApi` and `FlagsApi` groups, over `analytics.ts`'s
 * generated data. Flags and experiments change in memory with the real
 * API's rules (flags.ts), so the console's forms behave as they will on
 * AWS. Replay chunks are served from `/v1/demo/replay/…`, where the real
 * API's presigned links point at the replay bucket.
 */
import { defaultFunnelSteps, type Experiment, type FlagSummary, newId } from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';
import { checkFilters, checkStep, VITAL_DIMENSIONS } from '../analytics/queries.ts';
import { checkSessionFilters } from '../api/analytics.ts';
import { experimentResults } from '../experiments.ts';
import { defaultRules, newSalt, startExperiment, stopExperiment, updateFlag } from '../flags.ts';
import {
  analyticsOf,
  breakdown,
  type DemoFlag,
  demoExperiments,
  demoFlags,
  eventPropNames,
  eventProps,
  events,
  experimentCounts,
  flagExposures,
  funnel,
  manifestAnalytics,
  replay,
  replayChunk,
  retention,
  session,
  sessions,
  summary,
  vitalElements,
  vitals,
} from './analytics.ts';
import { findApp, T0 } from './data.ts';
import { demoApp, resOf, windowOf } from './window.ts';

const iso = (ms: number) => new Date(ms).toISOString();

const filtersOk = <A>(problem: string | undefined, then: () => A) =>
  problem ? Effect.fail(BadRequest.of(problem)) : Effect.sync(then);

export const AnalyticsDemo = HttpApiBuilder.group(PlatformApi, 'analytics', (h) =>
  Effect.succeed(
    h.handleAll({
      summary: ({ params, query }) =>
        Effect.flatMap(demoApp(params.app), (a) => {
          const w = windowOf(query);
          return filtersOk(checkFilters(query.f), () =>
            summary(a, query.stage ?? 'prod', w, resOf(w, query.res), query.f),
          );
        }),
      breakdown: ({ params, query }) =>
        Effect.flatMap(demoApp(params.app), (a) =>
          filtersOk(checkFilters(query.f), () =>
            breakdown(
              a,
              query.stage ?? 'prod',
              windowOf(query),
              query.by,
              query.f,
              Math.min(query.limit ?? 50, 500),
            ),
          ),
        ),
      vitals: ({ params, query }) =>
        Effect.flatMap(demoApp(params.app), (a) => {
          const w = windowOf(query);
          return filtersOk(checkFilters(query.f, VITAL_DIMENSIONS), () =>
            vitals(a, query.stage ?? 'prod', w, resOf(w, query.res), query.f),
          );
        }),
      vitalElements: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          vitalElements(
            a,
            query.stage ?? 'prod',
            windowOf(query),
            query.vital,
            Math.min(query.limit ?? 20, 100),
          ),
        ),
      events: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query);
          return events(a, query.stage ?? 'prod', w, resOf(w, query.res));
        }),
      eventPropNames: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          eventPropNames(a, query.stage ?? 'prod', windowOf(query, '7d'), params.name),
        ),
      eventProps: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          eventProps(
            a,
            query.stage ?? 'prod',
            windowOf(query, '7d'),
            params.name,
            query.prop,
            Math.min(query.limit ?? 20, 100),
          ),
        ),
      funnel: ({ params, payload }) =>
        Effect.flatMap(demoApp(params.app), (a) => {
          const steps =
            payload.steps ??
            defaultFunnelSteps(manifestAnalytics(a.record.name).analytics?.events ?? []) ??
            [];
          return filtersOk(steps.map(checkStep).find(Boolean), () =>
            funnel(a, payload.stage ?? 'prod', windowOf(payload, '7d'), steps, payload.within),
          );
        }),
      retention: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const period = query.period ?? 'week';
          return retention(
            a,
            query.stage ?? 'prod',
            windowOf(query, period === 'week' ? '56d' : '14d'),
            period,
          );
        }),
      sessions: ({ params, query }) =>
        Effect.flatMap(demoApp(params.app), (a) =>
          filtersOk(checkSessionFilters(query.f), () =>
            sessions(a, query.stage ?? 'prod', windowOf(query), query.f, Math.min(query.limit ?? 50, 100)),
          ),
        ),
      session: ({ params, query }) =>
        Effect.flatMap(demoApp(params.app), (a) => {
          const found = session(a, query.stage ?? 'prod', params.sid);
          return found ? Effect.succeed(found) : Effect.fail(NotFound.of(`session ${params.sid}`));
        }),
      replay: ({ params, query }) =>
        Effect.flatMap(demoApp(params.app), (a) => {
          const found = replay(a, query.stage ?? 'prod', params.sid);
          return found ? Effect.succeed(found) : Effect.fail(NotFound.of(`replay of session ${params.sid}`));
        }),
    }),
  ),
);

/** A demo replay chunk: rrweb events, as a browser reads one from the replay bucket. */
export const ReplayChunksDemo = HttpRouter.add(
  'GET',
  '/v1/demo/replay/:app/:stage/:sid/:seq',
  Effect.gen(function* () {
    const p = yield* HttpRouter.params;
    const app = findApp(p.app ?? '');
    const bytes = app ? replayChunk(app, p.sid ?? '', Number(p.seq)) : undefined;
    if (!bytes) return HttpServerResponse.text('no such chunk', { status: 404 });
    return HttpServerResponse.uint8Array(bytes, {
      contentType: 'application/json',
      headers: { 'cache-control': 'private, max-age=3600' },
    });
  }),
);

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

const declaredOf = (app: string) => manifestAnalytics(app).flags as Record<string, { variants?: string[] }>;
const keyOf = (app: string, stage: string, name: string) => `${app}/${stage}/${name}`;

function summaryOf(app: string, stage: string, name: string): FlagSummary {
  const declared = declaredOf(app);
  const rule = demoFlags.get(keyOf(app, stage, name));
  const variants = declared[name]?.variants ?? rule?.state.variants;
  const state = rule?.state ?? defaultRules(declared[name]?.variants);
  return {
    name,
    ...(variants ? { variants: [...variants] } : {}),
    declared: name in declared,
    state,
    ...(rule ? { updatedAt: rule.updatedAt, updatedBy: rule.updatedBy } : {}),
    exposures: name in declared ? flagExposures(app, stage, name, state) : {},
  };
}

const found = (app: string, stage: string, name: string) =>
  name in declaredOf(app) || demoFlags.has(keyOf(app, stage, name))
    ? Effect.succeed(demoFlags.get(keyOf(app, stage, name)))
    : Effect.fail(NotFound.of(`flag ${name}`));

const save = (app: string, stage: string, name: string, state: DemoFlag['state']) =>
  demoFlags.set(keyOf(app, stage, name), {
    app,
    stage,
    name,
    state,
    updatedAt: iso(Date.now()),
    updatedBy: 'demo',
  });

const publicExperiment = ({ app: _, ...x }: Experiment & { readonly app: string }): Experiment => x;

/** Its results from the sample traffic; one started in the demo has no traffic yet. */
const resultsOf = (app: string, x: Experiment & { readonly app: string }) =>
  experimentResults(publicExperiment(x), Date.parse(x.startedAt) >= T0 ? {} : experimentCounts(app, x));

export const FlagsDemo = HttpApiBuilder.group(PlatformApi, 'flags', (h) =>
  Effect.succeed(
    h.handleAll({
      list: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const app = a.record.name;
          const stage = query.stage ?? 'prod';
          const names = new Set([
            ...Object.keys(declaredOf(app)),
            ...[...demoFlags.values()].filter((f) => f.app === app && f.stage === stage).map((f) => f.name),
          ]);
          return { stage, flags: [...names].toSorted().map((name) => summaryOf(app, stage, name)) };
        }),
      update: ({ params, query, payload }) =>
        Effect.gen(function* () {
          const app = (yield* demoApp(params.app)).record.name;
          const stage = query.stage ?? 'prod';
          const rule = yield* found(app, stage, params.flag);
          const current = rule?.state ?? {
            ...defaultRules(declaredOf(app)[params.flag]?.variants),
            salt: newSalt(),
          };
          const next = updateFlag(current, payload);
          if ('error' in next)
            return yield* current.experiment
              ? new Conflict({ code: 'experiment_running', message: next.error })
              : BadRequest.of(next.error);
          save(app, stage, params.flag, next);
          return summaryOf(app, stage, params.flag);
        }),
      remove: ({ params, query }) =>
        Effect.gen(function* () {
          const app = (yield* demoApp(params.app)).record.name;
          const stage = query.stage ?? 'prod';
          if (params.flag in declaredOf(app))
            return yield* new Conflict({
              code: 'declared',
              message: `the live deployment declares ${params.flag}: remove it from plat.config.ts and deploy first`,
            });
          const key = keyOf(app, stage, params.flag);
          if (!demoFlags.has(key)) return yield* NotFound.of(`flag ${params.flag}`);
          return void demoFlags.delete(key);
        }),
      experiments: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => ({
          experiments: [...demoExperiments.values()]
            .filter((x) => x.app === a.record.name && x.stage === (query.stage ?? 'prod'))
            .toSorted((x, y) => y.startedAt.localeCompare(x.startedAt))
            // A running one's results come with the list, as the real API's do.
            .map((x) => {
              if (x.status !== 'running') return publicExperiment(x);
              const { experiment, ...results } = resultsOf(a.record.name, x);
              return { ...experiment, results };
            }),
        })),
      startExperiment: ({ params, query, payload }) =>
        Effect.gen(function* () {
          const app = (yield* demoApp(params.app)).record.name;
          const stage = query.stage ?? 'prod';
          const rule = yield* found(app, stage, params.flag);
          if (!(params.flag in declaredOf(app)))
            return yield* new Conflict({
              code: 'undeclared',
              message: `the live deployment doesn't declare ${params.flag}`,
            });
          const current = rule?.state ?? defaultRules(declaredOf(app)[params.flag]?.variants);
          const started = startExperiment(current, payload, {
            id: newId('x'),
            flag: params.flag,
            stage,
            now: Date.now(),
            by: 'demo',
            salt: newSalt(),
            events: analyticsOf(app)?.events.map((e) => e.name) ?? [],
          });
          if ('error' in started)
            return yield* current.experiment
              ? new Conflict({ code: 'experiment_running', message: started.error })
              : BadRequest.of(started.error);
          save(app, stage, params.flag, started.state);
          demoExperiments.set(keyOf(app, stage, started.experiment.id), { app, ...started.experiment });
          return started.experiment;
        }),
      stopExperiment: ({ params, query, payload }) =>
        Effect.gen(function* () {
          const app = (yield* demoApp(params.app)).record.name;
          const stage = query.stage ?? 'prod';
          const x = demoExperiments.get(keyOf(app, stage, params.id));
          if (!x) return yield* NotFound.of(`experiment ${params.id}`);
          const rule = demoFlags.get(keyOf(app, stage, x.flag));
          const stopped = stopExperiment(rule?.state ?? defaultRules(undefined), x, {
            ship: payload.ship,
            now: Date.now(),
            by: 'demo',
          });
          if ('error' in stopped)
            return yield* x.status === 'running'
              ? BadRequest.of(stopped.error)
              : new Conflict({ code: 'stopped', message: stopped.error });
          if (rule?.state.experiment?.id === x.id) save(app, stage, x.flag, stopped.state);
          demoExperiments.set(keyOf(app, stage, x.id), { ...x, ...stopped.experiment });
          return stopped.experiment;
        }),
      experiment: ({ params, query }) =>
        Effect.gen(function* () {
          const app = (yield* demoApp(params.app)).record.name;
          const x = demoExperiments.get(keyOf(app, query.stage ?? 'prod', params.id));
          if (!x) return yield* NotFound.of(`experiment ${params.id}`);
          return resultsOf(app, x);
        }),
    }),
  ),
);
