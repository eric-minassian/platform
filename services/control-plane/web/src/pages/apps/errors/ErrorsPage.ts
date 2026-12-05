/**
 * Errors grouped by fingerprint, from the server and workers and, with
 * analytics, from the app's pages. Filter by status and source; a group picked
 * opens in the split panel (`fp` in the URL) to triage it and see its
 * occurrences, stack, and the trace and session it hit. The list counts each
 * group's events over the page's window (one read for them all), with their
 * trend, newest first (an order known before the counts, so rows never move
 * as they arrive); its all-time count and first sighting are the group's
 * panel's. On a wide screen the panel is always there: with nothing picked it
 * charts the same counts over the range, so a pick changes what it shows, not
 * where the list ends.
 */
import type { ErrorGroup } from '@ericminassian/platform-core';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, relTime } from '#domain/format';
import { statusText, statusTone } from '#domain/status';
import { ChartSkeleton } from '../../../charts/Legend.ts';
import { columnPeak, Sparkline } from '../../../charts/Sparkline.ts';
import {
  ErrorDetail,
  isBrowser,
  triagedOf,
  triagedToast,
  triageToastId,
} from '../../../features/errors/ErrorDetail.ts';
import {
  ErrorsInRange,
  errorsOccurrencesArgs,
  Listed,
  OCCURRENCES_UNREAD,
} from '../../../features/errors/ErrorsInRange.ts';
import { errorsHref, hereOf, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { ListErrorOccurrences, SetErrorStatus } from '../../../queries/errors.ts';
import { ListErrors } from '../../../queries/observe.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { AppRoute, ErrorSource, ErrorStatus } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { onUndo, undoId } from '../../../shell/Toasts.ts';
import { ErrorState, UnreadCell } from '../../../ui/ErrorState.ts';
import type { IconName } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Badge,
  EmptyLoading,
  EmptyState,
  HeldRoom,
  PageHeader,
  Panel,
  Skeleton,
  SkeletonText,
  StatusChip,
} from '../../../ui/parts.ts';
import { Row, RowLink } from '../../../ui/rows.ts';
import { SplitPanel } from '../../../ui/SplitPanel.ts';

const ErrorsRoute = AppRoute.subset(['Errors']);
type ErrorsRoute = typeof ErrorsRoute.Type;

type StatusFilter = typeof ErrorStatus.Type;
type SourceFilter = typeof ErrorSource.Type | 'all';

const STATUSES: ReadonlyArray<{ readonly value: StatusFilter; readonly label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'ignored', label: 'Ignored' },
  { value: 'all', label: 'All' },
];

const SOURCES: ReadonlyArray<{ readonly value: SourceFilter; readonly label: string }> = [
  { value: 'all', label: 'All sources' },
  { value: 'server', label: 'Server' },
  { value: 'browser', label: 'Browser' },
];

const EMPTY: Record<
  StatusFilter,
  { readonly icon: IconName; readonly title: string; readonly body?: string }
> = {
  open: { icon: 'status-positive', title: 'No open errors', body: 'New ones appear here and send an alert.' },
  resolved: { icon: 'status-positive', title: 'No resolved errors' },
  ignored: { icon: 'status-stopped', title: 'No ignored errors' },
  all: { icon: 'bug', title: 'No errors' },
};

/** A trend's width: its column, less the cell's padding. */
const TREND_WIDTH = 80;

const statusOf = (route: ErrorsRoute): StatusFilter => route.search.status ?? 'open';
/** The route's search but the open group, as one string: whether anything but the group changed. */
const searchKey = (route: ErrorsRoute): string =>
  JSON.stringify(
    Object.entries(route.search)
      .filter(([k, v]) => k !== 'fp' && v !== undefined)
      .toSorted(([a], [b]) => a.localeCompare(b)),
  );
const sourceOf = (route: ErrorsRoute): SourceFilter => route.search.source ?? 'all';

/**
 * What the list showed last time, by stage and filters, so its next load draws as many rows (and
 * the panel beside it as many groups).
 */
const listedMemory = stageMemory('errors', Listed);
const listedKey = (route: ErrorsRoute) =>
  `${route.params.app}/${stageOf(route)}/${statusOf(route)}/${sourceOf(route)}`;

