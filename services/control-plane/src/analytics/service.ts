/**
 * Browser analytics' reads: rollups from the telemetry table for the
 * unfiltered numbers, the session list's rows for the sessions list, Logs
 * Insights (through `Logs.rows`) for filters, funnels, retention, sessions
 * the list can't answer, a session's lines and experiments, and the replay
 * bucket for replays. The shapes are built in rollups.ts, queries.ts and
 * telemetry/lists.ts (pure).
 */
import {
  type AnalyticsDimension,
  type AnalyticsFilters,
  type AnalyticsResponse,
  type AnalyticsStep,
  type BreakdownResponse,
  type EventPropNamesResponse,
  type EventPropsResponse,
  type EventSeriesResponse,
  type EventsResponse,
  type EventUsersResponse,
  type EventWhere,
  type Experiment,
  type FunnelResponse,
  type FunnelWithin,
  names,
  QUERY_RESOLUTION_MS,
  RESOLUTION_MS,
  type ReplayResponse,
  type RetentionPeriod,
  type RetentionResponse,
  routeHash,
  type SessionFilters,
  type SessionResponse,
  type SessionsResponse,
  type SessionSummary,
  type TelemetryEvent,
  telemetryKeys,
  utcDay,
  type Vital,
  type VitalElementsResponse,
  type VitalsResponse,
  type VitalVisitsResponse,
} from '@ericminassian/platform-core';
import { BadRequest, NotFound } from '@ericminassian/platform-core/platform-api';
import { Clock, Context, Effect, Layer, Option, Stream } from 'effect';
import { Aws } from '../aws/clients.ts';
import { tryAws } from '../aws/error.ts';
import { pagedItems } from '../aws/paginate.ts';
import { Settings } from '../config.ts';
import type { VariantCounts } from '../experiments.ts';
import { Logs, type StageStream, streamOfLogGroup } from '../logs.ts';
import {
  type AnalyticsRow,
  BrowserDimRow,
  BrowserEventRow,
  BrowserExposureRow,
  BrowserPageRow,
  BrowserRow,
  type RowSchema,
  TelemetryTable,
} from '../repos/telemetry.ts';
import { parseLogMessage } from '../telemetry/aggregate.ts';
import { listSessions, orInsights, tableListReader } from '../telemetry/lists.ts';
import { type SeriesRange, seriesBuckets, seriesPlan } from '../telemetry/query.ts';
import {
  breakdownOf,
  breakdownQuery,
  EVENT_LINES_SHOWN,
  eventLinesQuery,
  eventPropNamesOf,
  eventPropsOf,
  eventPropsQuery,
  eventSeriesOf,
  eventSeriesQueries,
  eventUsersOf,
  eventUsersQuery,
  experimentCountsOf,
  experimentQuery,
  FUNNEL_WINDOW_MS,
  funnelOf,
  funnelQuery,
  MAX_ROWS,
  retentionOf,
  retentionQuery,
  sampleShare,
  sessionCountsQuery,
  sessionLinesQuery,
  sessionPath,
  sessionPathsQuery,
  sessionsOf,
  sessionsQuery,
  sessionsWithQuery,
  summaryOf,
  summaryQuery,
  vitalDevicesOf,
  vitalElementsOf,
  vitalElementsQuery,
  vitalPagesOf,
  vitalSeriesOf,
  vitalSummariesOf,
  vitalsQueries,
  vitalVisitsOf,
  vitalVisitsQuery,
} from './queries.ts';
import {
  analyticsSeries,
  analyticsTotals,
  coarseBounds,
  coarseResolution,
  exposuresByFlag,
  rowsIn,
  toBreakdown,
  toEvents,
  vitalDevices,
  vitalHistograms,
  vitalPages,
  vitalSeries,
  vitalSummaries,
} from './rollups.ts';

/** A rollup family the analytics read: its key and its row. */
interface Family {
  readonly key: (app: string, stage: string, res: '1m' | '1h' | '1d') => string;
  readonly row: RowSchema<AnalyticsRow>;
}
const familyOf = (key: Family['key'], row: unknown): Family => ({ key, row: row as RowSchema<AnalyticsRow> });
const BROWSER_ROWS = familyOf(telemetryKeys.browser, BrowserRow);
const BROWSER_PAGE = familyOf(telemetryKeys.browserPage, BrowserPageRow);
const BROWSER_DIM = familyOf(telemetryKeys.browserDim, BrowserDimRow);
const BROWSER_EVENT = familyOf(telemetryKeys.browserEvent, BrowserEventRow);
const BROWSER_EXPOSURE = familyOf(telemetryKeys.browserExposure, BrowserExposureRow);

