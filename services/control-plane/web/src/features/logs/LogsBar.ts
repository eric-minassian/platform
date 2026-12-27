/**
 * What narrows a list in Logs: the Filters menu, and a field that takes text to find and
 * `key:value` conditions alike, with those in force as chips in it.
 *
 * The menu lists each filter's values with how many rows of the window each would leave, so it's
 * read as it opens. It's a popover of two columns on a desktop, and a sheet on a phone. Text is asked for
 * on Enter, not on each letter: a search of the lines reads every byte of the window.
 */
import { type FacetCount, wentLive } from '@ericminassian/platform-core';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand, HtmlSubscription } from 'effect/ui/html';
import { Popover } from 'effect/ui/kit';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtNum, shortId } from '#domain/format';
import {
  chipsOf,
  jobLabel,
  type LogsFilters,
  MIN_DURATIONS,
  picksIn,
  readTyped,
  SOURCES,
  sourceOfStream,
  toggled,
} from '#domain/logs';
import type { Prefs } from '#domain/prefs';
import { describeTime } from '#domain/time';
import { drawnWindow, widened } from '#domain/view';
import { errorIssue } from '../../links.ts';
import { GetIssue } from '../../queries/changes.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetLogStats } from '../../queries/logs.ts';
import {
  GetRequestFacets,
  GetRequestVolume,
  hasTraceFilters,
  ListJobStats,
  rollupsCount,
} from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { LogsFilters as LogsFiltersSchema } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { PHONE, phoneNow } from '../../shell/viewport.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { ClearFilters, FilterChip } from '../../ui/Filters.ts';
import { HoldsKeys } from '../../ui/HoldsKeys.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, Kbd, Skeleton } from '../../ui/parts.ts';
import { PhoneSheet } from '../../ui/PhoneSheet.ts';
import { countedLines, searchProps, statsArgs, totalOf, volumeArgs } from './Histogram.ts';
import { LEVELS } from './levels.ts';

const TextField = Html.ref('LogsText', 'input');

const LogsBarMessage = UiSchema.TaggedEnum({
  OpenedFilters: {},
  ClosedFilters: {},
  ToggledValue: { facet: Schema.String, value: Schema.String },
  RemovedChip: { f: LogsFiltersSchema },
  ClickedClear: {},
  EditedText: { value: Schema.String },
  SubmittedText: {},
  PressedSlash: {},
  ReadAddress: { q: Schema.String },
  ChangedPhone: { phone: Schema.Boolean },
  RemovedWindow: {},
});
type LogsBarMessage = typeof LogsBarMessage.Type;

export const LogsBarEvents = UiSchema.TaggedEnum({
  /** Other text or other filters: the page's address keeps them. */
  Changed: { q: Schema.String, f: LogsFiltersSchema },
  /** Every condition gone, a stretch zoomed into on the chart with them. */
  Cleared: {},
  /** The zoomed stretch alone. */
  Widened: {},
});

const LogsBarProps = Schema.Struct({
  rows: Schema.Literals(['requests', 'lines']),
  /** Lines as they arrive: there's no window to count over. */
  live: Schema.Boolean,
  ...searchProps,
  /** The stage's streams, listed even when the window has none of their lines. */
  streams: Schema.Array(Schema.String),
  /** The list is empty, and offers the way out itself. */
  none: Schema.Boolean,
});
const LogsBarModel = Schema.Struct({
  open: Schema.Boolean,
  /** What's typed, asked for on Enter. */
  text: Schema.String,
  phone: Schema.Boolean,
});

