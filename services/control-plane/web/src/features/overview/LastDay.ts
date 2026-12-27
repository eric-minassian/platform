/**
 * How the stage did over its last 24 hours: requests, 5xx, p95, uptime (prod's) and visitors, each
 * against the day before, and the one picked drawn by half hour under them. A figure that couldn't
 * be read is "—"; why is said once, in the chart's place when it's the one picked, else under the
 * figures.
 */
import { type MetricsView, PROD_STAGE } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { answeredAt } from '#domain/analytics';
import { answerTimes, comparisonOf, DAY, DAY_RES, dayBefore, daySeries } from '#domain/day';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, fmtPct, momentFormat } from '#domain/format';
import { spanWords } from '#domain/issues';
import { markersOf } from '#domain/markers';
import { HISTOGRAM_QUERY, STATUS_QUERY, trafficTotals } from '#domain/traffic';
import { drawnWindow } from '#domain/view';
import { ChartFailed, ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { UptimeStrip } from '../../charts/UptimeStrip.ts';
import { type Here, logsHref, metricsHref, pageHref } from '../../links.ts';
import { GetAnalyticsSummary } from '../../queries/analytics.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetUptime, GetView } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { DayFigure } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState, UnreadCell } from '../../ui/ErrorState.ts';
import { type Figure, Kpis } from '../../ui/Kpis.ts';
import { Delta, previousPeriod, QuietLink } from '../../ui/parts.ts';
import { Card } from './Card.ts';

const LABEL: Readonly<Record<DayFigure, string>> = {
  requests: 'Requests',
  errors: '5xx rate',
  p95: 'p95 latency',
  uptime: 'Uptime',
  visitors: 'Visitors',
};

const HEIGHT = 188;
/** The card is always the last day, whatever range the other pages show. */
const PREVIOUS = previousPeriod({ range: '24h' });
/** The checks' marks over the uptime chart, and the gap under them: the card is as tall whatever it draws. */
const STRIP = 24;

const LastDayMessage = UiSchema.TaggedEnum({ PickedFigure: { figure: DayFigure } });
type Msg = typeof LastDayMessage.Type;
type H = Html.H<Msg>;

export const LastDayEvents = UiSchema.TaggedEnum({ Picked: { figure: DayFigure } });

export const LastDay = Html.component({
  name: 'LastDay',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    /** The figure the address asks for. */
    figure: DayFigure,
    /** Whether the stage measures its visitors; undefined until it's known. */
    analytics: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: LastDayMessage,
  events: LastDayEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    day: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(DAY, reads.prefs.refreshMs),
        res: DAY_RES,
        queries: [STATUS_QUERY, HISTOGRAM_QUERY],
      }),
    },
    before: {
      query: GetView,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.day) || !AsyncResult.isSuccess(queries.summary)) return undefined;
        const { now } = queries.day.value;
        const record = queries.summary.value.stages.find((each) => each.stage === props.stage);
        return record === undefined || comparisonOf(record.createdAt, now) !== 'day'
          ? undefined
          : {
              app: props.app,
              stage: props.stage,
              window: windowArgs(dayBefore(now), 0),
              res: DAY_RES,
              queries: [STATUS_QUERY, HISTOGRAM_QUERY],
            };
      },
    },
    uptime: {
      query: GetUptime,
      args: ({ props, reads }) =>
        props.stage === PROD_STAGE
          ? { app: props.app, stage: props.stage, window: windowArgs(DAY, reads.prefs.refreshMs) }
          : undefined,
    },
    visitors: {
      query: GetAnalyticsSummary,
      args: ({ props, reads }) =>
        props.analytics === true
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(DAY, reads.prefs.refreshMs),
              res: DAY_RES,
            }
          : undefined,
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
    },
  },
}).make({
  init: () => null,
  update: ($, { figure }) => $.emit(LastDayEvents.Picked({ figure })),
  view: (h) => {
    const { app, stage, analytics } = h.props;
    const { summary, day, before, uptime, visitors, deployments } = h.queries;
    // The window is this card's own, whatever another page's was.
    const here: Here = { time: {}, stage };
    const keys: ReadonlyArray<DayFigure> = [
      'requests',
      'errors',
      'p95',
      ...(stage === PROD_STAGE ? (['uptime'] as const) : []),
      ...(analytics === false ? [] : (['visitors'] as const)),
    ];
    const picked = keys.includes(h.props.figure) ? h.props.figure : 'requests';

    const read = AsyncResult.isSuccess(day) ? day.value : undefined;
    const [status, histogram] = read?.responses ?? [];
    const now = read?.now ?? Date.now();
    const series = status === undefined || histogram === undefined ? undefined : daySeries(status, histogram);
    const totals =
      status === undefined || histogram === undefined ? undefined : trafficTotals(status, histogram);
    const earlier = AsyncResult.isSuccess(before) ? before.value.responses : undefined;
    const prior =
      earlier?.[0] === undefined || earlier[1] === undefined
        ? undefined
        : trafficTotals(earlier[0], earlier[1]);
    const record = AsyncResult.isSuccess(summary)
      ? summary.value.stages.find((each) => each.stage === stage)
      : undefined;
    const against = record === undefined ? undefined : comparisonOf(record.createdAt, now);
    const points = AsyncResult.isSuccess(uptime) ? uptime.value : undefined;
    const seen = AsyncResult.isSuccess(visitors) ? visitors.value : undefined;

    const rate = (t: typeof totals) => (t === undefined || t.requests === 0 ? null : t.errors / t.requests);
    const change = (is: number | null, was: number | null, better: 'down' | 'none', share = false) =>
      Delta(h, { now: is, before: was, better, points: share, against: PREVIOUS });
    /** A traffic figure's change: nothing for a stage with no whole day before this one. */
    const changed = (
      of: (t: NonNullable<typeof totals>) => number | null,
      better: 'down' | 'none',
      share = false,
    ) =>
      totals === undefined || prior === undefined ? undefined : change(of(totals), of(prior), better, share);
    const up = points === undefined ? undefined : points.filter((point) => point.ok).length;
    const title: Readonly<Record<DayFigure, string>> = {
      requests: 'Couldn’t load the traffic',
      errors: 'Couldn’t load the traffic',
      p95: 'Couldn’t load the traffic',
      uptime: 'Couldn’t load the uptime checks',
      visitors: 'Couldn’t load the visitors',
    };
    const resultOf = (key: DayFigure): AsyncResult.AsyncResult<unknown, ApiFailure> =>
      key === 'uptime' ? uptime : key === 'visitors' ? visitors : day;
    const failed = (key: DayFigure) => AsyncResult.isFailure(resultOf(key));
    const figure = (key: DayFigure, value: string | undefined, note?: View.Input<Msg>): Figure<Msg> => ({
      key,
      label: LABEL[key],
      value: failed(key) ? UnreadCell(h, title[key]) : value,
      note: failed(key) ? undefined : note,
    });
    const figures: Record<DayFigure, () => Figure<Msg>> = {
      requests: () =>
        figure(
          'requests',
          totals && fmtNum(totals.requests),
          against === 'created'
            ? h.span.class('delta').children('since created')
            : changed((t) => t.requests, 'none'),
        ),
      errors: () =>
        figure(
          'errors',
          totals && (rate(totals) === null ? '—' : fmtPct(rate(totals))),
          changed(rate, 'down', true),
        ),
      p95: () =>
        figure(
          'p95',
          totals && fmtMs(totals.p95),
          changed((t) => t.p95, 'down'),
        ),
      uptime: () =>
        figure(
          'uptime',
          points && (points.length === 0 ? '—' : fmtPct(up! / points.length, up === points.length ? 0 : 2)),
          points &&
            h.span
              .class('delta')
              .children(points.length === 1 ? '1 check' : `${fmtNum(points.length)} checks`),
        ),
      visitors: () =>
        figure(
          'visitors',
          seen && fmtNum(seen.totals.visitors),
          seen && against === 'day'
            ? change(seen.totals.visitors, seen.previous.visitors, 'none')
            : undefined,
        ),
    };

    const chart = {
      now,
      utc: h.reads.prefs.utc,
      markers: AsyncResult.isSuccess(deployments) ? markersOf(deployments.value) : [],
      window: drawnWindow(DAY, now),
      log: false,
      zoomable: false,
    };
    // Each read that failed, once, but the picked one's: its chart's place says it.
    const others = [...new Map(keys.filter(failed).map((key) => [title[key], key] as const)).values()].filter(
      (key) => title[key] !== title[picked],
    );
    return Card(h, {
      part: 'day',
      title: 'Last 24 hours',
      note:
        against === 'day'
          ? `vs ${PREVIOUS}`
          : against === 'created' && record !== undefined
            ? `since ${stage} was created, ${spanWords(now - Date.parse(record.createdAt))} ago`
            : undefined,
      children: [
        Kpis(h, {
          label: 'The last 24 hours, by figure',
          figures: keys.map((key) => figures[key]()),
          picked,
          onPick: (key) => LastDayMessage.PickedFigure({ figure: key as DayFigure }),
        }),
        ...others.map((key) =>
          h.div
            .key(`failed:${key}`)
            .class('ov-failed')
            .children(
              ErrorState(h, {
                key: 'error',
                props: { title: title[key], inline: true, failure: failureOf(resultOf(key)) },
              }),
            ),
        ),
        h.div
          .key('chart')
          .class('ov-chart')
          .children(
            h.div
              .class('ov-chart-head')
              .children(heading(h, picked, up, points?.length), QuietLink(h, ...linkOf(app, here, picked))),
            failed(picked)
              ? ChartFailed(h, { height: HEIGHT, title: title[picked], failure: failureOf(resultOf(picked)) })
              : picked === 'visitors'
                ? seen === undefined
                  ? ChartSkeleton(h, HEIGHT)
                  : TimeChart(
                      h,
                      {
                        ...chart,
                        now: answeredAt(DAY, seen.to, now),
                        timestamps: seen.series.map((point) => Date.parse(point.t)),
                        stepMs: 1_800_000,
                        series: [
                          {
                            key: 'visitors',
                            label: 'Visitors',
                            color: 'var(--chart-1)',
                            values: seen.series.map((point) => point.visitors),
                            counts: true,
                          },
                        ],
                        kind: 'area',
                        unit: 'count',
                        height: HEIGHT,
                        minTop: 4,
                        ariaLabel: 'Visitors by half hour',
                      },
                      { empty: 'No visitors in the last 24 hours' },
                    )
                : series === undefined || (picked === 'uptime' && points === undefined)
                  ? AsyncResult.isFailure(day)
                    ? h.div
                        .class('ov-uptime')
                        .children(
                          UptimeStrip(h, points ?? [], { when: momentFormat(h.reads.prefs.utc, 'minute') }),
                        )
                    : ChartSkeleton(h, HEIGHT)
                  : picked === 'uptime'
                    ? h.div.class('ov-uptime').children(
                        UptimeStrip(h, points ?? [], { when: momentFormat(h.reads.prefs.utc, 'minute') }),
                        TimeChart(
                          h,
                          {
                            ...chart,
                            timestamps: [...series.timestamps],
                            stepMs: series.stepMs,
                            series: [
                              {
                                key: 'answered',
                                label: 'Answered in',
                                color: 'var(--chart-1)',
                                values: [...answerTimes(points ?? [], series)],
                              },
                            ],
                            kind: 'line',
                            unit: 'ms',
                            height: HEIGHT - STRIP,
                            ariaLabel: 'How long answers took, by half hour',
                          },
                          { empty: 'No answers timed in the last 24 hours' },
                        ),
                      )
                    : TimeChart(h, { ...chart, ...drawn[picked](series) }, { empty: EMPTY }),
          ),
      ],
    });
  },
});

