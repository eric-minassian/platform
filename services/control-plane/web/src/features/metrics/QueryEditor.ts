/**
 * Edits a chart's queries and expressions: for each query what it draws, how each bucket is summed
 * up, what it's narrowed to and what it's split by, then the arithmetic over them. Every change goes
 * straight to the chart, which the page keeps in its address. A chart of one query is a form of its
 * own; of several, each folds under its letter, one open at a time. An alert rule's page uses one
 * query as a row of controls, limited to what a rule can watch.
 */
import {
  type ChartKind,
  ChartKind as ChartKindSchema,
  checkSeriesQuery,
  describeQuery,
  METRIC_GROUP_BY,
  METRIC_STATS,
  MetricsView,
  NamedSeriesQuery,
  REALTIME_MEASURES,
  SeriesExpression,
  type SeriesFilter,
  type SeriesGroupBy,
  SeriesMetric,
  type SeriesStat,
  STATUS_CLASSES,
  VITALS,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { VITAL_LABELS } from '#domain/analytics';
import { isStageName, liveOn } from '#domain/deployments';
import { type ApiFailure, failureOf } from '#domain/errors';
import { exprRefs, parseExpr } from '#domain/expr';
import { fmtNum, inSentence } from '#domain/format';
import { isStatusClass } from '#domain/logs';
import { sentenceCase } from '#domain/metrics';
import { METRIC_LABELS } from '#domain/series';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment } from '../../queries/deployments.ts';
import { ListEventNames } from '../../queries/metrics.ts';
import { GetCustomMetrics, GetLimits, GetRoutes } from '../../queries/observe.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { awaited } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, IconButton } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
import {
  chartFor,
  namesBefore,
  RemembersNames,
  resetFor,
  SeriesHeld,
  SeriesList,
  seriesKey,
  seriesOf,
  startOf,
} from './SeriesList.ts';
import { type PickerOption, ValuePicker } from './ValuePicker.ts';

export const STAT_LABELS: Record<SeriesStat, string> = {
  count: 'count',
  rate: 'per second',
  percent: 'percent',
  sum: 'sum',
  avg: 'average',
  max: 'max',
  p50: 'p50',
  p75: 'p75',
  p90: 'p90',
  p95: 'p95',
  p99: 'p99',
  histogram: 'histogram',
};

const GROUP_LABELS: Record<SeriesGroupBy, string> = {
  status: 'status class',
  route: 'route',
  job: 'job',
  outcome: 'outcome',
  name: 'name',
};

/** The next free id: a, b, c… after the view's queries and expressions (e1, e2… for an expression). */
export function nextId(view: MetricsView, base = 'a'): string {
  const used = new Set([...view.queries.map((q) => q.id), ...(view.expressions ?? []).map((e) => e.id)]);
  if (base === 'e') {
    for (let i = 1; ; i++) if (!used.has(`e${i}`)) return `e${i}`;
  }
  for (let c = 97; c < 123; c++) {
    const id = String.fromCodePoint(c);
    if (!used.has(id)) return id;
  }
  return `q${used.size}`;
}

