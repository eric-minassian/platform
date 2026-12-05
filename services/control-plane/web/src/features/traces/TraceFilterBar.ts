/**
 * The traces page's filters: what started the trace (a request, a job or a
 * page view), which routes or jobs, the outcome, a shortest duration, and
 * whether its spans were kept. The page owns the filters (they're in the
 * URL); this reports each change as the whole new set.
 */
import { TraceFilters } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { fmtNum } from '#domain/format';
import { GetRoutes } from '../../queries/observe.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { WindowArgs } from '../../queries/window.ts';
import { Button } from '../../ui/parts.ts';
import { type PickerOption, ValuePicker } from '../metrics/ValuePicker.ts';

const Kind = Schema.Literals(['all', 'req', 'job', 'view']);
type Kind = typeof Kind.Type;
const Outcome = Schema.Literals(['any', 'error', 'ok']);
type Outcome = typeof Outcome.Type;

const KINDS: ReadonlyArray<{ readonly value: Kind; readonly label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'req', label: 'Requests' },
  { value: 'job', label: 'Jobs' },
];
/** With analytics, a page view starts the trace of the calls its page made while loading. */
const VIEWS = { value: 'view', label: 'Page views' } as const;

const OUTCOMES: ReadonlyArray<{ readonly value: Outcome; readonly label: string }> = [
  { value: 'any', label: 'Any outcome' },
  { value: 'error', label: 'Failed' },
  { value: 'ok', label: 'Succeeded' },
];

/** Filters with the empty ones left out, so "none" is one URL. */
export const cleanTraceFilters = (f: TraceFilters): TraceFilters =>
  Object.fromEntries(
    Object.entries(f).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)),
  ) as TraceFilters;

// ---------------------------------------------------------------------------
// The shortest duration: its own draft, committed on Enter or leaving the field
// ---------------------------------------------------------------------------

const MinDurationMessage = UiSchema.TaggedEnum({
  EditedDraft: { value: Schema.String },
  CommittedDraft: {},
});
const MinDurationEvents = UiSchema.TaggedEnum({ Committed: { ms: Schema.NullOr(Schema.Finite) } });

const MinDuration = Html.component({
  name: 'TraceMinDuration',
  props: Schema.Struct({ minMs: Schema.NullOr(Schema.Finite) }),
  model: Schema.Struct({ draft: Schema.String }),
  message: MinDurationMessage,
  events: MinDurationEvents,
}).make({
  init: ($) => ({ draft: $.props.minMs === null ? '' : String($.props.minMs) }),
  update: {
    EditedDraft: ($, { value }) => $.evolve({ draft: value }),
    CommittedDraft: ($) => {
      const ms = Number($.model.draft);
      const next = $.model.draft.trim() === '' || !Number.isFinite(ms) || ms <= 0 ? null : Math.round(ms);
      return next === $.props.minMs ? $.model : $.emit(MinDurationEvents.Committed({ ms: next }));
    },
  },
  view: (h, model) =>
    h.label.class('flex items-center gap-2').children(
      h.span.class('t-secondary').children('At least'),
      h.span.class('ctl-wrap unit-field w-28').children(
        h.input
          .class('ctl tabular')
          .attrs({
            type: 'number',
            min: '0',
            step: '50',
            inputmode: 'numeric',
            placeholder: '0',
            'aria-label': 'At least, in milliseconds',
          })
          .value(model.draft)
          .on('input', ({ value }) => MinDurationMessage.EditedDraft({ value }))
          .on('change', MinDurationMessage.CommittedDraft()),
        h.span.class('ctl-end t-small t-secondary').attr('aria-hidden', 'true').children('ms'),
      ),
    ),
});

// ---------------------------------------------------------------------------
// The bar
// ---------------------------------------------------------------------------

const TraceFilterBarMessage = UiSchema.TaggedEnum({
  ClickedKind: { kind: Kind },
  ChangedRoutes: { routes: Schema.Array(Schema.String) },
  ChangedJobs: { jobs: Schema.Array(Schema.String) },
  ClickedOutcome: { outcome: Outcome },
  CommittedMin: { ms: Schema.NullOr(Schema.Finite) },
  ToggledRecorded: { on: Schema.Boolean },
  ClickedClear: {},
});

export const TraceFilterBarEvents = UiSchema.TaggedEnum({ Changed: { f: TraceFilters } });

/** The new filters, the empty ones left out. */
const changed = (f: TraceFilters) => TraceFilterBarEvents.Changed({ f: cleanTraceFilters(f) });

