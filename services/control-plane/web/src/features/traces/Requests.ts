/**
 * The requests, runs and page views that started over the window, newest first: a row each, with
 * what it was, how it ended and how long it took. A row opens in place, on everything it did
 * (`TraceInline`), and the address keeps which is open.
 *
 * The list is one stop for Tab, on the row its keys are on: ↑ ↓ or J K, the Page keys, Home and End
 * move between rows, and Enter or Space opens one.
 */
import '../logs/rows.css';
import { TraceFilters, type TraceSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import type { ListMoment } from '#domain/format';
import { askedFor, isPattern } from '#domain/logs';
import { describeTime } from '#domain/time';
import { Here, logsHref } from '../../links.ts';
import { hasTraceFilters, ListRequests, requestId, requestsAsked } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { NoMatches } from '../../ui/Filters.ts';
import { EmptyState } from '../../ui/parts.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { searchProps } from '../logs/Histogram.ts';
import {
  daysOver,
  factsOfTrace,
  RowCells,
  RowHead,
  RowSkeletons,
  rowTime,
  StaleFlash,
} from '../logs/rows.ts';
import { RememberSeen, seenKey } from './remembered.ts';
import { TraceInline } from './TraceInline.ts';

const RowRef = Html.ref('RequestRow', 'button');

/** The keys that move between rows, and how far. */
const MOVES: Record<string, number> = {
  ArrowDown: 1,
  j: 1,
  ArrowUp: -1,
  k: -1,
  PageDown: 10,
  PageUp: -10,
  Home: Number.NEGATIVE_INFINITY,
  End: Number.POSITIVE_INFINITY,
};

const RequestsMessage = UiSchema.TaggedEnum({
  ClickedRow: { id: Schema.String },
  FocusedRow: { id: Schema.String },
  PressedMove: { id: Schema.String, by: Schema.Number },
  FilteredRoute: { route: Schema.String },
  ClickedClear: {},
  ClickedMore: {},
  ReadRows: {},
});

export const RequestsEvents = UiSchema.TaggedEnum({
  /** A row opened (`item`), or the open one closed. */
  Opened: { item: Schema.NullOr(Schema.String) },
  Filtered: { f: TraceFilters },
  Cleared: {},
});

type Asked = Parameters<typeof windowArgs>[0];

/** What the list reads: nothing for a filter pattern, which only lines can be searched by. */
export const requestArgs = (
  props: {
    readonly app: AppName;
    readonly stage: StageName;
    readonly time: Asked;
    readonly q?: string | undefined;
    readonly f: TraceFilters;
  },
  refreshMs: number,
) => ({
  app: props.app,
  stage: props.stage,
  window: windowArgs(props.time, refreshMs),
  ...(props.q === undefined ? {} : { q: props.q }),
  ...(hasTraceFilters(props.f) ? { f: props.f } : {}),
});

/** The rows held: the last read's, where a newer one failed. */
const heldRows = (
  result: AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<TraceSummary> }, unknown>,
): ReadonlyArray<TraceSummary> => Option.getOrUndefined(AsyncResult.value(result))?.items ?? [];

/** The row the address opens: the one it names, or the first of the trace it names. */
const openRow = (rows: ReadonlyArray<TraceSummary>, item: string | null) =>
  item === null ? undefined : (rows.find((t) => requestId(t) === item) ?? rows.find((t) => t.trace === item));

const cells = <M>(h: Html.H<M>, t: TraceSummary, time: (ts: string) => ListMoment, q: string | undefined) =>
  RowCells(h, factsOfTrace(t), time(t.ts), q);