/** Rows a rollup read takes at most (a month of hourly rows of a few hundred pages). */
const MAX_ROLLUP_ROWS = 200_000;
/** Pages the Vitals page lists. */
const VITAL_PAGES = 50;
/** How long a replay chunk's link works: long enough to watch an hour-long recording. */
const REPLAY_URL_SECONDS = 3_600;
/** How many UTC days a replay listing reads (a session lasts at most a day). */
const REPLAY_DAYS = 31;

const BROWSER: ReadonlyArray<StageStream> = ['browser'];
const EVERY_STREAM: ReadonlyArray<StageStream> = ['browser', 'web', 'worker'];

const iso = (ms: number) => new Date(ms).toISOString();

export class Analytics extends Context.Service<
  Analytics,
  {
    summary(
      app: string,
      stage: string,
      range: SeriesRange,
      filters: AnalyticsFilters,
    ): Effect.Effect<AnalyticsResponse, BadRequest>;
    breakdown(
      app: string,
      stage: string,
      range: SeriesRange,
      by: AnalyticsDimension,
      filters: AnalyticsFilters,
      limit: number,
    ): Effect.Effect<BreakdownResponse, BadRequest>;
    vitals(
      app: string,
      stage: string,
      range: SeriesRange,
      filters: AnalyticsFilters,
    ): Effect.Effect<VitalsResponse, BadRequest>;
    vitalElements(
      app: string,
      stage: string,
      o: {
        readonly vital: 'lcp' | 'inp' | 'cls';
        readonly from: number;
        readonly to: number;
        readonly limit: number;
      },
    ): Effect.Effect<VitalElementsResponse, BadRequest>;
    vitalVisits(
      app: string,
      stage: string,
      o: {
        readonly vital: Vital;
        readonly route: string;
        readonly filters: AnalyticsFilters;
        readonly from: number;
        readonly to: number;
        readonly limit: number;
      },
    ): Effect.Effect<VitalVisitsResponse, BadRequest>;
    /** `declared`: the live deployment's events. */
    events(
      app: string,
      stage: string,
      range: SeriesRange,
      declared: ReadonlyArray<string>,
    ): Effect.Effect<EventsResponse>;
    eventUsers(
      app: string,
      stage: string,
      o: { readonly from: number; readonly to: number },
    ): Effect.Effect<EventUsersResponse, BadRequest>;
    eventSeries(
      app: string,
      stage: string,
      range: SeriesRange,
      o: {
        readonly name: string;
        readonly by: string | undefined;
        readonly where: EventWhere | undefined;
      },
    ): Effect.Effect<EventSeriesResponse, BadRequest>;
    eventPropNames(
      app: string,
      stage: string,
      o: { readonly name: string; readonly from: number; readonly to: number },
    ): Effect.Effect<EventPropNamesResponse, BadRequest>;
    eventProps(
      app: string,
      stage: string,
      o: {
        readonly name: string;
        readonly prop: string;
        readonly from: number;
        readonly to: number;
        readonly limit: number;
      },
    ): Effect.Effect<EventPropsResponse, BadRequest>;
    funnel(
      app: string,
      stage: string,
      o: {
        readonly steps: ReadonlyArray<AnalyticsStep>;
        readonly within: FunnelWithin;
        readonly from: number;
        readonly to: number;
      },
    ): Effect.Effect<FunnelResponse, BadRequest>;
    retention(
      app: string,
      stage: string,
      o: {
        readonly period: RetentionPeriod;
        readonly start: AnalyticsStep | undefined;
        readonly return: AnalyticsStep | undefined;
        readonly from: number;
        readonly to: number;
      },
    ): Effect.Effect<RetentionResponse, BadRequest>;
    sessions(
      app: string,
      stage: string,
      o: {
        readonly filters: SessionFilters | undefined;
        readonly from: number;
        readonly to: number;
        readonly limit: number;
      },
    ): Effect.Effect<SessionsResponse, BadRequest>;
    session(
      app: string,
      stage: string,
      o: { readonly sid: string; readonly from: number; readonly to: number },
    ): Effect.Effect<SessionResponse, BadRequest | NotFound>;
    replay(
      app: string,
      stage: string,
      o: { readonly sid: string; readonly from: number; readonly to: number },
    ): Effect.Effect<ReplayResponse, NotFound>;
    /** Exposures by flag and variant, each hour's from the one holding `from` up to `to`. */
    exposures(
      app: string,
      stage: string,
      from: number,
      to: number,
    ): Effect.Effect<ReadonlyMap<string, Readonly<Record<string, ReadonlyArray<number>>>>>;
    /** Units exposed and converted per variant of an experiment, from its start to `to`. */
    experimentCounts(
      app: string,
      stage: string,
      experiment: Pick<Experiment, 'flag' | 'goal' | 'variants'>,
      from: number,
      to: number,
    ): Effect.Effect<Readonly<Record<string, VariantCounts>>, BadRequest>;
  }
