/**
 * One chart of the board: its name, the number it leads with, the rule that watches it, and what can
 * be done with it. When two deployments are compared it draws their first hours over each other
 * instead of the page's window: the live one solid, the one before it dashed.
 */
import {
  AlertRule,
  BoardChart,
  checkSeriesQuery,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  RESOLUTION_TTL_DAYS,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { WINDOW_RES } from '#domain/alerts';
import {
  alertDraft,
  aligned,
  changeOf,
  COMPARED_MS,
  comparedTitle,
  comparedView,
  drawsThreshold,
  type Figure,
  figureOf,
  hasLegend,
  higherIsWorse,
  leadsWithFigure,
  namesOf,
  watchedLines,
} from '#domain/board';
import { failureOf } from '#domain/errors';
import { relShort, shortId } from '#domain/format';
import type { DeployPair } from '#domain/markers';
import { cliLines } from '#domain/metrics';
import { isAdditive } from '#domain/series';
import { TimeSearch } from '#domain/time';
import { countedResolution, plainQuery, resolveView } from '#domain/view';
import { ChartEmpty, ChartFailed, ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import { referenceItems, seriesMarks, TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { rulesHref } from '../../links.ts';
import { GetView } from '../../queries/observe.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { CopyText } from '../../ui/clipboard.ts';
import { heldRoom, HoldsHeights } from '../../ui/held.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Skeleton } from '../../ui/parts.ts';
import { chartUnread, MetricView, readOf, ruleReference, viewArgs } from './MetricView.ts';
import { Named } from './Named.ts';

const WentLive = Schema.Struct({ id: Schema.String, ts: Schema.Finite });

/** A card's plot: one across the whole board, as a firing one is, stands a little taller. */
export const plotHeight = (wide: boolean): number => (wide ? 180 : 160);

const BoardCardMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  PickedEntry: { value: Schema.String },
  CompletedCopy: { ok: Schema.Boolean },
});

export const BoardCardEvents = UiSchema.TaggedEnum({
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
  RequestedEdit: {},
  RequestedMove: { by: Schema.Finite },
  RequestedWidth: { wide: Schema.Boolean },
  RequestedRemove: {},
});

/** What a rule's line is called, before its number: the rule, and which side of it fires. */
const ruleLabel = (rule: AlertRule) => `${rule.name} · ${rule.condition.op}`;

/** For a rule on a count, the time it's counted over. */
const countedOver = (rule: AlertRule): QueryResolution | undefined =>
  isAdditive(rule.query) ? WINDOW_RES[rule.condition.minutes] : undefined;

/** The buckets a card is read in: under a rule on a count, the rule's own where they fit the range. */
const cardRes = (o: {
  readonly chart: typeof BoardChart.Type;
  readonly rule: AlertRule | null;
  readonly time: TimeSearch;
}): QueryResolution | undefined => {
  const window = o.rule !== null && drawsThreshold(o.chart.view, o.rule) ? countedOver(o.rule) : undefined;
  return window === undefined ? undefined : countedResolution(window, o.time);
};

/** The bucket size both deployments' hours are read in: by the minute while minutes are kept. */
const comparedRes = ({ before }: DeployPair): QueryResolution =>
  Date.now() - before.ts > RESOLUTION_TTL_DAYS['1m'] * 86_400_000 ? '1h' : '5m';

const comparedWindow = (from: number) => ({ from, to: from + COMPARED_MS });

export const BoardCard = Html.component({
  name: 'BoardCard',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearch,
    chart: BoardChart,
    /** The rule that watches what it draws. */
    rule: Schema.NullOr(AlertRule),
    /** Draw the stage's last two deployments against each other. */
    compare: Schema.NullOr(Schema.Struct({ live: WentLive, before: WentLive })),
    /** It's open in the editor. */
    open: Schema.Boolean,
    /** It was just added. */
    fresh: Schema.Boolean,
    first: Schema.Boolean,
    last: Schema.Boolean,
  }),
  model: Schema.Null,
  message: BoardCardMessage,
  events: BoardCardEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    // The chart's own request, shared with what draws it.
    answer: {
      query: GetView,
      args: ({ props, reads }) => {
        const { app, stage, time, chart, compare } = props;
        return compare === null
          ? viewArgs({
              app,
              stage,
              time,
              view: chart.view,
              res: cardRes(props),
              refreshMs: reads.prefs.refreshMs,
            })
          : undefined;
      },
    },
    // Comparing, the hours after each of the two went live: another pair's are never drawn as theirs.
    after: {
      query: GetView,
      dropPrevious: true,
      args: ({ props: { app, stage, chart, compare, rule } }) =>
        compare === null
          ? undefined
          : viewArgs({
              app,
              stage,
              time: comparedWindow(compare.live.ts),
              view: comparedView(chart.view, rule?.query),
              res: comparedRes(compare),
              refreshMs: 0,
            }),
    },
    before: {
      query: GetView,
      dropPrevious: true,
      args: ({ props: { app, stage, chart, compare, rule } }) =>
        compare === null
          ? undefined
          : viewArgs({
              app,
              stage,
              time: comparedWindow(compare.before.ts),
              view: comparedView(chart.view, rule?.query),
              res: comparedRes(compare),
              refreshMs: 0,
            }),
    },
    // An estimate of a quiet stage comes in wider buckets, which two windows can differ in: the finer
    // of the two is read again in the other's.
    matched: {
      query: GetView,
      dropPrevious: true,
      args: ({ props: { app, stage, chart, compare, rule }, queries: { after, before } }) => {
        if (compare === null || !AsyncResult.isSuccess(after) || !AsyncResult.isSuccess(before))
          return undefined;
        const now = after.value.responses[0]?.res;
        const then = before.value.responses[0]?.res;
        if (now === undefined || then === undefined || now === then) return undefined;
        const coarser = QUERY_RESOLUTION_MS[now] > QUERY_RESOLUTION_MS[then] ? now : then;
        return viewArgs({
          app,
          stage,
          time: comparedWindow(coarser === now ? compare.before.ts : compare.live.ts),
          view: comparedView(chart.view, rule?.query),
          res: coarser,
          refreshMs: 0,
        });
      },
    },
  },
}).make({
  init: () => null,
  update: {
    ZoomedChart: ($, { from, to }) => $.emit(BoardCardEvents.Zoomed({ from, to })),
    PickedEntry: ($, { value }) => {
      const { app, stage, chart, time } = $.props;
      switch (value) {
        case 'edit':
          return $.emit(BoardCardEvents.RequestedEdit());
        case 'copy':
          return $.run(
            CopyText.make({ text: cliLines(app, stage, chart.view, time).join('\n') }).pipe(
              Command.map((ok) => BoardCardMessage.CompletedCopy({ ok })),
            ),
          );
        case 'earlier':
          return $.emit(BoardCardEvents.RequestedMove({ by: -1 }));
        case 'later':
          return $.emit(BoardCardEvents.RequestedMove({ by: 1 }));
        case 'width':
          return $.emit(BoardCardEvents.RequestedWidth({ wide: chart.wide !== true }));
        case 'remove':
          return $.emit(BoardCardEvents.RequestedRemove());
        default:
          return $.model;
      }
    },
    CompletedCopy: ($, { ok }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: ok
          ? { id: 'copied-cli', title: 'Copied the CLI command', type: 'success' }
          : { id: 'copied-cli', title: 'Couldn’t copy to the clipboard', type: 'error' },
      }),
  },
  view: (h) => {
    const { app, stage, time, chart, rule, compare, open, fresh } = h.props;
    const firing = rule?.state === 'alarm';
    const wide = chart.wide === true || firing;
    const here = { time, stage };
    const view = compare === null ? chart.view : comparedView(chart.view, rule?.query);
    const title = compare === null ? chart.title : comparedTitle(chart, view);
    const draft = alertDraft(chart.view);
    // A rule on a share of what's counted here has no line among the counts.
    const limit = rule !== null && drawsThreshold(view, rule) ? rule.condition.threshold : undefined;
    const plot = plotHeight(wide);
    const entries: MenuEntry[] = [
      { value: 'edit', label: 'Edit chart', icon: 'pencil' },
      rule !== null
        ? {
            value: 'rule',
            label: 'Edit alert rule',
            icon: 'bell',
            href: rulesHref(app, here, { rule: rule.id }),
          }
        : draft !== undefined
          ? { value: 'rule', label: 'Alert on this…', icon: 'bell', href: rulesHref(app, here, { draft }) }
          : {
              value: 'rule',
              label: 'Alert on this…',
              icon: 'bell',
              disabled: true,
              note: unwatched(chart),
            },
      { value: 'copy', label: 'Copy as a CLI command', icon: 'copy' },
      {
        value: 'width',
        label: chart.wide ? 'Make it half width' : 'Make it full width',
        icon: chart.wide ? 'minimize-2' : 'maximize-2',
        separated: true,
      },
      { value: 'earlier', label: 'Move earlier', icon: 'arrow-up', disabled: h.props.first },
      { value: 'later', label: 'Move later', icon: 'arrow-down', disabled: h.props.last },
      { value: 'remove', label: 'Remove from the board', icon: 'trash', danger: true, separated: true },
    ];

    const { answer, after, before, matched } = h.queries;
    const pair =
      compare !== null &&
      AsyncResult.isSuccess(after) &&
      AsyncResult.isSuccess(before) &&
      (AsyncResult.isInitial(matched) ? sameSteps(after.value, before.value) : AsyncResult.isSuccess(matched))
        ? drawnPair(
            view,
            compare,
            after.value,
            before.value,
            AsyncResult.isSuccess(matched) ? matched.value : undefined,
          )
        : undefined;
    const settled = Number.POSITIVE_INFINITY;
    const own = readOf(view, answer);
    const figure =
      compare === null
        ? AsyncResult.isSuccess(answer) && !own.reading
          ? figureOf(view, resolveView(view, own.responses, answer.value.at), answer.value.at)
          : undefined
        : pair && figureOf(view, pair.now, settled);
    const reading =
      compare === null ? own.reading : AsyncResult.isInitial(after) || AsyncResult.isInitial(before);
    const was = pair && figureOf(view, pair.before, settled);

    const drawn = () => {
      if (compare === null) {
        const legend = hasLegend(view);
        return MetricView(h, {
          key: 'chart',
          props: {
            app,
            stage,
            time,
            view,
            // Every card is as tall: one without a legend's line gives its room to the plot.
            height: legend ? plot : plot + LEGEND_SLOT_PX,
            legend,
            empty: 'No data in this range',
            zoomable: true,
            res: cardRes(h.props),
            ...(rule === null
              ? {}
              : {
                  rule: {
                    label: ruleLabel(rule),
                    window: countedOver(rule),
                    lines: watchedLines(view, rule),
                    threshold: limit ?? null,
                    firingSince: firing && rule.stateSince !== undefined ? Date.parse(rule.stateSince) : null,
                  },
                }),
          },
          onEmit: { Zoomed: ({ from, to }) => BoardCardMessage.ZoomedChart({ from, to }) },
        });
      }
      const height = plot + LEGEND_SLOT_PX;
      const failed = [after, before, matched].find((read) => AsyncResult.isFailure(read));
      if (failed !== undefined)
        return ChartFailed(h, { height, title: chartUnread(view), failure: failureOf(failed) });
      if (pair === undefined) return ChartSkeleton(h, height);
      const { now, before: then } = pair;
      const unit = now.lines[0]?.unit ?? then.lines[0]?.unit;
      const lines = now.lines.filter((line) => line.unit === unit);
      const earlier = then.lines.filter((line) => line.unit === unit);
      if (unit === undefined || now.timestamps.length === 0 || [...lines, ...earlier].length === 0)
        return ChartEmpty(h, { height, message: 'No data after either deployment' });
      const alone = lines.length <= 1 && earlier.length <= 1;
      const reference =
        rule === null || limit === undefined
          ? undefined
          : ruleReference(ruleLabel(rule), limit, countedOver(rule), now.stepMs);
      const past = (color: string) =>
        alone ? 'var(--placeholder)' : `color-mix(in srgb, ${color} 55%, var(--surface))`;
      const args: TimeChartArgs = {
        timestamps: now.timestamps,
        stepMs: now.stepMs,
        series: [
          ...earlier.map((line) => ({
            key: `before:${line.id}`,
            label: alone ? shortId(compare.before.id) : `${line.label}, ${shortId(compare.before.id)}`,
            color: past(line.color),
            values: line.values,
            ...(line.samples === undefined ? {} : { samples: line.samples }),
            dash: true,
          })),
          ...lines.map((line) => ({
            key: line.id,
            label: alone ? shortId(compare.live.id) : `${line.label}, ${shortId(compare.live.id)}`,
            color: line.color,
            values: line.values,
            ...(line.samples === undefined ? {} : { samples: line.samples }),
          })),
        ],
        kind: 'line',
        unit,
        log: view.scale === 'log',
        height: plot,
        ...(reference === undefined ? {} : { threshold: reference }),
        ariaLabel: `${title}, ${shortId(compare.live.id)} against ${shortId(compare.before.id)}`,
        markers: [],
        utc: h.reads.prefs.utc,
        now: Number.MAX_SAFE_INTEGER,
        zoomable: false,
      };
      // Estimates on too few requests are dots, the earlier deployment's hollow where the later's are full.
      const dotted = args.series.filter((s) => {
        const marks = seriesMarks(s, args.kind);
        return marks.dots && !marks.line;
      });
      const asDots = (dash: boolean) => dotted.some((s) => (s.dash === true) === dash);
      return h.div.class('flex min-w-0 flex-col').children(
        ChartLegend(h, {
          line: true,
          split: true,
          notes: [...new Set([...now.notes, ...then.notes])],
          items: [
            ...(alone
              ? [
                  {
                    id: 'live',
                    label: shortId(compare.live.id),
                    color: lines[0]?.color ?? 'var(--series-1)',
                    ...(asDots(false) ? { mark: 'dot' as const } : {}),
                  },
                  {
                    id: 'before',
                    label: shortId(compare.before.id),
                    color: past(''),
                    mark: asDots(true) ? ('ring' as const) : ('reference' as const),
                  },
                ]
              : lines.map((line) => ({ id: line.id, label: line.label, color: line.color }))),
            ...referenceItems(args),
          ],
        }),
        TimeChart(h, args, { empty: 'No data after either deployment' }),
      );
    };

    // Its figure and legend take the lines their words need: it keeps the room it had until they're read.
    const room = `board-card:${app}:${stage}:${chart.id}`;
    return h.section
      .class('board-card')
      .style(heldRoom(room, reading))
      .onMount(HoldsHeights({ key: room, reading }))
      .attrs({
        'aria-label': chart.title,
        'data-item': chart.id,
        'data-wide': wide ? '' : undefined,
        'data-open': open ? '' : undefined,
        'data-fresh': fresh ? '' : undefined,
      })
      .children(
        h.header.class('board-card-head').children(
          h.h2
            .class('board-card-title')
            .attr('title', title)
            .children(Named(h, title, namesOf(view))),
          firing && rule !== null
            ? h.a
                .class('board-firing')
                .attrs({ href: rulesHref(app, here, { rule: rule.id }), 'data-hit': '' })
                .children(
                  h.span.class('dot').attrs({ 'aria-hidden': 'true', 'data-tone': 'bad', 'data-live': '' }),
                  rule.stateSince === undefined || relShort(rule.stateSince) === 'now'
                    ? 'Firing'
                    : `Firing for ${relShort(rule.stateSince)}`,
                )
            : null,
          figure !== undefined
            ? figureView(h, figure, compare === null ? undefined : (was ?? null), view)
            : reading && leadsWithFigure(view)
              ? h.p.class('board-figure').attr('aria-hidden', 'true').children(Skeleton(h, 'my-1 h-4 w-24'))
              : null,
          MenuButton(h, {
            key: 'menu',
            props: {
              entries,
              label: `More for ${chart.title}`,
              icon: 'ellipsis',
              look: 'icon',
              align: 'end',
              size: 's',
            },
            onEmit: { Picked: ({ value }) => BoardCardMessage.PickedEntry({ value }) },
          }),
        ),
        drawn(),
      );
  },
});

