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
import { absurd, Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Mount, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { VirtualList, VirtualListScrollTo } from 'effect/ui/kit';
import { type ApiFailure, failureOf } from '#domain/errors';
import { type ListMoment, listDayFormat, listMomentFormat } from '#domain/format';
import { KeyedLine, ListLogs, TailLogs } from '../../queries/logs.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { EmptyState, Skeleton } from '../../ui/parts.ts';
import { BindVirtualList } from './BindVirtualList.ts';
import { LEVEL_COLORS } from './levels.ts';

/** A row's height: one line of columns. */
export const ROW = 28;
/** A phone's row before it's measured: the time, level and stream over the message, which wraps. */
const PHONE_ROW = 52;
/** A day's row, over its lines. */
const DAY_ROW = 26;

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

/**
 * One row: built again only when its line, the search, its day or the time format change. Its time
 * stands alone: a day's row above says an earlier day's (`entriesOf`), and a screen reader hears it
 * before the time.
 */
const row = <M>(
  h: Html.H<M>,
  line: LogLine,
  q: string | undefined,
  time: (ts: string) => ListMoment,
  day: string | undefined,
) => {
  const level = line.level ?? 'info';
  const moment = time(line.ts);
  return h.div.class('contents').children(
    h.span
      .class('log-time')
      .attr('title', moment.full)
      .children(day === undefined ? null : h.span.class('sr-only').children(`${day}, `), moment.time),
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

/** A row of the list: a line (with its day, unless it's today's), or the day of the lines after it. */
export type Entry =
  | { readonly _tag: 'Line'; readonly keyed: KeyedLine; readonly day: string | undefined }
  | { readonly _tag: 'Day'; readonly key: string; readonly label: string };

/**
 * The list's rows: each line, and a day's row wherever the lines cross midnight, and over the first
 * line when it isn't today's, so a time never needs its date beside it and no column is wide enough
 * for one. Lines of more than one day have one over the first line whichever day it is ("Today"), so
 * every line has a day's row above it. It's decided from the lines loaded, never the window: a day's
 * lines alone have none.
 */
export const entriesOf = (
  lines: ReadonlyArray<KeyedLine>,
  dayOf: (ts: string) => string | undefined,
): ReadonlyArray<Entry> => {
  const days = lines.map((keyed) => dayOf(keyed.line.ts));
  const several = days.some((day) => day !== days[0]);
  const entries: Array<Entry> = [];
  lines.forEach((keyed, i) => {
    const day = days[i];
    if (i === 0 ? day !== undefined || several : day !== days[i - 1]) {
      entries.push({ _tag: 'Day', key: `day:${keyed.key}`, label: day ?? 'Today' });
    }
    entries.push({ _tag: 'Line', keyed, day });
  });
  return entries;
};

/**
 * The day of the row at the top of the view, held over the list while that day's lines scroll under
 * it; none when the list has no days' rows.
 */
export const dayAt = (entries: ReadonlyArray<Entry>, first: number): string | undefined => {
  if (entries[0]?._tag !== 'Day') return undefined;
  const entry = entries[Math.min(Math.max(first, 0), entries.length - 1)]!;
  return entry._tag === 'Day' ? entry.label : (entry.day ?? 'Today');
};

/**
 * Where to scroll to bring a line into view: its nearest edge, or, under a held day, for a line at
 * the top of the view or above it, the row before it to the top, as `nearest` would leave the line
 * under the day.
 */
export const scrollToLine = (
  entries: ReadonlyArray<Entry>,
  key: string,
  first: number,
  id: number,
): VirtualListScrollTo => {
  const at = entries.findIndex((e) => e._tag === 'Line' && e.keyed.key === key);
  const held = dayAt(entries, first) !== undefined;
  const before = held && at > 0 && at <= first + 1 ? entries[at - 1] : undefined;
  return before === undefined
    ? { target: { _tag: 'Key', key }, align: 'nearest', id }
    : {
        target: { _tag: 'Key', key: before._tag === 'Day' ? before.key : before.keyed.key },
        align: 'start',
        id,
      };
};

/**
 * How far the held day moves up (0 to `-DAY_ROW`), given the day rows near the view's top (`top`
 * against the view, and `label`). Another day's row coming up under it pushes it out, so the two
 * never overlap; once that row is past the top, it stays out until the list names the new day. Its
 * own day's row below the top means it names the day before (scrolling back up): out, too.
 */
export const heldOffset = (
  held: string,
  rows: ReadonlyArray<{ readonly top: number; readonly label: string }>,
) => {
  let offset = 0;
  for (const { top, label } of rows) {
    if (top <= -DAY_ROW || top >= DAY_ROW) continue;
    offset = Math.min(offset, label === held ? (top > 0 ? -DAY_ROW : 0) : Math.max(top - DAY_ROW, -DAY_ROW));
  }
  return offset;
};

/**
 * Moves the held day (`heldOffset`) as the list scrolls and as its label changes. Measured in the
 * scroll's own event, before the frame paints, so the day rows and the held one move together.
 */
const PushHeldDay = Mount.make('PushHeldDay', { args: {} }, (held: HTMLElement) =>
  Effect.gen(function* () {
    const viewport = held.parentElement;
    if (viewport === null) return yield* Effect.never;
    const place = () => {
      const top = viewport.getBoundingClientRect().top;
      const rows = [...viewport.querySelectorAll<HTMLElement>('.log-rows > .log-day')].map((day) => ({
        top: day.getBoundingClientRect().top - top,
        label: day.textContent ?? '',
      }));
      const offset = heldOffset(held.textContent ?? '', rows);
      held.style.transform = offset === 0 ? '' : `translateY(${offset}px)`;
    };
    place();
    viewport.addEventListener('scroll', place, { passive: true });
    // The list names the new day once it has seen the scroll, and draws rows as they come into view.
    const changes = new MutationObserver(place);
    changes.observe(viewport, { childList: true, subtree: true, characterData: true });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        viewport.removeEventListener('scroll', place);
        changes.disconnect();
      }),
    );
    return yield* Effect.never;
  }),
);