>()('@ericminassian/platform-control-plane/Analytics') {
  static readonly layer: Layer.Layer<Analytics, never, Aws | Logs | Settings | TelemetryTable> = Layer.effect(
    Analytics,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const logs = yield* Logs;
      const settings = yield* Settings;
      const telemetry = yield* TelemetryTable;
      const lists = yield* tableListReader(telemetry);

      const readRows = Effect.fnUntraced(function* (
        family: Family,
        pk: string,
        fromSk: string,
        toSk: string,
        dim?: string,
      ) {
        const rows: ReadonlyArray<AnalyticsRow> = yield* telemetry.range(family.row, pk, fromSk, toSk, {
          limit: MAX_ROLLUP_ROWS,
          ...(dim
            ? {
                filter: {
                  FilterExpression: '#dim = :dim',
                  ExpressionAttributeNames: { '#dim': 'dim' },
                  ExpressionAttributeValues: { ':dim': dim },
                },
              }
            : {}),
        });
        return rows;
      }, Effect.orDie);

      /** `b#`/`be#` rows for a series range, at the resolution its plan reads. */
      const seriesRows = Effect.fnUntraced(function* (
        family: Family,
        app: string,
        stage: string,
        range: SeriesRange,
      ) {
        const plan = seriesPlan(range, yield* Clock.currentTimeMillis);
        const step = QUERY_RESOLUTION_MS[plan.range.res];
        const first = Math.floor(plan.range.from / step) * step;
        const items = yield* readRows(
          family,
          family.key(app, stage, plan.stored),
          telemetryKeys.time(first),
          // Up to the range's end, not a row starting there (`seriesBuckets`).
          `${telemetryKeys.time(plan.range.to - 1)}￿`,
        );
        return { plan, first, items };
      });

      /** The rows of the same length of time just before `range`. */
      const previousRows = Effect.fnUntraced(function* (
        family: Family,
        app: string,
        stage: string,
        range: SeriesRange,
        before: number,
      ) {
        const length = range.to - range.from;
        const { items } = yield* seriesRows(family, app, stage, {
          ...range,
          from: range.from - length,
          to: range.from,
        });
        return rowsIn(items, 0, before);
      });

      const coarseRows = Effect.fnUntraced(function* (
        family: Family,
        app: string,
        stage: string,
        from: number,
        to: number,
        dim?: string,
      ) {
        const res = coarseResolution(from, to, yield* Clock.currentTimeMillis);
        const [a, b] = coarseBounds(from, to, res);
        return yield* readRows(family, family.key(app, stage, res), a, b, dim);
      });

      /**
       * Sessions started in the last 5 minutes (minute rollups): rows can't
       * tell which earlier sessions are still going, so this is a floor of
       * the visitors on the site now, and close to it for most sites.
       */
      const live = Effect.fnUntraced(function* (app: string, stage: string) {
        const now = yield* Clock.currentTimeMillis;
        const minute = Math.floor(now / RESOLUTION_MS['1m']) * RESOLUTION_MS['1m'];
        const items = yield* readRows(
          BROWSER_ROWS,
          telemetryKeys.browser(app, stage, '1m'),
          telemetryKeys.time(minute - 4 * RESOLUTION_MS['1m']),
          `${telemetryKeys.time(now)}￿`,
        );
        return analyticsTotals(items).sessions;
      });

      const insights = (o: {
        readonly app: string;
        readonly stage: string;
        readonly streams?: ReadonlyArray<StageStream>;
        readonly from: number;
        readonly to: number;
        readonly query: string;
        readonly what: string;
      }) => logs.rows({ ...o, streams: o.streams ?? BROWSER });

      const summary = Effect.fn('Analytics.summary')(function* (
        app: string,
        stage: string,
        range: SeriesRange,
        filters: AnalyticsFilters,
      ) {
        const window = { stage, from: iso(range.from), to: iso(range.to) };
        if (filters.length === 0) {
          const [{ plan, first, items }, liveNow] = yield* Effect.all(
            [seriesRows(BROWSER_ROWS, app, stage, range), live(app, stage)],
            { concurrency: 'unbounded' },
          );
          const previous = yield* previousRows(BROWSER_ROWS, app, stage, range, first);
          return {
            ...window,
            res: plan.range.res,
            totals: analyticsTotals(items),
            previous: analyticsTotals(previous),
            series: analyticsSeries(items, plan.range),
            live: liveNow,
            source: 'rollups',
          } satisfies AnalyticsResponse;
        }
        const { step, times } = seriesBuckets(range);
        const length = range.to - range.from;
        const [current, before, liveNow] = yield* Effect.all(
          [
            insights({
              app,
              stage,
              from: range.from,
              to: range.to,
              what: 'the filtered summary',
              query: summaryQuery({ filters, from: range.from, to: range.to, step }),
            }),
            insights({
              app,
              stage,
              from: range.from - length,
              to: range.from,
              what: 'the previous period',
              query: summaryQuery({ filters, from: range.from - length, to: range.from, step: length + 1 }),
            }),
            live(app, stage),
          ],
          { concurrency: 'unbounded' },
        );
        const now = summaryOf(current, times, step);
        return {
          ...window,
          res: range.res,
          totals: now.totals,
          previous: summaryOf(before, [], step).totals,
          series: now.series,
          live: liveNow,
          source: 'insights',
        } satisfies AnalyticsResponse;
      });

      const breakdown = Effect.fn('Analytics.breakdown')(function* (
        app: string,
        stage: string,
        range: SeriesRange,
        by: AnalyticsDimension,
        filters: AnalyticsFilters,
        limit: number,
      ) {
        if (filters.length === 0) {
          const pages = by === 'page' || by === 'entry';
          const items = pages
            ? yield* coarseRows(BROWSER_PAGE, app, stage, range.from, range.to)
            : yield* coarseRows(BROWSER_DIM, app, stage, range.from, range.to, by);
          return { by, rows: toBreakdown(items, by, limit), source: 'rollups' } satisfies BreakdownResponse;
        }
        const rows = yield* insights({
          app,
          stage,
          from: range.from,
          to: range.to,
          what: 'the breakdown',
          query: breakdownQuery({ by, filters, from: range.from, to: range.to, limit }),
        });
        return { by, rows: breakdownOf(rows), source: 'insights' } satisfies BreakdownResponse;
      });

      const vitals = Effect.fn('Analytics.vitals')(function* (
        app: string,
        stage: string,
        range: SeriesRange,
        filters: AnalyticsFilters,
      ) {
        const window = { stage, from: iso(range.from), to: iso(range.to) };
        if (filters.length === 0) {
          const [{ plan, items }, pages, devices] = yield* Effect.all(
            [
              seriesRows(BROWSER_ROWS, app, stage, range),
              coarseRows(BROWSER_PAGE, app, stage, range.from, range.to),
              coarseRows(BROWSER_DIM, app, stage, range.from, range.to, 'device'),
            ],
            { concurrency: 'unbounded' },
          );
          return {
            ...window,
            res: plan.range.res,
            vitals: vitalSummaries(vitalHistograms(items)),
            series: vitalSeries(items, plan.range),
            pages: vitalPages(pages, VITAL_PAGES),
            devices: vitalDevices(devices),
            source: 'rollups',
          } satisfies VitalsResponse;
        }
        const q = vitalsQueries({
          filters,
          from: range.from,
          to: range.to,
          res: range.res,
          limit: VITAL_PAGES,
        });
        const run = (query: string) =>
          insights({ app, stage, from: range.from, to: range.to, query, what: 'the vitals' });
        const [totals, series, pages, devices] = yield* Effect.all(
          [run(q.totals), run(q.series), run(q.pages), run(q.devices)],
          { concurrency: 'unbounded' },
        );
        return {
          ...window,
          res: range.res,
          vitals: vitalSummariesOf(totals[0]),
          series: vitalSeriesOf(series, seriesBuckets(range).times, range.res),
          pages: vitalPagesOf(pages),
          devices: vitalDevicesOf(devices),
          source: 'insights',
        } satisfies VitalsResponse;
      });

      const vitalElements = Effect.fn('Analytics.vitalElements')(function* (
        app: string,
        stage: string,
        o: {
          readonly vital: 'lcp' | 'inp' | 'cls';
          readonly from: number;
          readonly to: number;
          readonly limit: number;
        },
      ) {
        const rows = yield* insights({
          app,
          stage,
          from: o.from,
          to: o.to,
          what: 'the elements',
          query: vitalElementsQuery(o),
        });
        return { vital: o.vital, rows: vitalElementsOf(o.vital, rows) } satisfies VitalElementsResponse;
      });

      const vitalVisits = Effect.fn('Analytics.vitalVisits')(function* (
        app: string,
        stage: string,
        o: {
          readonly vital: Vital;
          readonly route: string;
          readonly filters: AnalyticsFilters;
          readonly from: number;
          readonly to: number;
          readonly limit: number;
        },
      ) {
        const rows = yield* insights({
          app,
          stage,
          from: o.from,
          to: o.to,
          what: 'the slowest visits',
          query: vitalVisitsQuery(o),
        });
        return {
          vital: o.vital,
          route: o.route,
          rows: vitalVisitsOf(o.vital, rows, o.limit),
        } satisfies VitalVisitsResponse;
      });

      const events = Effect.fn('Analytics.events')(function* (
        app: string,
        stage: string,
        range: SeriesRange,
        declared: ReadonlyArray<string>,
      ) {
        const { plan, first, items } = yield* seriesRows(BROWSER_EVENT, app, stage, range);
        const previous = yield* previousRows(BROWSER_EVENT, app, stage, range, first);
        return {
          stage,
          from: iso(range.from),
          to: iso(range.to),
          res: plan.range.res,
          ...toEvents(items, previous, declared, plan.range),
        } satisfies EventsResponse;
      });

      const eventUsers = Effect.fn('Analytics.eventUsers')(function* (
        app: string,
        stage: string,
        o: { readonly from: number; readonly to: number },
      ) {
        const rows = yield* insights({
          app,
          stage,
          streams: EVERY_STREAM,
          ...o,
          what: 'the events’ users',
          query: eventUsersQuery(o),
        });
        return { rows: eventUsersOf(rows) } satisfies EventUsersResponse;
      });

      const eventSeries = Effect.fn('Analytics.eventSeries')(function* (
        app: string,
        stage: string,
        range: SeriesRange,
        o: {
          readonly name: string;
          readonly by: string | undefined;
          readonly where: EventWhere | undefined;
        },
      ) {
        const { from, to, res } = range;
        const queries = eventSeriesQueries({ ...o, from, to, res });
        const run = (query: string) =>
          insights({ app, stage, streams: EVERY_STREAM, from, to, query, what: 'the event over time' });
        const [totals, series, groups] = yield* Effect.all(
          [
            run(queries.totals),
            run(queries.series),
            queries.groups === undefined ? Effect.succeed(undefined) : run(queries.groups),
          ],
          { concurrency: 'unbounded' },
        );
        return {
          stage,
          from: iso(from),
          to: iso(to),
          res,
          name: o.name,
          ...eventSeriesOf({ totals, series, groups }, seriesBuckets(range).times, res),
        } satisfies EventSeriesResponse;
      });

      const eventPropNames = Effect.fn('Analytics.eventPropNames')(function* (
        app: string,
        stage: string,
        o: { readonly name: string; readonly from: number; readonly to: number },
      ) {
        const rows = yield* insights({
          app,
          stage,
          streams: EVERY_STREAM,
          from: o.from,
          to: o.to,
          what: 'the event’s lines',
          query: eventLinesQuery(o),
        });
        const lines = rows.flatMap((r) => {
          const event = r['@message'] ? parseLogMessage(r['@message']) : null;
          return event?.t === 'track' && event.name === o.name ? [event] : [];
        });
        return {
          name: o.name,
          props: eventPropNamesOf(lines),
          seen: lines.length,
          latest: lines.slice(0, EVENT_LINES_SHOWN).map((line) => ({
            ts: iso(line.ts),
            ...(line.sid ? { sid: line.sid } : {}),
            ...(line.user ? { user: line.user } : {}),
            ...(line.props ? { props: line.props } : {}),
          })),
        } satisfies EventPropNamesResponse;
      });

      const eventProps = Effect.fn('Analytics.eventProps')(function* (
        app: string,
        stage: string,
        o: {
          readonly name: string;
          readonly prop: string;
          readonly from: number;
          readonly to: number;
          readonly limit: number;
        },
      ) {
        const rows = yield* insights({
          app,
          stage,
          streams: EVERY_STREAM,
          from: o.from,
          to: o.to,
          what: 'the event’s props',
          query: eventPropsQuery(o),
        });
        return { name: o.name, prop: o.prop, rows: eventPropsOf(rows) } satisfies EventPropsResponse;
      });

      /**
       * A query answering one row per unit, sampled when it would answer
       * more than Insights returns: `count` sizes the sample.
       */
      const sampledRows = Effect.fnUntraced(function* (o: {
        readonly app: string;
        readonly stage: string;
        readonly from: number;
        readonly to: number;
        readonly unit: 'session' | 'user';
        readonly streams: ReadonlyArray<StageStream>;
        readonly what: string;
        readonly query: (keep: number | undefined, count: boolean) => string;
      }) {
        const run = (query: string) => insights({ ...o, query });
        const rows = yield* run(o.query(undefined, false));
        if (rows.length < MAX_ROWS) return { rows, sampled: undefined };
        const [total] = yield* run(o.query(undefined, true));
        const { keep, share } = sampleShare(Number(total?.units ?? total?.rows ?? MAX_ROWS), o.unit);
        return { rows: yield* run(o.query(keep, false)), sampled: share };
      });

      const funnel = Effect.fn('Analytics.funnel')(function* (
        app: string,
        stage: string,
        o: {
          readonly steps: ReadonlyArray<AnalyticsStep>;
          readonly within: FunnelWithin;
          readonly from: number;
          readonly to: number;
        },
      ) {
        const unit = o.within === 'session' ? ('session' as const) : ('user' as const);
        // Server `track` lines (web, worker) carry the request's session and user.
        const { rows, sampled } = yield* sampledRows({
          app,
          stage,
          from: o.from,
          to: o.to,
          unit,
          streams: EVERY_STREAM,
          what: 'the funnel',
          query: (keep, count) => funnelQuery({ steps: o.steps, unit, from: o.from, to: o.to, keep, count }),
        });
        return funnelOf(rows, o.steps, {
          unit,
          windowMs: o.within === 'session' ? undefined : FUNNEL_WINDOW_MS[o.within],
          sampled,
        });
      });

      const retention = Effect.fn('Analytics.retention')(function* (
        app: string,
        stage: string,
        o: {
          readonly period: RetentionPeriod;
          readonly start: AnalyticsStep | undefined;
          readonly return: AnalyticsStep | undefined;
          readonly from: number;
          readonly to: number;
        },
      ) {
        const { rows, sampled } = yield* sampledRows({
          app,
          stage,
          from: o.from,
          to: o.to,
          unit: 'user',
          streams: EVERY_STREAM,
          what: 'the retention',
          query: (keep, count) => retentionQuery({ ...o, keep, count }),
        });
        return retentionOf(rows, { period: o.period, from: o.from, to: o.to, sampled });
      });

      /**
       * The routes behind the hashes of listed sessions' views: their entry pages, else every page viewed.
       */
      const routeNames = Effect.fnUntraced(function* (
        app: string,
        stage: string,
        from: number,
        to: number,
        entries: ReadonlySet<string>,
        hashes: ReadonlySet<string>,
      ) {
        const routes = new Map([...entries].map((entry) => [routeHash(entry), entry]));
        if ([...hashes].every((hash) => routes.has(hash))) return routes;
        for (const page of toBreakdown(
          yield* coarseRows(BROWSER_PAGE, app, stage, from, to),
          'page',
          Number.POSITIVE_INFINITY,
        ))
          routes.set(routeHash(page.value), page.value);
        return routes;
      });

      const sessions = Effect.fn('Analytics.sessions')(function* (
        app: string,
        stage: string,
        o: {
          readonly filters: SessionFilters | undefined;
          readonly from: number;
          readonly to: number;
          readonly limit: number;
        },
      ) {
        const { from, to } = o;
        const listed = yield* orInsights(
          listSessions(lists, settings.platform, {
            app,
            stage,
            ...o,
            routes: (entries, hashes) => routeNames(app, stage, from, to, entries, hashes),
          }),
          'session',
        );
        if (Option.isSome(listed)) return { sessions: listed.value } satisfies SessionsResponse;
        const run = (query: string, what = 'the sessions') => insights({ app, stage, from, to, query, what });
        // Errors and replays are other lines than views: find their sessions first.
        const kind = o.filters?.errors ? 'err' : o.filters?.replay ? 'replay' : undefined;
        const only = kind
          ? (yield* run(sessionsWithQuery({ kind, from, to, limit: o.limit }))).flatMap((r) =>
              r.sid ? [r.sid] : [],
            )
          : undefined;
        if (only?.length === 0) return { sessions: [] } satisfies SessionsResponse;
        const views = yield* run(sessionsQuery({ filters: o.filters, sids: only, from, to, limit: o.limit }));
        const sids = views.flatMap((r) => (r.sid ? [r.sid] : []));
        const [counts, paths] = sids.length
          ? yield* Effect.all(
              [run(sessionCountsQuery({ sids, from, to })), run(sessionPathsQuery({ sids, from, to }))],
              { concurrency: 'unbounded' },
            )
          : [[], []];
        let list = sessionsOf(views, counts, paths);
        // The second filter, when both are asked for.
        if (o.filters?.errors && o.filters.replay) list = list.filter((s) => s.replay);
        return { sessions: list } satisfies SessionsResponse;
      });

      const session = Effect.fn('Analytics.session')(function* (
        app: string,
        stage: string,
        o: { readonly sid: string; readonly from: number; readonly to: number },
      ) {
        const rows = yield* insights({
          app,
          stage,
          streams: EVERY_STREAM,
          from: o.from,
          to: o.to,
          what: 'the session',
          query: sessionLinesQuery(o.sid, o.from, o.to),
        });
        const items = rows.flatMap((r) => {
          const event = r['@message'] ? parseLogMessage(r['@message']) : null;
          if (!event) return [];
          const stream = streamOfLogGroup(r['@log'] ?? '') as 'browser' | 'web' | 'worker';
          return [{ ts: iso(event.ts), stream, event }];
        });
        const found = sessionSummary(
          o.sid,
          items.filter((i) => i.stream === 'browser').map((i) => i.event),
          items,
        );
        if (!found) return yield* NotFound.of(`session ${o.sid}`);
        return {
          session: found,
          items: items.toSorted((a, b) => a.event.ts - b.event.ts),
        } satisfies SessionResponse;
      });

      const replay = Effect.fn('Analytics.replay')(
        function* (
          app: string,
          stage: string,
          o: { readonly sid: string; readonly from: number; readonly to: number },
        ) {
          const bucket = (yield* settings.runtime).analytics?.replayBucket;
          if (!bucket)
            return yield* new NotFound({ code: 'not_found', message: 'this platform has no replay bucket' });
          const [client, s3, { getSignedUrl }] = yield* Effect.all([
            aws.s3.client,
            aws.s3.package,
            Effect.promise(() => import('@aws-sdk/s3-request-presigner')),
          ]);
          const days: string[] = [];
          for (let t = o.from; t <= o.to + 86_400_000 && days.length < REPLAY_DAYS; t += 86_400_000) {
            const day = utcDay(t);
            if (!days.includes(day)) days.push(day);
          }
          const listed = yield* Effect.forEach(
            days,
            (day) =>
              pagedItems(
                (token) =>
                  aws.s3.send(
                    (m) =>
                      new m.ListObjectsV2Command({
                        Bucket: bucket,
                        Prefix: `${names.replayPrefix(app, stage)}${day}/${o.sid}/`,
                        ...(token ? { ContinuationToken: token } : {}),
                      }),
                  ),
                (page) => page.NextContinuationToken,
                (page) => page.Contents,
              ).pipe(
                Stream.flatMap((c) =>
                  c.Key ? Stream.make({ key: c.Key, size: c.Size ?? 0 }) : Stream.empty,
                ),
                Stream.runCollect,
              ),
            { concurrency: 4 },
          );
          const chunks = listed
            .flat()
            .map((c) => ({ ...c, seq: Number(c.key.slice(c.key.lastIndexOf('/') + 1)) }))
            .filter((c) => Number.isInteger(c.seq))
            .toSorted((a, b) => a.seq - b.seq);
          if (chunks.length === 0) return yield* NotFound.of(`replay of session ${o.sid}`);
          const urls = yield* Effect.forEach(
            chunks,
            (c) =>
              tryAws(() =>
                getSignedUrl(client, new s3.GetObjectCommand({ Bucket: bucket, Key: c.key }), {
                  expiresIn: REPLAY_URL_SECONDS,
                }),
              ),
            { concurrency: 16 },
          );
          return {
            sid: o.sid,
            chunks: chunks.map((c, i) => ({ seq: c.seq, bytes: c.size, url: urls[i]! })),
          } satisfies ReplayResponse;
        },
        Effect.catchTag('AwsError', Effect.die),
      );

      const exposures = Effect.fn('Analytics.exposures')(function* (
        app: string,
        stage: string,
        from: number,
        to: number,
      ) {
        const [a, b] = coarseBounds(from, to, '1h');
        return exposuresByFlag(
          yield* readRows(BROWSER_EXPOSURE, telemetryKeys.browserExposure(app, stage, '1h'), a, b),
          from,
          to,
        );
      });

      const experimentCounts = Effect.fn('Analytics.experimentCounts')(function* (
        app: string,
        stage: string,
        experiment: Pick<Experiment, 'flag' | 'goal' | 'variants'>,
        from: number,
        to: number,
      ) {
        const rows = yield* insights({
          app,
          stage,
          streams: EVERY_STREAM,
          from,
          to,
          what: 'the experiment’s results',
          query: experimentQuery({ experiment, from, to }),
        });
        return experimentCountsOf(rows, experiment.variants);
      });

      return Analytics.of({
        summary,
        breakdown,
        vitals,
        vitalElements,
        vitalVisits,
        events,
        eventUsers,
        eventSeries,
        eventPropNames,
        eventProps,
        funnel,
        retention,
        sessions,
        session,
        replay,
        exposures,
        experimentCounts,
      });
    }),
  );
}

