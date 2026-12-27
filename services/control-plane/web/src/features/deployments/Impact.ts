/**
 * What going live did: 5xx and p95 in the hour after against the hour before, the errors first seen
 * while it was live, and both figures over the day round it, with the thresholds that watch them.
 */
import type { AlertRule, DeploymentImpact, SeriesQuery } from '@ericminassian/platform-core';
import { DeploymentRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { firesLabel } from '#domain/alerts';
import { type ApiFailure, failureOf } from '#domain/errors';
import { plural } from '#domain/format';
import { impactFigures, noImpactReason } from '#domain/impact';
import { deploymentMarker } from '#domain/markers';
import type { TimeSearch } from '#domain/time';
import { drawnWindow, resolveView } from '#domain/view';
import { ChartFailed, ChartSkeleton } from '../../charts/Legend.ts';
import { referenceItems, TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { errorHref, type Here, issuesHref } from '../../links.ts';
import { ListAlertRules } from '../../queries/alerts.ts';
import { GetImpact } from '../../queries/deployments.ts';
import { GetView, type ViewRead } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { awaited, heldHeight, HoldsHeights } from '../../ui/held.ts';
import { Section, Skeleton } from '../../ui/parts.ts';
import { ImpactFigure } from './ImpactFigure.ts';
import { deploymentName } from './parts.ts';
import { deploymentPart } from './room.ts';

const HOUR = 3_600_000;
const CHART_PX = 150;
/** The most new errors named; the rest are in Issues. */
const ERRORS = 4;

const RATE: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };
const P95: SeriesQuery = { metric: 'latency', stat: 'p95' };

/** The last day, while it went live well inside it; else the day round when it did. */
const chartWindow = (liveAt: number, now: number): TimeSearch =>
  now - liveAt < 22 * HOUR ? { range: '24h' } : { from: liveAt - 12 * HOUR, to: liveAt + 12 * HOUR };

/** A rule that watches the stage's whole traffic for this, whatever it's called. */
const thresholdOf = (rules: ReadonlyArray<AlertRule>, query: SeriesQuery) => {
  const rule = rules.find(
    (each) =>
      each.enabled &&
      each.condition.op === 'above' &&
      each.query.metric === query.metric &&
      each.query.stat === query.stat &&
      JSON.stringify(each.query.filter ?? {}) === JSON.stringify(query.filter ?? {}),
  );
  return rule === undefined
    ? undefined
    : { value: rule.condition.threshold, label: firesLabel(rule.condition.op) };
};

export const Impact = Html.component({
  name: 'DeploymentImpact',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    deployment: DeploymentRecord,
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    impact: { query: GetImpact, args: ({ props }) => ({ id: props.deployment.id }) },
    charts: {
      query: GetView,
      args: ({ props, reads, queries }) =>
        reads.prefs === undefined ||
        !AsyncResult.isSuccess(queries.impact) ||
        queries.impact.value.after === null
          ? undefined
          : {
              app: props.app,
              stage: props.stage,
              window: windowArgs(windowOf(props.deployment), reads.prefs.refreshMs),
              res: '30m' as const,
              queries: [RATE, P95],
            },
    },
    rules: { query: ListAlertRules, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, deployment: d } = h.props;
    const here: Here = { time: {}, stage };
    const result = h.queries.impact;
    const impact = AsyncResult.isSuccess(result) ? result.value : undefined;
    const rows = `impact:${d.id}`;
    const room = deploymentPart(app, d.id, 'Impact', awaited(result, h.queries.charts));
    if (impact === undefined)
      return Section(h, {
        title: 'Impact',
        children: [
          AsyncResult.isFailure(result)
            ? ErrorState(h, {
                key: 'failed',
                props: { title: 'Couldn’t load its impact', inline: true, failure: failureOf(result) },
              })
            : h.div
                .key('reading')
                .class('impact-rows')
                .attr('aria-busy', 'true')
                .style({ minHeight: heldHeight(rows) })
                .children(
                  ['w-40', 'w-44'].map((width) =>
                    h.div
                      .key(width)
                      .class('impact-row')
                      .children(Skeleton(h, 'h-2.5 w-8'), Skeleton(h, `h-2.5 ${width}`)),
                  ),
                ),
          AsyncResult.isFailure(result) ? null : charts(h, h.queries.charts, h.queries.rules, d),
        ],
      }).style(room);
    const figures = impactFigures(impact);
    const span = impact.minutes === 60 ? 'hour' : `${impact.minutes} minutes`;
    return Section(h, {
      title: 'Impact',
      note:
        figures === undefined
          ? undefined
          : impact.before === null
            ? `first ${span}; nothing was live on ${stage} before it`
            : `first ${span} vs the ${span} before`,
      children: [
        h.div
          .class('impact-rows')
          .onMount(HoldsHeights({ key: rows }))
          .children(
            figures === undefined
              ? h.div.key('none').class('impact-row t-secondary').children(noImpactReason(impact))
              : figures.map((figure) =>
                  h.div
                    .key(figure.key)
                    .class('impact-row')
                    .children(h.span.class('t-secondary').children(figure.key), ImpactFigure(h, figure)),
                ),
            errorRows(h, app, here, impact),
          ),
        impact.after === null ? null : charts(h, h.queries.charts, h.queries.rules, d),
      ],
    }).style(room);
  },
});

