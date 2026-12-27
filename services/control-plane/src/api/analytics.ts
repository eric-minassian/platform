/**
 * Browser analytics of an app's stages (`AnalyticsApi`): rollups without
 * filters, Logs Insights with them and for funnels, retention and sessions,
 * the replay bucket for replays. Every value a query uses is checked here or
 * in analytics/queries.ts; none of a query's text comes from the client.
 */
import {
  ANALYTICS_EVENT_PATTERN,
  type AnalyticsDimension,
  type AnalyticsFilters,
  type AnalyticsStep,
  QUERY_RESOLUTION_MS,
  QueryResolution,
  type RetentionPeriod,
  type SessionFilters,
  SYSTEM_EVENTS,
  VITAL_DIMENSIONS,
  defaultFunnelSteps,
  storedHorizonMs,
} from '@ericminassian/platform-core';
import { BadRequest, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Option, Schema } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import {
  checkFilters,
  checkStep,
  checkValue,
  checkWhere,
  MAX_SESSIONS,
  PROP_PATTERN,
  SID_PATTERN,
  USER_PATTERN,
} from '../analytics/queries.ts';
import { Analytics } from '../analytics/service.ts';
import { parseRange, parseSeriesRange, type RangeQuery, type SeriesRange } from '../telemetry/query.ts';
import { Access, stageIn, stageOf } from './access.ts';

const isQueryResolution = Schema.is(QueryResolution);

/** A limit within 1..max, `fallback` when absent. */
const limitOf = (limit: number | undefined, fallback: number, max: number) =>
  limit === undefined
    ? Effect.succeed(fallback)
    : limit >= 1 && limit <= max
      ? Effect.succeed(limit)
      : Effect.fail(BadRequest.of(`limit is 1 to ${max}`));

/** Default windows of the Insights views: funnels a week, retention eight periods. */
const RETENTION_RANGE: Record<RetentionPeriod, string> = { week: '56d', day: '14d' };

const isEventName = (name: string) =>
  ANALYTICS_EVENT_PATTERN.test(name) || (SYSTEM_EVENTS as ReadonlyArray<string>).includes(name);

/** Why session filters can't be queried, or undefined. */
export function checkSessionFilters(f: SessionFilters | undefined): string | undefined {
  if (f?.user !== undefined && !USER_PATTERN.test(f.user)) return 'user must be a user hash (8 hex digits)';
  if (f?.page !== undefined) {
    const problem = checkValue('page', f.page);
    if (problem) return problem;
  }
  if (f?.country !== undefined) {
    const problem = checkValue('country', f.country);
    if (problem) return problem;
  }
  if (f?.device !== undefined) {
    const problem = checkValue('device', f.device);
    if (problem) return problem;
  }
  return undefined;
}