/** The query with `patch` applied to its filter, empty filters left out. */
export function withFilter(q: NamedSeriesQuery, patch: Partial<SeriesFilter>): NamedSeriesQuery {
  const next = Object.fromEntries(
    Object.entries({ ...q.filter, ...patch }).filter(
      ([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0),
    ),
  ) as SeriesFilter;
  const { filter: _drop, ...rest } = q;
  return Object.keys(next).length > 0 ? { ...rest, filter: next } : rest;
}

type KnownKind = 'routes' | 'jobs' | 'custom' | 'limits' | 'events';

/** Each kind's read, as one type: what any of them answered matters only as far as it failed. */
const readsOf = (q: Record<KnownKind, AsyncResult.AsyncResult<unknown, ApiFailure>>) => q;

/** What each kind's read lists, in a failure's words ("Couldn't load the routes"). */
const KNOWN_NAMES: Record<KnownKind, string> = {
  routes: 'routes',
  jobs: 'jobs',
  custom: 'custom metrics',
  limits: 'rate limits',
  events: 'events',
};

/** Where each metric's filter values come from. */
const KNOWN_KIND: Partial<Record<SeriesMetric, KnownKind>> = {
  requests: 'routes',
  latency: 'routes',
  cold_starts: 'routes',
  jobs: 'jobs',
  job_duration: 'jobs',
  custom: 'custom',
  rate_limit: 'limits',
  events: 'events',
};

/** An outcome in words: a run that ended in an error failed. */
const OUTCOMES: Record<NonNullable<SeriesFilter['outcome']>, string> = {
  ok: 'succeeded',
  error: 'failed',
  allowed: 'allowed',
  denied: 'denied',
};

// ---------------------------------------------------------------------------
// One query
// ---------------------------------------------------------------------------

const QueryRowMessage = UiSchema.TaggedEnum({ Edited: { query: NamedSeriesQuery } });

export const QueryRowEvents = UiSchema.TaggedEnum({ Changed: { query: NamedSeriesQuery } });

export const QueryRow = Html.component({
  name: 'QueryRow',
  props: Schema.Struct({
    query: NamedSeriesQuery,
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    /** The metrics it can pick (alert rules watch rollup metrics only); all when absent. */
    metrics: Schema.optional(Schema.Array(SeriesMetric)),
    /** Whether it can group (an alert rule watches one series). */
    grouping: Schema.Boolean,
    /**
     * `row`: controls side by side, as a sentence; `form`: under one another, each named, with its series as
     * a list.
     */
    look: Schema.Literals(['row', 'form']),
    /** It's the chart's one query: picking another series splits it the way that series is usually read. */
    alone: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: QueryRowMessage,
  events: QueryRowEvents,
  queries: {
    // Only the values the current metric filters on are read.
    routes: {
      query: GetRoutes,
      args: ({ props }) => (KNOWN_KIND[props.query.metric] === 'routes' ? scopeOf(props) : undefined),
    },
    jobs: {
      query: ListJobStats,
      args: ({ props }) => (KNOWN_KIND[props.query.metric] === 'jobs' ? scopeOf(props) : undefined),
    },
    // A form lists each custom metric and rate limit among its series, whichever it's on.
    custom: {
      query: GetCustomMetrics,
      args: ({ props }) =>
        props.look === 'form' || KNOWN_KIND[props.query.metric] === 'custom' ? scopeOf(props) : undefined,
    },
    limits: {
      query: GetLimits,
      args: ({ props }) =>
        props.look === 'form' || KNOWN_KIND[props.query.metric] === 'limits' ? scopeOf(props) : undefined,
    },
    events: {
      query: ListEventNames,
      args: ({ props }) => (KNOWN_KIND[props.query.metric] === 'events' ? scopeOf(props) : undefined),
    },
    // What the stage runs says which series it has.
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (props.look === 'form' ? { app: props.app } : undefined),
    },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) =>
        props.look === 'form' ? liveOn(queries.summary, scopeOf(props).stage) : undefined,
    },
  },
}).make({
  init: () => null,
  update: ($, { query }) => $.emit(QueryRowEvents.Changed({ query })),
  view: (h) => {
    const { query, grouping } = h.props;
    const f = query.filter ?? {};
    const edit = (next: NamedSeriesQuery) => QueryRowMessage.Edited({ query: next });
    const setFilter = (patch: Partial<SeriesFilter>) => edit(withFilter(query, patch));
    const q = h.queries;
    const known: ReadonlyArray<PickerOption> =
      KNOWN_KIND[query.metric] === 'routes' && AsyncResult.isSuccess(q.routes)
        ? q.routes.value.value
            .toSorted((a, b) => b.req - a.req)
            .map((r) => ({ value: `${r.method} ${r.route}`, hint: fmtNum(r.req) }))
        : KNOWN_KIND[query.metric] === 'jobs'
          ? // The picked ones by their own names before the list is read, too.
            jobOptions(AsyncResult.isSuccess(q.jobs) ? q.jobs.value.jobs : [], f.jobs ?? [])
          : KNOWN_KIND[query.metric] === 'custom' && AsyncResult.isSuccess(q.custom)
            ? q.custom.value.value.metrics.map((m) => ({ value: m.name, hint: fmtNum(m.count) }))
            : KNOWN_KIND[query.metric] === 'limits' && AsyncResult.isSuccess(q.limits)
              ? q.limits.value.value.limits.map((l) => ({
                  value: l.name,
                  hint: fmtNum(l.allowed + l.denied),
                }))
              : KNOWN_KIND[query.metric] === 'events' && AsyncResult.isSuccess(q.events)
                ? q.events.value.events.map((e) => ({ value: e.name, hint: fmtNum(e.count) }))
                : [];
    const kind = KNOWN_KIND[query.metric];
    // Its values' read failed: the pickers say so where the values would be listed.
    const unread =
      kind !== undefined && AsyncResult.isFailure(readsOf(q)[kind])
        ? `Couldn’t load the ${KNOWN_NAMES[kind]}`
        : undefined;
    const problem = checkSeriesQuery(query, { alert: !grouping });
    const groups = METRIC_GROUP_BY[query.metric];
    const outcomes: ReadonlyArray<NonNullable<SeriesFilter['outcome']>> =
      query.metric === 'jobs' ? ['ok', 'error'] : query.metric === 'rate_limit' ? ['allowed', 'denied'] : [];
    // A row stands alone: only a chart's queries go by letter.
    const of = h.props.look === 'row' ? '' : ` of ${query.id}`;
    const metrics = h.props.metrics ?? (Object.keys(METRIC_LABELS) as SeriesMetric[]);
    const choice = (
      key: string,
      label: string,
      value: string,
      options: ReadonlyArray<{ readonly value: string; readonly label: string }>,
      pick: (value: string) => typeof QueryRowMessage.Type | undefined,
    ) =>
      SelectField(h, {
        key,
        props: { label, options, value, size: 's' },
        onEmit: { Picked: ({ value: next }) => pick(next) },
      });
    const picker = (
      key: string,
      props: {
        label: string;
        name: string;
        options: ReadonlyArray<PickerOption>;
        selected: ReadonlyArray<string>;
        allowCustom?: boolean;
      },
      pick: (values: ReadonlyArray<string>) => typeof QueryRowMessage.Type,
    ) =>
      ValuePicker(h, {
        key,
        props: props.options === known && unread !== undefined ? { ...props, unread } : props,
        onEmit: { Changed: ({ values }) => pick(values) },
      });
    const form = h.props.look === 'form';
    const statistic = choice(
      'stat',
      `Statistic${of}`,
      query.stat,
      METRIC_STATS[query.metric].map((s) => ({
        value: s,
        label: form ? sentenceCase(STAT_LABELS[s]) : STAT_LABELS[s],
      })),
      (stat) => {
        const next = METRIC_STATS[query.metric].find((s) => s === stat);
        return next === undefined ? undefined : edit({ ...query, stat: next });
      },
    );
    const { metric } = query;
    // What narrows it, each under its name in a form.
    const filters = [
      metric === 'requests' || metric === 'latency' || metric === 'cold_starts'
        ? {
            name: 'Routes',
            control: picker(
              'routes',
              {
                label: 'All routes',
                name: `Routes${of}`,
                options: known,
                selected: f.routes ?? [],
                allowCustom: true,
              },
              (routes) => setFilter({ routes }),
            ),
          }
        : null,
      metric === 'requests' || metric === 'edge_requests'
        ? {
            name: 'Status',
            control: picker(
              'status',
              {
                label: 'Any status',
                name: `Status classes${of}`,
                options: STATUS_CLASSES.map((s) => ({ value: s })),
                selected: f.status ?? [],
              },
              (status) => setFilter({ status: status.filter(isStatusClass) }),
            ),
          }
        : null,
      metric === 'jobs' || metric === 'job_duration'
        ? {
            name: 'Jobs',
            control: picker(
              'jobs',
              {
                label: 'All jobs',
                name: `Jobs${of}`,
                options: known,
                selected: f.jobs ?? [],
                allowCustom: true,
              },
              (jobs) => setFilter({ jobs }),
            ),
          }
        : null,
      outcomes.length > 0
        ? {
            name: 'Outcome',
            control: choice(
              'outcome',
              `Outcome${of}`,
              f.outcome ?? 'any',
              [
                { value: 'any', label: form ? 'Any outcome' : 'any outcome' },
                ...outcomes.map((o) => ({ value: o, label: form ? sentenceCase(OUTCOMES[o]) : OUTCOMES[o] })),
              ],
              (o) => setFilter({ outcome: outcomes.find((x) => x === o) }),
            ),
          }
        : null,
      // In a form each is a row of the list, so only several at once need picking.
      metric === 'custom' || metric === 'rate_limit'
        ? form && query.groupBy !== 'name' && (f.names?.length ?? 0) < 2
          ? null
          : {
              name: metric === 'custom' ? 'Metrics' : 'Limits',
              control: picker(
                'names',
                {
                  label: metric === 'custom' ? (form ? 'All metrics' : 'Pick a metric') : 'All limits',
                  name: `${metric === 'custom' ? 'Metrics' : 'Limits'}${of}`,
                  options: known,
                  selected: f.names ?? [],
                  allowCustom: true,
                },
                (names) => setFilter({ names }),
              ),
            }
        : null,
      metric === 'events'
        ? {
            name: 'Events',
            control: picker(
              'events',
              {
                label: 'All events',
                name: `Events${of}`,
                options: known,
                selected: f.names ?? [],
                allowCustom: true,
              },
              (names) => setFilter({ names }),
            ),
          }
        : null,
      metric === 'vitals'
        ? {
            name: 'Vital',
            control: choice(
              'vital',
              `Vital${of}`,
              f.vital ?? 'lcp',
              VITALS.map((v) => ({ value: v, label: VITAL_LABELS[v] })),
              (v) => {
                const vital = VITALS.find((x) => x === v);
                return vital === undefined ? undefined : setFilter({ vital });
              },
            ),
          }
        : null,
      metric === 'realtime'
        ? {
            name: 'Measure',
            control: choice(
              'measure',
              `Measure${of}`,
              f.measure ?? '',
              REALTIME_MEASURES.map((m) => ({ value: m, label: form ? sentenceCase(m) : m })),
              (measure) => setFilter({ measure }),
            ),
          }
        : null,
    ].filter((each) => each !== null);
    const { groupBy: _group, ...ungrouped } = query;
    const group = (g: string) => {
      const groupBy = groups.find((x) => x === g);
      return edit(groupBy === undefined ? ungrouped : { ...query, groupBy });
    };
    const wrong = (text: string) =>
      h.span.class('t-small text-[var(--warn)]').attr('role', 'status').children(sentenceCase(text), '.');
    if (form) {
      const { summary, live, custom, limits } = q;
      const recorded = `${h.props.app}/${h.props.stage}`;
      const before = namesBefore(recorded);
      const names = {
        custom: AsyncResult.isSuccess(custom)
          ? custom.value.value.metrics.map((m) => m.name)
          : AsyncResult.isInitial(custom)
            ? (before?.custom ?? [])
            : [],
        limits: AsyncResult.isSuccess(limits)
          ? limits.value.value.limits.map((l) => l.name)
          : AsyncResult.isInitial(limits)
            ? (before?.limits ?? [])
            : [],
      };
      const groupsOf = seriesOf(AsyncResult.isSuccess(live) ? live.value.manifest : undefined, names, query);
      const field = <C extends View.Input<typeof QueryRowMessage.Type, unknown>>(name: string, control: C) =>
        h.div
          .key(name)
          .class('field')
          .children(h.span.class('field-label').attr('aria-hidden', 'true').children(name), control);
      // Until the stage says what it runs, the list would be every series there is, and then fewer.
      const listed = !awaited(summary, live);
      return h.div
        .class('query-form')
        .attrs({ role: 'group', 'aria-label': `Query ${query.id}` })
        .children(
          h.div
            .class('field')
            .onMount(
              RemembersNames({
                stage: recorded,
                ...(AsyncResult.isSuccess(custom) && AsyncResult.isSuccess(limits) ? { names } : {}),
              }),
            )
            .children(
              h.span.class('field-label flex items-center gap-1.5').children(
                'Series',
                HelpTip(h, {
                  key: 'help',
                  props: {
                    label: 'About the series',
                    text: 'The platform measures what the stage runs. Custom metrics come from Metrics calls in the app’s own code.',
                  },
                }),
              ),
              listed
                ? SeriesList(h, {
                    groups: groupsOf,
                    picked: seriesKey(query),
                    name: h.id('series', query.id),
                    label: `Series${of}`,
                    reading: AsyncResult.isInitial(custom) && before === null,
                    onPick: (series) => edit(startOf(query, series, h.props.alone === true)),
                  })
                : h.div.class('series-list').attr('aria-busy', 'true').children(SeriesHeld(h)),
            ),
          field('Aggregate', statistic),
          filters.map(({ name, control }) => field(name, control)),
          groups.length === 0 || query.stat === 'histogram'
            ? null
            : field(
                'Group by',
                Segments(h, {
                  label: `Group by${of}`,
                  value: query.groupBy ?? 'none',
                  choices: [
                    { value: 'none', label: 'Nothing' },
                    ...groups.map((g) => ({ value: g, label: sentenceCase(GROUP_LABELS[g]) })),
                  ],
                  onPick: group,
                }),
              ),
          problem === undefined ? null : wrong(problem),
        );
    }
    return h.div
      .class('query-row')
      .attrs({ role: 'group', 'aria-label': `Query ${query.id}` })
      .children(
        choice(
          'metric',
          `Metric${of}`,
          metric,
          metrics.map((m) => ({ value: m, label: METRIC_LABELS[m] })),
          (m) => (Schema.is(SeriesMetric)(m) ? edit(resetFor(query, m)) : undefined),
        ),
        statistic,
        filters.map(({ control }) => control),
        grouping && groups.length > 0
          ? choice(
              'group',
              `Group by${of}`,
              query.groupBy ?? 'none',
              [
                { value: 'none', label: 'no grouping' },
                ...groups.map((g) => ({ value: g, label: `by ${GROUP_LABELS[g]}` })),
              ],
              group,
            )
          : null,
      );
  },
});