export const LogsBar = Html.component({
  name: 'LogsBar',
  props: LogsBarProps,
  model: LogsBarModel,
  message: LogsBarMessage,
  events: LogsBarEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    stats: {
      query: GetLogStats,
      args: ({ props, reads, model }) =>
        props.rows === 'lines' && !props.live && model.open ? statsArgs({ props, reads }) : undefined,
    },
    facets: {
      query: GetRequestFacets,
      args: ({ props, reads, model }) => {
        if (props.rows !== 'requests' || !model.open) return undefined;
        // Asked for by what its figures can be counted by alone; drawn without them otherwise.
        const { routes, jobs, status, kind, outcome } = props.f;
        const f = {
          ...(kind === undefined ? {} : { kind }),
          ...(routes === undefined ? {} : { routes }),
          ...(jobs === undefined ? {} : { jobs }),
          ...(status === undefined ? {} : { status }),
          ...(outcome === undefined ? {} : { outcome }),
        };
        return {
          app: props.app,
          stage: props.stage,
          window: windowArgs(props.time, reads.prefs.refreshMs),
          ...(hasTraceFilters(f) ? { f } : {}),
        };
      },
    },
    // What the sheet's button says it leads back to.
    volume: {
      query: GetRequestVolume,
      args: ({ props, reads, model }) =>
        props.rows === 'requests' && model.open && model.phone ? volumeArgs({ props, reads }) : undefined,
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    /** The error the lines are narrowed to, for its name. */
    issue: {
      query: GetIssue,
      args: ({ props }) =>
        props.f.error === undefined
          ? undefined
          : { app: props.app, stage: props.stage, id: errorIssue(props.f.error) },
    },
    jobs: {
      query: ListJobStats,
      args: ({ props, reads }) =>
        props.rows === 'requests'
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(props.time, reads.prefs.refreshMs),
            }
          : undefined,
    },
  },
  restore: (model) => ({ ...model, open: false, phone: phoneNow() }),
}).make({
  init: ({ props }) => ({ open: false, text: props.q ?? '', phone: phoneNow() }),
  subscriptions: ({ props }) => [
    HtmlSubscription.onMediaQuery(PHONE, (phone) => LogsBarMessage.ChangedPhone({ phone })),
    // `/` puts the cursor in the field, as in most log viewers.
    HtmlSubscription.shortcuts([{ key: '/', message: LogsBarMessage.PressedSlash() }]),
    // Back, a link or another tab brings other text: the field shows what's asked for.
    Subscription.make('address', props.q ?? '', (q) =>
      Stream.fromEffect(Effect.sync(() => LogsBarMessage.ReadAddress({ q }))),
    ),
  ],
  update: {
    OpenedFilters: ($) => $.evolve({ open: true }),
    ClosedFilters: ($) => $.evolve({ open: false }),
    ToggledValue: ($, { facet, value }) =>
      $.emit(LogsBarEvents.Changed({ q: $.props.q ?? '', f: picked($.props.f, facet, value) })),
    RemovedChip: ($, { f }) => $.emit(LogsBarEvents.Changed({ q: $.props.q ?? '', f })).run(focusText),
    RemovedWindow: ($) => $.emit(LogsBarEvents.Widened()).run(focusText),
    ClickedClear: ($) => {
      const step = $.evolve({ text: '' }).emit(LogsBarEvents.Cleared());
      return $.model.open ? step : step.run(focusText);
    },
    EditedText: ($, { value }) => $.evolve({ text: value }),
    SubmittedText: ($) => {
      const { rows, f } = $.props;
      const read = readTyped(rows, $.model.text, f, {
        deployments: AsyncResult.isSuccess($.queries.deployments)
          ? $.queries.deployments.value.map((d) => d.id)
          : [],
        jobs: AsyncResult.isSuccess($.queries.jobs)
          ? $.queries.jobs.value.jobs.map((j) => `${j.kind}:${j.name}`)
          : [],
      });
      return $.evolve({ text: read.q }).emit(LogsBarEvents.Changed(read));
    },
    PressedSlash: ($) => $.run(focusText),
    ReadAddress: ($, { q }) => (q === $.model.text ? $.model : $.evolve({ text: q })),
    ChangedPhone: ($, { phone }) => (phone === $.model.phone ? $.model : $.evolve({ phone, open: false })),
  },
  view: (h, model) => {
    const { rows, q, f, time, live, none } = h.props;
    const { issue } = h.queries;
    const chips = chipsOf(f, AsyncResult.isSuccess(issue) ? issue.value.error?.name : undefined);
    const picks = picksIn(f);
    const zoomed = !live && time.from !== undefined && time.to !== undefined;
    const any = chips.length > 0 || (q !== undefined && q !== '') || zoomed;
    const typed = model.text !== (q ?? '');
    return h.search.class('logs-bar').children(
      model.phone ? filtersSheet(h, model, picks) : filtersMenu(h, model, picks),
      h.form
        .class('logs-field')
        .on('submit', LogsBarMessage.SubmittedText())
        .children(
          h.label
            .class('logs-field-icon')
            .attrs({ for: h.id('text'), 'aria-hidden': 'true' })
            .children(Icon(h, 'search')),
          zoomed
            ? h.span
                .key('time')
                .class('contents')
                .children(
                  FilterChip(h, {
                    field: 'time',
                    value: describeTime(time, h.reads.prefs.utc),
                    onRemove: LogsBarMessage.RemovedWindow(),
                  }),
                )
            : null,
          chips.map((chip) =>
            h.span
              .key(chip.key)
              .class('contents')
              .children(
                FilterChip(h, {
                  field: chip.field,
                  value: chip.value,
                  onRemove: LogsBarMessage.RemovedChip({ f: chip.without }),
                }),
              ),
          ),
          h.input
            .key('text')
            .ref(TextField)
            .id(h.id('text'))
            .attrs({
              type: 'text',
              enterkeyhint: 'search',
              'aria-label': 'Filter logs',
              'aria-keyshortcuts': '/',
              placeholder: any ? undefined : 'Filter logs',
              autocomplete: 'off',
              autocapitalize: 'off',
              spellcheck: 'false',
            })
            .value(model.text)
            .on('input', ({ value }) => LogsBarMessage.EditedText({ value }))
            // Backspace in an empty field takes the last condition, as in any field of chips.
            .on('keydown', ({ key, repeat }) =>
              key === 'Backspace' && !repeat && model.text === '' && chips.length > 0
                ? LogsBarMessage.RemovedChip({ f: chips.at(-1)!.without })
                : undefined,
            ),
          typed
            ? h.span.class('logs-field-hint').children(Icon(h, 'corner-down-left', 's'), 'to search')
            : !any
              ? h.span.class('logs-field-hint key-hint').attr('aria-hidden', 'true').children(Kbd(h, '/'))
              : null,
        ),
      any && !none && !model.phone ? ClearFilters(h, LogsBarMessage.ClickedClear()) : null,
      h.span
        .class('sr-only')
        .attr('role', 'status')
        .children(rows === 'lines' && typed && model.text !== '' ? 'Press Enter to search' : ''),
    );
  },
});