/**
 * A session's summary from its lines (pure): the browser's say where it
 * started and on what; any line extends it. None without a browser line.
 */
export function sessionSummary(
  sid: string,
  browser: ReadonlyArray<TelemetryEvent>,
  all: ReadonlyArray<{ readonly event: TelemetryEvent }>,
): SessionSummary | undefined {
  if (browser.length === 0) return undefined;
  const sorted = browser.toSorted((a, b) => a.ts - b.ts);
  const views = sorted.filter((e): e is Extract<TelemetryEvent, { t: 'view' }> => e.t === 'view');
  const first = views[0];
  const times = all.map((i) => i.event.ts);
  const start = Math.min(...times);
  const end = Math.max(...times);
  const user = sorted.findLast((e) => 'user' in e && typeof e.user === 'string') as
    | { user?: string }
    | undefined;
  const opt = <K extends 'ch' | 'ref' | 'country' | 'dev' | 'br' | 'os'>(k: K) =>
    first?.[k] !== undefined ? { [k]: first[k] } : {};
  return {
    sid,
    start: iso(start),
    end: iso(end),
    durationMs: end - start,
    pages: views.length,
    entry: first?.entry ?? first?.route ?? '',
    ...opt('ch'),
    ...opt('ref'),
    ...opt('country'),
    ...opt('dev'),
    ...opt('br'),
    ...opt('os'),
    ...(user?.user ? { user: user.user } : {}),
    errors: sorted.filter((e) => e.t === 'err').length,
    events: sorted.filter((e) => e.t === 'track').length,
    replay: sorted.some((e) => e.t === 'replay'),
    path: sessionPath(views.map((e) => e.route)),
  };
}
