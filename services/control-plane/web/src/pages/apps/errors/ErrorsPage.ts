/**
 * Errors grouped by fingerprint, from the server and workers and, with
 * analytics, from the app's pages. Filter by status and source; a group opens
 * in the split panel (`fp` in the URL; the newest when none is picked) to
 * triage it and see its occurrences, stack, and the trace and session it hit.
 */
import type { ErrorGroup } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, relTime } from '#domain/format';
import { statusText, statusTone } from '#domain/status';
import { ErrorDetail, isBrowser } from '../../../features/errors/ErrorDetail.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { ListErrors } from '../../../queries/observe.ts';
import { AppRoute, ErrorSource, ErrorStatus } from '../../../routes.ts';
import type { IconName } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, EmptyState, PageHeader, Panel, Skeleton, StatusChip } from '../../../ui/parts.ts';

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

const statusOf = (route: ErrorsRoute): StatusFilter => route.search.status ?? 'open';
const sourceOf = (route: ErrorsRoute): SourceFilter => route.search.source ?? 'all';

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
});

export const ErrorsPage = Html.component({
  name: 'ErrorsPage',
  props: Schema.Struct({ route: ErrorsRoute }),
  model: Schema.Struct({
    /** The reader closed the split panel: it stays closed until a group is picked. */
    closed: Schema.Boolean,
    /** On a phone the panel is a sheet over the list: it opens on a pick, not by itself. */
    phone: Schema.Boolean,
  }),
  message: ErrorsMessage,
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
  init: () => ({ closed: false, phone: false }),
  subscriptions: ({ model }) => [
    HtmlSubscription.onMediaQuery('(max-width: 767px)', (phone) => ErrorsMessage.ChangedPhone({ phone })),
    ...(model.closed
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: ErrorsMessage.ClosedGroup() }])]),
  ],
  update: {
    ClickedStatus: ($, { status }) =>
      $.evolve({ closed: false }).run(
        Router.patchSearch(
          ErrorsRoute,
          $.props.route,
          { status: status === 'open' ? undefined : status, fp: undefined },
          { history: 'push' },
        ).pipe(Command.asNoop),
      ),
    ClickedSource: ($, { source }) =>
      $.evolve({ closed: false }).run(
        Router.patchSearch(
          ErrorsRoute,
          $.props.route,
          { source: source === 'all' ? undefined : source, fp: undefined },
          { history: 'push' },
        ).pipe(Command.asNoop),
      ),
    // Picking a group replaces the entry: Back leaves the page rather than stepping through groups.
    OpenedGroup: ($, { fingerprint }) =>
      $.evolve({ closed: false }).run(
        Router.patchSearch(ErrorsRoute, $.props.route, { fp: fingerprint }, { history: 'replace' }).pipe(
          Command.asNoop,
        ),
      ),
    ClosedGroup: ($) => $.evolve({ closed: true }),
    ChangedPhone: ($, { phone }) => $.evolve({ phone }),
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
    // Pages report errors only with analytics; a stage without it has one source.
    const sources = live?.manifest?.analytics !== undefined || all.some(isBrowser) || source !== 'all';
    const fp = route.search.fp;
    const selected =
      groups.find((g) => g.fingerprint === fp) ?? (fp === undefined && !model.phone ? groups[0] : undefined);
    const open = model.closed ? undefined : selected;
    const empty = EMPTY[status];
    const segmented = <V extends string>(
      label: string,
      current: V,
      options: ReadonlyArray<{ readonly value: V; readonly label: string }>,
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
              .attrs({ type: 'button', 'aria-pressed': o.value === current ? 'true' : 'false' })
              .on('click', pick(o.value))
              .children(o.label),
          ),
        );
    const failure = failureOf(result);
    const row = (g: ErrorGroup) => {
      const pick = ErrorsMessage.OpenedGroup({ fingerprint: g.fingerprint });
      return h.tr
        .key(g.fingerprint)
        .attrs({
          'data-clickable': '',
          tabindex: '0',
          'aria-selected': g.fingerprint === open?.fingerprint ? 'true' : 'false',
        })
        .on('click', pick)
        .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? pick : undefined), {
          preventDefault: true,
        })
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
                      h.span.class('mono').children(g.name),
                      isBrowser(g) ? Badge(h, 'Browser', 'info') : null,
                    ),
                  h.span.class('error-summary').children(g.message),
                ),
            ),
          status === 'all'
            ? h.td.class('max-sm:hidden').children(StatusChip(h, statusTone(g.status), statusText(g.status)))
            : null,
          h.td.attr('data-numeric', '').children(fmtNum(g.count)),
          h.td.class('whitespace-nowrap t-secondary tabular').children(relTime(g.lastSeen)),
        );
    };
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Errors',
          description: "Grouped by name, message and the first frame of the app's own code.",
        }),
        h.div.class('filter-row').children(
          segmented('Status', status, STATUSES, (next) => ErrorsMessage.ClickedStatus({ status: next })),
          // Last in the row: known once the stage's manifest is, it moves nothing when it comes.
          sources
            ? segmented('Source', source, SOURCES, (next) => ErrorsMessage.ClickedSource({ source: next }))
            : null,
        ),
        Panel(h, {
          label: 'Error groups',
          flush: true,
          dimmed: AsyncResult.isSuccess(result) && result.waiting,
          children: [
            AsyncResult.isInitial(result)
              ? h.div.attr('aria-busy', 'true').children(
                  [0, 1, 2, 3].map((i) =>
                    h.div
                      .key(String(i))
                      .class('row-skeleton grid-cols-[minmax(0,1fr)_3rem_5rem]')
                      .children(
                        h.div
                          .class('row-skeleton-lines')
                          .children(
                            Skeleton(h, ['w-28', 'w-24', 'w-32', 'w-20'][i] ?? 'w-24'),
                            Skeleton(h, ['w-3/5', 'w-1/2', 'w-2/5', 'w-2/3'][i] ?? 'w-1/2'),
                          ),
                        Skeleton(h, 'ml-auto w-8'),
                        Skeleton(h, 'w-14'),
                      ),
                  ),
                )
              : failure !== undefined && all.length === 0
                ? h.p.class('t-secondary p-5').attr('role', 'alert').children(failureMessage(failure))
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
                        h.thead.children(
                          h.tr.children(
                            h.th.children('Error'),
                            status === 'all' ? h.th.class('w-28 max-sm:hidden').children('Status') : null,
                            // The list isn't read for the page's window: its counts are every event since the group was first seen.
                            h.th.class('w-36').attr('data-numeric', '').children('Events, all time'),
                            h.th.class('w-28').children('Last seen'),
                          ),
                        ),
                        h.tbody.children(groups.map(row)),
                      ),
          ],
        }),
      ],
      split:
        open === undefined
          ? undefined
          : [
              ErrorDetail(h, {
                key: open.fingerprint,
                props: { app, stage, time, group: open },
                onEmit: { Closed: () => ErrorsMessage.ClosedGroup() },
              }),
            ],
    });
  },
});