const EMPTY = 'No requests in the last 24 hours';

type Drawn = Pick<
  TimeChartArgs,
  'timestamps' | 'stepMs' | 'series' | 'kind' | 'unit' | 'height' | 'minTop' | 'ariaLabel'
>;

/** Each traffic figure as its chart draws it. */
const drawn: Readonly<
  Record<'requests' | 'errors' | 'p95', (series: ReturnType<typeof daySeries>) => Drawn>
> = {
  requests: ({ timestamps, stepMs, answered, failed }) => ({
    timestamps,
    stepMs,
    series: [
      { key: 'answered', label: '2xx–4xx', color: 'var(--s2xx)', values: answered, counts: true },
      { key: '5xx', label: '5xx', color: 'var(--s5xx)', values: failed, counts: true },
    ],
    kind: 'bar',
    unit: 'count',
    height: HEIGHT,
    minTop: 4,
    ariaLabel: 'Requests by half hour, and those answered with a 5xx',
  }),
  errors: ({ timestamps, stepMs, rate, requests }) => ({
    timestamps,
    stepMs,
    series: [{ key: 'rate', label: '5xx rate', color: 'var(--chart-high)', values: rate, samples: requests }],
    kind: 'line',
    unit: 'percent',
    height: HEIGHT,
    minTop: 1,
    ariaLabel: '5xx rate by half hour',
  }),
  p95: ({ timestamps, stepMs, p95, requests }) => ({
    timestamps,
    stepMs,
    series: [{ key: 'p95', label: 'p95', color: 'var(--chart-1)', values: p95, samples: requests }],
    kind: 'line',
    unit: 'ms',
    height: HEIGHT,
    ariaLabel: 'p95 latency by half hour',
  }),
};

