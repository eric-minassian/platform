/**
 * Log lines as a dense, windowed list: only the rows in view are drawn
 * (`VirtualList`), so thousands scroll smoothly, and the next page loads as the
 * end comes into view. It's a listbox: a press, Enter or Space opens a line,
 * and while one is open the arrow keys move the open line, wherever the focus
 * is outside a field. It reads its own lines (a search's pages, or the live tail), so they
 * never pass through a parent as props.
 */
import { LogFilters, type LogLine } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { VirtualList, VirtualListScrollTo } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { timeFormat } from '#domain/time';
import { KeyedLine, ListLogs, TailLogs } from '../../queries/logs.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { EmptyState, Skeleton } from '../../ui/parts.ts';
import { LEVEL_COLORS } from './levels.ts';

/** A row's height: one line of columns. */
export const ROW = 28;
/** A phone's row before it's measured: the time, level and stream over the message, which wraps. */
const PHONE_ROW = 52;

const highlight = <M>(h: Html.H<M>, text: string, q: string | undefined) => {
  const needle = q?.trim();
  if (!needle || needle.startsWith('{') || needle.startsWith('"') || needle.startsWith('?')) return text;
  const i = text.toLowerCase().indexOf(needle.toLowerCase());
  if (i < 0) return text;
  return h.span.children(
    text.slice(0, i),
    h.mark.class('log-match').children(text.slice(i, i + needle.length)),
    text.slice(i + needle.length),
  );
};

/** One row: built again only when its line, the search or the time format change. */
const row = <M>(h: Html.H<M>, line: LogLine, q: string | undefined, time: (ts: string) => string) => {
  const level = line.level ?? 'info';
  return h.div.class('contents').children(
    h.span.class('log-time').children(time(line.ts)),
    h.span
      .class('log-level')
      .attr('data-level', level)
      .children(
        h.span
          .class('log-swatch')
          .attr('aria-hidden', 'true')
          .style({ background: LEVEL_COLORS[level] ?? 'var(--text-2)' }),
        level,
      ),
    h.span.class('log-stream').children(line.stream),
    h.span
      .class('log-message')
      .attr('data-level', level)
      .children(highlight(h, line.message, q)),
  );
};

export const Source = Schema.Union([
  Schema.TaggedStruct('Search', {
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    q: Schema.optional(Schema.String),
    f: Schema.optional(LogFilters),
  }),
  Schema.TaggedStruct('Live', {
    app: AppName,
    stage: StageName,
    q: Schema.optional(Schema.String),
    f: Schema.optional(LogFilters),
    /** The newest line's key when the reader paused: the list holds still from there. */
    pausedAt: Schema.NullOr(Schema.String),
  }),
]);
export type Source = typeof Source.Type;

const LogListMessage = UiSchema.TaggedEnum({
  ChangedPhone: { phone: Schema.Boolean },
  Scrolled: { last: Schema.Finite },
  ClickedLine: { key: Schema.String },
  PressedKey: { key: Schema.String },
  FocusedList: {},
});

export const LogListEvents = UiSchema.TaggedEnum({
  /** A line to open (or the open line moved). */
  Opened: { line: KeyedLine },
});