const windowOf = (d: DeploymentRecord): TimeSearch =>
  chartWindow(Date.parse(d.finishedAt ?? d.createdAt), Date.now());

/** Each error first seen while it was live, a link to its issue. */
const errorRows = (h: Html.H<never>, app: AppName, here: Here, impact: DeploymentImpact) => [
  ...impact.newErrors.slice(0, ERRORS).map((error) =>
    h.a
      .key(error.fingerprint)
      .class('impact-row')
      .attr('href', errorHref(app, here, error.fingerprint))
      .children(
        h.span.class('t-secondary').children('New error'),
        h.span
          .class('impact-error')
          .children(
            h.span.class('dot').attrs({ 'data-tone': 'bad', 'aria-hidden': 'true' }),
            h.b.children(error.name),
            h.span.class('impact-message').attr('title', error.message).children(error.message),
          ),
        h.span.class('impact-count').children(plural(error.count, 'event')),
      ),
  ),
  impact.newErrors.length > ERRORS
    ? h.a
        .key('more')
        .class('impact-row')
        .attr('href', issuesHref(app, here, { kind: 'error' }))
        .children(
          h.span.class('t-secondary').children('New errors'),
          h.span.children(`${impact.newErrors.length - ERRORS} more in Issues`),
        )
    : null,
];

const charts = (
  h: Html.H<never> & { readonly reads: { readonly prefs?: { readonly utc: boolean } | undefined } },
  result: AsyncResult.AsyncResult<ViewRead, ApiFailure>,
  rules: AsyncResult.AsyncResult<ReadonlyArray<AlertRule>, ApiFailure>,
  d: DeploymentRecord,
) => {
  const time = windowOf(d);
  const read = AsyncResult.isSuccess(result) ? result.value : undefined;
  const watched = AsyncResult.isSuccess(rules) ? rules.value : [];
  const marker = deploymentMarker(d);
  return h.div.class('impact-charts').children(
    (
      [
        ['5xx rate', RATE],
        ['p95 latency', P95],
      ] as const
    ).map(([title, query], i) => {
      const response = read?.responses[i];
      const drawn =
        read === undefined || response === undefined
          ? undefined
          : resolveView(
              { kind: 'metrics', queries: [{ id: 'a', ...query, label: title }], chart: 'line' },
              [response],
              read.at,
            );
      const [line] = drawn?.lines ?? [];
      const threshold = thresholdOf(watched, query);
      const args: TimeChartArgs | undefined =
        drawn === undefined || read === undefined
          ? undefined
          : {
              timestamps: drawn.timestamps,
              stepMs: drawn.stepMs,
              series:
                line === undefined
                  ? []
                  : [
                      {
                        key: line.id,
                        label: line.label,
                        color: 'var(--chart-1)',
                        values: line.values,
                        counts: line.additive,
                        ...(line.samples === undefined ? {} : { samples: line.samples }),
                      },
                    ],
              kind: 'line',
              unit: line?.unit ?? 'count',
              log: false,
              height: CHART_PX,
              ...(threshold === undefined ? {} : { threshold, breach: 'above' as const }),
              merge: 'peak',
              ariaLabel: `${title} over the day`,
              markers: marker === undefined ? [] : [{ ...marker, label: deploymentName(d) }],
              utc: h.reads.prefs?.utc === true,
              window: drawnWindow(time, read.at),
              now: read.now,
              zoomable: false,
            };
      return h.div
        .key(title)
        .class('impact-chart')
        .children(
          h.h3
            .class('impact-chart-title')
            .children(
              title,
              ' · 24h',
              args === undefined
                ? null
                : referenceItems(args).map((named) => h.span.key(named.id).children(named.label)),
            ),
          args === undefined
            ? AsyncResult.isFailure(result)
              ? ChartFailed(h, {
                  height: CHART_PX,
                  title: `Couldn’t load the ${title}`,
                  failure: failureOf(result),
                })
              : ChartSkeleton(h, CHART_PX)
            : TimeChart(h, args, { empty: `No ${title} in this window` }),
        );
    }),
  );
};