/** A line's time, made once per setting, so a row isn't built again for a new formatter. */
const lineTimes = new Map<boolean, (ts: string) => ListMoment>();
const lineTime = (utc: boolean) => {
  const known = lineTimes.get(utc);
  if (known !== undefined) return known;
  const made = listMomentFormat(utc, 'ms');
  lineTimes.set(utc, made);
  return made;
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
  /** The list scrolled; `first`: its first row in view, `end`: its last row is rendered. */
  Scrolled: { first: Schema.Finite, end: Schema.Boolean },
  ClickedLine: { key: Schema.String },
  PressedKey: { key: Schema.String },
  FocusedList: {},
  /** Retry on the older lines that couldn't be loaded. */
  RetriedMore: {},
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
    /** Errors and warnings on a tint: off when the lines are all one level. */
    tinted: Schema.Boolean,
    label: Schema.String,
  }),
  model: Schema.Struct({
    /** The row the keys are on. */
    active: Schema.NullOr(Schema.String),
    scrollTo: Schema.NullOr(VirtualListScrollTo),
    seq: Schema.Finite,
    /** The first row in view, of the lines and their days' rows. */
    first: Schema.Finite,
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
  init: () => ({ active: null, scrollTo: null, seq: 0, first: 0, phone: false }),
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
    const into = (key: string) =>
      scrollToLine(entriesOf(lines, listDayFormat($.reads.prefs.utc)), key, $.model.first, $.model.seq + 1);
    const open = (index: number) => {
      const line = lines[index];
      if (line === undefined) return $.model;
      return $.evolve({ active: line.key, scrollTo: into(line.key), seq: (n) => n + 1 }).emit(
        LogListEvents.Opened({ line }),
      );
    };
    const indexOf = (key: string | null) => (key === null ? -1 : lines.findIndex((l) => l.key === key));
    switch (message._tag) {
      case 'ChangedPhone':
        return $.evolve({ phone: message.phone });
      case 'Scrolled': {
        // The next page loads as the end comes into view.
        const pages = $.queries.pages;
        const more =
          message.end &&
          $.props.source._tag === 'Search' &&
          AsyncResult.isSuccess(pages) &&
          pages.value.more._tag === 'Available';
        if (message.first === $.model.first) return more ? $.loadMore('pages') : $.model;
        const step = $.evolve({ first: message.first });
        return more ? step.loadMore('pages') : step;
      }
      case 'ClickedLine':
        return open(indexOf(message.key));
      case 'FocusedList':
        return $.model.active === null && lines[0] !== undefined
          ? $.evolve({ active: lines[0].key })
          : $.model;
      case 'RetriedMore':
        // A load more is what clears its failure: reading the held pages again wouldn't reach it.
        return $.props.source._tag === 'Search' ? $.loadMore('pages') : $.model;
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
        return $.evolve({ active: line.key, scrollTo: into(line.key), seq: (n) => n + 1 });
      }
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { source, tinted } = h.props;
    const utc = h.reads.prefs.utc;
    const lines = linesOf(source, h.queries);
    const at = lineTime(utc);
    const entries = entriesOf(lines, listDayFormat(utc));
    const held = dayAt(entries, model.first);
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
        ? ErrorState(h, {
            key: 'error:result',
            props: {
              title: "Couldn't load the lines",
              inline: true,
              ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
            },
          })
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
      .attr('data-tinted', tinted ? '' : undefined)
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
                sizes: entries.map((e) => (e._tag === 'Day' ? DAY_ROW : model.phone ? PHONE_ROW : ROW)),
                measure: model.phone,
                keys: entries.map((e) => (e._tag === 'Day' ? e.key : e.keyed.key)),
                overscan: 20,
                initialCount: 40,
                ...(model.scrollTo === null ? {} : { scrollTo: model.scrollTo }),
              },
              onEmit: {
                Scrolled: ({ first, last }) =>
                  LogListMessage.Scrolled({ first, end: last >= entries.length - 1 }),
              },
              view: (virtualList) =>
                virtualList
                  .viewport(
                    h.div.class('log-viewport').attrs({
                      role: 'listbox',
                      'aria-label': h.props.label,
                      'aria-busy': stale ? 'true' : undefined,
                      'aria-activedescendant': active === null ? undefined : rowId(active),
                      tabindex: '0',
                    }),
                  )
                  .id(listId)
                  .onMount(BindVirtualList({}))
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
                    // The day held at the top is drawn apart from the rows: a row that sticks would be
                    // the list's anchor at the top, and it would place the view by the day's row, not
                    // the lines in view.
                    held === undefined
                      ? null
                      : h.div
                          .class('log-day log-day-held')
                          .attr('aria-hidden', 'true')
                          .onMount(PushHeldDay({}))
                          .children(held),
                    virtualList.list(h.div.class('log-rows').attr('role', 'presentation')).children(
                      virtualList.items.map((index) => {
                        const entry = entries[index]!;
                        if (entry._tag === 'Day') {
                          // Each line's time says its day to a screen reader, so the row is only seen.
                          return virtualList
                            .item({ element: h.div.key(entry.key), index })
                            .class('log-day')
                            .attrs({ role: 'none', 'aria-hidden': 'true' })
                            .children(entry.label);
                        }
                        const { keyed, day } = entry;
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
                          .children(h.lazy(row, keyed.line, q, at, day));
                      }),
                    ),
                    more !== undefined && more._tag !== 'End'
                      ? h.div.class('log-more').children(
                          more._tag === 'Failed'
                            ? ErrorState(h, {
                                key: 'error:more',
                                props: {
                                  title: "Couldn't load older lines",
                                  inline: true,
                                  flush: true,
                                  own: true,
                                  failure: more.error,
                                },
                                onEmit: { Retried: () => LogListMessage.RetriedMore() },
                              })
                            : 'Loading older lines…',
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