const RememberListed = Command.make(
  'RememberErrors',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

/** The groups the list shows: the read's, narrowed to the source, newest first. */
const groupsOf = (route: ErrorsRoute, all: ReadonlyArray<ErrorGroup>): ReadonlyArray<ErrorGroup> => {
  const source = sourceOf(route);
  return all
    .filter((g) => source === 'all' || isBrowser(g) === (source === 'browser'))
    .toSorted((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
};

const ErrorsMessage = UiSchema.TaggedEnum({
  ClickedStatus: { status: ErrorStatus },
  ClickedSource: { source: Schema.Literals(['all', 'server', 'browser']) },
  OpenedGroup: { fingerprint: Schema.String },
  ClosedGroup: {},
  ChangedPhone: { phone: Schema.Boolean },
  /** Undo on a resolve's or an ignore's toast: `id` is the toast's, less `error-status:`. */
  PressedUndo: { id: Schema.String },
  SucceededUndo: { fingerprint: Schema.String, name: Schema.String },
  FailedUndo: { fingerprint: Schema.String, name: Schema.String, reason: Schema.String },
  ReadRemembered: { key: Schema.String, listed: Schema.NullOr(Listed) },
  ChangedErrors: {},
});

export const ErrorsPage = Html.component({
  name: 'ErrorsPage',
  props: Schema.Struct({ route: ErrorsRoute }),
  model: Schema.Struct({
    /** On a phone the panel is a sheet over the list: there only a pick opens it. */
    phone: Schema.Boolean,
    /**
     * The page's search (`searchKey`) when opening the panel pushed an entry. Closing it with the
     * search still that goes back to the entry before, so Back after a close doesn't land on the
     * same page again; after anything else pushed (a zoom, a custom range), it replaces.
     */
    pushed: Schema.NullOr(Schema.String),
    /** What this browser remembers the list showing (`key`: its stage and filters). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, listed: Listed })),
  }),
  message: ErrorsMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without the
  // viewer's preferences, which the console always has above its pages.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    errors: {
      query: ListErrors,
      args: ({ props }) => {
        const status = statusOf(props.route);
        return {
          app: props.route.params.app,
          stage: stageOf(props.route),
          ...(status === 'all' ? {} : { status }),
        };
      },
      onChange: () => ErrorsMessage.ChangedErrors(),
    },
    // Every group's events over the page's window, in one read whichever groups the filters
    // show: the list's counts and trends. Only once the list shows some, and not on a link's
    // hover (which reads the list alone): a Logs Insights query is the page's dearest read.
    occurrences: {
      query: ListErrorOccurrences,
      args: ({ props, reads, queries }) =>
        reads.prefs === undefined ||
        !AsyncResult.isSuccess(queries.errors) ||
        groupsOf(props.route, queries.errors.value).length === 0
          ? undefined
          : errorsOccurrencesArgs({
              app: props.route.params.app,
              stage: stageOf(props.route),
              time: timeOf(props.route),
              refreshMs: reads.prefs.refreshMs,
            }),
      // Another range's counts stay while this one's read, dimmed (`stale`), as every page's do.
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const stage = stageOf(props.route);
        const id = queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
  },
}).make({
  // What the list showed last time, read before the first paint so its loading rows are as many.
  init: ({ props }) => {
    const key = listedKey(props.route);
    const listed = listedMemory.read(key);
    return { phone: false, pushed: null, remembered: listed === null ? null : { key, listed } };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', listedKey(props.route), (key) =>
      Stream.fromEffect(
        Effect.sync(() => ErrorsMessage.ReadRemembered({ key, listed: listedMemory.read(key) })),
      ),
    ),
    HtmlSubscription.onMediaQuery('(max-width: 767px)', (phone) => ErrorsMessage.ChangedPhone({ phone })),
    // The page hears Undo, not the group's panel: the panel may have closed, or moved on, by then.
    onUndo('error-status:', (id) => ErrorsMessage.PressedUndo({ id: id.slice('error-status:'.length) })),
    ...(props.route.search.fp === undefined
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: ErrorsMessage.ClosedGroup() }])]),
  ],
  update: {
    ClickedStatus: ($, { status }) =>
      $.run(
        Router.patchSearch(
          ErrorsRoute,
          $.props.route,
          { status: status === 'open' ? undefined : status, fp: undefined },
          { history: 'push' },
        ).pipe(Command.asNoop),
      ),
    ClickedSource: ($, { source }) =>
      $.run(
        Router.patchSearch(
          ErrorsRoute,
          $.props.route,
          { source: source === 'all' ? undefined : source, fp: undefined },
          { history: 'push' },
        ).pipe(Command.asNoop),
      ),
    // Opening the panel is a step Back undoes; picking another group while it's open replaces the
    // entry, so Back closes the panel rather than stepping through every group read.
    OpenedGroup: ($, { fingerprint }) => {
      const opening = $.props.route.search.fp === undefined;
      return $.evolve({ pushed: opening ? searchKey($.props.route) : $.model.pushed }).run(
        Router.patchSearch(
          ErrorsRoute,
          $.props.route,
          { fp: fingerprint },
          { history: opening ? 'push' : 'replace' },
        ).pipe(Command.asNoop),
      );
    },
    ClosedGroup: ($) =>
      $.model.pushed !== null && $.model.pushed === searchKey($.props.route)
        ? $.evolve({ pushed: null }).run(Router.Back.make({}).pipe(Command.asNoop))
        : $.evolve({ pushed: null }).run(
            Router.patchSearch(ErrorsRoute, $.props.route, { fp: undefined }, { history: 'replace' }).pipe(
              Command.asNoop,
            ),
          ),
    ChangedPhone: ($, { phone }) => $.evolve({ phone }),
    ReadRemembered: ($, { key, listed }) =>
      listed === null || $.model.remembered?.key === key
        ? $.model
        : $.evolve({ remembered: { key, listed } }),
    ChangedErrors: ($) => {
      const result = $.queries.errors;
      if (!AsyncResult.isSuccess(result) || result.waiting) return $.model;
      const key = listedKey($.props.route);
      const groups = groupsOf($.props.route, result.value);
      const listed = { rows: groups.length, browser: groups.filter(isBrowser).length };
      const was = $.model.remembered;
      return was?.key === key && was.listed.rows === listed.rows && was.listed.browser === listed.browser
        ? $.model
        : $.evolve({ remembered: { key, listed } }).run(
            RememberListed.make({ key, listed }).pipe(Command.asNoop),
          );
    },
    PressedUndo: ($, { id }) => {
      const { fingerprint, name } = triagedOf(id);
      return $.run(
        SetErrorStatus.make({
          app: $.props.route.params.app,
          stage: stageOf($.props.route),
          fingerprint,
          status: 'open',
        }).pipe(
          Command.match({
            onSuccess: () => ErrorsMessage.SucceededUndo({ fingerprint, name }),
            onFailure: (failure) =>
              ErrorsMessage.FailedUndo({ fingerprint, name, reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    // The undone toast goes (its Undo is spent), and a plain one says where the group is now.
    SucceededUndo: ($, { fingerprint, name }) =>
      $.send(ToastProvider, { _tag: 'RequestedClose', id: undoId(triageToastId(fingerprint, name)) }).send(
        ToastProvider,
        triagedToast(fingerprint, name, 'open'),
      ),
    FailedUndo: ($, { fingerprint, name, reason }) =>
      $.send(ToastProvider, { _tag: 'RequestedClose', id: undoId(triageToastId(fingerprint, name)) }).send(
        ToastProvider,
        {
          _tag: 'RequestedAdd',
          toast: {
            id: triageToastId(fingerprint, name),
            title: `Couldn't reopen ${name}`,
            description: reason,
            type: 'error',
          },
        },
      ),
  },
  head: ({ props }) => [Head.title(pageTitle('Errors', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const status = statusOf(route);
    const source = sourceOf(route);
    const result = h.queries.errors;
    const all = AsyncResult.isSuccess(result) ? result.value : [];
    const groups = groupsOf(route, all);
    const live = AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value : undefined;
    // Pages report errors only with analytics: until the stage's manifest says, the source is unknown.
    const browsers =
      live === undefined
        ? all.some(isBrowser) || source !== 'all'
          ? true
          : undefined
        : live.manifest?.analytics !== undefined || all.some(isBrowser);
    const fp = route.search.fp;
    const open = groups.find((g) => g.fingerprint === fp);
    const empty = EMPTY[status];
    const remembered = model.remembered?.key === listedKey(route) ? model.remembered.listed : null;
    const segmented = <V extends string>(
      label: string,
      current: V,
      options: ReadonlyArray<{
        readonly value: V;
        readonly label: string;
        readonly disabled?: boolean;
        readonly title?: string | undefined;
      }>,
      pick: (value: V) => typeof ErrorsMessage.Type,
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
              .on('click', pick(o.value))
              .children(o.label),
          ),
        );
    const sources = SOURCES.map((o) =>
      browsers === true || o.value === 'all'
        ? o
        : browsers === undefined
          ? { ...o, disabled: true }
          : // Without analytics, the server is every source there is.
            o.value === 'browser'
            ? { ...o, disabled: true, title: "This stage doesn't record page errors" }
            : o,
    );
    const failure = failureOf(result);
    const occurrences = h.queries.occurrences;
    const read = AsyncResult.isSuccess(occurrences) ? occurrences.value.value : undefined;
    // Another range's (or the last refresh's) counts, while this one's are read: shown, dimmed.
    const stale = AsyncResult.isSuccess(occurrences) && occurrences.waiting;
    const inRange = new Map(read?.groups.map((g) => [g.fingerprint, g.counts]));
    const none = read?.timestamps.map(() => 0) ?? [];
    // The trends share one scale: a group's one event is as short as another's, its spike as tall.
    const top = columnPeak(
      groups.map((g) => inRange.get(g.fingerprint) ?? none),
      TREND_WIDTH,
    );
    // One read counts every group, so they fail together: each count "—", and the chart beside the
    // list says why, with Retry (or, where it isn't shown, the list's last row).
    const unread = AsyncResult.isFailure(occurrences);
    const row = (g: ErrorGroup) => {
      const pick = ErrorsMessage.OpenedGroup({ fingerprint: g.fingerprint });
      // Its events over the window, once read: undefined while it reads, null when it couldn't be.
      const counts = read !== undefined ? (inRange.get(g.fingerprint) ?? none) : unread ? null : undefined;
      const count = counts?.reduce((n, c) => n + c, 0);
      const events =
        counts === undefined
          ? Skeleton(h, 'inline-block h-2.5 w-14 align-middle')
          : count === undefined
            ? UnreadCell(h, OCCURRENCES_UNREAD)
            : h.span
                .class('tabular')
                .attr('data-stale', stale ? '' : undefined)
                .children(`${fmtNum(count)} ${count === 1 ? 'event' : 'events'}`);
      // The whole row opens the group in the panel; its name is the group's link, for a new tab.
      return Row(h, { open: pick, selected: g.fingerprint === open?.fingerprint })
        .key(g.fingerprint)
        .children(
          h.td.attr('data-truncate', '').children(
            h.div.class('grid min-w-0 max-w-[44rem] gap-0.5').children(
              h.span.class('error-name').children(
                RowLink(
                  h,
                  errorsHref(app, hereOf(route), {
                    status: route.search.status,
                    source: route.search.source,
                    fp: g.fingerprint,
                  }),
                  { open: pick },
                )
                  .class('mono')
                  .children(g.name),
                // A category, not an action: neutral, as every source badge is.
                isBrowser(g) ? Badge(h, 'Browser') : null,
              ),
              h.span.class('error-summary').children(g.message),
              // A phone has no room for the columns: their facts are a line under the message. The
              // count comes last, as it's read after the list: before the time, it would push it along.
              h.span
                .class('error-facts sm:hidden')
                .children(
                  status === 'all' ? `${statusText(g.status)} · ` : '',
                  `${relTime(g.lastSeen)} · `,
                  events,
                ),
            ),
          ),
          status === 'all'
            ? h.td.class('max-sm:hidden').children(StatusChip(h, statusTone(g.status), statusText(g.status)))
            : null,
          h.td
            .class('max-md:hidden')
            .attr('data-stale', stale ? '' : undefined)
            .children(
              counts === undefined
                ? Skeleton(h, 'h-3 w-20')
                : counts === null
                  ? null
                  : Sparkline(h, counts, {
                      columns: true,
                      width: TREND_WIDTH,
                      height: 24,
                      top,
                      color: 'var(--text-2)',
                      label: `${g.name} events over the range`,
                    }),
            ),
          h.td
            .class('max-sm:hidden')
            .attrs({ 'data-numeric': '', 'data-stale': stale ? '' : undefined })
            .children(
              count === undefined
                ? counts === null
                  ? h.span.class('t-secondary').children(UnreadCell(h, OCCURRENCES_UNREAD))
                  : Skeleton(h, 'ml-auto h-3 w-8')
                : count === 0
                  ? quietZero(h)
                  : h.span.children(fmtNum(count)),
            ),
          h.td.class('max-sm:hidden whitespace-nowrap t-secondary tabular').children(relTime(g.lastSeen)),
        );
    };
    const panel =
      open !== undefined
        ? {
            title: open.name,
            label: `Error ${open.name}`,
            body: ErrorDetail(h, {
              key: open.fingerprint,
              props: { app, stage, time, group: open },
            }),
          }
        : model.phone
          ? undefined
          : fp !== undefined && AsyncResult.isInitial(result)
            ? // A group in the URL, before the list that has it: its panel, still to come.
              {
                title: '',
                label: 'Error',
                body: h.div
                  .class('detail')
                  .attr('aria-busy', 'true')
                  .children(Skeleton(h, 'h-5 w-24'), Skeleton(h, 'h-12 w-full'), ChartSkeleton(h, 150)),
              }
            : {
                title: 'Errors in this range',
                placeholder: true,
                body: ErrorsInRange(h, {
                  key: 'in-range',
                  props: {
                    app,
                    stage,
                    time,
                    failure: failure !== undefined && all.length === 0 ? failure : null,
                    expected: remembered,
                    groups: AsyncResult.isInitial(result)
                      ? null
                      : groups.map((g) => ({
                          fingerprint: g.fingerprint,
                          name: g.name,
                          message: g.message,
                          browser: isBrowser(g),
                        })),
                  },
                  onEmit: { Picked: ({ fingerprint }) => ErrorsMessage.OpenedGroup({ fingerprint }) },
                }),
              };
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Errors',
          description: "Grouped by name, message and the first frame of the app's own code.",
        }),
        h.div.class('filter-row').children(
          segmented('Status', status, STATUSES, (next) => ErrorsMessage.ClickedStatus({ status: next })),
          segmented('Source', source, sources, (next) => ErrorsMessage.ClickedSource({ source: next })),
        ),
        Panel(h, {
          label: 'Error groups',
          flush: true,
          dimmed: AsyncResult.isSuccess(result) && result.waiting,
          children: [
            AsyncResult.isInitial(result)
              ? remembered?.rows === 0
                ? EmptyLoading(h, { body: empty.body })
                : listLoading(h, status === 'all', remembered ?? { rows: 4, browser: 0 })
              : failure !== undefined && all.length === 0
                ? // The page's read: its block, in the room the list took while it was read.
                  HeldRoom(
                    h,
                    [
                      remembered?.rows === 0
                        ? EmptyLoading(h, { body: empty.body })
                        : listLoading(h, status === 'all', remembered ?? { rows: 4, browser: 0 }),
                    ],
                    // A row at the top of the list's room, as every card's failed read is: the
                    // filters above and the panel beside stay, so it's the card's, not the page's.
                    [
                      ErrorState(h, {
                        key: 'error',
                        props: { title: "Couldn't load the errors", inline: true, failure: failure },
                      }),
                    ],
                  )
                : groups.length === 0
                  ? EmptyState(h, {
                      icon: empty.icon,
                      title: empty.title,
                      ...(empty.body === undefined ? {} : { children: [empty.body] }),
                    })
                  : h.table
                      .class('tbl table-fixed')
                      .attr('aria-label', 'Error groups')
                      .children(
                        h.thead.class('max-sm:hidden').children(
                          h.tr.children(
                            h.th.children('Error'),
                            status === 'all' ? h.th.class('w-28').children('Status') : null,
                            // Both over the page's window, as the panel beside the list counts them.
                            h.th.class('w-28 max-md:hidden').children('Trend'),
                            h.th.class('w-20').attr('data-numeric', '').children('Events'),
                            h.th.class('w-28').children('Last seen'),
                          ),
                        ),
                        h.tbody.children(groups.map(row)),
                      ),
            // The counts' failure, where the chart that says it isn't beside the list (a phone, or an
            // error open in the panel).
            unread && groups.length > 0 && (panel === undefined || !('placeholder' in panel))
              ? h.div.class('border-t border-[var(--divider-2)]').children(
                  ErrorState(h, {
                    key: 'error:occurrences',
                    props: {
                      title: OCCURRENCES_UNREAD,
                      inline: true,
                      ...(failureOf(occurrences) === undefined ? {} : { failure: failureOf(occurrences)! }),
                    },
                  }),
                )
              : null,
          ],
        }),
      ],
      split:
        panel === undefined
          ? undefined
          : [
              // One panel, whatever it shows: its width and place stay as the reader picks.
              SplitPanel(h, {
                key: 'errors',
                props: {
                  title: panel.title,
                  ...('label' in panel ? { label: panel.label } : {}),
                  ...('placeholder' in panel ? { placeholder: true } : {}),
                },
                onEmit: { RequestedClose: () => ErrorsMessage.ClosedGroup() },
                slots: { actions: null, body: panel.body },
              }),
            ],
    });
  },
});

/** Names and messages for the shimmers, so rows aren't all one length. */
const LOADING_GROUPS = [
  { name: 'TypeError', message: "Cannot read properties of undefined (reading 'id')" },
  { name: 'FetchError', message: 'Request to the billing API timed out' },
  { name: 'RangeError', message: 'Invalid time value' },
  { name: 'Error', message: 'Session expired' },
];

/**
 * The list while it's read: its table, headings and all, with rows in the elements the loaded ones
 * draw (shimmers for their words), as many as it showed last time; a browser's group has its badge,
 * unseen, so its row is as tall. The trend's and the events' cells wait on another read anyway.
 */
const listLoading = <M>(h: Html.H<M>, all: boolean, listed: Listed) =>
  h.table
    .class('tbl table-fixed')
    .attrs({ 'aria-label': 'Error groups', 'aria-busy': 'true' })
    .children(
      h.thead
        .class('max-sm:hidden')
        .children(
          h.tr.children(
            h.th.children('Error'),
            all ? h.th.class('w-28').children('Status') : null,
            h.th.class('w-28 max-md:hidden').children('Trend'),
            h.th.class('w-20').attr('data-numeric', '').children('Events'),
            h.th.class('w-28').children('Last seen'),
          ),
        ),
      h.tbody.children(
        Array.from({ length: listed.rows }, (_, i) => {
          const group = LOADING_GROUPS[i % LOADING_GROUPS.length]!;
          return h.tr
            .key(String(i))
            .children(
              h.td
                .attr('data-truncate', '')
                .children(
                  h.div
                    .class('grid min-w-0 max-w-[44rem] gap-0.5')
                    .children(
                      h.span
                        .class('error-name')
                        .children(
                          h.span.class('mono').children(SkeletonText(h, group.name)),
                          i < listed.browser ? Badge(h, 'Browser').class('invisible') : null,
                        ),
                      h.span.class('error-summary').children(SkeletonText(h, group.message)),
                      h.span
                        .class('error-facts sm:hidden')
                        .children(SkeletonText(h, '2 hours ago · 12 events')),
                    ),
                ),
              all ? h.td.class('max-sm:hidden').children(Skeleton(h, 'h-5 w-16 rounded-full')) : null,
              h.td.class('max-md:hidden').children(Skeleton(h, 'h-3 w-20')),
              h.td.class('max-sm:hidden').attr('data-numeric', '').children(Skeleton(h, 'ml-auto h-3 w-8')),
              h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3 w-16')),
            );
        }),
      ),
    );

/** A count of none, quiet, so the rows that have some stand out down the column. */
const quietZero = <M>(h: Html.H<M>) =>
  h.span
    .class('t-secondary')
    .attr('title', 'None in this range')
    .children(h.span.attr('aria-hidden', 'true').children('—'), h.span.class('sr-only').children('0'));