/** The stage and window a query row reads its filter values over: the query's own stage when it names one. */
const scopeOf = (props: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly window: WindowArgs;
  readonly query: NamedSeriesQuery;
}) => ({
  app: props.app,
  stage: props.query.stage !== undefined && isStageName(props.query.stage) ? props.query.stage : props.stage,
  window: props.window,
});

// ---------------------------------------------------------------------------
// One expression: its text and label are drafts, committed on Enter or leaving the field
// ---------------------------------------------------------------------------

const ExpressionRowMessage = UiSchema.TaggedEnum({
  EditedExpr: { value: Schema.String },
  EditedLabel: { value: Schema.String },
  Committed: {},
  ClickedHide: {},
  ClickedRemove: {},
});

export const ExpressionRowEvents = UiSchema.TaggedEnum({
  Changed: { expression: SeriesExpression },
  Removed: {},
});

/** Why an expression can't be worked out over the queries it's given; undefined when it can. */
export function exprProblem(text: string, queries: ReadonlyArray<string>): string | undefined {
  try {
    const missing = [...exprRefs(parseExpr(text))].filter((id) => !queries.includes(id));
    return missing.length === 0
      ? undefined
      : `there ${missing.length > 1 ? 'are no queries' : 'is no query'} ${missing.join(' or ')}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const ExpressionRow = Html.component({
  name: 'ExpressionRow',
  props: Schema.Struct({
    expression: SeriesExpression,
    /** The queries it can use, by letter. */
    queries: Schema.Array(Schema.String),
  }),
  model: Schema.Struct({ draft: Schema.String, label: Schema.String }),
  message: ExpressionRowMessage,
  events: ExpressionRowEvents,
}).make({
  init: ($) => ({ draft: $.props.expression.expr, label: $.props.expression.label ?? '' }),
  update: {
    EditedExpr: ($, { value }) => $.evolve({ draft: value }),
    EditedLabel: ($, { value }) => $.evolve({ label: value }),
    Committed: ($) => {
      const { expression } = $.props;
      const expr = $.model.draft.trim();
      const label = $.model.label.trim();
      // One that can't be worked out is the chart's too: it says so there, and can't be saved.
      if (expr === '' || (expr === expression.expr && label === (expression.label ?? ''))) return $.model;
      const { label: _drop, ...rest } = expression;
      return $.emit(
        ExpressionRowEvents.Changed({ expression: { ...rest, expr, ...(label === '' ? {} : { label }) } }),
      );
    },
    ClickedHide: ($) =>
      $.emit(
        ExpressionRowEvents.Changed({
          expression: { ...$.props.expression, hidden: !$.props.expression.hidden },
        }),
      ),
    ClickedRemove: ($) => $.emit(ExpressionRowEvents.Removed()),
  },
  view: (h, model) => {
    const { expression, queries } = h.props;
    const problem = model.draft.trim() === '' ? undefined : exprProblem(model.draft, queries);
    const onEnter = ({ key }: { readonly key: string }) =>
      key === 'Enter' ? ExpressionRowMessage.Committed() : undefined;
    return h.div
      .class('query-item')
      .attrs({
        role: 'group',
        'aria-label': `Expression ${expression.id}`,
        'data-hidden': expression.hidden ? '' : undefined,
      })
      .children(
        h.div.class('query-item-head').children(
          h.span
            .class('query-id')
            .attrs({ 'aria-hidden': 'true', 'data-expression': '' })
            .children(expression.id),
          h.input
            .class('ctl mono min-w-0 flex-1')
            .attrs({
              'data-size': 's',
              'aria-label': `Expression ${expression.id}`,
              'aria-invalid': problem === undefined ? undefined : 'true',
              placeholder: '100 * b / a',
              spellcheck: 'false',
              autocomplete: 'off',
            })
            .value(model.draft)
            .on('input', ({ value }) => ExpressionRowMessage.EditedExpr({ value }))
            .on('change', ExpressionRowMessage.Committed())
            .on('keydown', onEnter),
          ShowHide(h, expression.id, expression.hidden === true, ExpressionRowMessage.ClickedHide()),
          IconButton(h, { icon: 'x', label: `Remove ${expression.id}`, size: 's' }).on(
            'click',
            ExpressionRowMessage.ClickedRemove(),
          ),
        ),
        h.div.class('query-item-label').children(
          problem === undefined
            ? null
            : h.p
                .key('problem')
                .class('field-error')
                .attr('role', 'status')
                .children(`${sentenceCase(problem)}.`),
          h.input
            .key('label')
            .class('ctl w-full')
            .attrs({
              'data-size': 's',
              'aria-label': `Label for ${expression.id}`,
              placeholder: 'Label',
              autocomplete: 'off',
            })
            .value(model.label)
            .on('input', ({ value }) => ExpressionRowMessage.EditedLabel({ value }))
            .on('change', ExpressionRowMessage.Committed())
            .on('keydown', onEnter),
        ),
      );
  },
});

/** Hides a series that only an expression needs, or shows it on the chart again. */
const ShowHide = <M>(h: Html.H<M>, id: string, hidden: boolean, onPress: M) =>
  IconButton(h, { icon: hidden ? 'eye-off' : 'eye', label: hidden ? `Show ${id}` : `Hide ${id}`, size: 's' })
    .attrs({
      'aria-pressed': hidden ? 'true' : 'false',
      title: hidden ? 'Hidden: only expressions use it' : 'Hide from the chart',
    })
    .on('click', onPress);

// ---------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------

const CHARTS: ReadonlyArray<{ readonly value: ChartKind; readonly label: string }> = [
  { value: 'line', label: 'Line' },
  { value: 'area', label: 'Area' },
  { value: 'bar', label: 'Bars' },
  { value: 'heatmap', label: 'Heatmap' },
];

const SCALES = [
  { value: 'linear', label: 'Linear' },
  { value: 'log', label: 'Logarithmic' },
] as const;

/** The most queries, and the most expressions, a chart holds. */
const MOST = 8;

const QueryEditorMessage = UiSchema.TaggedEnum({
  ChangedQuery: { id: Schema.String, query: NamedSeriesQuery },
  ToggledQuery: { id: Schema.String },
  RemovedQuery: { id: Schema.String },
  ChangedExpression: { id: Schema.String, expression: SeriesExpression },
  RemovedExpression: { id: Schema.String },
  ClickedAddQuery: {},
  ClickedAddExpression: {},
  PickedChart: { chart: ChartKindSchema },
  PickedScale: { scale: Schema.Literals(['linear', 'log']) },
});

export const QueryEditorEvents = UiSchema.TaggedEnum({ Changed: { view: MetricsView } });

const changed = (view: MetricsView) => QueryEditorEvents.Changed({ view });

const isAlone = (view: MetricsView) => view.queries.length === 1 && (view.expressions?.length ?? 0) === 0;

/** A distribution draws as a heatmap and nothing else does: the two are picked as one. */
export const withQuery = (view: MetricsView, query: NamedSeriesQuery): MetricsView => {
  const was = view.queries.find((q) => q.id === query.id);
  const next = { ...view, queries: view.queries.map((q) => (q.id === query.id ? query : q)) };
  if (query.stat === 'histogram') return { ...next, chart: isAlone(view) ? 'heatmap' : view.chart };
  if (view.chart === 'heatmap' || (isAlone(view) && was?.metric !== query.metric))
    return { ...next, chart: chartFor(query.metric) };
  return next;
};

export const withChart = (view: MetricsView, chart: ChartKind): MetricsView => {
  const [first] = view.queries;
  if (first === undefined || (chart === 'heatmap') === (first.stat === 'histogram'))
    return { ...view, chart };
  const { groupBy: _drop, ...whole } = first;
  return {
    ...view,
    chart,
    queries: view.queries.map((q) =>
      q === first
        ? { ...whole, stat: chart === 'heatmap' ? 'histogram' : METRIC_STATS[first.metric][0]! }
        : q,
    ),
  };
};

/** The values a kind's read lists for the view's first query of that kind: its rows' read, shared. */
const knownArgs = (
  props: {
    readonly view: MetricsView;
    readonly app: AppName;
    readonly stage: StageName;
    readonly window: WindowArgs;
  },
  kind: KnownKind,
) => {
  const query =
    props.view.queries.find((q) => KNOWN_KIND[q.metric] === kind) ??
    // Each form lists the custom metrics and the limits.
    (kind === 'custom' || kind === 'limits' ? props.view.queries[0] : undefined);
  return query === undefined ? undefined : scopeOf({ ...props, query });
};

export const QueryEditor = Html.component({
  name: 'QueryEditor',
  props: Schema.Struct({ view: MetricsView, app: AppName, stage: StageName, window: WindowArgs }),
  model: Schema.Struct({
    /** Of several queries, the one whose form is open; null when all are folded. */
    open: Schema.NullOr(Schema.String),
  }),
  message: QueryEditorMessage,
  events: QueryEditorEvents,
  // The reads its rows' pickers list values from (the same requests): one that failed is said once,
  // with Retry, in the editor's own line.
  queries: {
    routes: { query: GetRoutes, args: ({ props }) => knownArgs(props, 'routes') },
    jobs: { query: ListJobStats, args: ({ props }) => knownArgs(props, 'jobs') },
    custom: { query: GetCustomMetrics, args: ({ props }) => knownArgs(props, 'custom') },
    limits: { query: GetLimits, args: ({ props }) => knownArgs(props, 'limits') },
    events: { query: ListEventNames, args: ({ props }) => knownArgs(props, 'events') },
  },
}).make({
  init: ($) => ({ open: $.props.view.queries[0]?.id ?? null }),
  update: {
    ChangedQuery: ($, { query }) => $.emit(changed(withQuery($.props.view, query))),
    ToggledQuery: ($, { id }) => $.evolve({ open: () => ($.model.open === id ? null : id) }),
    RemovedQuery: ($, { id }) => {
      const { view } = $.props;
      if (view.queries.length <= 1) return $.model;
      const queries = view.queries.filter((q) => q.id !== id);
      return $.evolve({ open: () => ($.model.open === id ? queries[0]!.id : $.model.open) }).emit(
        changed({ ...view, queries }),
      );
    },
    ChangedExpression: ($, { id, expression }) => {
      const { view } = $.props;
      const expressions = view.expressions ?? [];
      return $.emit(
        changed({ ...view, expressions: expressions.map((e) => (e.id === id ? expression : e)) }),
      );
    },
    RemovedExpression: ($, { id }) => {
      const { view } = $.props;
      return $.emit(changed({ ...view, expressions: (view.expressions ?? []).filter((e) => e.id !== id) }));
    },
    ClickedAddQuery: ($) => {
      const { view } = $.props;
      if (view.queries.length >= MOST) return $.model;
      const id = nextId(view);
      // Another of what's there already: what differs from it is what's worth charting beside it.
      const { id: _id, label: _label, hidden: _hidden, ...like } = view.queries.at(-1)!;
      const query: NamedSeriesQuery =
        like.stat === 'histogram' ? { ...like, id, stat: METRIC_STATS[like.metric][0]! } : { ...like, id };
      const next = { ...view, queries: [...view.queries, query] };
      return $.evolve({ open: () => id }).emit(
        changed(view.chart === 'heatmap' ? { ...withChart(next, chartFor(query.metric)) } : next),
      );
    },
    ClickedAddExpression: ($) => {
      const { view } = $.props;
      const expressions = view.expressions ?? [];
      if (expressions.length >= MOST) return $.model;
      const ids = view.queries.map((q) => q.id);
      const expr = ids.length >= 2 ? `100 * ${ids[1]} / ${ids[0]}` : `${ids[0] ?? 'a'} * 2`;
      const next = { ...view, expressions: [...expressions, { id: nextId(view, 'e'), expr }] };
      // Worked out from the others, it isn't a part of a stack of them.
      return $.emit(changed(withChart(next, 'line')));
    },
    PickedChart: ($, { chart }) => $.emit(changed(withChart($.props.view, chart))),
    PickedScale: ($, { scale }) => {
      const { scale: _drop, ...view } = $.props.view;
      return $.emit(changed(scale === 'log' ? { ...view, scale } : view));
    },
  },
  view: (h, model) => {
    const { view, app, stage, window } = h.props;
    const expressions = view.expressions ?? [];
    const alone = isAlone(view);
    const reads = readsOf(h.queries);
    const unread = (Object.keys(KNOWN_NAMES) as KnownKind[]).filter((k) => AsyncResult.isFailure(reads[k]));
    const failure = unread.length === 0 ? undefined : failureOf(reads[unread[0]!]);
    const form = (query: NamedSeriesQuery) =>
      QueryRow(h, {
        key: `form:${query.id}`,
        props: { query, app, stage, window, grouping: true, look: 'form', alone },
        onEmit: {
          Changed: ({ query: next }) => QueryEditorMessage.ChangedQuery({ id: query.id, query: next }),
        },
      });
    const [first] = view.queries;
    const distribution = first !== undefined && METRIC_STATS[first.metric].includes('histogram');
    return h.div.class('query-editor').children(
      alone && first !== undefined
        ? form(first)
        : h.div.class('query-items').children(
            view.queries.map((query) => {
              const open = model.open === query.id;
              return h.div
                .key(query.id)
                .class('query-item')
                .attr('data-hidden', query.hidden ? '' : undefined)
                .children(
                  h.div.class('query-item-head').children(
                    h.button
                      .class('query-item-toggle')
                      .attrs({
                        type: 'button',
                        'aria-expanded': open ? 'true' : 'false',
                        'aria-label': `Query ${query.id}, ${describeQuery(query)}`,
                      })
                      .on('click', QueryEditorMessage.ToggledQuery({ id: query.id }))
                      .children(
                        h.span.class('query-id').children(query.id),
                        h.span.class('truncate').children(sentenceCase(describeQuery(query))),
                        Icon(h, 'chevron-down', 's'),
                      ),
                    expressions.length > 0 || query.hidden
                      ? ShowHide(
                          h,
                          query.id,
                          query.hidden === true,
                          QueryEditorMessage.ChangedQuery({
                            id: query.id,
                            query: { ...query, hidden: !query.hidden },
                          }),
                        )
                      : null,
                    view.queries.length > 1
                      ? IconButton(h, { icon: 'x', label: `Remove ${query.id}`, size: 's' }).on(
                          'click',
                          QueryEditorMessage.RemovedQuery({ id: query.id }),
                        )
                      : null,
                  ),
                  open ? form(query) : null,
                );
            }),
            expressions.map((e) =>
              ExpressionRow(h, {
                // A new text or label from the address starts the drafts again.
                key: `${e.id}:${e.expr}:${e.label ?? ''}`,
                props: { expression: e, queries: view.queries.map((q) => q.id) },
                onEmit: {
                  Changed: ({ expression }) => QueryEditorMessage.ChangedExpression({ id: e.id, expression }),
                  Removed: () => QueryEditorMessage.RemovedExpression({ id: e.id }),
                },
              }),
            ),
          ),
      unread.length === 0
        ? null
        : ErrorState(h, {
            key: 'unread',
            props: {
              title: `Couldn’t load the ${inSentence(unread.map((k) => KNOWN_NAMES[k]))}`,
              inline: true,
              flush: true,
              ...(failure === undefined ? {} : { failure }),
            },
          }),
      h.div.class('field').children(
        h.span.class('field-label').attr('aria-hidden', 'true').children('Show as'),
        Segments(h, {
          label: 'Show as',
          value: view.chart,
          choices: CHARTS.filter(
            ({ value }) => value !== 'heatmap' || view.chart === 'heatmap' || (alone && distribution),
          ),
          onPick: (chart) => QueryEditorMessage.PickedChart({ chart }),
        }),
      ),
      view.chart === 'heatmap'
        ? null
        : h.div.class('field').children(
            h.span.class('field-label').attr('aria-hidden', 'true').children('Scale'),
            Segments(h, {
              label: 'Scale',
              value: view.scale ?? 'linear',
              choices: SCALES,
              onPick: (scale) => QueryEditorMessage.PickedScale({ scale }),
            }),
          ),
      h.div.class('field').children(
        h.span.class('field-label').attr('aria-hidden', 'true').children('Combine'),
        h.div.class('flex flex-wrap gap-2').children(
          Button(h, { size: 's', icon: 'plus', disabled: view.queries.length >= MOST })
            .on('click', QueryEditorMessage.ClickedAddQuery())
            .children('Query'),
          Button(h, { size: 's', icon: 'plus', disabled: expressions.length >= MOST })
            .on('click', QueryEditorMessage.ClickedAddExpression())
            .children('Expression'),
        ),
        h.p
          .class('field-hint')
          .children(
            'An expression is arithmetic over the queries by letter: ',
            h.code.class('mono').children('100 * b / a'),
            '.',
          ),
      ),
    );
  },
});

/**
 * The jobs that ran, and those picked that didn't, each by its name; two of one name (a queue and an
 * event's handler) keep their kinds.
 */
const jobOptions = (
  ran: ReadonlyArray<{
    readonly kind: string;
    readonly name: string;
    readonly ok: number;
    readonly error: number;
  }>,
  picked: ReadonlyArray<string>,
): ReadonlyArray<PickerOption> => {
  const hints = new Map(ran.map((job) => [`${job.kind}:${job.name}`, fmtNum(job.ok + job.error)]));
  const values = [...new Set([...hints.keys(), ...picked])];
  const nameOf = (value: string) => value.slice(value.indexOf(':') + 1);
  return values.map((value) => {
    const hint = hints.get(value);
    const alone = values.filter((other) => nameOf(other) === nameOf(value)).length === 1;
    return {
      value,
      ...(alone ? { label: nameOf(value) } : {}),
      ...(hint === undefined ? {} : { hint }),
    };
  });
};