export const Requests = Html.component({
  name: 'Requests',
  props: Schema.Struct({
    ...searchProps,
    f: TraceFilters,
    here: Here,
    /** The row open: its id, or its trace's alone, for the first row of it. */
    item: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    /** The row Tab stops on. */
    cursor: Schema.NullOr(Schema.String),
  }),
  message: RequestsMessage,
  events: RequestsEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    rows: {
      query: ListRequests,
      args: ({ props, reads }) =>
        isPattern(props.q) ? undefined : requestArgs(props, reads.prefs.refreshMs),
      onChange: () => RequestsMessage.ReadRows(),
    },
  },
}).make({
  init: () => ({ cursor: null }),
  update: {
    ClickedRow: ($, { id }) => {
      const open = openRow(heldRows($.queries.rows), $.props.item);
      const item = open !== undefined && requestId(open) === id ? null : id;
      return $.evolve({ cursor: id }).emit(RequestsEvents.Opened({ item }));
    },
    FocusedRow: ($, { id }) => ($.model.cursor === id ? $.model : $.evolve({ cursor: id })),
    PressedMove: ($, { id, by }) => {
      const ids = heldRows($.queries.rows).map(requestId);
      const at = ids.indexOf(id);
      const next = ids[Math.min(Math.max(at + by, 0), ids.length - 1)];
      if (at < 0 || next === undefined || next === id) return $.model;
      return $.evolve({ cursor: next }).run(
        HtmlCommand.Focus.make({ ref: RowRef.at(next) }).pipe(Command.asNoop),
      );
    },
    FilteredRoute: ($, { route }) =>
      $.emit(RequestsEvents.Filtered({ f: { ...$.props.f, routes: [route] } })),
    ClickedClear: ($) => $.emit(RequestsEvents.Cleared()),
    ClickedMore: ($) => $.loadMore('rows'),
    ReadRows: ($) => {
      const { app, stage } = $.props;
      const seen = heldRows($.queries.rows).map((t) => ({
        key: seenKey(app, stage, t.trace),
        trace: { title: t.name, kept: t.kind === 'view' || t.recorded },
      }));
      return seen.length === 0 ? $.model : $.run(RememberSeen.make({ seen }).pipe(Command.asNoop));
    },
  },
  view: (h, model) => {
    const { app, stage, here, q, time, item } = h.props;
    const { utc } = h.reads.prefs;
    if (isPattern(q))
      return h.div.class('logs-list').children(
        h.div.class('logs-empty').children(
          EmptyState(h, {
            icon: 'text-search',
            title: 'A filter pattern searches lines, not requests',
            action: [
              h.a
                .class('btn')
                .attrs({ href: logsHref(app, here, { view: 'lines', q }), 'data-size': 's' })
                .children('Search the lines'),
            ],
          }),
        ),
      );
    const result = h.queries.rows;
    const held = Option.getOrUndefined(AsyncResult.value(result));
    // Rows of another window or search, until its own land; a refresh of the same ones shows nothing.
    const leaving =
      held !== undefined &&
      held.pages[0]?.asked !== requestsAsked(requestArgs(h.props, h.reads.prefs.refreshMs));
    // None of them there says nothing of here.
    if (held === undefined || (leaving && held.items.length === 0))
      return h.div.class('logs-list').children(
        AsyncResult.isFailure(result)
          ? h.div.class('logs-empty').children(
              ErrorState(h, {
                key: 'error',
                props: { title: 'Couldn’t load the requests', inline: true, failure: failureOf(result) },
              }),
            )
          : [RowHead(h), RowSkeletons(h, 'Loading the requests')],
      );
    const rows = held.items;
    if (rows.length === 0) {
      const zoomed = time.from !== undefined;
      const over = describeTime(time, utc);
      const asked = askedFor(q, h.props.f, zoomed ? over : undefined);
      return h.div.class('logs-list').children(
        h.div.class('logs-empty').children(
          asked === ''
            ? EmptyState(h, {
                icon: 'rows-3',
                title: `No requests in ${over.replace(/^Last/, 'the last')}`,
                children: ['Requests, job runs and page views are listed as they happen.'],
              })
            : NoMatches(h, {
                title: `No rows match ${asked}`,
                onClear: RequestsMessage.ClickedClear(),
              }),
        ),
      );
    }
    const ids = rows.map(requestId);
    const open = openRow(rows, item);
    const openId = open === undefined ? undefined : requestId(open);
    const cursor = model.cursor !== null && ids.includes(model.cursor) ? model.cursor : (openId ?? ids[0]!);
    const at = rowTime(utc);
    const days = daysOver(
      rows.map((t) => t.ts),
      utc,
    );
    const narrowed = h.props.f.routes?.length === 1 ? h.props.f.routes[0] : undefined;
    return h.div
      .class('logs-list')
      .attr('data-waiting', leaving ? '' : undefined)
      .children(
        StaleFlash(h, result, { noun: 'rows', utc }),
        RowHead(h),
        h.ol
          .id(h.id('list'))
          .class('logs-rows')
          .attrs({
            'aria-label': 'Requests, runs and page views',
            'aria-description':
              'Up and down arrows or J and K move between rows. Enter or Space opens a row in place.',
          })
          .children(
            rows.flatMap((t, i) => {
              const id = ids[i]!;
              const isOpened = id === openId;
              const day = days[i];
              return [
                day === undefined
                  ? null
                  : h.li
                      .key(`day:${day}`)
                      .class('logs-day')
                      .attrs({ 'data-group': '', 'aria-hidden': 'true' })
                      .children(day),
                h.li
                  .key(id)
                  .class('logs-item')
                  .attr('data-open', isOpened ? '' : undefined)
                  .children(
                    h.button
                      .ref(RowRef.at(id))
                      .class('logs-row')
                      .attrs({
                        type: 'button',
                        tabindex: id === cursor ? '0' : '-1',
                        'aria-expanded': isOpened ? 'true' : 'false',
                      })
                      .on('click', RequestsMessage.ClickedRow({ id }))
                      .on('focus', RequestsMessage.FocusedRow({ id }))
                      .on(
                        'keydown',
                        ({ key, ctrl, meta, alt }) => {
                          const by = ctrl || meta || alt ? undefined : MOVES[key];
                          return by === undefined ? undefined : RequestsMessage.PressedMove({ id, by });
                        },
                        { preventDefault: true },
                      )
                      .children(h.lazy(cells, t, at, q)),
                    isOpened
                      ? TraceInline(h, {
                          key: 'open',
                          props: { app, stage, here, row: t, narrowed: narrowed === t.name },
                          onEmit: { Filtered: ({ route }) => RequestsMessage.FilteredRoute({ route }) },
                        })
                      : null,
                  ),
              ];
            }),
          ),
        ShowMore(h, {
          list: h.id('list'),
          count: rows.length,
          more: held.more,
          noun: 'more rows',
          text: 'Show 50 more',
          onMore: RequestsMessage.ClickedMore(),
        }),
      );
  },
});