export const LogList = Html.component({
  name: 'LogList',
  props: Schema.Struct({
    source: Source,
    /** The open line's key: marked, and kept in view as it changes. */
    open: Schema.NullOr(Schema.String),
    /** Show the day too (windows longer than a day). */
    withDate: Schema.Boolean,
    /** Errors and warnings on a tint: off when the lines are all one level. */
    tinted: Schema.Boolean,
    label: Schema.String,
  }),
  model: Schema.Struct({
    /** The row the keys are on. */
    active: Schema.NullOr(Schema.String),
    scrollTo: Schema.NullOr(VirtualListScrollTo),
    seq: Schema.Finite,
    /** A phone's rows wrap onto two lines or more, so they're measured. */
    phone: Schema.Boolean,
  }),
  message: LogListMessage,
  events: LogListEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    pages: {
      query: ListLogs,
      args: ({ props }) =>
        props.source._tag === 'Search'
          ? {
              app: props.source.app,
              stage: props.source.stage,
              window: props.source.window,
              ...(props.source.q === undefined ? {} : { q: props.source.q }),
              ...(props.source.f === undefined ? {} : { f: props.source.f }),
            }
          : undefined,
    },
    tail: {
      query: TailLogs,
      args: ({ props }) =>
        props.source._tag === 'Live'
          ? {
              app: props.source.app,
              stage: props.source.stage,
              ...(props.source.q === undefined ? {} : { q: props.source.q }),
              ...(props.source.f === undefined ? {} : { f: props.source.f }),
            }
          : undefined,
    },
  },
  restore: (model) => ({ ...model, scrollTo: null }),
}).make({
  init: () => ({ active: null, scrollTo: null, seq: 0, phone: false }),
  // While a line is open, ↑ and ↓ move it from anywhere but a field; a press the list
  // itself handled is already marked handled, so it doesn't move twice.
  subscriptions: ({ props }) => [
    HtmlSubscription.onMediaQuery('(max-width: 767px)', (phone) => LogListMessage.ChangedPhone({ phone })),
    ...(props.open === null
      ? []
      : [
          HtmlSubscription.shortcuts([
            { key: 'ArrowDown', repeat: true, message: LogListMessage.PressedKey({ key: 'ArrowDown' }) },
            { key: 'ArrowUp', repeat: true, message: LogListMessage.PressedKey({ key: 'ArrowUp' }) },
          ]),
        ]),
  ],
  update: ($, message) => {
    const lines = linesOf($.props.source, $.queries);
    const open = (index: number) => {
      const line = lines[index];
      if (line === undefined) return $.model;
      const scrollTo = {
        target: { _tag: 'Key' as const, key: line.key },
        align: 'nearest' as const,
        id: $.model.seq + 1,
      };
      return $.evolve({ active: line.key, scrollTo, seq: (n) => n + 1 }).emit(LogListEvents.Opened({ line }));
    };
    const indexOf = (key: string | null) => (key === null ? -1 : lines.findIndex((l) => l.key === key));
    switch (message._tag) {
      case 'ChangedPhone':
        return $.evolve({ phone: message.phone });
      case 'Scrolled': {
        // The next page loads as the end comes into view.
        const pages = $.queries.pages;
        if ($.props.source._tag !== 'Search' || !AsyncResult.isSuccess(pages)) return $.model;
        return message.last >= lines.length - 1 && pages.value.more._tag === 'Available'
          ? $.loadMore('pages')
          : $.model;
      }
      case 'ClickedLine':
        return open(indexOf(message.key));
      case 'FocusedList':
        return $.model.active === null && lines[0] !== undefined
          ? $.evolve({ active: lines[0].key })
          : $.model;
      case 'PressedKey': {
        const at = indexOf($.props.open ?? $.model.active);
        if (message.key === 'Enter' || message.key === ' ') return at < 0 ? $.model : open(at);
        const next =
          message.key === 'ArrowDown'
            ? Math.min(at + 1, lines.length - 1)
            : message.key === 'ArrowUp'
              ? Math.max(at - 1, 0)
              : message.key === 'Home'
                ? 0
                : message.key === 'End'
                  ? lines.length - 1
                  : at;
        const line = lines[next];
        if (line === undefined || next === at) return $.model;
        // While a line is open, the open line follows the keys.
        if ($.props.open !== null) return open(next);
        return $.evolve({
          active: line.key,
          scrollTo: { target: { _tag: 'Key', key: line.key }, align: 'nearest', id: $.model.seq + 1 },
          seq: (n) => n + 1,
        });
      }
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { source, withDate, tinted } = h.props;
    const utc = h.reads.prefs.utc;
    const lines = linesOf(source, h.queries);
    const time = timeFormat(utc, {
      ...(withDate ? { month: 'short', day: 'numeric' } : {}),
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
    });
    const at = (ts: string) => time(ts);
    const result: AsyncResult.AsyncResult<unknown, ApiFailure> =
      source._tag === 'Search' ? h.queries.pages : h.queries.tail;
    const stale = AsyncResult.isSuccess(result) && result.waiting && source._tag === 'Search';
    const q = source.q;
    const active = model.active ?? h.props.open;
    const listId = h.id('lines');
    const rowId = (key: string) => h.id('line', key);
    const pages = h.queries.pages;
    const more = source._tag === 'Search' && AsyncResult.isSuccess(pages) ? pages.value.more : undefined;
    // Shaped like the rows it stands for: a time, a level and a stream, then a message of some length.
    const empty = AsyncResult.isInitial(result)
      ? h.div
          .class('log-skeleton')
          .attr('aria-busy', 'true')
          .children(
            Array.from({ length: 14 }, (_, i) =>
              h.div
                .key(String(i))
                .class('log-skeleton-row')
                .children(
                  Skeleton(h, 'log-skeleton-time'),
                  Skeleton(h, 'log-skeleton-level'),
                  Skeleton(h, 'log-skeleton-stream'),
                  Skeleton(h, 'log-skeleton-message').style({
                    width: `${[62, 48, 74, 40, 56, 68, 35][i % 7]}%`,
                  }),
                ),
            ),
          )
      : AsyncResult.isFailure(result) && lines.length === 0
        ? h.p
            .class('t-secondary p-5')
            .attr('role', 'alert')
            .children(
              failureOf(result) === undefined
                ? "The lines couldn't be read."
                : failureMessage(failureOf(result)!),
            )
        : source._tag === 'Live'
          ? EmptyState(h, {
              icon: 'live',
              title: 'Waiting for log lines…',
              children: ['A tail runs for up to 15 minutes.'],
            })
          : EmptyState(h, {
              icon: 'search',
              title: 'No lines match',
              children: ['Widen the time range or remove a filter.'],
            });
    return h.div
      .class('log-list')
      .attrs({ 'data-tinted': tinted ? '' : undefined, 'data-date': withDate ? '' : undefined })
      .children(
        h.div
          .class('log-head')
          .attr('aria-hidden', 'true')
          .children(
            h.span('Time'),
            h.span('Level'),
            h.span.class('log-stream').children('Stream'),
            h.span('Message'),
          ),
        lines.length === 0
          ? h.div.class('log-empty').children(empty)
          : VirtualList(h, {
              props: {
                itemSize: model.phone ? PHONE_ROW : ROW,
                measure: model.phone,
                keys: lines.map((l) => l.key),
                overscan: 20,
                initialCount: 40,
                ...(model.scrollTo === null ? {} : { scrollTo: model.scrollTo }),
              },
              onEmit: { Scrolled: ({ last }) => LogListMessage.Scrolled({ last }) },
              view: (virtualList) =>
                virtualList
                  .viewport(
                    h.div.class('log-viewport', stale && 'opacity-60').attrs({
                      role: 'listbox',
                      'aria-label': h.props.label,
                      'aria-busy': stale ? 'true' : undefined,
                      'aria-activedescendant': active === null ? undefined : rowId(active),
                      tabindex: '0',
                    }),
                  )
                  .id(listId)
                  .on('focus', LogListMessage.FocusedList())
                  .on(
                    'keydown',
                    ({ key }) =>
                      key === 'ArrowDown' ||
                      key === 'ArrowUp' ||
                      key === 'Home' ||
                      key === 'End' ||
                      key === 'Enter' ||
                      key === ' '
                        ? LogListMessage.PressedKey({ key })
                        : undefined,
                    { preventDefault: true },
                  )
                  .children(
                    virtualList.list(h.div.class('log-rows').attr('role', 'presentation')).children(
                      virtualList.items.map((index) => {
                        const keyed = lines[index]!;
                        return virtualList
                          .item({ element: h.div.key(keyed.key), index })
                          .id(rowId(keyed.key))
                          .class('log-row')
                          .attrs({
                            role: 'option',
                            'aria-selected': keyed.key === h.props.open ? 'true' : 'false',
                            'data-active': keyed.key === active ? '' : undefined,
                            'data-level': keyed.line.level ?? 'info',
                          })
                          .on('click', LogListMessage.ClickedLine({ key: keyed.key }))
                          .children(h.lazy(row, keyed.line, q, at));
                      }),
                    ),
                    more !== undefined && more._tag !== 'End'
                      ? h.div
                          .class('log-more')
                          .children(
                            more._tag === 'Failed' ? "Older lines couldn't be read." : 'Loading older lines…',
                          )
                      : null,
                  ),
            }),
      );
  },
});

/** The lines the list shows: a search's pages, or the tail (held still from where the reader paused). */
export const linesOf = (
  source: Source,
  queries: {
    readonly pages: AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<KeyedLine> }, unknown>;
    readonly tail: AsyncResult.AsyncResult<{ readonly lines: ReadonlyArray<KeyedLine> }, unknown>;
  },
): ReadonlyArray<KeyedLine> => {
  if (source._tag === 'Search') return AsyncResult.isSuccess(queries.pages) ? queries.pages.value.items : [];
  const all = AsyncResult.isSuccess(queries.tail) ? queries.tail.value.lines : [];
  if (source.pausedAt === null) return all;
  const from = all.findIndex((l) => l.key === source.pausedAt);
  return from < 0 ? all : all.slice(from);
};