const focusText = HtmlCommand.Focus.make({ ref: TextField }).pipe(Command.asNoop);

/** The filters with one of the menu's values picked, or dropped when it was. */
export const picked = (f: LogsFilters, facet: string, value: string): LogsFilters => {
  const one = (key: 'outcome' | 'kind' | 'minMs' | 'recorded', next: unknown): LogsFilters => {
    const { [key]: was, ...rest } = f;
    return was === next ? rest : { ...f, [key]: next };
  };
  switch (facet) {
    case 'outcome':
    case 'kind':
      return one(facet, value);
    case 'minMs':
      return one('minMs', Number(value));
    case 'recorded':
      return one('recorded', true);
    default:
      return toggled(f, facet as Parameters<typeof toggled>[1], value);
  }
};

// ---------------------------------------------------------------------------
// The menu's lists
// ---------------------------------------------------------------------------

interface FacetValue {
  readonly facet: string;
  readonly value: string;
  readonly label: string;
  readonly mono?: boolean | undefined;
  readonly checked: boolean;
  /** Rows of the window it would leave; undefined where that isn't known. */
  readonly count?: number | undefined;
  readonly tone?: 'bad' | 'warn' | 'none' | undefined;
}
interface Facet {
  readonly title: string;
  readonly values: ReadonlyArray<FacetValue>;
}
interface Facets {
  readonly left: ReadonlyArray<Facet>;
  readonly right: ReadonlyArray<Facet>;
}

