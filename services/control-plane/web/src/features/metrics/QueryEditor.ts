/**
 * Edits an explorer view's queries and expressions: one row per query
 * (metric, statistic, filters, grouping), then the expressions over them.
 * Every change goes straight to the view, which the page keeps in the URL.
 * An alert rule's editor uses the query row alone, limited to what a rule
 * can watch.
 */
import {
  checkSeriesQuery,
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
  StatusClass,
  VITALS,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { VITAL_LABELS } from '#domain/analytics';
import { type ApiFailure, failureOf } from '#domain/errors';
import { parseExpr } from '#domain/expr';
import { fmtNum } from '#domain/format';
import { METRIC_LABELS } from '#domain/series';
import { ListEventNames } from '../../queries/metrics.ts';
import { GetCustomMetrics, GetLimits, GetRoutes } from '../../queries/observe.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Button, IconButton } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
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

/** A metric's first statistic and no grouping: what switching metric starts from. */
export function resetFor(q: NamedSeriesQuery, metric: SeriesMetric): NamedSeriesQuery {
  return {
    id: q.id,
    metric,
    stat: METRIC_STATS[metric][0]!,
    ...(metric === 'realtime' ? { filter: { measure: 'events' } } : {}),
    ...(metric === 'vitals' ? { filter: { vital: 'lcp' as const } } : {}),
    ...(q.hidden ? { hidden: q.hidden } : {}),
  };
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

const isStageName = Schema.is(StageName);
const isStatusClass = Schema.is(StatusClass);

// ---------------------------------------------------------------------------
// One query
// ---------------------------------------------------------------------------

const QueryRowMessage = UiSchema.TaggedEnum({
  Edited: { query: NamedSeriesQuery },
  ClickedRemove: {},
});

export const QueryRowEvents = UiSchema.TaggedEnum({
  Changed: { query: NamedSeriesQuery },
  Removed: {},
});

export const QueryRow = Html.component({
  name: 'QueryRow',
  props: Schema.Struct({
    query: NamedSeriesQuery,
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    removable: Schema.Boolean,
    /** The metrics it can pick (alert rules watch rollup metrics only); all when absent. */
    metrics: Schema.optional(Schema.Array(SeriesMetric)),
    /** Whether it can group (an alert rule watches one series). */
    grouping: Schema.Boolean,
    /** Whether it can be hidden from the chart (only a view with expressions needs that). */
    hideable: Schema.Boolean,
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
    custom: {
      query: GetCustomMetrics,
      args: ({ props }) => (KNOWN_KIND[props.query.metric] === 'custom' ? scopeOf(props) : undefined),
    },
    limits: {
      query: GetLimits,
      args: ({ props }) => (KNOWN_KIND[props.query.metric] === 'limits' ? scopeOf(props) : undefined),
    },
    events: {
      query: ListEventNames,
      args: ({ props }) => (KNOWN_KIND[props.query.metric] === 'events' ? scopeOf(props) : undefined),
    },
  },
}).make({
  init: () => null,
  update: {
    Edited: ($, { query }) => $.emit(QueryRowEvents.Changed({ query })),
    ClickedRemove: ($) => $.emit(QueryRowEvents.Removed()),
  },
  view: (h) => {
    const { query, grouping } = h.props;
    const f = query.filter ?? {};
    const edit = (next: NamedSeriesQuery) => QueryRowMessage.Edited({ query: next });
    const setFilter = (patch: Partial<SeriesFilter>) => edit(withFilter(query, patch));
    const q = h.queries;
    const known: PickerOption[] =
      KNOWN_KIND[query.metric] === 'routes' && AsyncResult.isSuccess(q.routes)
        ? q.routes.value.value
            .toSorted((a, b) => b.req - a.req)
            .map((r) => ({ value: `${r.method} ${r.route}`, hint: fmtNum(r.req) }))
        : KNOWN_KIND[query.metric] === 'jobs' && AsyncResult.isSuccess(q.jobs)
          ? q.jobs.value.jobs.map((j) => ({ value: `${j.kind}:${j.name}`, hint: fmtNum(j.ok + j.error) }))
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
        ? `Couldn't load the ${KNOWN_NAMES[kind]}`
        : undefined;
    const problem = checkSeriesQuery(query, { alert: !grouping });
    const groups = METRIC_GROUP_BY[query.metric];
    const outcomes: ReadonlyArray<NonNullable<SeriesFilter['outcome']>> =
      query.metric === 'jobs' ? ['ok', 'error'] : query.metric === 'rate_limit' ? ['allowed', 'denied'] : [];
    const of = ` of ${query.id}`;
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
    return h.div
      .class('query-row')
      .attrs({
        role: 'group',
        'aria-label': `Query ${query.id}`,
        'data-hidden': query.hidden ? '' : undefined,
      })
      .children(
        h.span.class('query-id').attr('aria-hidden', 'true').children(query.id),
        choice(
          'metric',
          `Metric${of}`,
          query.metric,
          metrics.map((m) => ({ value: m, label: METRIC_LABELS[m] })),
          (m) => (Schema.is(SeriesMetric)(m) ? edit(resetFor(query, m)) : undefined),
        ),
        choice(
          'stat',
          `Statistic${of}`,
          query.stat,
          METRIC_STATS[query.metric].map((s) => ({ value: s, label: STAT_LABELS[s] })),
          (stat) => {
            const next = METRIC_STATS[query.metric].find((s) => s === stat);
            return next === undefined ? undefined : edit({ ...query, stat: next });
          },
        ),
        query.metric === 'requests' || query.metric === 'latency' || query.metric === 'cold_starts'
          ? picker(
              'routes',
              {
                label: 'All routes',
                name: `Routes${of}`,
                options: known,
                selected: f.routes ?? [],
                allowCustom: true,
              },
              (routes) => setFilter({ routes }),
            )
          : null,
        query.metric === 'requests' || query.metric === 'edge_requests'
          ? picker(
              'status',
              {
                label: 'Any status',
                name: `Status classes${of}`,
                options: STATUS_CLASSES.map((s) => ({ value: s })),
                selected: f.status ?? [],
              },
              (status) => setFilter({ status: status.filter(isStatusClass) }),
            )
          : null,
        query.metric === 'jobs' || query.metric === 'job_duration'
          ? picker(
              'jobs',
              {
                label: 'All jobs',
                name: `Jobs${of}`,
                options: known,
                selected: f.jobs ?? [],
                allowCustom: true,
              },
              (jobs) => setFilter({ jobs }),
            )
          : null,
        outcomes.length > 0
          ? choice(
              'outcome',
              `Outcome${of}`,
              f.outcome ?? 'any',
              [{ value: 'any', label: 'any outcome' }, ...outcomes.map((o) => ({ value: o, label: o }))],
              (o) => setFilter({ outcome: outcomes.find((x) => x === o) }),
            )
          : null,
        query.metric === 'custom' || query.metric === 'rate_limit'
          ? picker(
              'names',
              {
                label: query.metric === 'custom' ? 'Pick a metric' : 'All limits',
                name: `${query.metric === 'custom' ? 'Metrics' : 'Limits'}${of}`,
                options: known,
                selected: f.names ?? [],
                allowCustom: true,
              },
              (names) => setFilter({ names }),
            )
          : null,
        query.metric === 'events'
          ? picker(
              'events',
              {
                label: 'All events',
                name: `Events${of}`,
                options: known,
                selected: f.names ?? [],
                allowCustom: true,
              },
              (names) => setFilter({ names }),
            )
          : null,
        query.metric === 'vitals'
          ? choice(
              'vital',
              `Vital${of}`,
              f.vital ?? 'lcp',
              VITALS.map((v) => ({ value: v, label: VITAL_LABELS[v] })),
              (v) => {
                const vital = VITALS.find((x) => x === v);
                return vital === undefined ? undefined : setFilter({ vital });
              },
            )
          : null,
        query.metric === 'realtime'
          ? choice(
              'measure',
              `Measure${of}`,
              f.measure ?? '',
              REALTIME_MEASURES.map((m) => ({ value: m, label: m })),
              (measure) => setFilter({ measure }),
            )
          : null,
        grouping && groups.length > 0
          ? choice(
              'group',
              `Group by${of}`,
              query.groupBy ?? 'none',
              [
                { value: 'none', label: 'no grouping' },
                ...groups.map((g) => ({ value: g, label: `by ${GROUP_LABELS[g]}` })),
              ],
              (g) => {
                const { groupBy: _drop, ...rest } = query;
                const groupBy = groups.find((x) => x === g);
                return edit(groupBy === undefined ? rest : { ...rest, groupBy });
              },
            )
          : null,
        problem === undefined
          ? null
          : h.span.class('t-small text-[var(--warn)]').attr('role', 'status').children(problem),
        h.span.class('ml-auto flex items-center gap-0.5').children(
          h.props.hideable
            ? IconButton(h, {
                icon: 'eye',
                label: query.hidden ? `Show ${query.id}` : `Hide ${query.id}`,
                size: 's',
              })
                .attrs({
                  'aria-pressed': query.hidden ? 'true' : 'false',
                  title: query.hidden ? 'Hidden: used by expressions only' : 'Hide from the chart',
                })
                .on('click', edit({ ...query, hidden: !query.hidden }))
            : null,
          h.props.removable
            ? IconButton(h, { icon: 'close', label: `Remove ${query.id}`, size: 's' }).on(
                'click',
                QueryRowMessage.ClickedRemove(),
              )
            : null,
        ),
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

/** Why an expression's text doesn't parse; undefined when it does. */
export function exprProblem(text: string): string | undefined {
  try {
    parseExpr(text);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const ExpressionRow = Html.component({
  name: 'ExpressionRow',
  props: Schema.Struct({ expression: SeriesExpression }),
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
      if (expr === '' || exprProblem(expr) !== undefined) return $.model;
      if (expr === expression.expr && label === (expression.label ?? '')) return $.model;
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
    const { expression } = h.props;
    const problem = exprProblem(model.draft);
    const onEnter = ({ key }: { readonly key: string }) =>
      key === 'Enter' ? ExpressionRowMessage.Committed() : undefined;
    return h.div
      .class('query-row')
      .attrs({
        role: 'group',
        'aria-label': `Expression ${expression.id}`,
        'data-hidden': expression.hidden ? '' : undefined,
      })
      .children(
        h.span
          .class('query-id')
          .attrs({ 'aria-hidden': 'true', 'data-expression': '' })
          .children(expression.id),
        h.input
          .class('ctl mono w-64')
          .attrs({
            'data-size': 's',
            'aria-label': `Expression ${expression.id}`,
            'aria-invalid': problem === undefined ? undefined : 'true',
            placeholder: 'e.g. 100 * b / a',
            spellcheck: 'false',
            autocomplete: 'off',
          })
          .value(model.draft)
          .on('input', ({ value }) => ExpressionRowMessage.EditedExpr({ value }))
          .on('change', ExpressionRowMessage.Committed())
          .on('keydown', onEnter),
        h.input
          .class('ctl w-44')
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
        problem === undefined
          ? null
          : h.span.class('t-small text-[var(--warn)]').attr('role', 'status').children(problem),
        h.span.class('ml-auto flex items-center gap-0.5').children(
          IconButton(h, {
            icon: 'eye',
            label: expression.hidden ? `Show ${expression.id}` : `Hide ${expression.id}`,
            size: 's',
          })
            .attrs({
              'aria-pressed': expression.hidden ? 'true' : 'false',
              title: expression.hidden ? 'Show on the chart' : 'Hide from the chart',
            })
            .on('click', ExpressionRowMessage.ClickedHide()),
          IconButton(h, { icon: 'close', label: `Remove ${expression.id}`, size: 's' }).on(
            'click',
            ExpressionRowMessage.ClickedRemove(),
          ),
        ),
      );
  },
});

// ---------------------------------------------------------------------------
// The editor
// ---------------------------------------------------------------------------

const QueryEditorMessage = UiSchema.TaggedEnum({
  ChangedQuery: { id: Schema.String, query: NamedSeriesQuery },
  RemovedQuery: { id: Schema.String },
  ChangedExpression: { id: Schema.String, expression: SeriesExpression },
  RemovedExpression: { id: Schema.String },
  ClickedAddQuery: {},
  ClickedAddExpression: {},
});

export const QueryEditorEvents = UiSchema.TaggedEnum({ Changed: { view: MetricsView } });

const changed = (view: MetricsView) => QueryEditorEvents.Changed({ view });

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
  const query = props.view.queries.find((q) => KNOWN_KIND[q.metric] === kind);
  return query === undefined ? undefined : scopeOf({ ...props, query });
};

export const QueryEditor = Html.component({
  name: 'QueryEditor',
  props: Schema.Struct({ view: MetricsView, app: AppName, stage: StageName, window: WindowArgs }),
  model: Schema.Null,
  message: QueryEditorMessage,
  events: QueryEditorEvents,
  // The reads its rows' pickers list values from (the same requests): one that failed is said once,
  // with Retry, in the editor's own line, where it's on the first screen.
  queries: {
    routes: { query: GetRoutes, args: ({ props }) => knownArgs(props, 'routes') },
    jobs: { query: ListJobStats, args: ({ props }) => knownArgs(props, 'jobs') },
    custom: { query: GetCustomMetrics, args: ({ props }) => knownArgs(props, 'custom') },
    limits: { query: GetLimits, args: ({ props }) => knownArgs(props, 'limits') },
    events: { query: ListEventNames, args: ({ props }) => knownArgs(props, 'events') },
  },
}).make({
  init: () => null,
  update: {
    ChangedQuery: ($, { id, query }) => {
      const { view } = $.props;
      return $.emit(changed({ ...view, queries: view.queries.map((q) => (q.id === id ? query : q)) }));
    },
    RemovedQuery: ($, { id }) => {
      const { view } = $.props;
      return view.queries.length <= 1
        ? $.model
        : $.emit(changed({ ...view, queries: view.queries.filter((q) => q.id !== id) }));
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
      return view.queries.length >= 8
        ? $.model
        : $.emit(
            changed({
              ...view,
              queries: [...view.queries, { id: nextId(view), metric: 'requests', stat: 'count' }],
            }),
          );
    },
    ClickedAddExpression: ($) => {
      const { view } = $.props;
      const expressions = view.expressions ?? [];
      if (expressions.length >= 8) return $.model;
      const ids = view.queries.map((q) => q.id);
      const expr = ids.length >= 2 ? `100 * ${ids[1]} / ${ids[0]}` : `${ids[0] ?? 'a'} * 2`;
      return $.emit(changed({ ...view, expressions: [...expressions, { id: nextId(view, 'e'), expr }] }));
    },
  },
  view: (h) => {
    const { view, app, stage, window } = h.props;
    const expressions = view.expressions ?? [];
    const reads = readsOf(h.queries);
    const unread = (Object.keys(KNOWN_NAMES) as KnownKind[]).filter((k) => AsyncResult.isFailure(reads[k]));
    const failure = unread.length === 0 ? undefined : failureOf(reads[unread[0]!]);
    return h.section
      .class('panel query-editor')
      .attr('aria-label', 'Queries')
      .children(
        view.queries.map((q) =>
          QueryRow(h, {
            key: q.id,
            props: {
              query: q,
              app,
              stage,
              window,
              removable: view.queries.length > 1,
              grouping: true,
              hideable: expressions.length > 0 || q.hidden === true,
            },
            onEmit: {
              Changed: ({ query }) => QueryEditorMessage.ChangedQuery({ id: q.id, query }),
              Removed: () => QueryEditorMessage.RemovedQuery({ id: q.id }),
            },
          }),
        ),
        expressions.map((e) =>
          ExpressionRow(h, {
            // A new text or label from the URL starts the drafts again.
            key: `${e.id}:${e.expr}:${e.label ?? ''}`,
            props: { expression: e },
            onEmit: {
              Changed: ({ expression }) => QueryEditorMessage.ChangedExpression({ id: e.id, expression }),
              Removed: () => QueryEditorMessage.RemovedExpression({ id: e.id }),
            },
          }),
        ),
        h.div.class('query-editor-footer').children(
          Button(h, { size: 's', icon: 'add-plus', disabled: view.queries.length >= 8 })
            .on('click', QueryEditorMessage.ClickedAddQuery())
            .children('Query'),
          Button(h, { size: 's', icon: 'add-plus', disabled: expressions.length >= 8 })
            .on('click', QueryEditorMessage.ClickedAddExpression())
            .children('Expression'),
          // A failed read of the pickers' values in the hint's place, on its line: nothing moves.
          unread.length > 0
            ? ErrorState(h, {
                key: 'unread',
                props: {
                  title: `Couldn't load the ${listOf(unread.map((k) => KNOWN_NAMES[k]))}`,
                  inline: true,
                  flush: true,
                  ...(failure === undefined ? {} : { failure }),
                },
              })
            : h.span
                .class('t-small t-secondary')
                .children(
                  'Math on the queries by letter, e.g. ',
                  h.code.class('mono').children('100 * b / a'),
                  '.',
                ),
        ),
      );
  },
});

/** Names in a sentence: "routes", "routes and jobs", "routes, jobs and events". */
const listOf = (names: ReadonlyArray<string>): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