export const AnalyticsLive = HttpApiBuilder.group(
  PlatformApi,
  'analytics',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const analytics = yield* Analytics;

    /** The app and validated stage an endpoint reads. */
    const scope = Effect.fnUntraced(function* (app: string, stage: string | undefined) {
      const found = yield* access.memberApp(app);
      return { app: found.app.name, stage: stageOf(stage) };
    });

    /** `?range=`/`?from=&to=` and `?res=` as the explorer reads them (minute buckets for the last 3 days). */
    const seriesRangeOf = Effect.fnUntraced(function* (query: RangeQuery) {
      if (query.res !== undefined && !isQueryResolution(query.res))
        return yield* BadRequest.of(`res is one of ${Object.keys(QUERY_RESOLUTION_MS).join(', ')}`);
      const range: SeriesRange = parseSeriesRange(
        query,
        query.res,
        yield* Clock.currentTimeMillis,
        storedHorizonMs('1m'),
      );
      if (!(range.from < range.to)) return yield* BadRequest.of('from must be before to');
      return range;
    });

    /** `?range=`/`?from=&to=` for an Insights view. */
    const windowOf = Effect.fnUntraced(function* (query: RangeQuery, fallback: string) {
      const r = parseRange({ ...query, range: query.range ?? fallback }, yield* Clock.currentTimeMillis);
      if (!(r.from < r.to)) return yield* BadRequest.of('from must be before to');
      return { from: r.from, to: r.to };
    });

    const checked = (filters: AnalyticsFilters | undefined, allowed?: ReadonlyArray<AnalyticsDimension>) => {
      const problem = checkFilters(filters, allowed);
      return problem ? Effect.fail(BadRequest.of(problem)) : Effect.succeed(filters ?? []);
    };

    const step = (s: AnalyticsStep | undefined) => {
      const problem = s ? checkStep(s) : undefined;
      return problem ? Effect.fail(BadRequest.of(problem)) : Effect.succeed(s);
    };

    return handlers.handleAll({
      summary: Effect.fn('analytics.summary')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const filters = yield* checked(query.f);
        return yield* analytics.summary(app, stage, yield* seriesRangeOf(query), filters);
      }),

      breakdown: Effect.fn('analytics.breakdown')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const filters = yield* checked(query.f);
        const limit = yield* limitOf(query.limit, 50, 500);
        return yield* analytics.breakdown(app, stage, yield* seriesRangeOf(query), query.by, filters, limit);
      }),

      vitals: Effect.fn('analytics.vitals')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        // `leave` lines (LCP, INP, CLS) say where and on what, not how the session arrived.
        const filters = yield* checked(query.f, VITAL_DIMENSIONS);
        return yield* analytics.vitals(app, stage, yield* seriesRangeOf(query), filters);
      }),

      vitalElements: Effect.fn('analytics.vitalElements')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const { from, to } = yield* windowOf(query, '24h');
        const limit = yield* limitOf(query.limit, 20, 100);
        return yield* analytics.vitalElements(app, stage, { vital: query.vital, from, to, limit });
      }),

      vitalVisits: Effect.fn('analytics.vitalVisits')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const { vital, route } = query;
        const problem = checkValue('page', route);
        if (problem) return yield* BadRequest.of(problem);
        const filters = yield* checked(query.f, VITAL_DIMENSIONS);
        const { from, to } = yield* windowOf(query, '7d');
        const limit = yield* limitOf(query.limit, 5, 50);
        return yield* analytics.vitalVisits(app, stage, { vital, route, filters, from, to, limit });
      }),

      events: Effect.fn('analytics.events')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const manifest = Option.getOrUndefined(yield* access.liveManifest(app, stage));
        return yield* analytics.events(
          app,
          stage,
          yield* seriesRangeOf(query),
          manifest?.analytics?.events ?? [],
        );
      }),

      eventUsers: Effect.fn('analytics.eventUsers')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        return yield* analytics.eventUsers(app, stage, yield* windowOf(query, '24h'));
      }),

      eventSeries: Effect.fn('analytics.eventSeries')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const { name } = params;
        const { by, where } = query;
        if (!isEventName(name)) return yield* BadRequest.of(`${JSON.stringify(name)} isn't an event name`);
        if (by !== undefined && !PROP_PATTERN.test(by))
          return yield* BadRequest.of(
            'by must be 1-64 letters, digits and underscores, starting with a letter',
          );
        const problem = checkWhere(where);
        if (problem) return yield* BadRequest.of(problem);
        return yield* analytics.eventSeries(app, stage, yield* seriesRangeOf(query), { name, by, where });
      }),

      eventPropNames: Effect.fn('analytics.eventPropNames')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        if (!isEventName(params.name))
          return yield* BadRequest.of(`${JSON.stringify(params.name)} isn't an event name`);
        const { from, to } = yield* windowOf(query, '7d');
        return yield* analytics.eventPropNames(app, stage, { name: params.name, from, to });
      }),

      eventProps: Effect.fn('analytics.eventProps')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        if (!isEventName(params.name))
          return yield* BadRequest.of(`${JSON.stringify(params.name)} isn't an event name`);
        if (!PROP_PATTERN.test(query.prop))
          return yield* BadRequest.of(
            'prop must be 1-64 letters, digits and underscores, starting with a letter',
          );
        const { from, to } = yield* windowOf(query, '7d');
        const limit = yield* limitOf(query.limit, 20, 100);
        return yield* analytics.eventProps(app, stage, {
          name: params.name,
          prop: query.prop,
          from,
          to,
          limit,
        });
      }),

      funnel: Effect.fn('analytics.funnel')(function* ({ params, payload }) {
        const { app, stage } = yield* scope(params.app, yield* stageIn(payload.stage));
        const { from, to } = yield* windowOf(payload, '7d');
        // Without steps, the stage's first funnel; none to make (no declared events) answers no steps.
        const steps =
          payload.steps ??
          defaultFunnelSteps(
            Option.getOrUndefined(yield* access.liveManifest(app, stage))?.analytics?.events ?? [],
          );
        if (!steps) return { unit: payload.within === 'session' ? 'session' : 'user', steps: [] } as const;
        yield* Effect.forEach(steps, step, { discard: true });
        return yield* analytics.funnel(app, stage, { steps, within: payload.within, from, to });
      }),

      retention: Effect.fn('analytics.retention')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const period = query.period ?? 'week';
        const start = yield* step(query.start);
        const back = yield* step(query.return);
        const { from, to } = yield* windowOf(query, RETENTION_RANGE[period]);
        return yield* analytics.retention(app, stage, { period, start, return: back, from, to });
      }),

      sessions: Effect.fn('analytics.sessions')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const problem = checkSessionFilters(query.f);
        if (problem) return yield* BadRequest.of(problem);
        const { from, to } = yield* windowOf(query, '24h');
        const limit = yield* limitOf(query.limit, 50, MAX_SESSIONS);
        return yield* analytics.sessions(app, stage, { filters: query.f, from, to, limit });
      }),

      session: Effect.fn('analytics.session')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        if (!SID_PATTERN.test(params.sid)) return yield* BadRequest.of('invalid session id');
        const { from, to } = yield* windowOf(query, '24h');
        return yield* analytics.session(app, stage, { sid: params.sid, from, to });
      }),

      replay: Effect.fn('analytics.replay')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        if (!SID_PATTERN.test(params.sid)) return yield* BadRequest.of('invalid session id');
        const { from, to } = yield* windowOf(query, '24h');
        return yield* analytics.replay(app, stage, { sid: params.sid, from, to });
      }),
    });
  }),
);