type Read<Q extends { readonly success: Schema.Top }> = AsyncResult.AsyncResult<
  Q['success']['Type'],
  ApiFailure
>;
type H = Html.H<LogsBarMessage> & {
  readonly props: typeof LogsBarProps.Type;
  readonly reads: { readonly prefs: Prefs };
  readonly queries: {
    readonly stats: Read<typeof GetLogStats>;
    readonly facets: Read<typeof GetRequestFacets>;
    readonly volume: Read<typeof GetRequestVolume>;
    readonly deployments: Read<typeof ListDeployments>;
    readonly jobs: Read<typeof ListJobStats>;
  };
};
type Model = typeof LogsBarModel.Type;

const LEVEL_WORDS: Record<string, string> = {
  error: 'Error',
  warn: 'Warning',
  info: 'Info',
  debug: 'Debug',
  system: 'System',
};

const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx'] as const;
const sourceRank = (stream: string) => {
  const at = SOURCES.findIndex((s) => s.stream === stream);
  return at < 0 ? SOURCES.length : at;
};

/** Values with their counts, those picked kept in the list even when the window has none of them. */
const withPicked = (
  counts: ReadonlyArray<FacetCount>,
  always: ReadonlyArray<string>,
): ReadonlyArray<FacetCount> => [
  ...counts,
  ...[...new Set(always)]
    .filter((value) => !counts.some((c) => c.value === value))
    .map((value) => ({ value, count: 0 })),
];

/** The deployments live at some moment of the window, newest first, and those picked. */
const deploymentsIn = (h: H): ReadonlyArray<string> => {
  const { time, f } = h.props;
  const read = AsyncResult.isSuccess(h.queries.deployments) ? h.queries.deployments.value : [];
  const from = time.from ?? 0;
  const to = time.to ?? Number.POSITIVE_INFINITY;
  const live = read
    .filter(wentLive)
    .map((d) => ({ id: d.id, at: Date.parse(d.finishedAt ?? d.createdAt) }))
    .toSorted((a, b) => b.at - a.at);
  // The one before the window's start was live as it began.
  const inside = live.filter((d, i) => d.at <= to && (live[i - 1]?.at ?? Number.POSITIVE_INFINITY) >= from);
  return [...new Set([...(f.revs ?? []), ...inside.slice(0, 5).map((d) => d.id)])];
};

const requestFacets = (h: H): Facets | undefined => {
  const { f, q } = h.props;
  const read = AsyncResult.isSuccess(h.queries.facets) ? h.queries.facets.value : undefined;
  if (read === undefined) return undefined;
  const counted = rollupsCount(q, f);
  const count = (n: number) => (counted ? n : undefined);
  const byCount = (a: FacetCount, b: FacetCount) => b.count - a.count;
  const of = (list: ReadonlyArray<FacetCount>, value: string) =>
    list.find((c) => c.value === value)?.count ?? 0;
  return {
    left: [
      {
        title: 'Outcome',
        values: [
          { value: 'error', label: 'Failed', tone: 'bad' as const },
          { value: 'ok', label: 'Succeeded', tone: 'none' as const },
        ].map((v) => ({
          ...v,
          facet: 'outcome',
          checked: f.outcome === v.value,
          count: count(of(read.outcomes, v.value)),
        })),
      },
      {
        title: 'Status',
        values: read.status.map((c) => ({
          facet: 'status',
          value: c.value,
          label: c.value,
          checked: f.status?.includes(c.value as never) ?? false,
          count: count(c.count),
        })),
      },
      {
        title: 'Source',
        values: SOURCES.map((s) => ({
          facet: 'kind',
          value: s.kind,
          label: s.label,
          checked: f.kind === s.kind,
          count: count(of(read.kinds, s.kind)),
        })),
      },
      {
        title: 'Took at least',
        values: MIN_DURATIONS.map((ms) => ({
          facet: 'minMs',
          value: String(ms),
          label: ms < 1_000 ? `${ms}ms` : `${ms / 1_000}s`,
          checked: f.minMs === ms,
        })),
      },
    ],
    right: [
      {
        title: 'Route',
        values: [
          ...withPicked(read.routes.toSorted(byCount).slice(0, 12), f.routes ?? []).map((c) => ({
            facet: 'routes',
            value: c.value,
            label: c.value,
            mono: true,
            checked: f.routes?.includes(c.value) ?? false,
            count: count(c.count),
          })),
          ...withPicked(read.jobs.toSorted(byCount).slice(0, 12), f.jobs ?? []).map((c) => ({
            facet: 'jobs',
            value: c.value,
            label: jobLabel(c.value),
            mono: true,
            checked: f.jobs?.includes(c.value) ?? false,
            count: count(c.count),
          })),
        ],
      },
      {
        title: 'Deployment',
        values: deploymentsIn(h).map((id) => ({
          facet: 'revs',
          value: id,
          label: shortId(id),
          mono: true,
          checked: f.revs?.includes(id) ?? false,
        })),
      },
      {
        title: 'Spans',
        values: [{ facet: 'recorded', value: 'true', label: 'Kept', checked: f.recorded === true }],
      },
    ],
  };
};