/** What the chart draws: its marks' names, or its figure's. */
const heading = (h: H, picked: DayFigure, up: number | undefined, checks: number | undefined) => {
  if (picked === 'requests')
    return h.span.class('ov-legend').children(
      (
        [
          ['2xx–4xx', 'var(--s2xx)'],
          ['5xx', 'var(--s5xx)'],
        ] as const
      ).map(([name, color]) =>
        h.span
          .key(name)
          .children(
            h.span.class('legend-swatch').style({ background: color }).attr('aria-hidden', 'true'),
            name,
          ),
      ),
    );
  if (picked !== 'uptime' || up === undefined || checks === undefined || checks === 0)
    return h.span.children(LABEL[picked]);
  return h.span.children(
    LABEL.uptime,
    h.span
      .class('ov-chart-note')
      .children(
        ` · ${up === checks ? 'every check answered' : `${fmtNum(checks - up)} of ${fmtNum(checks)} checks failed`} · how long answers took`,
      ),
  );
};

const metric = (query: MetricsView['queries'][number]): MetricsView => ({
  kind: 'metrics',
  chart: 'line',
  queries: [query],
});

/** The page that has more of the figure, on what the chart draws. */
const linkOf = (app: AppName, here: Here, picked: DayFigure): readonly [href: string, text: string] => {
  switch (picked) {
    case 'errors':
      return [logsHref(app, here, { f: { status: ['5xx'] } }), 'Open Logs'];
    case 'p95':
      return [metricsHref(app, here, metric({ id: 'a', metric: 'latency', stat: 'p95' })), 'Open Metrics'];
    case 'uptime':
      return [metricsHref(app, here, metric({ id: 'a', metric: 'latency', stat: 'p50' })), 'Open Metrics'];
    case 'visitors':
      return [pageHref(app, 'Traffic', here), 'Open Traffic'];
    case 'requests':
    default:
      return [logsHref(app, here), 'Open Logs'];
  }
};