export const TraceFilterBar = Html.component({
  name: 'TraceFilterBar',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    f: TraceFilters,
    /**
     * The stage records page views (its manifest has analytics), so they can start traces; `null`
     * until its manifest is read.
     */
    views: Schema.NullOr(Schema.Boolean),
  }),
  model: Schema.Null,
  message: TraceFilterBarMessage,
  events: TraceFilterBarEvents,
  queries: {
    routes: {
      query: GetRoutes,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window }),
    },
    jobs: {
      query: ListJobStats,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window }),
    },
  },
}).make({
  init: () => null,
  update: {
    // Page views alone: the filters on what calls did (route, job, outcome, duration, spans) match none of them.
    ClickedKind: ($, { kind }) =>
      $.emit(
        changed(
          kind === 'view' ? { kind: 'view' } : { ...$.props.f, kind: kind === 'all' ? undefined : kind },
        ),
      ),
    ChangedRoutes: ($, { routes }) => $.emit(changed({ ...$.props.f, routes })),
    ChangedJobs: ($, { jobs }) => $.emit(changed({ ...$.props.f, jobs })),
    ClickedOutcome: ($, { outcome }) =>
      $.emit(changed({ ...$.props.f, outcome: outcome === 'any' ? undefined : outcome })),
    CommittedMin: ($, { ms }) => $.emit(changed({ ...$.props.f, minMs: ms ?? undefined })),
    ToggledRecorded: ($, { on }) => $.emit(changed({ ...$.props.f, recorded: on || undefined })),
    ClickedClear: ($) => $.emit(changed({})),
  },
  view: (h) => {
    const { f } = h.props;
    const viewsOnly = f.kind === 'view';
    const routes = h.queries.routes;
    const routeOptions: PickerOption[] = AsyncResult.isSuccess(routes)
      ? routes.value.value
          .toSorted((a, b) => b.req - a.req)
          .map((r) => ({ value: `${r.method} ${r.route}`, hint: fmtNum(r.req) }))
      : [];
    const jobs = h.queries.jobs;
    const jobOptions: PickerOption[] = AsyncResult.isSuccess(jobs)
      ? jobs.value.jobs.map((j) => ({ value: `${j.kind}:${j.name}`, hint: fmtNum(j.ok + j.error) }))
      : [];
    const noJobs = AsyncResult.isSuccess(jobs) && jobOptions.length === 0 && (f.jobs?.length ?? 0) === 0;
    // Every control is drawn from the first paint, so the bar never grows as reads land: one that
    // waits on a read, or has nothing to offer, is disabled and says why.
    const viewsOff = h.props.views !== true && !viewsOnly;
    const segmented = <V extends string>(
      label: string,
      current: V,
      options: ReadonlyArray<{
        readonly value: V;
        readonly label: string;
        readonly disabled?: boolean | undefined;
        readonly title?: string | undefined;
      }>,
      message: (value: V) => typeof TraceFilterBarMessage.Type,
    ) =>
      h.div
        .class('seg')
        .attrs({ role: 'group', 'aria-label': label })
        .children(
          options.map((o) =>
            h.button
              .key(o.value)
              .class('seg-item')
              .attrs({
                type: 'button',
                'aria-pressed': o.value === current ? 'true' : 'false',
                title: o.title,
              })
              .disabled(o.disabled === true)
              .on('click', message(o.value))
              .children(o.label),
          ),
        );
    const kinds = [
      ...KINDS,
      {
        ...VIEWS,
        disabled: viewsOff,
        title: h.props.views === false && !viewsOnly ? "This stage doesn't record page views" : undefined,
      },
    ];
    return h.div
      .class('flex flex-wrap items-center gap-2')
      .attrs({ role: 'group', 'aria-label': 'Filters' })
      .children(
        segmented('Kind', f.kind ?? 'all', kinds, (kind) => TraceFilterBarMessage.ClickedKind({ kind })),
        f.kind !== 'job' && !viewsOnly
          ? ValuePicker(h, {
              key: 'routes',
              props: {
                label: 'All routes',
                name: 'Routes',
                options: routeOptions,
                selected: f.routes ?? [],
                allowCustom: true,
              },
              onEmit: { Changed: ({ values }) => TraceFilterBarMessage.ChangedRoutes({ routes: values }) },
            })
          : null,
        f.kind !== 'req' && !viewsOnly
          ? ValuePicker(h, {
              key: 'jobs',
              props: {
                label: 'All jobs',
                name: 'Jobs',
                options: jobOptions,
                selected: f.jobs ?? [],
                allowCustom: true,
                disabled: !AsyncResult.isSuccess(jobs) || noJobs,
                ...(noJobs ? { title: 'No jobs ran in this range' } : {}),
              },
              onEmit: { Changed: ({ values }) => TraceFilterBarMessage.ChangedJobs({ jobs: values }) },
            })
          : null,
        viewsOnly
          ? null
          : [
              segmented('Outcome', f.outcome ?? 'any', OUTCOMES, (outcome) =>
                TraceFilterBarMessage.ClickedOutcome({ outcome }),
              ),
              MinDuration(h, {
                key: `min:${f.minMs ?? ''}`,
                props: { minMs: f.minMs ?? null },
                onEmit: { Committed: ({ ms }) => TraceFilterBarMessage.CommittedMin({ ms }) },
              }),
              h.label.class('flex items-center gap-2 pl-1').children(
                h.input
                  .class('toggle')
                  .attrs({ type: 'checkbox', role: 'switch' })
                  .checked(f.recorded ?? false)
                  .on('change', ({ checked }) => TraceFilterBarMessage.ToggledRecorded({ on: checked })),
                h.span('Only with spans'),
              ),
            ],
        Object.keys(f).length > 0
          ? Button(h, { variant: 'link', icon: 'close', size: 's' })
              .on('click', TraceFilterBarMessage.ClickedClear())
              .children('Clear filters')
          : null,
      );
  },
});