const lineFacets = (h: H): Facets | undefined => {
  const { f, streams, live } = h.props;
  const uncounted = live || statsArgs({ props: h.props, reads: h.reads }) === undefined;
  const read = AsyncResult.isSuccess(h.queries.stats) ? h.queries.stats.value.value : undefined;
  if (read === undefined && !uncounted) return undefined;
  const counts = (facet: 'level' | 'stream' | 'route' | 'status' | 'rev') => read?.facets[facet] ?? [];
  const chosen = (facet: 'levels' | 'streams' | 'routes' | 'status' | 'revs'): ReadonlyArray<string> =>
    f[facet] ?? [];
  const values = (
    facet: 'levels' | 'streams' | 'routes' | 'status' | 'revs',
    list: ReadonlyArray<FacetCount>,
    label: (value: string) => string,
    mono = false,
  ): ReadonlyArray<FacetValue> =>
    list.map((c) => ({
      facet,
      value: c.value,
      label: label(c.value),
      mono,
      checked: chosen(facet).includes(c.value),
      count: read === undefined ? undefined : c.count,
    }));
  const plain = (v: string) => v;
  return {
    left: [
      {
        title: 'Level',
        values: LEVELS.filter(
          (level) =>
            level !== 'debug' || counts('level').some((c) => c.value === level) || f.levels?.includes(level),
        ).map((level) => ({
          ...values(
            'levels',
            [{ value: level, count: counts('level').find((c) => c.value === level)?.count ?? 0 }],
            (v) => LEVEL_WORDS[v] ?? v,
          )[0]!,
          tone:
            level === 'error' ? ('bad' as const) : level === 'warn' ? ('warn' as const) : ('none' as const),
        })),
      },
      {
        title: 'Status',
        values: values(
          'status',
          // In code order; a call that never got an answer has no class.
          STATUS_CLASSES.map((value) => ({
            value,
            count: counts('status').find((c) => c.value === value)?.count ?? 0,
          })),
          plain,
        ),
      },
      {
        title: 'Source',
        values: values(
          'streams',
          withPicked(counts('stream'), [...streams, ...(f.streams ?? [])]).toSorted(
            (a, b) => sourceRank(a.value) - sourceRank(b.value),
          ),
          sourceOfStream,
        ),
      },
    ],
    right: [
      { title: 'Route', values: values('routes', withPicked(counts('route'), f.routes ?? []), plain, true) },
      {
        title: 'Deployment',
        values: values(
          'revs',
          read === undefined
            ? deploymentsIn(h).map((value) => ({ value, count: 0 }))
            : withPicked(counts('rev'), f.revs ?? []),
          shortId,
          true,
        ),
      },
    ].filter((facet) => facet.values.length > 0),
  };
};

/** The lists' own geometry while they're read. */
const LOADING: Facets = {
  left: [2, 4, 3].map((n, i) => ({
    title: ['Level', 'Status', 'Source'][i]!,
    values: Array.from({ length: n }, (_, j) => ({ facet: '', value: String(j), label: '', checked: false })),
  })),
  right: [
    {
      title: 'Route',
      values: Array.from({ length: 7 }, (_, j) => ({
        facet: '',
        value: String(j),
        label: '',
        checked: false,
      })),
    },
  ],
};

