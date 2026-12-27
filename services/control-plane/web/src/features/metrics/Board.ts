/**
 * The app's board: its charts, the same for everyone who can open the app, each with the rule that
 * watches it. A chart is added or changed in the inspector, beside a live preview, and saved to the
 * board; arranging one saves at once. What's open and how it's being changed is in the address
 * (`chart`, `view`), so a chart can be sent to someone before it's on the board.
 */
import {
  type AlertRule,
  BOARD_MAX_CHARTS,
  BoardChart,
  type BoardChart as BoardChartType,
  Board as BoardSchema,
  checkSeriesQuery,
  MetricsView,
  QUERY_RESOLUTION_MS,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import {
  changedChart,
  chartId,
  chartTitle,
  comparedSpan,
  COMPARED_MS,
  hasLegend,
  isFull,
  movedChart,
  namesOf,
  queryText,
  ruleWatching,
} from '#domain/board';
import { liveOn } from '#domain/deployments';
import { ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtSpan, shortId } from '#domain/format';
import { lastTwo } from '#domain/markers';
import { bucketLabel, cliLines, sentenceCase, startingView } from '#domain/metrics';
import { zoomTo } from '#domain/time';
import { plainQuery, resolutionOf } from '#domain/view';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import { compareHref, hereOf, metricsHref, stageOf, timeOf } from '../../links.ts';
import { ListAlertRules } from '../../queries/alerts.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment, ListDeployments } from '../../queries/deployments.ts';
import { GetBoard, SaveBoard } from '../../queries/metrics.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Undo } from '../../shell/undo.ts';
import { WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { awaited, heldHeights, HoldsHeights } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, EmptyState, Flash, QuietLink, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { WhyOff } from '../../ui/WhyOff.ts';
import { BoardCard, plotHeight } from './BoardCard.ts';
import { MetricSummary } from './MetricSummary.ts';
import { MetricView } from './MetricView.ts';
import { Named } from './Named.ts';
import { exprProblem, QueryEditor } from './QueryEditor.ts';

const MetricsRoute = AppRoute.subset(['Metrics']);
type MetricsRoute = typeof MetricsRoute.Type;
type MetricsPatch = Parameters<typeof Router.patchSearch<typeof MetricsRoute, MetricsRoute>>[2];

/** The room each card of the board takes, in order, as this browser last saw it: whole width or half. */
const shapeMemory = stageMemory('board', Schema.Array(Schema.Boolean));
const FIRST_VISIT: ReadonlyArray<boolean> = [true, false, false, false, false];

const RememberShape = Command.make(
  'RememberBoard',
  { args: { key: Schema.String, wide: Schema.Array(Schema.Boolean) } },
  ({ key, wide }) => shapeMemory.write(key, wide),
);

/** The board's charts as it lays them out: one whose rule is firing leads, across the whole board. */
const cardsOf = (charts: ReadonlyArray<BoardChartType>, rules: ReadonlyArray<AlertRule>) =>
  charts
    .map((chart, at) => {
      const rule = ruleWatching(chart.view, rules) ?? null;
      const firing = rule?.state === 'alarm';
      return { chart, at, rule, firing, wide: firing || chart.wide === true };
    })
    .toSorted((a, b) => Number(b.firing) - Number(a.firing));

const CardSlot = Html.ref('BoardCardSlot', 'li');

/** What the toasts of a removed chart start their ids with. */
const BoardMessage = UiSchema.TaggedEnum({
  OpenedChart: { id: Schema.String },
  ClosedEditor: {},
  ChangedView: { view: MetricsView },
  TypedTitle: { title: Schema.String },
  ClickedSave: {},
  MovedChart: { id: Schema.String, by: Schema.Finite },
  ChangedWidth: { id: Schema.String, wide: Schema.Boolean },
  RemovedChart: { id: Schema.String },
  /** `placed`: the chart the editor put on the board, new or changed. */
  SucceededSave: { board: BoardSchema, placed: Schema.NullOr(Schema.String), isNew: Schema.Boolean },
  FailedSave: { failure: ApiFailure, editing: Schema.Boolean },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  ChangedShape: {},
});

/** What the editor's draft title is of: a chart of the board, or the one being made. */
const draftOf = (route: MetricsRoute) => route.search.chart ?? 'new';

/** The chart open in the editor: its view as it's being changed, and as the board has it. */
const openIn = (
  route: MetricsRoute,
  charts: ReadonlyArray<BoardChartType>,
  /** What a new chart shows before anything is picked (`startingView`). */
  starting: MetricsView,
) => {
  const saved = charts.find((c) => c.id === route.search.chart);
  const view = route.search.view ?? saved?.view ?? (route.search.chart === 'new' ? starting : undefined);
  return view === undefined ? undefined : { saved, view };
};

/** Why a chart can't go on the board as it stands; undefined when it can. */
function notReady(
  view: MetricsView,
  title: string,
  saved: BoardChartType | undefined,
  charts: ReadonlyArray<BoardChartType>,
): string | undefined {
  for (const q of view.queries) {
    const problem = checkSeriesQuery(plainQuery(q));
    if (problem !== undefined) return `${sentenceCase(problem).replaceAll('_', ' ')}.`;
  }
  for (const e of view.expressions ?? []) {
    const problem = exprProblem(
      e.expr,
      view.queries.map((q) => q.id),
    );
    if (problem !== undefined) return `In ${e.id}, ${problem}.`;
  }
  if (view.queries.every((q) => q.hidden) && (view.expressions ?? []).every((e) => e.hidden))
    return 'Every series is hidden.';
  if (saved === undefined)
    return isFull(charts) ? `A board holds ${BOARD_MAX_CHARTS} charts. Remove one first.` : undefined;
  return title === saved.title && JSON.stringify(view) === JSON.stringify(saved.view)
    ? 'Nothing to save.'
    : undefined;
}

export const Board = Html.component({
  name: 'Board',
  props: Schema.Struct({ route: MetricsRoute }),
  model: Schema.Struct({
    /** The board as it's being saved: shown until the answer is in. */
    saving: Schema.NullOr(Schema.Array(BoardChart)),
    /** A change made meanwhile: saved next, on what that save makes. */
    queued: Schema.NullOr(Schema.Array(BoardChart)),
    /** What's typed as the open chart's name, and which chart that was. */
    title: Schema.NullOr(Schema.Struct({ of: Schema.String, text: Schema.String })),
    /** The chart just put on the board, drawn attention to once. */
    fresh: Schema.NullOr(Schema.String),
    /** Charts taken off, and where each was: Undo is offered once the board is saved without them. */
    removed: Schema.Array(Schema.Struct({ chart: BoardChart, at: Schema.Finite })),
    /** Why the editor's save failed. */
    error: Schema.NullOr(Schema.String),
    /** The cards' room this browser last saw here. */
    shape: Schema.NullOr(Schema.Array(Schema.Boolean)),
  }),
  message: BoardMessage,
  reads: { prefs: ConsoleKey, work: { owner: WorkKey, optional: true } },
  restore: false,
  queries: {
    board: {
      query: GetBoard,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => BoardMessage.ChangedShape(),
    },
    rules: {
      query: ListAlertRules,
      args: ({ props }) => ({ app: props.route.params.app }),
      onChange: () => BoardMessage.ChangedShape(),
    },
    deployments: {
      query: ListDeployments,
      args: ({ props: { route } }) =>
        route.search.compare ? { app: route.params.app, stage: stageOf(route) } : undefined,
    },
    // What the stage runs: what a new chart starts on.
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
  },
}).make({
  init: ({ props }) => ({
    saving: null,
    queued: null,
    title: null,
    fresh: null,
    removed: [],
    error: null,
    shape: shapeMemory.read(`${props.route.params.app}/${stageOf(props.route)}`),
  }),
  update: ($, message) => {
    const { route } = $.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const board = AsyncResult.isSuccess($.queries.board) ? $.queries.board.value : undefined;
    const charts = $.model.queued ?? $.model.saving ?? board?.charts ?? [];
    const patch = (search: MetricsPatch, history: 'push' | 'replace') =>
      Router.patchSearch(MetricsRoute, route, search, { history }).pipe(Command.asNoop);
    const write = (
      next: ReadonlyArray<BoardChartType>,
      base: string | undefined,
      placed: { readonly id: string; readonly isNew: boolean } | null,
    ) =>
      SaveBoard.make({ app, stage, charts: next, ...(base === undefined ? {} : { base }) }).pipe(
        Command.match({
          onSuccess: (saved: BoardSchemaType) =>
            BoardMessage.SucceededSave({
              board: saved,
              placed: placed?.id ?? null,
              isNew: placed?.isNew ?? false,
            }),
          onFailure: (failure: ApiFailure) => BoardMessage.FailedSave({ failure, editing: placed !== null }),
        }),
      );
    /** Arranging shows at once; one more change while that's being saved waits its turn. */
    const arrange = (next: ReadonlyArray<BoardChartType>) =>
      $.model.saving === null
        ? $.evolve({ saving: () => next }).run(write(next, board?.updatedAt, null))
        : $.evolve({ queued: () => next });

    return BoardMessage.match(message, {
      OpenedChart: ({ id }) =>
        $.evolve({ title: null, error: null }).run(
          patch(
            { chart: id, view: undefined },
            route.search.chart === undefined && route.search.view === undefined ? 'push' : 'replace',
          ),
        ),
      ClosedEditor: () =>
        $.evolve({ title: null, error: null }).run(patch({ chart: undefined, view: undefined }, 'replace')),
      ChangedView: ({ view }) => $.evolve({ error: null }).run(patch({ view }, 'replace')),
      TypedTitle: ({ title }) =>
        $.evolve({ error: null, title: () => ({ of: draftOf(route), text: title }) }),
      ClickedSave: () => {
        const { live } = $.queries;
        const starting = startingView(AsyncResult.isSuccess(live) ? live.value.manifest : undefined);
        const open = openIn(route, charts, starting);
        if (open === undefined || $.model.saving !== null) return $.model;
        const { saved, view } = open;
        const typed = $.model.title?.of === draftOf(route) ? $.model.title.text.trim() : undefined;
        const title = (typed ?? saved?.title ?? '') || chartTitle(view);
        if (notReady(view, title, saved, charts) !== undefined) return $.model;
        const id = saved?.id ?? chartId(title, charts);
        const next =
          saved === undefined
            ? [...charts, { id, title, view }]
            : changedChart(charts, id, (chart) => ({ ...chart, title, view }));
        // The board changes as the editor closes, once it's saved.
        return $.evolve({ error: null }).run(
          write(next, board?.updatedAt, { id, isNew: saved === undefined }),
        );
      },
      MovedChart: ({ id, by }) => arrange(movedChart(charts, id, by)),
      ChangedWidth: ({ id, wide }) =>
        arrange(changedChart(charts, id, ({ wide: _drop, ...chart }) => (wide ? { ...chart, wide } : chart))),
      RemovedChart: ({ id }) => {
        const at = charts.findIndex((c) => c.id === id);
        const chart = charts[at];
        if (chart === undefined) return $.model;
        const step = arrange(charts.filter((c) => c !== chart)).evolve({
          removed: () => [...$.model.removed, { chart, at }],
        });
        return route.search.chart === id
          ? step.run(patch({ chart: undefined, view: undefined }, 'replace'))
          : step;
      },
      SucceededSave: ({ board: saved, placed, isNew }) => {
        const { queued } = $.model;
        const step = $.evolve({ saving: () => queued, queued: null });
        const [first, ...rest] = $.model.removed.map(({ chart, at }) =>
          WorkMessage.Offered({
            id: `chart:${app}:${chart.id}`,
            title: `Removed ${chart.title}`,
            done: `${chart.title} is back`,
            undo: Undo.PutsChartBack({ app, stage, chart, at }),
          }),
        );
        const next =
          queued === null
            ? first === undefined
              ? step
              : rest.reduce(
                  (offered, offer) => offered.send(WorkKey, offer),
                  step.evolve({ removed: [] }).send(WorkKey, first),
                )
            : step.run(write(queued, saved.updatedAt, null));
        return placed === null
          ? next
          : next
              .evolve({ title: null, error: null, fresh: () => placed })
              .send(ToastProvider, {
                _tag: 'RequestedAdd',
                toast: {
                  id: 'saved-chart',
                  title: isNew ? 'Added to the board' : 'Saved the chart',
                  type: 'success',
                },
              })
              .run(patch({ chart: undefined, view: undefined }, 'replace'))
              .run(
                HtmlCommand.ScrollIntoView.make({
                  ref: CardSlot.at(placed),
                  options: { block: 'nearest' },
                }).pipe(Command.asNoop),
              );
      },
      FailedSave: ({ failure, editing }) => {
        // The board has been read again by now: a change someone else made is on it.
        const reason =
          failure.code === 'changed'
            ? 'Someone else changed the board since you opened it. It shows theirs now, so make your change again.'
            : failureMessage(failure);
        return editing
          ? $.evolve({
              error: () =>
                failure.code === 'changed'
                  ? 'Someone else changed the board while this was open. Save again to add yours to it.'
                  : reason,
            })
          : $.evolve({ saving: null, queued: null, removed: [] }).send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: {
                id: 'board-failed',
                title: 'Couldn’t save the board',
                description: reason,
                type: 'error',
              },
            });
      },
      ZoomedChart: ({ from, to }) => $.run(patch(zoomTo(from, to), 'push')),
      ChangedShape: () => {
        const rules = AsyncResult.isSuccess($.queries.rules) ? $.queries.rules.value : undefined;
        if (board === undefined || rules === undefined) return $.model;
        const cards = cardsOf(
          board.charts,
          rules.filter((rule) => rule.stage === stage),
        );
        return $.run(
          RememberShape.make({ key: `${app}/${stage}`, wide: cards.map((card) => card.wide) }).pipe(
            Command.asNoop,
          ),
        );
      },
    });
  },
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const here = hereOf(route);
    const time = timeOf(route);
    const { board, rules, deployments, live } = h.queries;
    const comparing = route.search.compare === true;
    // Rules read after the charts would move a firing one to the front, and a chart compared has another
    // title: all of them, or none yet.
    const ready =
      AsyncResult.isSuccess(board) && !AsyncResult.isInitial(rules) && !(comparing && awaited(deployments));
    const saved = AsyncResult.isSuccess(board) ? board.value.charts : [];
    const charts = model.queued ?? model.saving ?? saved;
    const watching = AsyncResult.isSuccess(rules) ? rules.value.filter((r) => r.stage === stage) : [];
    const pair = comparing && AsyncResult.isSuccess(deployments) ? lastTwo(deployments.value) : undefined;
    const compare = pair ?? null;
    const starting = startingView(AsyncResult.isSuccess(live) ? live.value.manifest : undefined);

    const cards = cardsOf(charts, watching);

    // The board is narrower beside the editor, and its cards' lines wrap as they do there.
    const editing = route.search.chart !== undefined || route.search.view !== undefined;
    const held = `board:${app}/${stage}${editing ? ':editing' : ''}`;
    const rooms = heldHeights(held);
    const open = openIn(route, charts, starting);
    const skeleton = h.ul
      .key('reading')
      .class('board')
      .attrs({ 'aria-label': 'Charts', 'aria-busy': 'true' })
      .children(
        (model.shape === null || model.shape.length === 0 ? FIRST_VISIT : model.shape).map((wide, i) =>
          h.li
            .key(String(i))
            .class('board-slot')
            .style({ height: rooms?.[i] === undefined ? undefined : `${rooms[i]}px` })
            .attrs({ 'data-wide': wide ? '' : undefined, 'aria-hidden': 'true' })
            .children(
              h.div.class('board-card').children(
                h.div.class('board-card-head').children(
                  h.div
                    .class('board-card-title')
                    .children(Skeleton(h, i % 2 === 0 ? 'my-1 h-3 w-36' : 'my-1 h-3 w-28')),
                  h.div.class('board-figure').children(Skeleton(h, 'my-1 h-4 w-24')),
                  // The menu's place.
                  h.span.class('h-7 w-7 flex-none'),
                ),
                ChartSkeleton(h, plotHeight(wide) + LEGEND_SLOT_PX),
              ),
            ),
        ),
      );

    const list =
      AsyncResult.isFailure(board) && model.saving === null
        ? ErrorState(h, {
            key: 'failed',
            props: {
              title: 'Couldn’t load the board',
              ...(failureOf(board) === undefined ? {} : { failure: failureOf(board)! }),
            },
          })
        : !ready
          ? skeleton
          : charts.length === 0
            ? EmptyState(h, {
                icon: 'chart-line',
                title: 'No charts on the board',
                children: ['Chart what the platform measures here, or a metric the app records.'],
                action: [
                  h.a
                    .class('btn')
                    .attrs({ href: metricsHref(app, here, starting), 'data-size': 's' })
                    .children(h.span.class('inline-flex').children(Icon(h, 'plus')), 'Add chart'),
                ],
              })
            : h.ul
                .key('charts')
                .class('board')
                .onMount(HoldsHeights({ key: held, parts: '.board-slot' }))
                .attr('aria-label', 'Charts')
                .children(
                  cards.map(({ chart, at, rule, wide }) =>
                    h.li
                      .key(chart.id)
                      .ref(CardSlot.at(chart.id))
                      .class('board-slot')
                      .attr('data-wide', wide ? '' : undefined)
                      .children(
                        BoardCard(h, {
                          // Its figures are the stage's.
                          key: `card:${stage}/${chart.id}`,
                          props: {
                            app,
                            stage,
                            time,
                            chart,
                            rule,
                            compare,
                            open: open?.saved?.id === chart.id,
                            fresh: model.fresh === chart.id,
                            first: at === 0,
                            last: at === charts.length - 1,
                          },
                          onEmit: {
                            Zoomed: ({ from, to }) => BoardMessage.ZoomedChart({ from, to }),
                            RequestedEdit: () => BoardMessage.OpenedChart({ id: chart.id }),
                            RequestedMove: ({ by }) => BoardMessage.MovedChart({ id: chart.id, by }),
                            RequestedWidth: (to) =>
                              BoardMessage.ChangedWidth({ id: chart.id, wide: to.wide }),
                            RequestedRemove: () => BoardMessage.RemovedChart({ id: chart.id }),
                          },
                        }),
                      ),
                  ),
                );

    const note = () => {
      if (!comparing) return null;
      const line = h.div.class('board-note').attr('role', 'status');
      if (AsyncResult.isInitial(deployments))
        return line.children(
          h.p.children(
            SkeletonText(
              h,
              'The first 3 hours of one deployment (solid) against the same of another (dashed), aligned at each deploy.',
            ),
          ),
          h.span
            .class('link-quiet')
            .children(SkeletonText(h, 'Compare the deployments'), Icon(h, 'arrow-right', 's')),
        );
      if (pair === undefined)
        return line.children(
          Icon(h, 'git-compare', 's'),
          h.p.children(
            AsyncResult.isFailure(deployments)
              ? 'The deployments couldn’t be read, so the charts show the page’s window.'
              : `${stage} has had one deployment, so there is nothing to compare it with yet.`,
          ),
        );
      const span = comparedSpan(pair, Date.now());
      const whole = span === COMPARED_MS;
      const length = whole ? '3 hours' : fmtSpan(Math.max(60_000, Math.floor(span / 60_000) * 60_000));
      const id = (each: { readonly id: string }) => h.span.class('mono').children(shortId(each.id));
      return line.children(
        Icon(h, 'git-compare', 's'),
        h.p.children(
          `The first ${length} of `,
          id(pair.live),
          ' (solid) against the same of ',
          id(pair.before),
          ' (dashed), aligned at each deploy.',
        ),
        QuietLink(h, compareHref(app, here, pair.before.id, pair.live.id), 'Compare the deployments'),
      );
    };

    const editor = () => {
      const { chart: named } = route.search;
      // Its place beside the board from the first, so the charts are as wide as they'll stay.
      if (editing && AsyncResult.isInitial(board))
        return Inspector(h, {
          key: 'editor',
          props: {
            item: named ?? 'new',
            title: named === undefined || named === 'new' ? 'New chart' : 'Edit chart',
            label: named === undefined || named === 'new' ? 'New chart' : 'Edit chart',
            reading: true,
          },
          onEmit: { RequestedClose: () => BoardMessage.ClosedEditor() },
          slots: {
            actions: null,
            body: h.div
              .key('reading')
              .class('chart-form')
              .attr('aria-busy', 'true')
              .children(
                h.div
                  .class('chart-preview')
                  .children(
                    h.p.class('chart-preview-title').children(SkeletonText(h, 'Requests by route')),
                    ChartSkeleton(h, 140 + LEGEND_SLOT_PX),
                  ),
                Array.from({ length: 3 }, (_, i) =>
                  h.div
                    .key(String(i))
                    .class('field')
                    .children(
                      h.span.class('field-label').children(SkeletonText(h, 'Name')),
                      Skeleton(h, 'h-7 w-full'),
                    ),
                ),
              ),
            foot: null,
          },
        });
      if (open === undefined || !AsyncResult.isSuccess(board)) return undefined;
      const { view, saved: chart } = open;
      const typed = model.title?.of === draftOf(route) ? model.title.text : undefined;
      const title = ((typed ?? chart?.title ?? '').trim() || chartTitle(view)).slice(0, 80);
      const off = notReady(view, title, chart, charts);
      const running = h.isRunning(SaveBoard) && model.saving === null;
      const label = chart === undefined ? 'Add to board' : 'Save chart';
      return Inspector(h, {
        key: 'editor',
        props: {
          item: chart?.id ?? 'new',
          title: chart === undefined ? 'New chart' : 'Edit chart',
          label: chart === undefined ? 'New chart' : `Edit ${chart.title}`,
        },
        onEmit: { RequestedClose: () => BoardMessage.ClosedEditor() },
        slots: {
          actions: null,
          body: h.div
            .key('form')
            .class('chart-form')
            .children(
              h.div.class('chart-preview').children(
                h.p
                  .class('chart-preview-title')
                  .attr('title', title)
                  .children(Named(h, title, namesOf(view))),
                MetricView(h, {
                  key: 'preview',
                  props: {
                    app,
                    stage,
                    time,
                    view,
                    // As tall with a legend's line or without: picking another series doesn't move the form.
                    height: hasLegend(view) ? 140 : 140 + LEGEND_SLOT_PX,
                    legend: hasLegend(view),
                    held: `${app}/${stage}/${draftOf(route)}`,
                    empty: 'No data in this range',
                    zoomable: false,
                  },
                }),
              ),
              model.error === null
                ? null
                : Flash(h, {
                    tone: 'bad',
                    title: 'Couldn’t save the chart',
                    alert: true,
                    children: [model.error],
                  }),
              h.label.class('field').children(
                h.span.class('field-label').children('Name'),
                h.input
                  .class('ctl')
                  .attrs({
                    type: 'text',
                    'data-size': 's',
                    maxlength: '80',
                    autocomplete: 'off',
                    placeholder: chartTitle(view),
                  })
                  .value(typed ?? chart?.title ?? '')
                  .on('input', ({ value }) => BoardMessage.TypedTitle({ title: value })),
              ),
              QueryEditor(h, {
                key: `query:${draftOf(route)}`,
                props: { view, app, stage, window: windowArgs(time, h.reads.prefs.refreshMs) },
                onEmit: { Changed: ({ view: next }) => BoardMessage.ChangedView({ view: next }) },
              }),
              view.chart === 'heatmap'
                ? null
                : MetricSummary(h, {
                    key: 'summary',
                    props: { app, stage, time, view, held: `${app}/${stage}/${draftOf(route)}` },
                  }),
            ),
          foot: [
            h.div
              .key('query')
              .class('chart-query')
              .children(
                h.span
                  .class('mono truncate')
                  .attr(
                    'title',
                    `${queryText(view)}, ${bucketLabel(QUERY_RESOLUTION_MS[resolutionOf(time)]).toLowerCase()}`,
                  )
                  .children(`${queryText(view)} · ${resolutionOf(time)}`),
                CopyButton(h, {
                  key: 'cli',
                  props: { text: cliLines(app, stage, view, time).join('\n'), what: 'CLI command' },
                }),
              ),
            Button(h, { size: 's' })
              .key('cancel')
              .on('click', BoardMessage.ClosedEditor())
              .children('Cancel'),
            off !== undefined
              ? WhyOff(h, { key: 'off', props: { label, why: off, variant: 'primary' } })
              : Button(h, { size: 's', variant: 'primary', disabled: running })
                  .key('save')
                  .attr('aria-busy', running ? 'true' : undefined)
                  .on('click', () => (running ? undefined : BoardMessage.ClickedSave()))
                  .children(running ? 'Saving…' : label),
          ],
        },
      });
    };

    const inspector = editor();
    return PageBody(h, {
      children: [note(), list],
      ...(inspector === undefined ? {} : { inspector }),
    });
  },
});

type BoardSchemaType = typeof BoardSchema.Type;