/**
 * The number a card leads with, and, comparing, what it was for the deployment before (null: it had none).
 */
const figureView = <M>(
  h: Html.H<M>,
  figure: Figure,
  before: Figure | null | undefined,
  view: BoardChart['view'],
) => {
  const change =
    before === undefined || before === null
      ? undefined
      : changeOf(figure.raw, before.raw, higherIsWorse(view.queries.find((q) => !q.hidden)));
  return h.p
    .class('board-figure')
    .children(
      h.b.children(figure.value),
      h.span.children(
        figure.unit,
        figure.of === undefined ? null : [' · ', h.span.class('mono').children(figure.of)],
      ),
      before === undefined
        ? null
        : h.span
            .attr('data-bad', change?.bad ? '' : undefined)
            .children(
              before === null
                ? '· none before'
                : `· ${before.size ?? before.value} before${change?.text === undefined ? '' : ` ${change.text}`}`,
            ),
    );
};

const sameSteps = (
  a: { readonly responses: ReadonlyArray<{ readonly res: QueryResolution }> },
  b: { readonly responses: ReadonlyArray<{ readonly res: QueryResolution }> },
) => a.responses[0]?.res === b.responses[0]?.res;

type ViewAnswer = {
  readonly at: number;
  readonly responses: Parameters<typeof resolveView>[1];
};

const drawnPair = (
  view: BoardChart['view'],
  pair: DeployPair,
  after: ViewAnswer,
  before: ViewAnswer,
  matched: ViewAnswer | undefined,
) => {
  const step = (a: ViewAnswer) => QUERY_RESOLUTION_MS[a.responses[0]?.res ?? '1m'];
  const finerNow = matched !== undefined && step(after) < step(before);
  const now = finerNow ? matched : after;
  const then = matched !== undefined && !finerNow ? matched : before;
  return aligned(
    pair,
    { view: resolveView(view, now.responses, now.at), at: now.at },
    { view: resolveView(view, then.responses, then.at) },
  );
};

/** Why no rule can watch a chart, for its menu. */
const unwatched = ({ view }: BoardChart): string => {
  const [q] = view.queries;
  if (q === undefined) return 'There is nothing to watch.';
  if (q.stage !== undefined) return `A rule watches its own stage, not ${q.stage}.`;
  const why = checkSeriesQuery({ ...plainQuery(q), groupBy: undefined }, { alert: true })?.replaceAll(
    '_',
    ' ',
  );
  return why === undefined ? 'No rule can watch this.' : `${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
};