const facetList = (
  h: H,
  facets: ReadonlyArray<Facet>,
  loading: boolean,
  first?: View.Part<string, []>,
): ReadonlyArray<View.Content<LogsBarMessage>> =>
  facets.map((facet, i) =>
    h.fieldset
      .key(facet.title)
      .class('logs-facet')
      .children(
        h.legend.children(facet.title),
        facet.values.map((v, j) => {
          if (loading)
            return h.div
              .key(v.value)
              .class('logs-facet-value')
              .children(
                Skeleton(h, 'logs-facet-box'),
                Skeleton(h, `h-3 ${['w-20', 'w-28', 'w-16', 'w-24'][(i + j) % 4]}`),
              );
          // A value that would leave nothing is off, and says why; one picked stays on, to be dropped.
          const none = v.count === 0 && !v.checked;
          const box = h.input
            .class('check')
            .attrs({
              type: 'checkbox',
              'aria-disabled': none ? 'true' : undefined,
              'aria-description': none
                ? 'Nothing in this range'
                : v.count === undefined
                  ? undefined
                  : `${fmtNum(v.count)} in this range`,
            })
            .checked(v.checked)
            .on(
              'click',
              () => (none ? undefined : LogsBarMessage.ToggledValue({ facet: v.facet, value: v.value })),
              { preventDefault: none },
            );
          return h.label
            .key(`${v.facet}:${v.value}`)
            .class('logs-facet-value')
            .attrs({
              title: none ? 'Nothing in this range' : v.mono ? v.value : undefined,
              'data-none': none ? '' : undefined,
            })
            .children(
              first !== undefined && i === 0 && j === 0 ? first(box) : box,
              v.tone === undefined
                ? null
                : h.span.class('dot').attr('data-tone', v.tone === 'none' ? undefined : v.tone),
              h.span.class('logs-facet-label', v.mono && 'mono').children(v.label),
              v.count === undefined
                ? null
                : h.span.class('logs-facet-count').attr('aria-hidden', 'true').children(fmtNum(v.count)),
            );
        }),
      ),
  );

/** The lists as read, their places while they are, or why they couldn't be. */
const facetsOf = (h: H) => {
  const requests = h.props.rows === 'requests';
  const facets = requests ? requestFacets(h) : lineFacets(h);
  return {
    facets: facets ?? LOADING,
    loading: facets === undefined,
    failure:
      facets !== undefined ? undefined : requests ? failureOf(h.queries.facets) : failureOf(h.queries.stats),
    waiting: requests ? h.queries.facets.waiting : h.queries.stats.waiting,
  };
};

const countsNote = (h: H): string | undefined => {
  const { rows, live, q, f, time } = h.props;
  if (
    live ||
    (rows === 'requests' ? !rollupsCount(q, f) : statsArgs({ props: h.props, reads: h.reads }) === undefined)
  )
    return undefined;
  const now = Date.now();
  const counted = (rows === 'requests' ? widened(drawnWindow(time, now), now) : undefined) ?? time;
  return `Counts for ${describeTime(counted, h.reads.prefs.utc).replace(/^Last/, 'the last')}`;
};

const trigger = (h: H, picks: number) => (button: ReturnType<H['button']['class']>) =>
  button.children(
    Icon(h, 'list-filter'),
    'Filters',
    picks === 0 ? null : h.span.class('count').children(fmtNum(picks)),
    Icon(h, 'chevron-down', 's'),
  );

const failed = (h: H, failure: NonNullable<ReturnType<typeof failureOf>>) =>
  ErrorState(h, {
    key: 'error',
    props: { title: 'Couldn’t load the filters', inline: true, failure },
  });

const filtersMenu = (h: H, model: Model, picks: number) =>
  Popover(h, {
    key: 'menu',
    props: { open: model.open, align: 'start', side: 'bottom', sideOffset: 6, collisionPadding: 8 },
    onEmit: {
      RequestedOpen: () => LogsBarMessage.OpenedFilters(),
      RequestedClose: () => LogsBarMessage.ClosedFilters(),
      Settled: () => undefined,
    },
    view: (popover) => {
      const { facets, loading, failure, waiting } = facetsOf(h);
      const note = countsNote(h);
      return h.div.class('contents').children(
        trigger(
          h,
          picks,
        )(
          popover.trigger({
            element: h.button.class('btn logs-filters').attrs({
              type: 'button',
              'data-size': 's',
              'data-changed': picks === 0 ? undefined : '',
              'aria-label': picks === 0 ? 'Filters' : `Filters, ${picks} on`,
            }),
          }),
        ),
        popover.portal(h.div)?.children(
          popover.positioner(h.div).children(
            popover.popup(h.div.class('pop logs-pop').attr('data-solid', '').onMount(HoldsKeys())).children(
              h.div
                .class('logs-pop-head')
                .children(
                  popover.title(h.h2).children('Filters'),
                  note === undefined ? null : h.span.class('logs-pop-note').children(note),
                  picks === 0
                    ? null
                    : Button(h, { size: 'xs', variant: 'link' })
                        .class('ml-auto')
                        .on('click', LogsBarMessage.ClickedClear())
                        .children('Clear filters'),
                ),
              failure === undefined
                ? h.div
                    .class('logs-pop-columns')
                    .attrs({
                      'aria-busy': loading ? 'true' : undefined,
                      'data-waiting': waiting && !loading ? '' : undefined,
                    })
                    .children(
                      h.div.children(
                        facetList(h, facets.left, loading, loading ? undefined : popover.initialFocus),
                      ),
                      h.div.children(facetList(h, facets.right, loading)),
                    )
                : failed(h, failure),
            ),
          ),
        ),
      );
    },
  });

const filtersSheet = (h: H, model: Model, picks: number) => {
  const { facets, loading, failure } = facetsOf(h);
  const { rows, live } = h.props;
  const counted =
    rows === 'requests'
      ? AsyncResult.isSuccess(h.queries.volume)
        ? h.queries.volume.value
        : undefined
      : AsyncResult.isSuccess(h.queries.stats)
        ? countedLines(h.queries.stats.value)
        : undefined;
  const noun = rows === 'requests' ? 'rows' : 'lines';
  const show =
    live || counted === undefined
      ? `Show ${noun}`
      : `Show ${fmtNum(totalOf(counted))}${counted.since === null ? '' : '+'} ${noun}`;
  return PhoneSheet(h, {
    key: 'sheet',
    open: model.open,
    onOpen: LogsBarMessage.OpenedFilters(),
    onClose: LogsBarMessage.ClosedFilters(),
    typing: true,
    class: 'logs-sheet',
    holds: (sheet) => [
      h.div
        .class('logs-pop-head')
        .children(
          sheet.title(h.h2).children('Filters'),
          picks === 0
            ? null
            : Button(h, { size: 's', variant: 'link' })
                .class('ml-auto')
                .on('click', LogsBarMessage.ClickedClear())
                .children('Clear filters'),
        ),
      sheet
        .content(h.div.class('psheet-body'))
        .children(
          failure === undefined
            ? facetList(
                h,
                [...facets.left, ...facets.right],
                loading,
                loading ? undefined : sheet.initialFocus,
              )
            : failed(h, failure),
        ),
      Button(h, { variant: 'primary' })
        .class('logs-sheet-show')
        .on('click', LogsBarMessage.ClosedFilters())
        .children(show),
    ],
    view: (sheet, panel) =>
      h.div.class('contents').children(
        trigger(
          h,
          picks,
        )(
          sheet.trigger(
            h.button.class('btn logs-filters').attrs({
              type: 'button',
              'data-size': 's',
              'data-changed': picks === 0 ? undefined : '',
              'aria-label': picks === 0 ? 'Filters' : `Filters, ${picks} on`,
            }),
          ),
        ),
        panel,
      ),
  });
};
